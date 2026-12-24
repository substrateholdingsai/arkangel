/**
 * Prueba de aceptación de la Orden 5e (No Molestar, promesas y datos para Claude).
 * Corre las migraciones reales sobre SQLite en memoria. No editar: si una
 * prueba no coincide con la orden, repórtalo.
 */
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processTelnyxVoiceEvent } from '../src/channels/telnyxVoice';
import { handleScheduled } from '../src/cron/manana';
import { api } from '../src/routes/api';
import { mcp } from '../src/routes/mcp';
import { createApiKey } from '../src/services/apiKeys';
import { getDebtorLegalDocument } from '../src/services/debtorPortal';
import { ingestRows } from '../src/services/ingesta';
import { dailyMetrics } from '../src/services/metricas';
import { reconcilePayment } from '../src/services/pagos';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const T = 't_prueba';
const T2 = 't_segundo';
const CLABE_A = '012180001234567899';

function preparar() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').sort()) {
    db.exec(readFileSync(`migrations/${f}`, 'utf8').replace(/^\uFEFF/, ''));
  }
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('DELETE FROM tenants');
  for (const [id, defecto] of [[T, 1], [T2, 0]]) {
    db.prepare(`INSERT INTO tenants (id, slug, nombre, status, config_mode, razon_social, condusef_registro, is_default)
                VALUES (?, ?, 'Despacho Prueba', 'active', 'db', 'Despacho Prueba', 'R-1', ?)`).run(id, id, defecto);
  }
  const DB = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...valores: unknown[]) { binds = valores; return stmt; },
        async run() { const r = db.prepare(sql).run(...binds); return { success: true, meta: { changes: Number(r.changes) } }; },
        async first() { return db.prepare(sql).get(...binds) ?? null; },
        async all() { return { results: db.prepare(sql).all(...binds) }; },
      };
      return stmt;
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) { const r = []; for (const s of stmts) r.push(await s.run()); return r; },
  };
  const ctx = {
    tenantId: T,
    tenant: { id: T, config_mode: 'db', clabe_cobro: null },
    channels: [],
    env: { DB, KV: { get: async () => null, put: async () => undefined, delete: async () => undefined } },
    config: {
      tz: 'America/Mexico_City', scoreAmountCeilingCents: 200000, razonSocial: 'Despacho Prueba', condusef: 'R-1',
      dominiosPermitidos: [], horaInicio: 0, horaFin: 24, maxContactos24h: 3, montoToleranciaCents: 0, horarioEnRespuestas: false,
    },
  } as any;
  const filas = (sql: string, ...b: unknown[]) => db.prepare(sql).all(...b) as any[];
  return { ctx, filas };
}

const fila = (extra: Record<string, unknown> = {}) =>
  ({ nombre: 'Ana', telefono: '5551234567', email: null, montoCents: 100000, vencimiento: '2026-11-01', ref: 'A1', rfc: null, clabe: null, tasaPct: null, ...extra }) as any;
const cargar = (ctx: any, filas: any[], caseDate: string) => ingestRows(ctx, filas, { caseDate });
const saldos = (filas: any) =>
  Object.fromEntries(
    filas(`SELECT c.name AS n, COALESCE(SUM(CASE WHEN d.status IN ('pending','promised') THEN d.amount_cents ELSE 0 END), 0) AS s
           FROM clients c LEFT JOIN debts d ON d.client_id = c.id GROUP BY c.id`).map((r: any) => [r.n, Number(r.s)])
  );


const AYER = '2026-12-01';
const ESCRITURA = ['cases:read', 'cases:write', 'legal:read', 'messages:read', 'metrics:read'];
const app = new Hono<any>();
app.route('/api/v1', api);
app.route('/api/v1/mcp', mcp);

