/**
 * Prueba de aceptación de la Orden 5d (casos que la 5c dejó abiertos).
 * Corre las migraciones reales sobre SQLite en memoria. No editar: si una
 * prueba no coincide con la orden, repórtalo.
 */
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCsvRows, rowsToCollectionRows } from '../src/lib/csv';
import { recordWormAuditEntry, verifyWormChain } from '../src/services/custodyWorm';
import { ingestRows } from '../src/services/ingesta';
import { reconcilePayment } from '../src/services/pagos';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const T = 't_prueba';
const CLABE_A = '012180001234567899';
const CLABE_TENANT = '646180157000000004';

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
        bind(...valores: unknown[]) {
          binds = valores;
          return stmt;
        },
        async run() {
          const r = db.prepare(sql).run(...binds);
          return { success: true, meta: { changes: Number(r.changes) } };
        },
        async first() {
          return db.prepare(sql).get(...binds) ?? null;
        },
        async all() {
          return { results: db.prepare(sql).all(...binds) };
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const r = [];
      for (const s of stmts) r.push(await s.run());
      return r;
    },
  };
  const ctx = {
    tenantId: T,
    tenant: { id: T, config_mode: 'db', clabe_cobro: null },
    channels: [],
    env: {
      DB,
      KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    },
    config: {
      tz: 'America/Mexico_City',
      scoreAmountCeilingCents: 200000,
      razonSocial: 'Despacho Prueba',
      condusef: 'R-1',
      dominiosPermitidos: [],
      horaInicio: 0,
      horaFin: 24,
      maxContactos24h: 3,
      montoToleranciaCents: 0,
      horarioEnRespuestas: false,
    },
  } as any;
  const filas = (sql: string, ...b: unknown[]) => db.prepare(sql).all(...b) as any[];
  return { ctx, filas };
}

const fila = (extra: Record<string, unknown> = {}) =>
  ({
    nombre: 'Ana',
    telefono: '5551234567',
    email: null,
    montoCents: 100000,
    vencimiento: '2026-11-01',
    ref: 'A1',
    rfc: null,
    clabe: null,
    tasaPct: null,
    ...extra,
  }) as any;
const beto = (extra: Record<string, unknown> = {}) =>
  fila({ nombre: 'Beto', telefono: '5559876543', ref: 'B1', ...extra });
const cargar = (ctx: any, filas: any[], caseDate: string) => ingestRows(ctx, filas, { caseDate });
const saldos = (filas: any) =>
  Object.fromEntries(
    filas(`SELECT c.name AS n, COALESCE(SUM(CASE WHEN d.status IN ('pending','promised') THEN d.amount_cents ELSE 0 END), 0) AS s
           FROM clients c LEFT JOIN debts d ON d.client_id = c.id GROUP BY c.id`).map((r: any) => [
      r.n,
      Number(r.s),
    ])
  );

const spei = (extra: Record<string, unknown>) =>
  ({ amountCents: 40000, source: 'cobre_spei', ...extra }) as any;
const casoDe = (filas: any, fecha = '2026-12-01') =>
  filas('SELECT status, amount_cents FROM cases WHERE case_date = ?', fecha);

describe('Orden 5d · deuda', () => {
  it('dos folios con el mismo monto y la misma fecha son dos deudas', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila(), fila({ ref: 'A2' })], '2026-12-01');
    expect(saldos(filas)).toEqual({ Ana: 200000 });
  });
  it('al cambiar el monto, el contrato lo sigue y el evento guarda antes y despues', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila({ clabe: CLABE_A })], '2026-12-01');
    await cargar(ctx, [fila({ clabe: CLABE_A, montoCents: 105000 })], '2026-12-02');
    expect(filas('SELECT monto_pactado_cents AS m FROM contracts')[0].m).toBe(105000);
    const [evento] = filas("SELECT payload FROM events WHERE type = 'deuda.actualizada'");
    expect(JSON.parse(evento.payload)).toMatchObject({
      antes: { amountCents: 100000 },
      despues: { amountCents: 105000 },
    });
  });
  it('una deuda pagada que reaparece no abre un caso nuevo: va a revision', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila()], '2026-12-01');
    await reconcilePayment(
      ctx,
      spei({ amountCents: 100000, phone: '5551234567', trackingKey: 'D1' })
    );
    const r = await cargar(ctx, [fila()], '2026-12-02');
    expect(casoDe(filas, '2026-12-02')).toHaveLength(0);
    expect(r.filasRevision.map((f) => f.reason)).toEqual(['deuda_ya_pagada']);
  });
  it('una CLABE invalida va a revision con motivo y no crea al cliente', async () => {
    const { ctx, filas } = preparar();
    const r = await cargar(ctx, [fila({ clabe: '012180001234567890' })], '2026-12-01');
    expect(r.filasRevision.map((f) => f.reason)).toEqual(['clabe_invalida']);
    expect(filas('SELECT id FROM clients')).toHaveLength(0);
  });
  it('la CLABE propia del contrato no se cambia por la del tenant', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila({ clabe: CLABE_A })], '2026-12-01');
    ctx.tenant.clabe_cobro = CLABE_TENANT;
    await cargar(ctx, [fila()], '2026-12-02');
    expect(filas('SELECT clabe FROM contracts')[0].clabe).toBe(CLABE_A);
  });
});

