/**
 * Orden 4d — Scopes en las rutas NOM-151 y test de arquitectura.
 *
 * 1. Arquitectura: todo handler de los routers que monta src/index.ts (lista
 *    MONTAJES) llama a exigePrincipalConScope, a la guardia propia de su
 *    router (mcp.ts) o está en RUTAS_SIN_SCOPE con su motivo. Se lee el
 *    código del handler realmente montado (router.routes[i].handler), así
 *    que también cubre handlers con nombre (agent.ts) y rutas generadas en
 *    bucle (publico.ts). Además, el scope que exige el código es el que
 *    publica el OpenAPI (x-required-scope).
 * 2. NOM-151: llave con solo cases:read → 403 en POST /psc/settings y
 *    POST /cases/:id/issue; llave con legal:config → 200; sin credencial → 401.
 */

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types/env';

vi.mock('../src/services/atebPscClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/atebPscClient')>();
  return {
    ...real,
    getTenantPscSettings: vi.fn(async (_env: Env, tenantId: string) => ({
      tenantId,
      atebEnabled: true,
      atebEnvironment: 'sandbox',
      atebClientId: 'CLI',
      atebApiKey: 'secreto_1234',
      atebTsaEnabled: false,
    })),
    upsertTenantPscSettings: vi.fn(async (_env: Env, input: any) => ({ ...input })),
  };
});

vi.mock('../src/services/nom151', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/nom151')>();
  return {
    ...real,
    issueNom151Certificate: vi.fn(async (ctx: any, input: any) => ({
      id: 'nom_1',
      tenantId: ctx.tenantId,
      caseId: input.caseId,
    })),
    listNom151CertificatesByCase: vi.fn(async () => []),
  };
});

import { MONTAJES } from '../src/routes/montajes';
import { construirOpenApi } from '../src/routes/openapi';
import { nom151 } from '../src/routes/nom151';
import { upsertTenantPscSettings } from '../src/services/atebPscClient';
import { issueNom151Certificate } from '../src/services/nom151';
import { createApiKey } from '../src/services/apiKeys';

/* ───────────────────────── 1. Arquitectura ───────────────────────── */

/**
 * Rutas montadas que no pasan por exigePrincipalConScope, con su motivo.
 * Formato "MÉTODO /ruta/{param}". Toda entrada debe existir en los routers.
 */
const RUTAS_SIN_SCOPE: Record<string, string> = {
  // Autenticación de usuarios: crean o consumen la sesión, no la exigen con scope.
  'POST /api/auth/register': 'alta de usuario (cerrada por REGISTRO_ABIERTO)',
  'POST /api/auth/login': 'inicio de sesión',
  'POST /api/auth/logout': 'cierra la sesión de la cookie',
  'GET /api/auth/session': 'consulta la sesión de la cookie',
  'POST /api/auth/request-password-reset': 'recuperación de contraseña',
  'POST /api/auth/reset-password': 'recuperación de contraseña (token de un uso)',
  'POST /api/auth/change-password': 'exige la sesión del propio usuario',
  'GET /api/v1/health': 'sonda de salud',
  // Deudor: se autentica con token HMAC de enlace o de sesión del portal, no con scope de operador.
  'POST /api/v1/a2a/auth': 'deudor: verifica identidad y emite token de sesión',
  'GET /api/v1/a2a/terms/{caseId}': 'deudor: token de sesión HMAC',
  'POST /api/v1/a2a/negotiate': 'deudor: token de sesión HMAC',
  'GET /api/v1/a2a/agreement/{id}': 'deudor: token de sesión HMAC',
  'POST /api/v1/a2a/mcp': 'deudor: token de sesión HMAC por herramienta',
  'GET /api/v1/portal/{id}': 'deudor: token de enlace firmado',
  'POST /api/v1/portal/{id}/verify': 'deudor: token de enlace firmado + RFC/PIN',
  'POST /api/v1/portal/{id}/confirm': 'deudor: sesión de portal verificada',
  'GET /api/v1/portal/{id}/documento': 'deudor: sesión de portal verificada',
  'GET /api/v1/portal/{id}/document': 'deudor: sesión de portal verificada',
  // Verificador público NOM-151 (apagado salvo NOM151_PUBLIC_VERIFY=true).
  'GET /api/v1/nom151/{folio}': 'verificador público de constancias',
  'GET /api/v1/nom151/{folio}/document': 'verificador público de constancias',
  // Webhooks entrantes: autenticados por la firma del proveedor.
  'GET /webhooks/whatsapp': 'verificación de suscripción de Meta',
  'POST /webhooks/whatsapp': 'firma del proveedor',
  'POST /webhooks/telnyx': 'firma del proveedor',
  'POST /webhooks/resend': 'firma del proveedor',
  'POST /webhooks/cobre': 'firma del proveedor',
  'POST /webhooks/conekta': 'firma del proveedor',
  // OAuth 2.1: metadatos públicos y el propio flujo de emisión de tokens.
  'GET /.well-known/oauth-protected-resource': 'metadatos OAuth públicos',
  'GET /.well-known/oauth-protected-resource/api/v1/mcp': 'metadatos OAuth públicos',
  'GET /.well-known/oauth-authorization-server': 'metadatos OAuth públicos',
  'POST /oauth/register': 'registro dinámico de clientes',
  'GET /oauth/authorize': 'consentimiento: exige sesión de usuario',
  'POST /oauth/authorize': 'consentimiento: sesión + CSRF HMAC',
  'POST /oauth/token': 'credenciales del cliente OAuth',
  'POST /oauth/revoke': 'credenciales del cliente OAuth',
  // Documentos públicos.
  'GET /api/v1/openapi.json': 'documentación pública',
  'GET /llms.txt': 'documentación pública',
  'GET /privacidad': 'aviso legal público',
  'GET /terminos': 'aviso legal público',
  'GET /seguridad': 'aviso legal público',
  // Spike de voz: 404 salvo SPIKE_VOZ_ENABLED; el middleware del router exige principal.
  'POST /spike/call': 'spike experimental, middleware propio',
  'GET /spike/call/{id}/estado': 'spike experimental, middleware propio',
  'GET /spike/call/{id}/audio': 'spike experimental, middleware propio',
  'POST /spike/call/{id}/metricas': 'spike experimental, middleware propio',
};

