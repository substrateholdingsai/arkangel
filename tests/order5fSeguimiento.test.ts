/**
 * Prueba de aceptación de la Orden 5f (ninguna conversación se queda sin seguimiento).
 * Corre las migraciones reales sobre SQLite en memoria. No editar: si una
 * prueba no coincide con la orden, repórtalo.
 */
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleScheduled } from '../src/cron/manana';
import { handleInbound } from '../src/orquestacion/inbound';
import { agent } from '../src/routes/agent';
import { api } from '../src/routes/api';
import { mcp } from '../src/routes/mcp';
import { createApiKey } from '../src/services/apiKeys';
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

const AYER = '2026-12-01';
const ESCRITURA = ['cases:read', 'cases:write', 'legal:read', 'messages:read', 'metrics:read', 'agent:read', 'agent:decide', 'agent:audit'];
const app = new Hono<any>();
app.route('/api/v1/agent', agent);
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

/** IA simulada: entiende una promesa con la fecha y el monto que se le den. */
const iaPromete = (fecha: string | null, monto = 30000) => ({
  run: async () => ({ response: JSON.stringify({ intent: 'promete', confidence: 0.95, montoPrometidoCents: monto, fechaPrometida: fecha, molesto: false, requiereHumano: false }) }),
});
const escribe = (ctx: any, body: string, fecha: string | null) =>
  handleInbound({ ...ctx.env, AI: iaPromete(fecha) } as any, { tenantId: T, channel: 'sms', from: '5551234567', body, providerId: `m_${body}` } as any);
const estadoCaso = (filas: any) => filas('SELECT status FROM cases ORDER BY case_date DESC LIMIT 1')[0].status;
const estadoDeuda = (filas: any) => filas('SELECT status FROM debts')[0].status;

