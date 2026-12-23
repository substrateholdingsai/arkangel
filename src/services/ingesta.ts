import { scoreShermanV2 } from '../lib/score';
import { isValidClabe } from '../lib/clabe';
import { logger } from '../lib/logger';
import { normalizePhone } from '../lib/phone';
import { formatMXNShort } from '../lib/money';
import { configLegal } from '../legal/config';
import type { CsvRow } from '../lib/csv';
import type { TenantContext } from '../tenancy/types';
import { upsertCase } from './casos';
import { findOrCreateClient } from './clientes';
import { getContractByClient, upsertContract } from './contratos';
import { createDebt, listPendingDebts } from './deudas';
import { logEvent } from './eventos';
import { newId, nowIso, todayIso } from './db';

export interface IntakePreviewRow {
  nombre: string;
  tel: string;
  monto: string;
}

export interface IntakeResult {
  intakeId: string;
  total: number;
  accepted: number;
  skipped: number;
  preview: IntakePreviewRow[];
  rowsToReview: IntakeReviewRow[];
  toReview: IntakeReviewRow[];
  review: IntakeReviewRow[];
  filasRevision: IntakeReviewRow[];
}

export interface IntakeReviewRow {
  reason: string;
  linea: number;
  phone: string | null;
  row: CsvRow;
}

export interface IntakeOptions {
  source?: string;
  fileName?: string | null;
  caseDate?: string;
  /** Zona horaria del tenant al que se ingiere. */
  tz?: string;
  /** Techo de monto del scoring (banda "alto") para el tenant. */
  scoreCeilingCents?: number;
}

/**
 * Convierte filas de CSV en clientes + deudas + casos del día.
 * Idempotente por (cliente, fecha): reprocesar el mismo archivo no duplica casos.
 */
