import { parseCsvRows } from '../lib/csv';
import { formatMXN, parseAmountToCents } from '../lib/money';
import { normalizePhone } from '../lib/phone';
import type { TenantContext } from '../tenancy/types';
import { newId, nowIso } from './db';
import { listPendingDebts } from './deudas';
import { logEvent } from './eventos';
import { recordMessage } from './mensajes';
import { notifyArkLedgerPayment } from './arkLedgerWebhook';
import { logger } from '../lib/logger';

export type PaymentSource =
  'cobre_spei' | 'conekta_spei' | 'csv_legacy' | 'api_webhook' | 'manual_operator';

export interface CanonicalPaymentInput {
  trackingKey?: string | null;
  clabe?: string | null;
  reference?: string | null;
  phone?: string | null;
  email?: string | null;
  amountCents: number;
  source: PaymentSource;
  paidAt?: string | null;
}

export interface ReconcileResult {
  status: 'reconciled' | 'duplicate' | 'unmatched' | 'ambiguous';
  clientId: string | null;
  clientName: string | null;
  caseId: string | null;
  matchedBy: 'clabe' | 'reference' | 'phone' | 'email' | null;
  appliedCents: number;
  remainingCents: number;
  fullyPaid: boolean;
  trackingKey: string | null;
}

export interface BatchReconcileSummary {
  total: number;
  reconciled: number;
  duplicate: number;
  unmatched: number;
  ambiguous?: number;
  totalReconciledCents: number;
  results: ReconcileResult[];
}