describe('Orden 5f · una cuenta pagada se queda pagada', () => {
  it('"Marcar pagado" cumple la promesa, registra el pago y el cron no reabre el caso', async () => {
    alas('2026-12-01T18:00:00.000Z');
    const { ctx, filas, caso, promesa } = await conAna();
    await promesa('p1');
    expect((await llamar(ctx, `/api/v1/cases/${caso.id}/resolve`, { action: 'paid' })).status).toBe(200);
    expect(estadoPromesas(filas)).toEqual({ p1: 'kept' });
    expect(filas('SELECT amount_cents, source FROM payments')).toEqual([{ amount_cents: 100000, source: 'manual_operator' }].map((x) => expect.objectContaining(x)));
    expect((await dailyMetrics(ctx, AYER)).monto_cobrado_cents).toBe(100000);
    alas('2026-12-05T12:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    expect(estadoCaso(filas)).toBe('paid');
    expect(filas("SELECT id FROM events WHERE type = 'promesa.rota'")).toHaveLength(0);
  });
  it('si el deudor liquida, su promesa se cumple aunque haya prometido más que el saldo', async () => {
    const { ctx, filas, promesa } = await conAna();
    await promesa('p1', { monto: 200000 });
    await reconcilePayment(ctx, spei({ amountCents: 100000, trackingKey: 'F1', paidAt: '2026-12-02T18:00:00.000Z' }));
    expect(estadoPromesas(filas)).toEqual({ p1: 'kept' });
    alas('2026-12-05T12:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    expect(estadoCaso(filas)).toBe('paid');
  });
  it('un pago con hora local cuenta para la promesa hecha ese mismo día', async () => {
    const { ctx, filas, promesa } = await conAna();
    await promesa('p1');
    await reconcilePayment(ctx, spei({ amountCents: 30000, trackingKey: 'F2', paidAt: '2026-12-01T12:00:00-06:00' }));
    expect(estadoPromesas(filas)).toEqual({ p1: 'kept' });
  });
});

describe('Orden 5f · ninguna promesa deja el caso callado', () => {
  it('un mensaje que promete una fecha pasada va a humano y no congela la deuda', async () => {
    alas('2026-12-03T18:00:00.000Z');
    const { ctx, filas } = await conAna();
    await escribe(ctx, 'pago el lunes', '2026-11-20');
    expect(filas('SELECT id FROM promises')).toHaveLength(0);
    expect(estadoCaso(filas)).toBe('human');
    expect(estadoDeuda(filas)).toBe('pending');
  });
  it('un mensaje con una promesa válida sí queda como promesa', async () => {
    alas('2026-12-03T18:00:00.000Z');
    const { ctx, filas } = await conAna();
    await escribe(ctx, 'pago el lunes', '2026-12-07');
    expect(filas('SELECT status FROM promises')).toHaveLength(1);
    expect(estadoCaso(filas)).toBe('promised');
    expect(estadoDeuda(filas)).toBe('promised');
  });
  it('/agent/classify tampoco marca "promised" cuando la promesa no es válida', async () => {
    alas('2026-12-03T18:00:00.000Z');
    const { ctx, filas, caso } = await conAna();
    ctx.env.AI = iaPromete('2026-11-20');
    const r = await llamar(ctx, '/api/v1/agent/classify', { case_id: caso.id, inbound: 'pago el lunes', channel: 'sms' });
    expect(r.status).toBe(200);
    expect(r.json.case_status).toBe('human');
    expect(estadoCaso(filas)).toBe('human');
    expect(estadoDeuda(filas)).toBe('pending');
  });
  it('una promesa sin fecha vencida suelta la deuda y deja evento con motivo', async () => {
    const { ctx, filas, promesa, sql } = await conAna();
    await promesa('p1', { fecha: null });
    await sql("UPDATE debts SET status = 'promised'");
    alas('2026-12-05T18:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    expect(estadoPromesas(filas)).toEqual({ p1: 'cancelled' });
    expect(estadoDeuda(filas)).toBe('pending');
    const [ev] = filas("SELECT payload FROM events WHERE type = 'promesa.cancelada'");
    expect(JSON.parse(ev.payload).motivo).toBe('sin_fecha');
  });
  it('una promesa nueva reemplaza a la anterior: la vieja no se rompe después', async () => {
    alas('2026-12-01T18:00:00.000Z');
    const { ctx, filas, caso, promesa } = await conAna();
    await promesa('vieja');
    await llamar(ctx, `/api/v1/cases/${caso.id}/resolve`, { action: 'promise', promised_date: '2026-12-10', promised_amount_cents: 30000 });
    expect(estadoPromesas(filas).vieja).toBe('cancelled');
    alas('2026-12-05T18:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    expect(filas("SELECT id FROM promises WHERE status = 'open'")).toHaveLength(1);
    expect(filas("SELECT id FROM events WHERE type = 'promesa.rota'")).toHaveLength(0);
    expect(estadoCaso(filas)).toBe('promised');
  });
});

describe('Orden 5f · el CSV del día siguiente no borra el estado', () => {
  it('un pago reportado ayer sigue en pausa en el caso de hoy', async () => {
    alas('2026-12-02T18:00:00.000Z');
    const { ctx, filas, sql } = await conAna();
    await sql("UPDATE cases SET status = 'payment_reported', pago_reportado_at = '2026-12-01T20:00:00.000Z'");
    await cargar(ctx, [fila({ clabe: CLABE_A })], '2026-12-02');
    const [hoy] = filas("SELECT id, status, pago_reportado_at FROM cases WHERE case_date = '2026-12-02'");
    expect(hoy.status).toBe('payment_reported');
    expect(hoy.pago_reportado_at).toBe('2026-12-01T20:00:00.000Z');
    expect((await tool(ctx, 'get_contact_eligibility', { caseId: hoy.id })).elegible).toBe(false);
  });
  it('un caso que esperaba a una persona sigue esperándola hoy', async () => {
    const { ctx, filas, sql } = await conAna();
    await sql("UPDATE cases SET status = 'human'");
    await cargar(ctx, [fila({ clabe: CLABE_A })], '2026-12-02');
    expect(estadoCaso(filas)).toBe('human');
  });
  it('un caso normal de ayer sí queda listo hoy', async () => {
    const { ctx, filas, sql } = await conAna();
    await sql("UPDATE cases SET status = 'sent'");
    await cargar(ctx, [fila({ clabe: CLABE_A })], '2026-12-02');
    expect(estadoCaso(filas)).toBe('ready');
  });
  it('a las 72 horas, un pago reportado sin conciliar pasa solo a una persona', async () => {
    const { ctx, filas, sql } = await conAna();
    await sql("UPDATE cases SET status = 'payment_reported', pago_reportado_at = '2026-12-01T20:00:00.000Z'");
    alas('2026-12-03T12:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    expect(estadoCaso(filas)).toBe('payment_reported');
    alas('2026-12-05T12:00:00.000Z');
    await handleScheduled(ctx.env, new Date());
    await handleScheduled(ctx.env, new Date());
    expect(estadoCaso(filas)).toBe('human');
    expect(filas("SELECT id FROM events WHERE type = 'pago.pausa_terminada'")).toHaveLength(1);
  });
});

describe('Orden 5f · una sola decisión de contacto', () => {
  it('el consumidor usa la misma función que ve Claude', () => {
    expect(readFileSync('src/orquestacion/consumidor.ts', 'utf8')).toMatch(/contactEligibility\(/);
  });
  it('preview_message con un caso que no existe da error, no un "sí" vacío', async () => {
    const { ctx } = await conAna();
    const r = await llamar(ctx, '/api/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'preview_message', arguments: { caseId: 'no_existe', mensaje: 'Hola', canal: 'sms' } } });
    expect(r.json.error?.message).toMatch(/caso no encontrado/i);
  });
});