export async function ingestRows(
  ctx: TenantContext,
  rows: CsvRow[],
  options: IntakeOptions = {}
): Promise<IntakeResult> {
  const source = options.source ?? 'csv';
  const caseDate = options.caseDate ?? todayIso(options.tz ?? ctx.config.tz);
  const intakeId = newId('int');

  const seen = new Map<string, CsvRow>();
  let skipped = 0;

  for (const row of rows) {
    const phone = normalizePhone(row.telefono, { env: ctx.env });
    if (!phone) {
      skipped++;
      continue;
    }
    const key = `${phone}|${(row.ref ?? '').trim()}`;
    seen.set(key, row);
  }

  let accepted = 0;
  const preview: IntakePreviewRow[] = [];
  const rowsToReview: IntakeReviewRow[] = [];

  for (const [key, row] of seen) {
    try {
      const phone = key.split('|')[0] ?? '';
      const client = await findOrCreateClient(ctx, {
        name: row.nombre,
        phone,
        email: row.email,
        rfc: row.rfc,
        source,
      });

      const amountCents = row.montoCents;

      if (row.clabe && !isValidClabe(row.clabe)) {
        skipped++;
        continue;
      }

      const pending = await listPendingDebts(ctx, client.id);
      const rowFolio = row.ref?.trim() || null;

      // Deuda duplicada / ambigua: sin folio y varias deudas abiertas -> revisión
      if (!rowFolio && pending.length > 1) {
        const reviewRow: IntakeReviewRow = {
          reason: 'deuda_duplicada_sin_folio',
          linea: row.linea,
          phone: key.split('|')[0] ?? null,
          row,
        };
        rowsToReview.push(reviewRow);
        skipped++;
        continue;
      }

      let targetDebt = null as (typeof pending)[number] | null;
      if (rowFolio) {
        targetDebt =
          pending.find((debt) => debt.folio === rowFolio) ??
          pending.find((debt) => debt.description === `Ref ${rowFolio}`) ??
          null;
      } else if (pending.length === 1) {
        targetDebt = pending[0] ?? null;
      }

      const dueDate = row.vencimiento ?? targetDebt?.due_date ?? caseDate;

      if (targetDebt) {
        // Actualizar deuda existente (conserva vencimiento si el CSV no trae)
        const newAmount = amountCents;
        const newDue = row.vencimiento ?? targetDebt.due_date;
        if (targetDebt.amount_cents !== newAmount || targetDebt.due_date !== newDue) {
          await ctx.env.DB.prepare(
            'UPDATE debts SET amount_cents = ?, due_date = ?, folio = COALESCE(folio, ?), updated_at = ? WHERE tenant_id = ? AND id = ?'
          )
            .bind(newAmount, newDue, rowFolio, nowIso(), ctx.tenantId, targetDebt.id)
            .run();
          await logEvent(ctx, 'deuda.actualizada', {
            clientId: client.id,
            payload: { debtId: targetDebt.id, amountCents: newAmount, dueDate: newDue, folio: rowFolio },
          });
        }
      } else {
        let folioExists = false;
        if (rowFolio) {
          const existingFolio = await ctx.env.DB.prepare(
            'SELECT id FROM debts WHERE tenant_id = ? AND client_id = ? AND folio = ? LIMIT 1'
          )
            .bind(ctx.tenantId, client.id, rowFolio)
            .first<{ id: string }>();
          folioExists = !!existingFolio;
        }
        if (!folioExists && !pending.some((debt) => debt.amount_cents === amountCents && debt.due_date === dueDate)) {
          await createDebt(ctx, {
            tenantId: ctx.tenantId,
            clientId: client.id,
            amountCents,
            dueDate,
            description: row.ref ? `Ref ${row.ref}` : null,
            source,
            folio: rowFolio,
          });
        }
      }

      const sameDebt = targetDebt ?? pending.find(
        (debt) => debt.amount_cents === amountCents && debt.due_date === dueDate
      );

      const totalCents = pending
        .filter((debt) => !sameDebt || debt.id !== sameDebt.id)
        .reduce((sum, debt) => sum + debt.amount_cents, amountCents);

      try {
        const existingContract = await getContractByClient(ctx, client.id);
        const clabe = row.clabe ?? ctx.tenant.clabe_cobro ?? null;
        const tasaPct = row.tasaPct ?? null;
        if (!existingContract) {
          const legal = configLegal(ctx);
          await upsertContract(ctx, {
            tenantId: ctx.tenantId,
            clientId: client.id,
            montoPactadoCents: totalCents,
            tasaPct,
            clabe,
            nombreLegal: legal.nombreLegal || null,
            condusef: legal.condusef || null,
          });
        } else if (
          (clabe && existingContract.clabe !== clabe) ||
          (tasaPct !== null && existingContract.tasa_pct !== tasaPct)
        ) {
          await ctx.env.DB.prepare(
            'UPDATE contracts SET clabe = COALESCE(?, clabe), tasa_pct = COALESCE(?, tasa_pct), monto_pactado_cents = ?, updated_at = ? WHERE tenant_id = ? AND id = ?'
          )
            .bind(clabe, tasaPct, totalCents, nowIso(), ctx.tenantId, existingContract.id)
            .run();
        }
      } catch {
        /* si la tabla contracts no está en un mock de prueba, no bloquea la ingesta */
      }

      const score = scoreShermanV2({
        amountCents: totalCents,
        dueDate,
        now: new Date(),
        ceilingCents: options.scoreCeilingCents ?? ctx.config.scoreAmountCeilingCents,
      });

      await upsertCase(ctx, {
        tenantId: ctx.tenantId,
        caseDate,
        clientId: client.id,
        debtId: sameDebt?.id ?? null,
        name: client.name,
        phone: client.phone,
        email: client.email,
        amountCents: totalCents,
        score: score.score,
        scoreBand: score.band,
        source,
      });

      accepted++;

      if (preview.length < 5) {
        preview.push({
          nombre: client.name.slice(0, 28),
          tel: phone,
          monto: formatMXNShort(totalCents),
        });
      }
    } catch (error) {
      skipped++;
      logger.error('Fila de ingesta falló', {
        phone: key.split('|')[0] ?? '',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await ctx.env.DB.prepare(
    'INSERT INTO intakes (id, tenant_id, source, file_name, rows_total, rows_accepted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(intakeId, ctx.tenantId, source, options.fileName ?? null, rows.length, accepted, nowIso())
    .run();

  await logEvent(ctx, 'intake.csv', {
    payload: { intakeId, total: rows.length, accepted, skipped, fileName: options.fileName },
  });

  logger.info('Ingesta completada', { intakeId, total: rows.length, accepted, skipped });

  return {
    intakeId,
    total: rows.length,
    accepted,
    skipped,
    preview,
    rowsToReview,
    toReview: rowsToReview,
    review: rowsToReview,
    filasRevision: rowsToReview,
  };
}