export async function reconcilePayment(
  ctx: TenantContext,
  input: CanonicalPaymentInput
): Promise<ReconcileResult> {
  const trackingKey = input.trackingKey?.trim() || null;
  const amountCents = Math.max(0, Math.round(input.amountCents));

  // Normalizar paid_at a UTC ISO
  let paidAtIso = nowIso();
  if (input.paidAt) {
    const parsed = new Date(input.paidAt);
    if (!Number.isNaN(parsed.getTime())) {
      paidAtIso = parsed.toISOString();
    } else {
      await logEvent(ctx, 'pago.fecha_invalida', {
        clientId: null,
        payload: { paidAt: input.paidAt },
      });
      paidAtIso = nowIso();
    }
  }

  if (amountCents <= 0) {
    return {
      status: 'unmatched',
      clientId: null,
      clientName: null,
      caseId: null,
      matchedBy: null,
      appliedCents: 0,
      remainingCents: 0,
      fullyPaid: false,
      trackingKey,
    };
  }

  // 1. Idempotencia por trackingKey en payments (índice único)
  if (trackingKey) {
    const existing = await ctx.env.DB.prepare(
      `SELECT id FROM payments WHERE tenant_id = ? AND tracking_key = ? LIMIT 1`
    )
      .bind(ctx.tenantId, trackingKey)
      .first<{ id: string }>();

    if (existing) {
      return {
        status: 'duplicate',
        clientId: null,
        clientName: null,
        caseId: null,
        matchedBy: null,
        appliedCents: 0,
        remainingCents: 0,
        fullyPaid: false,
        trackingKey,
      };
    }
  }

  // 2. Resolución determinista del cliente: Referencia -> Teléfono -> Email -> CLABE
  // CLABE compartida por varios clientes no identifica por sí sola.
  let clientId: string | null = null;
  let matchedBy: ReconcileResult['matchedBy'] = null;
  let ambiguous = false;
  let clabeShared = false;
  let refResolved = false;
  const candidates: Array<{ id: string; by: ReconcileResult['matchedBy'] }> = [];

  const cleanRef = input.reference?.trim() || null;
  if (cleanRef) {
    const caseRows = await ctx.env.DB.prepare(
      'SELECT client_id FROM cases WHERE tenant_id = ? AND id = ?'
    )
      .bind(ctx.tenantId, cleanRef)
      .all<{ client_id: string }>();
    for (const r of caseRows.results ?? []) {
      if (r.client_id) candidates.push({ id: r.client_id, by: 'reference' });
    }
    const debtRows = await ctx.env.DB.prepare(
      'SELECT client_id FROM debts WHERE tenant_id = ? AND folio = ?'
    )
      .bind(ctx.tenantId, cleanRef)
      .all<{ client_id: string }>();
    for (const r of debtRows.results ?? []) {
      if (r.client_id) candidates.push({ id: r.client_id, by: 'reference' });
    }
    refResolved = (caseRows.results ?? []).length > 0 || (debtRows.results ?? []).length > 0;
  }

  const normalizedPhone = input.phone ? normalizePhone(input.phone) : null;
  if (normalizedPhone) {
    const phoneRows = await ctx.env.DB.prepare(
      'SELECT id FROM clients WHERE tenant_id = ? AND phone = ?'
    )
      .bind(ctx.tenantId, normalizedPhone)
      .all<{ id: string }>();
    for (const r of phoneRows.results ?? []) {
      if (r.id) candidates.push({ id: r.id, by: 'phone' });
    }
  }

  const cleanEmail = input.email?.trim().toLowerCase() || null;
  if (cleanEmail) {
    const emailRows = await ctx.env.DB.prepare(
      'SELECT id FROM clients WHERE tenant_id = ? AND lower(email) = ?'
    )
      .bind(ctx.tenantId, cleanEmail)
      .all<{ id: string }>();
    for (const r of emailRows.results ?? []) {
      if (r.id) candidates.push({ id: r.id, by: 'email' });
    }
  }

  const cleanClabe = input.clabe?.replace(/[\s-]/g, '').trim() || null;
  if (cleanClabe && /^\d{16,18}$/.test(cleanClabe)) {
    let pushed = false;
    try {
      const contracts = await ctx.env.DB.prepare(
        'SELECT client_id FROM contracts WHERE tenant_id = ? AND clabe = ?'
      )
        .bind(ctx.tenantId, cleanClabe)
        .all<{ client_id: string }>();
      const ids = Array.from(
        new Set((contracts.results ?? []).map((r: any) => r.client_id).filter(Boolean))
      );
      if (ids.length === 1) {
        candidates.push({ id: ids[0]!, by: 'clabe' });
        pushed = true;
      } else if (ids.length > 1) {
        clabeShared = true;
      }
    } catch {
      /* ignore */
    }
    if (!pushed && !clabeShared) {
      const contractRow = await ctx.env.DB.prepare(
        'SELECT client_id FROM contracts WHERE tenant_id = ? AND clabe = ? ORDER BY updated_at DESC LIMIT 1'
      )
        .bind(ctx.tenantId, cleanClabe)
        .first<{ client_id: string }>();
      if (contractRow?.client_id) {
        candidates.push({ id: contractRow.client_id, by: 'clabe' });
      }
    }
  }

  // Detectar conflicto entre identificadores
  const distinctIds = Array.from(new Set(candidates.map((c) => c.id)));
  if (distinctIds.length > 1) {
    ambiguous = true;
  } else if (distinctIds.length === 1) {
    clientId = distinctIds[0]!;
    matchedBy = candidates[0]!.by;
  } else if (clabeShared) {
    ambiguous = true;
  }

  if (ambiguous) {
    await logEvent(ctx, 'pago.ambiguo', {
      clientId: null,
      payload: { amountCents, trackingKey, clabe: cleanClabe },
    });
    return {
      status: 'ambiguous',
      clientId: null,
      clientName: null,
      caseId: null,
      matchedBy: null,
      appliedCents: 0,
      remainingCents: 0,
      fullyPaid: false,
      trackingKey,
    };
  }

  if (!clientId) {
    return {
      status: 'unmatched',
      clientId: null,
      clientName: null,
      caseId: null,
      matchedBy: null,
      appliedCents: 0,
      remainingCents: 0,
      fullyPaid: false,
      trackingKey,
    };
  }

  const clientInfo = await ctx.env.DB.prepare(
    'SELECT name FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1'
  )
    .bind(ctx.tenantId, clientId)
    .first<{ name: string }>();
  const clientName = clientInfo?.name ?? 'Cliente';

  const pendingDebts = await listPendingDebts(ctx, clientId);
  const targetDebtByFolio =
    refResolved && pendingDebts.length
      ? (pendingDebts.find((d) => d.folio === cleanRef || d.id === cleanRef) ?? null)
      : null;

  // Un pago con el folio de una deuda ya pagada no se aplica a otra deuda
  if (cleanRef && !targetDebtByFolio && pendingDebts.length > 0) {
    const paidDebt = await ctx.env.DB.prepare(
      'SELECT id FROM debts WHERE tenant_id = ? AND folio = ? AND status = ? LIMIT 1'
    )
      .bind(ctx.tenantId, cleanRef, 'paid')
      .first<{ id: string }>();
    if (paidDebt) {
      await logEvent(ctx, 'pago.ambiguo', {
        clientId,
        payload: { amountCents, trackingKey, reason: 'folio_ya_pagado' },
      });
      return {
        status: 'ambiguous',
        clientId,
        clientName,
        caseId: null,
        matchedBy,
        appliedCents: 0,
        remainingCents: pendingDebts.reduce((s, d) => s + d.amount_cents, 0),
        fullyPaid: false,
        trackingKey,
      };
    }
  }

  // 1i: referencia que no coincide con caso ni folio se trata como si no viniera;
  // varias deudas abiertas sin referencia decisiva -> ambiguous
  if (!targetDebtByFolio && pendingDebts.length > 1 && !refResolved) {
    await logEvent(ctx, 'pago.ambiguo', {
      caseId: null,
      clientId,
      payload: { amountCents, trackingKey, pendingDebts: pendingDebts.map((d) => d.id) },
    });
    return {
      status: 'ambiguous',
      clientId,
      clientName,
      caseId: null,
      matchedBy,
      appliedCents: 0,
      remainingCents: pendingDebts.reduce((s, d) => s + d.amount_cents, 0),
      fullyPaid: false,
      trackingKey,
    };
  }

  // 1g/1j: se abona contra TODAS las deudas abiertas (folio primero si hay),
  // el descuento va dentro del UPDATE para no perder pagos concurrentes.
  const ordered = (targetDebtByFolio ? [targetDebtByFolio] : []).concat(
    pendingDebts.filter((d) => d.id !== (targetDebtByFolio?.id ?? null))
  );

  // 4. Aplicar pago: fila payments + abono en el mismo batch
  const payId = newId('pay');
  const statements: any[] = [];
  statements.push(
    ctx.env.DB.prepare(
      `INSERT INTO payments (id, tenant_id, client_id, case_id, amount_cents, source, tracking_key, paid_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      payId,
      ctx.tenantId,
      clientId,
      null,
      amountCents,
      input.source,
      trackingKey,
      paidAtIso,
      nowIso()
    )
  );

  let remainingPayment = amountCents;
  for (const debt of ordered) {
    if (remainingPayment <= 0) break;
    statements.push(
      ctx.env.DB.prepare(
        `UPDATE debts SET amount_cents = CASE WHEN amount_cents <= ? THEN 0 ELSE amount_cents - ? END,
                          status = CASE WHEN amount_cents <= ? THEN 'paid' ELSE status END,
                          updated_at = ? WHERE tenant_id = ? AND id = ? AND amount_cents > 0`
      ).bind(remainingPayment, remainingPayment, remainingPayment, nowIso(), ctx.tenantId, debt.id)
    );
    remainingPayment = Math.max(0, remainingPayment - debt.amount_cents);
  }

  // Recalcular saldo leyendo las deudas abiertas DESPUES del batch
  let remainingCents = 0;
  let fullyPaid = false;

  try {
    if (typeof ctx.env.DB.batch === 'function') {
      await ctx.env.DB.batch(statements);
    } else {
      for (const st of statements) await st.run();
    }
  } catch (err) {
    if (trackingKey) {
      const existing = await ctx.env.DB.prepare(
        `SELECT id FROM payments WHERE tenant_id = ? AND tracking_key = ? LIMIT 1`
      )
        .bind(ctx.tenantId, trackingKey)
        .first<{ id: string }>();
      if (existing) {
        return {
          status: 'duplicate',
          clientId: null,
          clientName: null,
          caseId: null,
          matchedBy: null,
          appliedCents: 0,
          remainingCents: 0,
          fullyPaid: false,
          trackingKey,
        };
      }
    }
    throw err;
  }

  const openDebtsAfter = await ctx.env.DB.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM debts WHERE tenant_id = ? AND client_id = ? AND status IN ('pending', 'promised')`
  )
    .bind(ctx.tenantId, clientId)
    .first<{ total: number }>();
  remainingCents = Number(openDebtsAfter?.total ?? 0);
  fullyPaid = remainingCents === 0;

  if (fullyPaid) {
    await ctx.env.DB.prepare(
      `UPDATE promises SET status = 'kept' WHERE tenant_id = ? AND client_id = ? AND status = 'open'`
    )
      .bind(ctx.tenantId, clientId)
      .run();
  }

  // Si fue pago parcial, sincronizamos el contrato
  if (!fullyPaid && remainingCents > 0) {
    await ctx.env.DB.prepare(
      'UPDATE contracts SET monto_pactado_cents = ?, updated_at = ? WHERE tenant_id = ? AND client_id = ?'
    )
      .bind(remainingCents, nowIso(), ctx.tenantId, clientId)
      .run();
  }

  // 5. Actualizar el caso más reciente del cliente
  const activeCase = await ctx.env.DB.prepare(
    'SELECT id, status, amount_cents FROM cases WHERE tenant_id = ? AND client_id = ? ORDER BY case_date DESC LIMIT 1'
  )
    .bind(ctx.tenantId, clientId)
    .first<{ id: string; status: string; amount_cents: number }>();

  let caseId: string | null = null;
  if (activeCase) {
    caseId = activeCase.id;
    if (fullyPaid) {
      await ctx.env.DB.prepare(
        "UPDATE cases SET status = 'paid', updated_at = ? WHERE tenant_id = ? AND id = ?"
      )
        .bind(nowIso(), ctx.tenantId, activeCase.id)
        .run();
    } else {
      await ctx.env.DB.prepare(
        'UPDATE cases SET amount_cents = ?, updated_at = ? WHERE tenant_id = ? AND id = ?'
      )
        .bind(remainingCents, nowIso(), ctx.tenantId, activeCase.id)
        .run();
    }
  }

  // 6. Cerrar promesas y convenios si liquidó
  // 6. Promesas: kept cuando los pagos recibidos desde su creación suman lo prometido
  const openPromises = await ctx.env.DB.prepare(
    `SELECT id, amount_cents, created_at FROM promises WHERE tenant_id = ? AND client_id = ? AND status = 'open'`
  )
    .bind(ctx.tenantId, clientId)
    .all<{ id: string; amount_cents: number; created_at: string }>();
  for (const p of openPromises.results ?? []) {
    const paidRow = await ctx.env.DB.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM payments WHERE tenant_id = ? AND client_id = ? AND paid_at >= ?`
    )
      .bind(ctx.tenantId, clientId, p.created_at)
      .first<{ total: number }>();
    if (Number(paidRow?.total ?? 0) >= Number(p.amount_cents) && Number(p.amount_cents) > 0) {
      await ctx.env.DB.prepare(`UPDATE promises SET status = 'kept' WHERE tenant_id = ? AND id = ?`)
        .bind(ctx.tenantId, p.id)
        .run();
    }
  }

  if (fullyPaid) {
    await ctx.env.DB.prepare(
      "UPDATE a2a_agreements SET status = 'fulfilled', updated_at = ? WHERE tenant_id = ? AND client_id = ? AND status IN ('pending', 'payment_reported')"
    )
      .bind(nowIso(), ctx.tenantId, clientId)
      .run();
  }

  // 7. Mensaje y evento
  const sourceLabel =
    input.source === 'cobre_spei'
      ? 'Cobre SPEI Webhook'
      : input.source === 'conekta_spei'
        ? 'Conekta SPEI Webhook (order.paid)'
        : input.source === 'csv_legacy'
          ? 'Conciliación CSV Bancario'
          : input.source === 'manual_operator'
            ? 'Conciliación Manual'
            : 'Webhook de Pago';

  if (caseId) {
    await recordMessage(ctx, {
      caseId,
      clientId,
      channel: 'whatsapp',
      direction: 'inbound',
      providerId: trackingKey ? `pay_${trackingKey}` : `pay_${Date.now()}`,
      body: `[✅ ${sourceLabel}] Pago conciliado por ${formatMXN(amountCents)}${trackingKey ? ` · Rastreo: ${trackingKey}` : ''} (Match por ${matchedBy}). ${fullyPaid ? 'Cuenta liquidada — cliente retirado de la cola de cobranza.' : `Saldo restante: ${formatMXN(remainingCents)}.`}`,
      status: 'received',
      meta: {
        payment_reconciled: true,
        source: input.source,
        tracking_key: trackingKey,
        amount_cents: amountCents,
        fully_paid: fullyPaid,
      },
    });
  }

  await logEvent(ctx, 'pago.conciliado', {
    caseId,
    clientId,
    payload: {
      source: input.source,
      trackingKey,
      matchedBy,
      amountCents,
      remainingCents,
      fullyPaid,
      paidAt: input.paidAt ?? nowIso(),
    },
  });

  // 8. Notificación ark-ledger
  if (ctx.tenantId === 'canaco_merida' || ctx.env.ARK_LEDGER_WEBHOOK_URL) {
    try {
      let rfc: string | null = null;
      if (clientId) {
        const clientRow = await ctx.env.DB.prepare(
          'SELECT rfc FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1'
        )
          .bind(ctx.tenantId, clientId)
          .first<{ rfc: string | null }>()
          .catch(() => null);
        if (clientRow?.rfc) rfc = clientRow.rfc;
      }
      if (!rfc && cleanRef && /^[A-Z&Ñ]{3,4}\d{6}[A-Z0-9]{3}$/i.test(cleanRef)) {
        rfc = cleanRef;
      }

      await notifyArkLedgerPayment(ctx.env, {
        rfc: rfc || 'XAXX010101000',
        folio_pago: trackingKey || `SPEI-ARK-${Date.now().toString(36).toUpperCase()}`,
        monto: amountCents / 100,
        tenant_id: ctx.tenantId,
        metodo: input.source || 'spei_1click',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('Fallo opcional despachando webhook de pago hacia ark-ledger', { error: msg });
    }
  }

  // update case_id in payments row if case found
  if (caseId) {
    try {
      await ctx.env.DB.prepare('UPDATE payments SET case_id = ? WHERE tenant_id = ? AND id = ?')
        .bind(caseId, ctx.tenantId, payId)
        .run();
    } catch {
      /* ignore */
    }
  }

  return {
    status: 'reconciled',
    clientId,
    clientName,
    caseId,
    matchedBy,
    appliedCents: amountCents,
    remainingCents,
    fullyPaid,
    trackingKey,
  };
}

export async function reconcilePaymentBatch(
  ctx: TenantContext,
  items: CanonicalPaymentInput[]
): Promise<BatchReconcileSummary> {
  const results: ReconcileResult[] = [];
  let reconciled = 0;
  let duplicate = 0;
  let unmatched = 0;
  let ambiguous = 0;
  let totalReconciledCents = 0;

  for (const item of items) {
    const res = await reconcilePayment(ctx, item);
    results.push(res);
    if (res.status === 'reconciled') {
      reconciled++;
      totalReconciledCents += res.appliedCents;
    } else if (res.status === 'duplicate') {
      duplicate++;
    } else if (res.status === 'ambiguous') {
      ambiguous++;
    } else {
      unmatched++;
    }
  }

  return {
    total: items.length,
    reconciled,
    duplicate,
    unmatched,
    ambiguous,
    totalReconciledCents,
    results,
  };
}

export function parsePaymentCsv(csvText: string): CanonicalPaymentInput[] {
  const rows = parseCsvRows(csvText);
  if (rows.length === 0) return [];

  const first = (rows[0] ?? []).map((h) =>
    h
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
  );

  const findIdx = (keywords: string[]) =>
    first.findIndex((h) => keywords.some((k) => h.includes(k)));

  const clabeIdx = findIdx(['clabe', 'cuenta', 'destino']);
  const montoIdx = findIdx(['monto', 'importe', 'abono', 'pagado', 'valor', 'amount']);
  const trackingIdx = findIdx(['rastreo', 'tracking', 'cep', 'transaccion', 'tx', 'movimiento']);
  const refIdx = findIdx(['referencia', 'folio', 'concepto', 'factura', 'caso']);
  const phoneIdx = findIdx(['tel', 'celular', 'phone', 'whatsapp']);
  const emailIdx = findIdx(['email', 'correo', 'mail']);

  const hasHeader =
    [clabeIdx, montoIdx, trackingIdx, refIdx, phoneIdx].filter((i) => i >= 0).length >= 2;
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const output: CanonicalPaymentInput[] = [];

  for (const cells of dataRows) {
    const get = (idx: number) => (idx >= 0 ? (cells[idx] ?? '').trim() : '');

    const rawClabe = hasHeader ? get(clabeIdx) : (cells[0] ?? '').trim();
    const rawMonto = hasHeader ? get(montoIdx) : (cells[1] ?? '').trim();
    const rawTracking = hasHeader ? get(trackingIdx) : (cells[2] ?? '').trim();
    const rawRef = hasHeader ? get(refIdx) : (cells[3] ?? '').trim();
    const rawPhone = hasHeader ? get(phoneIdx) : '';
    const rawEmail = hasHeader ? get(emailIdx) : '';

    const amountCents = parseAmountToCents(rawMonto);
    if (!amountCents || amountCents <= 0) continue;

    output.push({
      clabe: rawClabe || null,
      amountCents,
      trackingKey: rawTracking || null,
      reference: rawRef || null,
      phone: rawPhone || null,
      email: rawEmail || null,
      source: 'csv_legacy',
    });
  }

  return output;
}