async function llamar(ctx: any, ruta: string, body: unknown, scopes = ESCRITURA) {
  const { key } = await createApiKey(ctx.env, { tenantId: T, nombre: 'prueba', scopes: scopes as any, creada_por: 'prueba' });
  const res = await app.request(ruta, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body) }, ctx.env);
  return { status: res.status, json: (await res.json()) as any };
}
async function tool(ctx: any, name: string, args: Record<string, unknown>, scopes = ESCRITURA) {
  const r = await llamar(ctx, '/api/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, scopes);
  expect(r.status).toBe(200);
  return JSON.parse(r.json.result.content[0].text);
}
const spei = (extra: Record<string, unknown>) => ({ amountCents: 40000, source: 'cobre_spei', phone: '5551234567', ...extra }) as any;

/** Ana debe $1,000, con CLABE válida y un caso de AYER. */
async function conAna(extra: Record<string, unknown> = { clabe: CLABE_A }) {
  const p = preparar();
  await cargar(p.ctx, [fila(extra)], AYER);
  const [caso] = p.filas('SELECT id, client_id FROM cases');
  const sql = (q: string, ...b: unknown[]) => p.ctx.env.DB.prepare(q).bind(...b).run();
  const promesa = (id: string, x: { monto?: number; fecha?: string | null; creada?: string; tenant?: string; caso?: any } = {}) =>
    sql(`INSERT INTO promises (id, tenant_id, case_id, client_id, amount_cents, promised_date, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`, id, x.tenant ?? T, (x.caso ?? caso).id, (x.caso ?? caso).client_id, x.monto ?? 30000, x.fecha === undefined ? '2026-12-02' : x.fecha, x.creada ?? '2026-12-01T16:00:00.000Z');
  return { ...p, caso, sql, promesa };
}
const estadoPromesas = (filas: any) => Object.fromEntries(filas('SELECT id, status FROM promises').map((r: any) => [r.id, r.status]));
const alas = (iso: string) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); };
afterEach(() => { vi.useRealTimers(); });

describe('Orden 5e · dinero que sigue abierto', () => {
  it('dos pagos a la vez que suman más que la deuda la liquidan, sin saldo negativo', async () => {
    const { ctx, filas } = await conAna();
    await Promise.all(['E1', 'E2'].map((k) => reconcilePayment(ctx, spei({ amountCents: 60000, trackingKey: k }))));
    const [deuda] = filas('SELECT amount_cents, status FROM debts');
    expect(deuda.amount_cents).toBeGreaterThanOrEqual(0);
    expect(deuda.status).toBe('paid');
    expect(filas('SELECT status FROM cases')[0].status).toBe('paid');
  });
  it('dos abonos a la vez dejan el saldo correcto en caso y contrato', async () => {
    const { ctx, filas } = await conAna();
    await Promise.all([reconcilePayment(ctx, spei({ amountCents: 10000, trackingKey: 'E3' })), reconcilePayment(ctx, spei({ amountCents: 20000, trackingKey: 'E4' }))]);
    expect(filas('SELECT amount_cents AS m FROM cases')[0].m).toBe(70000);
    expect(filas('SELECT monto_pactado_cents AS m FROM contracts')[0].m).toBe(70000);
  });
  it('un pago con el folio de una deuda ya pagada no se aplica a otra deuda', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila(), fila({ ref: 'A2', montoCents: 30000 })], AYER);
    await reconcilePayment(ctx, spei({ amountCents: 30000, reference: 'A2', trackingKey: 'E5' }));
    const r = await reconcilePayment(ctx, spei({ amountCents: 30000, reference: 'A2', trackingKey: 'E6' }));
    expect(r.status).toBe('ambiguous');
    expect(saldos(filas)).toEqual({ Ana: 100000 });
  });
  it('sin CLABE no hay carta convenio, pero el finiquito de una cuenta pagada sí se entrega', async () => {
    const { ctx, caso, sql } = await conAna({});
    const documento = () => getDebtorLegalDocument(ctx.env, caso.id, { tenantId: T, verified: true });
    expect(await documento()).toBeNull();
    await sql("UPDATE cases SET status = 'paid'");
    expect((await documento())?.tipoDocumento).toBe('carta_finiquito');
  });
});

describe('Orden 5e · No Molestar', () => {
  const resolver = (ctx: any, id: string, body: unknown, scopes?: string[]) => llamar(ctx, `/api/v1/cases/${id}/resolve`, body, scopes);
  const activo = (filas: any) => filas('SELECT do_not_disturb AS d FROM clients')[0].d;
  it('devolver a IA con No Molestar activo responde 409 y no lo quita', async () => {
    const { ctx, filas, caso, sql } = await conAna();
    await sql('UPDATE clients SET do_not_disturb = 1');
    const r = await resolver(ctx, caso.id, { action: 'return_ai' });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('no_molestar_activo');
    expect(activo(filas)).toBe(1);
  });
  it('quitarlo exige legal:config y motivo, y deja evento', async () => {
    const { ctx, filas, caso, sql } = await conAna();
    await sql('UPDATE clients SET do_not_disturb = 1');
    const quitar = { action: 'quitar_no_molestar', motivo: 'El deudor pidió por escrito que lo contacten' };
    expect((await resolver(ctx, caso.id, quitar)).status).toBe(403);
    const conPermiso = [...ESCRITURA, 'legal:config'];
    expect((await resolver(ctx, caso.id, { action: 'quitar_no_molestar' }, conPermiso)).status).toBe(400);
    expect(activo(filas)).toBe(1);
    expect((await resolver(ctx, caso.id, quitar, conPermiso)).status).toBe(200);
    expect(activo(filas)).toBe(0);
    const [evento] = filas("SELECT payload FROM events WHERE type = 'cumplimiento.no_molestar_retirado'");
    expect(JSON.parse(evento.payload)).toMatchObject({ motivo: quitar.motivo, actor: expect.any(String) });
  });
});

