/**
 * Prueba de aceptación de la Orden 5c (dinero del deudor).
 * Corre las migraciones reales sobre SQLite en memoria. No editar: si una
 * prueba no coincide con la orden, repórtalo.
 */
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { processCase } from '../src/orquestacion/consumidor';
import { ingestRows } from '../src/services/ingesta';
import { reconcilePayment } from '../src/services/pagos';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const T = 't_prueba';
const CLABE_A = '012180001234567899';
const RELLENO = ['646180157000000004', '646180123456789012'];

function preparar() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').sort()) {
    db.exec(readFileSync(`migrations/${f}`, 'utf8').replace(/^\uFEFF/, ''));
  }
  db.exec('PRAGMA foreign_keys = OFF');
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
const beto = (extra: Record<string, unknown> = {}) => fila({ nombre: 'Beto', telefono: '5559876543', ref: 'B1', ...extra });
const cargar = (ctx: any, filas: any[], caseDate: string) => ingestRows(ctx, filas, { caseDate });
const saldos = (filas: any) =>
  Object.fromEntries(
    filas(`SELECT c.name AS n, COALESCE(SUM(CASE WHEN d.status IN ('pending','promised') THEN d.amount_cents ELSE 0 END), 0) AS s
           FROM clients c LEFT JOIN debts d ON d.client_id = c.id GROUP BY c.id`).map((r: any) => [r.n, Number(r.s)])
  );

describe('Orden 5c · CLABE', () => {
  it('sin CLABE en CSV ni tenant, el contrato queda en null y sin tasa inventada', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila()], '2026-12-01');
    const [c] = filas('SELECT clabe, tasa_pct FROM contracts');
    expect(c.clabe).toBeNull();
    expect(c.tasa_pct).toBeNull();
  });
  it('la CLABE del CSV válida se guarda; con dígito verificador malo se rechaza la fila', async () => {
    const { ctx, filas } = preparar();
    const r = await cargar(ctx, [fila({ clabe: CLABE_A }), beto({ clabe: '012180001234567890' })], '2026-12-01');
    expect(filas('SELECT clabe FROM contracts').map((c) => c.clabe)).toEqual([CLABE_A]);
    expect(r.accepted).toBe(1);
  });
  it('sin CLABE el consumidor no envía: caso a human con evento cobranza.sin_clabe', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila()], '2026-12-01');
    const [caso] = filas('SELECT id, client_id FROM cases');
    await processCase(ctx, { type: 'cobranza.disparar', caseId: caso.id, clientId: caso.client_id, attempt: 0, enqueuedAt: 0, tenantId: T } as any, { traceId: 't', spanId: 's', sampled: false } as any);
    expect(filas('SELECT status FROM cases')[0].status).toBe('human');
    expect(filas("SELECT id FROM events WHERE type = 'cobranza.sin_clabe'")).toHaveLength(1);
    expect(filas("SELECT id FROM messages WHERE direction = 'outbound'")).toHaveLength(0);
  });
  it('no queda ninguna CLABE de relleno en src', () => {
    const leer = (d: string): string => readdirSync(d, { withFileTypes: true }).map((e) => (e.isDirectory() ? leer(`${d}/${e.name}`) : readFileSync(`${d}/${e.name}`, 'utf8'))).join('\n');
    const src = leer('src');
    for (const clabe of RELLENO) expect(src).not.toContain(clabe);
  });
});

describe('Orden 5c · pagos', () => {
  const pago = (extra: Record<string, unknown>) => ({ amountCents: 40000, clabe: CLABE_A, source: 'cobre_spei', ...extra }) as any;
  const dos = async () => {
    const p = preparar();
    await cargar(p.ctx, [fila({ clabe: CLABE_A }), beto({ clabe: CLABE_A })], '2026-12-01');
    // Garantiza el escenario: ambos contratos comparten la misma cuenta.
    await p.ctx.env.DB.prepare('UPDATE contracts SET clabe = ?').bind(CLABE_A).run();
    return p;
  };
  it('con CLABE compartida, cada pago se abona a quien pagó', async () => {
    const { ctx, filas } = await dos();
    await reconcilePayment(ctx, pago({ phone: '5551234567', trackingKey: 'K1' }));
    await reconcilePayment(ctx, pago({ phone: '5559876543', trackingKey: 'K2' }));
    expect(saldos(filas)).toEqual({ Ana: 60000, Beto: 60000 });
  });
  it('con CLABE compartida y sin otro dato, no se aplica a nadie', async () => {
    const { ctx, filas } = await dos();
    const r = await reconcilePayment(ctx, pago({ trackingKey: 'K3' }));
    expect(r.status).toBe('ambiguous');
    expect(saldos(filas)).toEqual({ Ana: 100000, Beto: 100000 });
    expect(filas("SELECT id FROM events WHERE type = 'pago.ambiguo'")).toHaveLength(1);
  });
  it('si el folio dice Ana y el teléfono dice Beto, no se aplica', async () => {
    const { ctx, filas } = await dos();
    const r = await reconcilePayment(ctx, pago({ reference: 'A1', phone: '5559876543', trackingKey: 'K4' }));
    expect(r.status).toBe('ambiguous');
    expect(saldos(filas)).toEqual({ Ana: 100000, Beto: 100000 });
  });
  it('el folio debe coincidir exacto: A no es A1', async () => {
    const { ctx, filas } = await dos();
    await reconcilePayment(ctx, pago({ clabe: null, reference: 'A', trackingKey: 'K5' }));
    expect(saldos(filas)).toEqual({ Ana: 100000, Beto: 100000 });
  });
  it('la misma clave de rastreo no se aplica dos veces', async () => {
    const { ctx, filas } = await dos();
    const p = pago({ phone: '5551234567', trackingKey: 'K6' });
    await reconcilePayment(ctx, p);
    expect((await reconcilePayment(ctx, p)).status).toBe('duplicate');
    expect(saldos(filas)).toEqual({ Ana: 60000, Beto: 100000 });
    expect(filas('SELECT amount_cents FROM payments')).toHaveLength(1);
  });
});

describe('Orden 5c · deuda', () => {
  it('mismo folio con monto nuevo actualiza la deuda, no la duplica', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila()], '2026-12-01');
    await cargar(ctx, [fila({ montoCents: 105000 })], '2026-12-02');
    expect(saldos(filas)).toEqual({ Ana: 105000 });
    expect(filas("SELECT amount_cents FROM cases WHERE case_date = '2026-12-02'")[0].amount_cents).toBe(105000);
    expect(filas("SELECT id FROM events WHERE type = 'deuda.actualizada'")).toHaveLength(1);
  });
  it('dos cargas sin vencimiento dejan una sola deuda', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila({ vencimiento: null })], '2026-12-01');
    await cargar(ctx, [fila({ vencimiento: null })], '2026-12-02');
    expect(saldos(filas)).toEqual({ Ana: 100000 });
  });
  it('dos folios del mismo teléfono son dos deudas', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila(), fila({ ref: 'A2', montoCents: 30000 })], '2026-12-01');
    expect(saldos(filas)).toEqual({ Ana: 130000 });
  });
  it('una deuda pagada no revive al reaparecer en el CSV', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila()], '2026-12-01');
    await reconcilePayment(ctx, { amountCents: 100000, phone: '5551234567', source: 'cobre_spei', trackingKey: 'K7' } as any);
    await cargar(ctx, [fila()], '2026-12-02');
    expect(saldos(filas)).toEqual({ Ana: 0 });
  });
});
