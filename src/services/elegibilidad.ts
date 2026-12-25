import type { TenantContext } from '../tenancy/types';
import { hasOpenPromise } from './promesas';
import { getContractByClient } from './contratos';
import { configLegal } from '../legal/config';
import { isWithinSendWindow } from '../lib/score';

export interface ContactEligibilityResult {
  enHorario: boolean;
  elegible: boolean;
  motivos: string[];
  codigos: string[];
  contactos24h: number;
  maxContactos24h: number;
  doNotDisturb: number;
  clabe: string | null;
}

export async function contactEligibility(
  ctx: TenantContext,
  caseId: string,
  opts?: { canal?: string; ahora?: Date }
): Promise<ContactEligibilityResult> {
  const caseRow = await ctx.env.DB.prepare(
    `SELECT * FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
  )
    .bind(ctx.tenantId, caseId)
    .first<any>();
  if (!caseRow) {
    throw new Error('Caso no encontrado');
  }
  const clientRow = await ctx.env.DB.prepare(
    `SELECT * FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1`
  )
    .bind(ctx.tenantId, caseRow.client_id)
    .first<any>();
  if (!clientRow) {
    throw new Error('Cliente no encontrado');
  }
  const contract = await getContractByClient(ctx, caseRow.client_id);
  const clabe = contract?.clabe || ctx.tenant?.clabe_cobro || null;

  const config = configLegal(ctx);
  const ahora = opts?.ahora ?? new Date();
  const enHorario = isWithinSendWindow(ahora, config.horaInicio, config.horaFin, ctx.config.tz);

  const contactosRow = await ctx.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM messages WHERE tenant_id = ? AND client_id = ? AND direction = 'outbound' AND created_at >= ?`
  )
    .bind(ctx.tenantId, caseRow.client_id, new Date(Date.now() - 24 * 3600 * 1000).toISOString())
    .first<{ total: number }>();
  const contactos24h = Number(contactosRow?.total ?? 0);

  const motivos: string[] = [];
  const codigos: string[] = [];
  if (clientRow.do_not_disturb) { motivos.push('No Molestar activo'); codigos.push('DND'); }
  try {
    const sup = await ctx.env.DB.prepare(
      `SELECT id FROM comm_suppressions WHERE tenant_id = ? AND contacto = ? LIMIT 1`
    )
      .bind(ctx.tenantId, clientRow.phone)
      .first<{ id: string }>();
    if (sup) { motivos.push('Contacto en supresión'); codigos.push('SUPRESION'); }
  } catch {
    /* tabla puede no existir */
  }
  if (await hasOpenPromise(ctx, clientRow.id)) { motivos.push('Promesa abierta'); codigos.push('PROMESA_ABIERTA'); }
  if (caseRow.status === 'payment_reported') { motivos.push('Pago reportado'); codigos.push('PAGO_REPORTADO'); }
  if (caseRow.status === 'human') { motivos.push('Caso en manos de un humano'); codigos.push('CASO_HUMANO'); }
  if (caseRow.status === 'paid') { motivos.push('Caso pagado'); codigos.push('CASO_PAGADO'); }
  if (!clabe) { motivos.push('Sin CLABE configurada'); codigos.push('SIN_CLABE'); }
  if (!enHorario) { motivos.push('Fuera de horario de contacto'); codigos.push('FUERA_HORARIO'); }
  if (contactos24h >= config.maxContactos24h) { motivos.push('Tope de contactos alcanzado'); codigos.push('TOPE_CONTACTOS'); }

  const elegible = motivos.length === 0;
  return {
    enHorario,
    elegible,
    motivos,
    codigos,
    contactos24h,
    maxContactos24h: config.maxContactos24h,
    doNotDisturb: clientRow.do_not_disturb ?? 0,
    clabe,
  };
}