/**
 * Routers con guardia propia en lugar de exigePrincipalConScope: el MCP
 * resuelve el principal (con WWW-Authenticate) y cada herramienta exige su scope.
 * apiKeys.ts y webhooksOut.ts ya usan exigePrincipalConScope.
 */
const GUARDIAS_PROPIAS: Record<string, RegExp> = {
  'POST /api/v1/mcp': /resolverPrincipalMCP\s*\(/,
};

const LLAMADA_GUARDIA = /exigePrincipalConScope\)?\s*\(\s*c\s*,\s*['"]([a-z]+:[a-z_]+)['"]/;

interface HandlerMontado {
  clave: string;
  codigo: string;
}

function handlersMontados(): HandlerMontado[] {
  const lista: HandlerMontado[] = [];
  for (const { prefijo, router } of MONTAJES) {
    for (const r of router.routes) {
      // Middlewares (use) aparecen como ALL con comodín: no son endpoints.
      if (r.method === 'ALL' && r.path.endsWith('*')) continue;
      const base = prefijo === '/' ? '' : prefijo;
      const sub = r.path === '/' ? '' : r.path;
      const ruta = (base + sub || '/').replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      lista.push({ clave: `${r.method.toUpperCase()} ${ruta}`, codigo: String(r.handler) });
    }
  }
  return lista;
}

describe('Orden 4d — arquitectura: toda ruta no pública exige scope', () => {
  const handlers = handlersMontados();
  const claves = new Set(handlers.map((h) => h.clave));

  it('hay rutas montadas (sanidad)', () => {
    expect(handlers.length).toBeGreaterThan(90);
    expect(claves.has('POST /api/v1/nom151/psc/settings')).toBe(true);
  });

  it('cada handler no público llama a exigePrincipalConScope (o a la guardia propia de su router)', () => {
    const sinGuardia: string[] = [];
    for (const { clave, codigo } of handlers) {
      if (clave in RUTAS_SIN_SCOPE) continue;
      const propia = GUARDIAS_PROPIAS[clave];
      if (propia ? propia.test(codigo) : LLAMADA_GUARDIA.test(codigo)) continue;
      sinGuardia.push(clave);
    }
    expect(sinGuardia).toEqual([]);
  });

  it('las rutas sin scope existen y ninguna llama a exigePrincipalConScope (lista al día)', () => {
    for (const clave of Object.keys(RUTAS_SIN_SCOPE)) {
      expect(claves.has(clave), `${clave} no está montada`).toBe(true);
    }
    for (const clave of Object.keys(GUARDIAS_PROPIAS)) {
      expect(claves.has(clave), `${clave} no está montada`).toBe(true);
    }
    const sobran = handlers
      .filter((h) => h.clave in RUTAS_SIN_SCOPE && LLAMADA_GUARDIA.test(h.codigo))
      .map((h) => h.clave);
    expect(sobran).toEqual([]);
  });

  it('el scope que exige el código es el x-required-scope del OpenAPI', () => {
    const doc: any = construirOpenApi();
    const distintos: string[] = [];
    for (const { clave, codigo } of handlers) {
      const m = LLAMADA_GUARDIA.exec(codigo);
      if (!m) continue;
      const [metodo, ruta] = clave.split(' ') as [string, string];
      const op = doc.paths?.[ruta]?.[metodo.toLowerCase()];
      if (!op) continue; // rutas excluidas de la documentación (lo vigila order4.test.ts)
      if (op['x-required-scope'] !== m[1]) {
        distintos.push(`${clave}: código ${m[1]}, OpenAPI ${op['x-required-scope'] ?? '(nada)'}`);
      }
    }
    expect(distintos).toEqual([]);
  });

  it('todo router exportado en src/routes/ está montado', async () => {
    const dir = fileURLToPath(new URL('../src/routes/', import.meta.url));
    const montados = new Set<unknown>(MONTAJES.map((m) => m.router));
    const sinMontar: string[] = [];
    for (const archivo of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const base = archivo.slice(0, -'.ts'.length);
      const modulo: Record<string, unknown> = await import(`../src/routes/${base}.ts`);
      for (const [nombre, valor] of Object.entries(modulo)) {
        if (valor instanceof Hono && !montados.has(valor)) sinMontar.push(`${archivo}:${nombre}`);
      }
    }
    expect(sinMontar).toEqual([]);
  });
});

/* ───────────────────────── 2. NOM-151 con llaves ───────────────────────── */

class FakeD1 {
  tenants: any[] = [];
  api_keys: any[] = [];

  prepare(sql: string) {
    const clean = sql.replace(/\s+/g, ' ').trim();
    const run = (args: any[]) => ({
      first: async () => this.first(clean, args),
      all: async () => ({
        results: clean.includes('FROM api_keys WHERE revoked_at IS NULL')
          ? this.api_keys.filter((k) => !k.revoked_at)
          : [],
      }),
      run: async () => {
        this.exec(clean, args);
        return { success: true, meta: { changes: 1 } };
      },
    });
    return { ...run([]), bind: (...args: any[]) => run(args) };
  }

  first(sql: string, args: any[]): any {
    if (sql.includes('FROM tenants WHERE id = ?')) {
      return this.tenants.find((t) => t.id === args[0]) ?? null;
    }
    if (sql.includes('FROM api_keys WHERE revoked_at IS NULL')) {
      return this.api_keys.find((k) => k.key_hash === args[0] && !k.revoked_at) ?? null;
    }
    return null;
  }

  exec(sql: string, args: any[]) {
    if (sql.includes('INSERT INTO api_keys')) {
      const [id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at, expires_at] = args;
      this.api_keys.push({ id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at, expires_at, last_used_at: null, revoked_at: null });
    }
  }
}

function tenant(id: string, isDefault: number) {
  return {
    id, slug: id, nombre: id, status: 'active', config_mode: 'db', razon_social: id,
    condusef_registro: 'REDECO-X', allowed_payment_domains: 'x.site', tz: 'America/Mexico_City',
    send_window_start: 8, send_window_end: 22, max_contacts_per_day: 3, legal_monto_tolerancia_cents: 0,
    legal_horario_en_respuestas: 0, rate_limit_rpm: 42, dedupe_window_hours: 24,
    score_amount_ceiling_cents: 500000, agent_mode: 'supervised', agent_auto_threshold_cents: 200000,
    dry_run: 1, cron_auto_fire: 0, a2a_enabled: 0, a2a_max_discount_pct: 0, a2a_max_installments: 1,
    a2a_min_down_payment_pct: 0, is_default: isDefault, created_at: '2026-01-01', updated_at: '2026-01-01',
  };
}

function fakeEnv(): Env {
  const db = new FakeD1();
  db.tenants.push(tenant('t_default', 1), tenant('t_legal', 0));
  return {
    DB: db as unknown as D1Database,
    KV: { get: async () => null, put: async () => undefined, delete: async () => undefined } as unknown as KVNamespace,
    ENVIRONMENT: 'test',
    APP_URL: 'https://arkangel.example',
  } as unknown as Env;
}

function app() {
  const a = new Hono<{ Bindings: Env }>();
  a.route('/api/v1/nom151', nom151);
  return a;
}

const CUERPO_ISSUE = { clientId: 'cli_1', tipoNotificacion: 'requerimiento', channel: 'email', messageContent: 'Aviso' };

async function pedir(env: Env, metodo: string, ruta: string, llave?: string, cuerpo?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (llave) headers['x-api-key'] = llave;
  return app().request(
    ruta,
    { method: metodo, headers, body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) },
    env
  );
}

async function llave(env: Env, scopes: string[]): Promise<string> {
  const creada = await createApiKey(env, { tenantId: 't_legal', nombre: 'Llave', scopes: scopes as any, creada_por: 'script' });
  return creada.key;
}

describe('Orden 4d — scopes en /api/v1/nom151', () => {
  let env: Env;
  beforeEach(() => {
    env = fakeEnv();
    vi.mocked(upsertTenantPscSettings).mockClear();
    vi.mocked(issueNom151Certificate).mockClear();
  });

  it('llave con solo cases:read → 403 en POST /psc/settings y POST /cases/:id/issue', async () => {
    const k = await llave(env, ['cases:read']);
    const settings = await pedir(env, 'POST', '/api/v1/nom151/psc/settings', k, { atebApiKey: 'otra' });
    expect(settings.status).toBe(403);
    const issue = await pedir(env, 'POST', '/api/v1/nom151/cases/cas_1/issue', k, CUERPO_ISSUE);
    expect(issue.status).toBe(403);
    // Nada se escribió.
    expect(upsertTenantPscSettings).not.toHaveBeenCalled();
    expect(issueNom151Certificate).not.toHaveBeenCalled();
  });

  it('llave con solo cases:read → 403 también al leer la configuración del PSC', async () => {
    const k = await llave(env, ['cases:read']);
    expect((await pedir(env, 'GET', '/api/v1/nom151/psc/settings', k)).status).toBe(403);
  });

  it('llave con legal:config → 200 en POST y GET /psc/settings, sobre el tenant de la llave', async () => {
    const k = await llave(env, ['legal:config']);
    const post = await pedir(env, 'POST', '/api/v1/nom151/psc/settings', k, { atebClientId: 'CLI2', atebApiKey: 'nueva_9876' });
    expect(post.status).toBe(200);
    const json: any = await post.json();
    expect(json.settings.atebApiKey).toBe('••••••••9876');
    expect(vi.mocked(upsertTenantPscSettings).mock.calls[0]![1]).toMatchObject({ tenantId: 't_legal' });

    expect((await pedir(env, 'GET', '/api/v1/nom151/psc/settings', k)).status).toBe(200);
  });

  it('legal:config no basta para emitir constancias; legal:evidence sí', async () => {
    const config = await llave(env, ['legal:config']);
    expect((await pedir(env, 'POST', '/api/v1/nom151/cases/cas_1/issue', config, CUERPO_ISSUE)).status).toBe(403);

    const evidencia = await llave(env, ['legal:evidence']);
    const res = await pedir(env, 'POST', '/api/v1/nom151/cases/cas_1/issue', evidencia, CUERPO_ISSUE);
    expect(res.status).toBe(200);
    expect(vi.mocked(issueNom151Certificate).mock.calls[0]![0]).toMatchObject({ tenantId: 't_legal' });
  });

  it('legal:read consulta constancias del caso pero no el expediente (legal:evidence)', async () => {
    const k = await llave(env, ['legal:read']);
    expect((await pedir(env, 'GET', '/api/v1/nom151/cases/cas_1', k)).status).toBe(200);
    expect((await pedir(env, 'GET', '/api/v1/nom151/cases/cas_1/docket', k)).status).toBe(403);
    expect((await pedir(env, 'GET', '/api/v1/nom151/cases/cas_1/worm-chain', k)).status).toBe(403);
  });

  it('sin credencial → 401 en las 7 rutas autenticadas', async () => {
    const rutas: Array<[string, string, unknown?]> = [
      ['GET', '/api/v1/nom151/psc/settings'],
      ['POST', '/api/v1/nom151/psc/settings', { atebApiKey: 'x' }],
      ['GET', '/api/v1/nom151/cases/cas_1'],
      ['GET', '/api/v1/nom151/cases/cas_1/docket'],
      ['GET', '/api/v1/nom151/cases/cas_1/docket/printable'],
      ['GET', '/api/v1/nom151/cases/cas_1/worm-chain'],
      ['POST', '/api/v1/nom151/cases/cas_1/issue', CUERPO_ISSUE],
    ];
    for (const [metodo, ruta, cuerpo] of rutas) {
      const res = await pedir(env, metodo, ruta, undefined, cuerpo);
      expect(res.status, `${metodo} ${ruta}`).toBe(401);
    }
    expect(upsertTenantPscSettings).not.toHaveBeenCalled();
  });

  it('las rutas públicas no cambian: sin NOM151_PUBLIC_VERIFY responden 404 sin pedir credencial', async () => {
    expect((await pedir(env, 'GET', '/api/v1/nom151/FOLIO-1')).status).toBe(404);
    expect((await pedir(env, 'GET', '/api/v1/nom151/FOLIO-1/document')).status).toBe(404);
  });
});