describe('Orden 5d · pagos', () => {
  const dosFolios = async () => {
    const p = preparar();
    await cargar(p.ctx, [fila(), fila({ ref: 'A2', montoCents: 30000 })], '2026-12-01');
    return p;
  };
  it('liquidar un folio no marca pagado el caso si queda otro abierto', async () => {
    const { ctx, filas } = await dosFolios();
    await reconcilePayment(ctx, spei({ amountCents: 30000, reference: 'A2', trackingKey: 'D2' }));
    expect(saldos(filas)).toEqual({ Ana: 100000 });
    expect(casoDe(filas)[0].status).not.toBe('paid');
    expect(casoDe(filas)[0].amount_cents).toBe(100000);
  });
  it('un abono a un folio deja en caso y contrato el saldo total del cliente', async () => {
    const { ctx, filas } = await dosFolios();
    await reconcilePayment(ctx, spei({ amountCents: 10000, reference: 'A2', trackingKey: 'D3' }));
    expect(casoDe(filas)[0].amount_cents).toBe(120000);
    expect(filas('SELECT monto_pactado_cents AS m FROM contracts')[0].m).toBe(120000);
  });
  it('un folio o un correo que tienen dos clientes no identifica a nadie', async () => {
    const { ctx, filas } = preparar();
    await cargar(
      ctx,
      [fila({ email: 'x@example.com' }), beto({ ref: 'A1', email: 'x@example.com' })],
      '2026-12-01'
    );
    expect((await reconcilePayment(ctx, spei({ reference: 'A1', trackingKey: 'D4' }))).status).toBe(
      'ambiguous'
    );
    expect(
      (await reconcilePayment(ctx, spei({ email: 'x@example.com', trackingKey: 'D5' }))).status
    ).toBe('ambiguous');
    expect(saldos(filas)).toEqual({ Ana: 100000, Beto: 100000 });
  });
  it('dos pagos distintos que llegan a la vez se abonan los dos', async () => {
    const { ctx, filas } = preparar();
    await cargar(ctx, [fila()], '2026-12-01');
    await Promise.all([
      reconcilePayment(ctx, spei({ amountCents: 10000, phone: '5551234567', trackingKey: 'D6' })),
      reconcilePayment(ctx, spei({ amountCents: 20000, phone: '5551234567', trackingKey: 'D7' })),
    ]);
    expect(saldos(filas)).toEqual({ Ana: 70000 });
  });
});

describe('Orden 5d · CSV, acentos y bitácora', () => {
  it('reconoce un RFC con Ñ y la columna "cuenta" sigue siendo el folio, no la CLABE', () => {
    const [conRfc] = rowsToCollectionRows(
      parseCsvRows('nombre,telefono,monto,folio\nAna,5551234567,1000,ÑAÑ800101AB1')
    );
    expect(conRfc?.rfc).toBe('ÑAÑ800101AB1');
    const [conCuenta] = rowsToCollectionRows(
      parseCsvRows('nombre,telefono,monto,cuenta\nAna,5551234567,1000,C-55')
    );
    expect(conCuenta?.ref).toBe('C-55');
    expect(conCuenta?.clabe).toBeNull();
  });
  it('no hay texto con acentos rotos ni BOM', () => {
    const malos: string[] = [];
    const revisar = (d: string): void =>
      readdirSync(d, { withFileTypes: true }).forEach((e) => {
        const ruta = `${d}/${e.name}`;
        if (e.isDirectory()) return revisar(ruta);
        if (
          /\.(tsx?|json|md|sql)$/.test(e.name) &&
          /\u00C3|\u00E2\u20AC|^\uFEFF/.test(readFileSync(ruta, 'utf8'))
        )
          malos.push(ruta);
      });
    ['src', 'frontend/src', 'migrations', 'arkangel-operacion-diaria'].forEach(revisar);
    expect(malos).toEqual([]);
  });
  it('la cadena WORM acepta una fila histórica de Hermes, pero detecta si la alteran', async () => {
    const { ctx } = preparar();
    for (const [i, actor] of ['system', 'hermes_agent', 'system'].entries()) {
      await recordWormAuditEntry(ctx.env, {
        tenantId: T,
        recordType: 'payment_receipt',
        recordId: `r${i}`,
        action: 'created',
        actor: actor as any,
        recordHash: `h${i}`,
      });
      await new Promise((listo) => setTimeout(listo, 3));
    }
    expect((await verifyWormChain(ctx.env, T)).valid).toBe(true);
    await ctx.env.DB.prepare(
      "UPDATE worm_audit_log SET record_hash = 'alterado' WHERE actor = 'hermes_agent'"
    ).run();
    expect((await verifyWormChain(ctx.env, T)).valid).toBe(false);
  });
});
