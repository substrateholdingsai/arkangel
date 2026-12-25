import type { TenantContext } from '../tenancy/types';
import { newId, nowIso, todayIso, dayBoundsUtc } from './db';
import { updateCase } from './casos';
import { markDebtStatus } from './deudas';
import { logEvent } from './eventos';

export interface PromiseInput {
  tenantId: string;
  caseId: string;
  clientId: string;
  amountCents: number;
  promisedDate?: string | null;
  confidence: number;
  source?: string;
}

export async function recordPromise(ctx: TenantContext, input: PromiseInput): Promise<boolean> {
  const tz = ctx.config?.tz ?? 'America/Mexico_City';
  if (input.amountCents <= 0) {
    await updateCase(ctx, input.caseId, { status: 'human' });
    return false;
  }
  if (input.promisedDate && input.promisedDate < todayIso(tz)) {
    await updateCase(ctx, input.caseId, { status: 'human' });
    return false;
  }
  // Reemplaza promesas abiertas anteriores del mismo cliente
  const existentes = await ctx.env.DB.prepare(
    `SELECT id, case_id FROM promises WHERE tenant_id = ? AND client_id = ? AND status = 'open'`
  )
    .bind(ctx.tenantId, input.clientId)
    .all<{ id: string; case_id: string }>();
  for (const p of existentes.results ?? []) {
    await ctx.env.DB.prepare(`UPDATE promises SET status = 'cancelled' WHERE tenant_id = ? AND id = ?`)
      .bind(ctx.tenantId, p.id)
      .run();
    await logEvent(ctx, 'promesa.cancelada', {
      caseId: p.case_id,
      clientId: input.clientId,
      payload: { motivo: 'reemplazada' },
    });
  }
  await ctx.env.DB.prepare(
    `INSERT INTO promises (id, tenant_id, case_id, client_id, amount_cents, promised_date, confidence, status, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
  )
    .bind(
      newId('prm'),
      ctx.tenantId,
      input.caseId,
      input.clientId,
      input.amountCents,
      input.promisedDate ?? null,
      input.confidence,
      input.source ?? 'ai',
      nowIso()
    )
    .run();

  // Promueve el último mensaje saliente del caso a 'promise_made' para que el
  // módulo contable reconozca el ingreso aunque el webhook de entrega ('delivered')
  // aún no haya llegado del proveedor.
  await ctx.env.DB.prepare(
    `UPDATE messages SET status = 'promise_made'
     WHERE id = (
       SELECT id FROM messages
       WHERE tenant_id = ? AND case_id = ? AND direction = 'outbound'
         AND status IN ('sent', 'delivered', 'read')
       ORDER BY created_at DESC, id DESC
       LIMIT 1
     )`
  )
    .bind(ctx.tenantId, input.caseId)
    .run();

  return true;
}

export async function hasOpenPromise(ctx: TenantContext, clientId: string): Promise<boolean> {
  const row = await ctx.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM promises WHERE tenant_id = ? AND client_id = ? AND status = 'open'`
  )
    .bind(ctx.tenantId, clientId)
    .first<{ total: number }>();
  return Number(row?.total ?? 0) > 0;
}

export async function countPromisesByDay(
  ctx: TenantContext,
  date: string
): Promise<{ count: number; montoCents: number }> {
  const tz = ctx.config?.tz ?? 'America/Mexico_City';
  const { start, end } = dayBoundsUtc(tz, date);
  const row = await ctx.env.DB.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(amount_cents), 0) AS monto FROM promises WHERE tenant_id = ? AND created_at >= ? AND created_at < ?`
  )
    .bind(ctx.tenantId, start, end)
    .first<{ total: number; monto: number }>();
  return { count: Number(row?.total ?? 0), montoCents: Number(row?.monto ?? 0) };
}


function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function reviewPromises(ctx: TenantContext, now: Date = new Date()): Promise<void> {
  const tz = ctx.config?.tz ?? 'America/Mexico_City';
  const today = todayIso(tz);
  const grace = ctx.tenant?.promesa_gracia_dias ?? 1;
  const rows = await ctx.env.DB.prepare(
    `SELECT * FROM promises WHERE tenant_id = ? AND status = 'open'`
  )
    .bind(ctx.tenantId)
    .all<any>();

  for (const p of rows.results ?? []) {
    const paidRow = await ctx.env.DB.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM payments WHERE tenant_id = ? AND client_id = ? AND paid_at >= ?`
    )
      .bind(ctx.tenantId, p.client_id, p.created_at)
      .first<{ total: number }>();
    const paid = Number(paidRow?.total ?? 0);

    if (Number(p.amount_cents) > 0 && paid >= Number(p.amount_cents)) {
      await ctx.env.DB.prepare(`UPDATE promises SET status = 'kept' WHERE tenant_id = ? AND id = ?`)
        .bind(ctx.tenantId, p.id)
        .run();
      continue;
    }

    if (!p.promised_date) {
      const createdMs = Date.parse(p.created_at);
      if (now.getTime() - createdMs >= 3 * 24 * 60 * 60 * 1000) {
        await ctx.env.DB.prepare(`UPDATE promises SET status = 'cancelled' WHERE tenant_id = ? AND id = ?`)
          .bind(ctx.tenantId, p.id)
          .run();
        const latestCase = await ctx.env.DB.prepare(
          `SELECT id, status FROM cases WHERE tenant_id = ? AND client_id = ? ORDER BY case_date DESC, updated_at DESC LIMIT 1`
        )
          .bind(ctx.tenantId, p.client_id)
          .first<{ id: string; status: string }>();
      if (latestCase && latestCase.status !== 'payment_reported') {
          await updateCase(ctx, latestCase.id, { status: 'human' });
        }
        // deudas promised -> pending
        const debts = await ctx.env.DB.prepare(
          `SELECT id FROM debts WHERE tenant_id = ? AND client_id = ? AND status = 'promised'`
        ).bind(ctx.tenantId, p.client_id).all<{ id: string }>();
        for (const d of debts.results ?? []) await markDebtStatus(ctx, d.id, 'pending');
        await logEvent(ctx, 'promesa.cancelada', {
          caseId: p.case_id,
          clientId: p.client_id,
          payload: { motivo: 'sin_fecha' },
        });
      }
      continue;
    }

    const expiry = addDays(String(p.promised_date), grace);
    if (today > expiry && paid < Number(p.amount_cents)) {
      await ctx.env.DB.prepare(`UPDATE promises SET status = 'broken' WHERE tenant_id = ? AND id = ?`)
        .bind(ctx.tenantId, p.id)
        .run();

      const debts = await ctx.env.DB.prepare(
        `SELECT id FROM debts WHERE tenant_id = ? AND client_id = ? AND status = 'promised'`
      )
        .bind(ctx.tenantId, p.client_id)
        .all<{ id: string }>();
      for (const d of debts.results ?? []) {
        await markDebtStatus(ctx, d.id, 'pending');
      }

      const latestCase = await ctx.env.DB.prepare(
        `SELECT id, status FROM cases WHERE tenant_id = ? AND client_id = ? ORDER BY case_date DESC, updated_at DESC LIMIT 1`
      )
        .bind(ctx.tenantId, p.client_id)
        .first<{ id: string; status: string }>();
      if (latestCase && latestCase.status !== 'payment_reported') {
        await updateCase(ctx, latestCase.id, { status: 'human' });
      }

      await logEvent(ctx, 'promesa.rota', {
        caseId: p.case_id,
        clientId: p.client_id,
        payload: { pagado_cents: paid, prometido_cents: p.amount_cents },
      });
    }
  }
}