describe('Orden 5e · promesas', () => {
  it('se cumple al recibir lo prometido aunque quede saldo', async () => {
    const { ctx, filas, promesa } = await conAna();
    await promesa('p1');
    await reconcilePayment(ctx, spei({ amountCents: 10000, trackingKey: 'E7', paidAt: '2026-12-01T18:00:00.000Z' }));
    expect(estadoPromesas(filas)).toEqual({ p1: 'open' });
    await reconcilePayment(ctx, spei({ amountCents: 20000, trackingKey: 'E8', paidAt: '2026-12-02T18:00:00.000Z' }));
    expect(estadoPromesas(filas)).toEqual({ p1: 'kept' });
  });
  it('vencida pasa a broken una sola vez, el caso a human, y no se envía nada', async () => {
    const { ctx, filas, promesa, sql } = await conAna();
    await promesa('p1');
    await sql("UPDATE debts SET status = 'promised'");
    await sql("UPDATE cases SET status = 'promised'");
    for (const dia of ['2026-12-03', '2026-12-05', '2026-12-06']) {
      alas(`${dia}T12:00:00.000Z`);
      await handleScheduled(ctx.env, new Date());
      // Vence el 2 y hay un día de gracia: el 3 todavía sigue abierta.
      expect(estadoPromesas(filas)).toEqual({ p1: dia === '2026-12-03' ? 'open' : 'broken' });
    }
    expect(filas("SELECT id FROM events WHERE type = 'promesa.rota'")).toHaveLength(1);
    expect(filas('SELECT status FROM cases')[0].status).toBe('human');
    expect(filas('SELECT status FROM debts')[0].status).toBe('pending');
    expect(filas("SELECT id FROM messages WHERE direction = 'outbound'")).toHaveLength(0);
  });
  it('sin fecha se cancela a los 3 días', async () => {
    const { ctx, filas, promesa } = await conAna();
    await promesa('p1', { fecha: null });
    alas('2026-12-05T12:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    expect(estadoPromesas(filas)).toEqual({ p1: 'cancelled' });
    expect(filas('SELECT status FROM cases')[0].status).toBe('human');
  });
  it('el cron revisa todos los tenants aunque uno falle', async () => {
    const { ctx, filas, promesa } = await conAna();
    await promesa('p1');
    await cargar({ ...ctx, tenantId: T2, tenant: { ...ctx.tenant, id: T2 } }, [fila({ clabe: CLABE_A })], AYER);
    const [otro] = filas('SELECT id, client_id FROM cases WHERE tenant_id = ?', T2);
    await promesa('p2', { tenant: T2, caso: otro });
    const { prepare } = ctx.env.DB;
    ctx.env.DB.prepare = (sql: string) => {
      const stmt = prepare(sql);
      const { bind } = stmt;
      stmt.bind = (...v: unknown[]) => { if (/promises/.test(sql) && v.includes(T)) throw new Error('falla simulada'); return bind(...v); };
      return stmt;
    };
    alas('2026-12-05T12:00:00.000Z');
    await handleScheduled(ctx.env, new Date()).catch(() => undefined);
    expect(estadoPromesas(filas)).toEqual({ p1: 'open', p2: 'broken' });
  });
  it('un resumen de voz nunca crea una promesa: caso a human', async () => {
    const { ctx, filas, caso } = await conAna();
    await processTelnyxVoiceEvent(ctx.env, { eventType: 'call.conversation.ended', callControlId: 'v1', conversationId: 'c1', customHeaders: { 'X-Case-ID': caso.id, 'X-Tenant-ID': T }, summary: 'El deudor no promete pagar.', raw: {} } as any);
    expect(filas('SELECT id FROM promises')).toHaveLength(0);
    expect(filas("SELECT id FROM events WHERE type = 'voz.posible_promesa'")).toHaveLength(1);
    expect(filas('SELECT status FROM cases')[0].status).toBe('human');
  });
  it('lo cobrado en el día suma los pagos en la zona del tenant', async () => {
    const { ctx } = await conAna();
    // 03:00 UTC del día 2 son las 21:00 del día 1 en la Ciudad de México.
    await reconcilePayment(ctx, spei({ amountCents: 25000, trackingKey: 'E9', paidAt: '2026-12-02T03:00:00.000Z' }));
    expect((await dailyMetrics(ctx, '2026-12-01')).monto_cobrado_cents).toBe(25000);
    expect((await dailyMetrics(ctx, '2026-12-02')).monto_cobrado_cents).toBe(0);
  });
});

describe('Orden 5e · lo que Claude recibe por el MCP', () => {
  const EN_HORARIO = '2026-12-02T23:00:00.000Z'; // 17:00 CDMX
  it('elegibilidad: usa la hora del tenant', async () => {
    const { ctx, caso } = await conAna();
    alas(EN_HORARIO);
    expect(await tool(ctx, 'get_contact_eligibility', { caseId: caso.id })).toMatchObject({ enHorario: true, elegible: true });
    alas('2026-12-02T08:30:00.000Z'); // 02:30 CDMX
    expect(await tool(ctx, 'get_contact_eligibility', { caseId: caso.id })).toMatchObject({ enHorario: false, elegible: false });
  });
  it.each([
    ['No Molestar', 'UPDATE clients SET do_not_disturb = 1'],
    ['sin CLABE', 'UPDATE contracts SET clabe = NULL'],
    ['promesa abierta', "INSERT INTO promises (id, tenant_id, case_id, client_id, amount_cents, promised_date, status) SELECT 'p', tenant_id, id, client_id, 30000, '2026-12-09', 'open' FROM cases"],
    ['pago reportado', "UPDATE cases SET status = 'payment_reported', pago_reportado_at = '2026-12-02T20:00:00.000Z'"],
    ['caso en manos de un humano', "UPDATE cases SET status = 'human'"],
  ])('elegibilidad: %s no es contactable, y dice por qué', async (_nombre, cambio) => {
    const { ctx, caso, sql } = await conAna();
    await sql(cambio);
    alas(EN_HORARIO);
    const r = await tool(ctx, 'get_contact_eligibility', { caseId: caso.id });
    expect(r.elegible).toBe(false);
    expect(r.motivos.length).toBeGreaterThan(0);
  });
  it('el caso trae el texto de mensajes de días anteriores solo con messages:read', async () => {
    const { ctx, caso, sql } = await conAna();
    await sql(`INSERT INTO messages (id, tenant_id, case_id, client_id, channel, direction, body, status, created_at)
               VALUES ('m1', ?, 'caso_de_otro_dia', ?, 'whatsapp', 'inbound', 'Cobro hasta el viernes', 'received', '2026-11-20T18:00:00.000Z')`, T, caso.client_id);
    const abierto = await tool(ctx, 'get_case_workspace', { caseId: caso.id });
    expect(abierto.mensajes).toMatchObject([{ id: 'm1', texto: 'Cobro hasta el viernes' }]);
    const cerrado = await tool(ctx, 'get_case_workspace', { caseId: caso.id }, ['cases:read']);
    expect(cerrado.mensajes[0].texto).toBeNull();
    expect(JSON.stringify(cerrado)).toContain('messages:read');
    expect(JSON.stringify(cerrado)).not.toContain('Cobro hasta el viernes');
  });
  it('el borrador se evalúa con el contrato real del caso', async () => {
    const { ctx, caso } = await conAna();
    alas(EN_HORARIO);
    const borrador = (clabe: string) => ({ canal: 'sms', mensaje: `Despacho Prueba (R-1): Ana, su saldo es de $1,000.00. CLABE: ${clabe}.` });
    const ajena = '646180157000000004';
    expect((await tool(ctx, 'preview_message', { ...borrador(CLABE_A), caseId: caso.id })).permitido).toBe(true);
    expect((await tool(ctx, 'preview_message', { ...borrador(ajena), caseId: caso.id })).permitido).toBe(false);
    expect(JSON.stringify(await tool(ctx, 'preview_message', borrador(CLABE_A)))).toContain('evaluado solo por contenido');
  });
  it('el día por defecto y sus límites son los del tenant', async () => {
    const { ctx, sql } = await conAna();
    await sql("DELETE FROM events");
    await sql("INSERT INTO events (id, tenant_id, type, created_at) VALUES ('noche', ?, 'prueba.noche', '2026-12-02T03:00:00.000Z')", T);
    alas('2026-12-02T04:00:00.000Z'); // 22:00 del día 1 en CDMX
    const r = await tool(ctx, 'audit_day', {});
    expect(r.fecha).toBe('2026-12-01');
    expect(r.eventos.map((e: any) => e.id)).toContain('noche');
  });
});
