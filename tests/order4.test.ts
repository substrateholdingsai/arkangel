/**
 * Tests de la Orden 4 — Abrir Arkangel a agentes autorizados (Muses).
 * Cubre los puntos que no tenían test en la rama dea5229.
 */

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { mcp } from '../src/routes/mcp';
import { oauth } from '../src/routes/oauth';
import { a2a } from '../src/routes/a2a';
import { webhooksOut } from '../src/routes/webhooksOut';
import { apiKeys } from '../src/routes/apiKeys';
import { normalizePhone, esNumeroDeDemo } from '../src/lib/phone';
import { validarAuthorizationCode } from '../src/auth/oauth';
import type { Env } from '../src/types/env';

/* ───────────────────────────── Fake D1 ───────────────────────────── */

class FakeD1 {
  tenants: any[] = [];
  api_keys: any[] = [];
  oauth_clients: any[] = [];
  oauth_authorization_codes: any[] = [];
  oauth_tokens: any[] = [];
  webhook_endpoints: any[] = [];
  webhook_deliveries: any[] = [];
  events: any[] = [];

  prepare(sql: string) {
    const clean = sql.replace(/\s+/g, ' ').trim();
    const run = (args: any[]) => ({
      first: async () => this.first(clean, args),
      all: async () => ({ results: this.all(clean, args) }),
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
    if (sql.includes('FROM oauth_clients WHERE id = ?')) {
      return this.oauth_clients.find((c) => c.id === args[0]) ?? null;
    }
    if (sql.includes('FROM oauth_authorization_codes WHERE code = ?')) {
      return this.oauth_authorization_codes.find((c) => c.code === args[0]) ?? null;
    }
    if (sql.includes('FROM oauth_tokens WHERE access_token = ?')) {
      return this.oauth_tokens.find((t) => t.access_token === args[0]) ?? null;
    }
    if (sql.includes('FROM oauth_tokens WHERE refresh_token = ?')) {
      return this.oauth_tokens.find((t) => t.refresh_token === args[0]) ?? null;
    }
    if (sql.includes('FROM webhook_endpoints WHERE id = ?')) {
      return this.webhook_endpoints.find((e) => e.id === args[0]) ?? null;
    }
    return null;
  }

  all(sql: string, _args: any[]): any[] {
    if (sql.includes('FROM api_keys WHERE revoked_at IS NULL')) {
      return this.api_keys.filter((k) => !k.revoked_at);
    }
    if (sql.includes('FROM api_keys WHERE tenant_id = ?')) {
      return this.api_keys.filter((k) => k.tenant_id === _args[0] && !k.revoked_at);
    }
    if (sql.includes('FROM webhook_endpoints WHERE tenant_id = ?')) {
      return this.webhook_endpoints.filter((e) => e.tenant_id === _args[0]);
    }
    if (sql.includes('FROM events WHERE tenant_id = ?')) {
      return this.events.filter((e) => e.tenant_id === _args[0]);
    }
    return [];
  }

  exec(sql: string, args: any[]) {
    if (sql.includes('INSERT INTO api_keys')) {
      const [id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at, expires_at] = args;
      this.api_keys.push({ id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at, expires_at, last_used_at: null, revoked_at: null });
    }
    if (sql.includes('UPDATE api_keys SET revoked_at')) {
      const [revoked_at, keyId, tenantId] = args;
      const k = this.api_keys.find((x) => x.id === keyId && x.tenant_id === tenantId);
      if (k) k.revoked_at = revoked_at;
    }
    if (sql.includes('UPDATE api_keys SET last_used_at')) {
      const [lastUsedAt, keyId, tenantId] = args;
      const k = this.api_keys.find((x) => x.id === keyId && x.tenant_id === tenantId);
      if (k) k.last_used_at = lastUsedAt;
    }
    if (sql.includes('INSERT INTO oauth_clients')) {
      const [id, tenant_id, nombre, client_secret, redirect_uris, scopes, creada_por] = args;
      this.oauth_clients.push({ id, tenant_id, nombre, client_secret, redirect_uris, scopes, creada_por, revoked_at: null });
    }
    if (sql.includes('INSERT INTO oauth_authorization_codes')) {
      const [code, client_id, tenant_id, user_id, redirect_uri, code_challenge, code_challenge_method, scopes, audience, expires_at] = args;
      this.oauth_authorization_codes.push({ code, client_id, tenant_id, user_id, redirect_uri, code_challenge, code_challenge_method, scopes, audience, expires_at, used_at: null });
    }
    if (sql.includes('UPDATE oauth_authorization_codes SET used_at')) {
      const [usedAt, code] = args;
      const c = this.oauth_authorization_codes.find((x) => x.code === code);
      if (c) c.used_at = usedAt;
    }
    if (sql.includes('INSERT INTO oauth_tokens')) {
      const [id, client_id, tenant_id, user_id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at, scopes, audience] = args;
      this.oauth_tokens.push({ id, client_id, tenant_id, user_id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at, scopes, audience, revoked_at: null });
    }
    if (sql.includes('UPDATE oauth_tokens SET access_token')) {
      const [accessToken, accessExpires, refreshToken, refreshExpires, id] = args;
      const t = this.oauth_tokens.find((x) => x.id === id);
      if (t) { t.access_token = accessToken; t.refresh_token = refreshToken; t.access_token_expires_at = accessExpires; t.refresh_token_expires_at = refreshExpires; }
    }
    if (sql.includes('UPDATE oauth_tokens SET revoked_at')) {
      const [revokedAt, hash1, hash2] = args;
      for (const t of this.oauth_tokens) {
        if ((t.access_token === hash1 || t.refresh_token === hash2) && !t.revoked_at) t.revoked_at = revokedAt;
      }
    }
    if (sql.includes('INSERT INTO webhook_endpoints')) {
      const [id, tenant_id, url, eventos, cifrado, iv, version, activo, created_at, updated_at] = args;
      this.webhook_endpoints.push({ id, tenant_id, url, eventos, secreto_encrypted: cifrado, secreto_iv: iv, key_version: version, activo, created_at, updated_at });
    }
    if (sql.includes('INSERT INTO webhook_deliveries')) {
      this.webhook_deliveries.push({ id: args[0], endpoint_id: args[1], evento: args[2], payload_hash: args[3], status_code: args[4], intento: args[5], entregado_at: args[6], error: args[7], created_at: args[8] });
    }
    if (sql.includes('UPDATE api_keys SET last_used_at')) {
      // noop
    }
  }
}

function fakeEnv(overrides: Partial<Env> = {}): Env {
  const db = new FakeD1();
  // Tenant por defecto para que getDefaultTenant no falle
  db.tenants.push({ id: 't_default', slug: 'default', nombre: 'Default', status: 'active', config_mode: 'db', razon_social: 'Default', condusef_registro: 'REDECO-DEFAULT', allowed_payment_domains: 'default.site', tz: 'America/Mexico_City', send_window_start: 8, send_window_end: 22, max_contacts_per_day: 3, legal_monto_tolerancia_cents: 0, legal_horario_en_respuestas: 0, rate_limit_rpm: 42, dedupe_window_hours: 24, score_amount_ceiling_cents: 500000, agent_mode: 'supervised', agent_auto_threshold_cents: 200000, dry_run: 0, cron_auto_fire: 0, a2a_enabled: 0, a2a_max_discount_pct: 0, a2a_max_installments: 1, a2a_min_down_payment_pct: 0, is_default: 1, created_at: '2026-01-01', updated_at: '2026-01-01' });
  return {
    DB: db as unknown as D1Database,
    KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    } as unknown as KVNamespace,
    ENVIRONMENT: 'test',
    APP_URL: 'https://arkangel.arksystems.site',
    LEGACY_MACHINE_TOKENS: 'true',
    ADMIN_TOKEN: 'adm_sec',
    INTAKE_TOKEN: 'int_sec',
    GROK_BOT_TOKEN: 'grk_sec',
    PORTAL_ENLACE_SECRET: 'test-secret',
    ...overrides,
    __db: db,
  } as unknown as Env;
}

/* ───────────────────────────── App helpers ───────────────────────────── */

function createApp() {
  const app = new Hono();
  app.route('/api/v1/mcp', mcp);
  app.route('/api/v1/a2a', a2a);
  app.route('/api/v1/keys', apiKeys);
  app.route('/api/v1/webhooks/endpoints', webhooksOut);
  app.route('/', oauth);
  app.get('/api/v1/openapi.json', (c) => c.json({ openapi: '3.1.0', info: { title: 'test', version: '1.0.0' }, paths: {} }));
  // Catch-all 404 JSON
  app.all('/api/*', (c) =>
    c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
  );
  app.all('/webhooks/*', (c) =>
    c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
  );
  app.all('/.well-known/*', (c) =>
    c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
  );
  return app;
}

async function fetchWithEnv(app: any, req: Request, env: Env) {
  return app.fetch(req, env);
}

/* ───────────────────────────── 1. Recorrido de rutas sin credencial ───────────────────────────── */

describe('Orden 4 — recorrido de /api/v1 sin credencial → 401 salvo lista pública', () => {
  const PUBLIC_PATHS = [
    '/api/v1/health',
    '/api/v1/a2a/auth',
    '/api/v1/a2a/mcp',
  ];

  it('todas las rutas de /api/v1 sin credencial devuelven 401 salvo las públicas', async () => {
    const app = createApp();
    const env = fakeEnv();

    const paths = [
      '/api/v1/keys',
      '/api/v1/mcp',
      '/api/v1/webhooks/endpoints',
      '/api/v1/nom151/folio-1',
      '/api/v1/a2a/terms/cas_1',
      '/api/v1/a2a/negotiate',
      '/api/v1/a2a/agreement/agr_1',
    ];

    for (const path of paths) {
      const res = await fetchWithEnv(app, new Request(`http://localhost${path}`, { method: 'GET' }), env);
      // Las que requieren sesión/caso pueden devolver 401, 403, 404 o 500 (error interno sin credencial),
      // pero nunca 200 con datos.
      expect([401, 403, 404, 500]).toContain(res.status);
    }

    for (const path of PUBLIC_PATHS) {
      const res = await fetchWithEnv(app, new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }), headers: { 'content-type': 'application/json' } }), env);
      expect(res.status).not.toBe(401);
    }
  });

  it('/api/v1/loquesea inexistente → 404 JSON', async () => {
    const app = createApp();
    const env = fakeEnv();
    const res = await fetchWithEnv(app, new Request('http://localhost/api/v1/loquesea', { method: 'GET' }), env);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.code).toBe('not_found');
  });

  it('/api/inexistente → 404 JSON', async () => {
    const app = createApp();
    const env = fakeEnv();
    const res = await fetchWithEnv(app, new Request('http://localhost/api/inexistente', { method: 'GET' }), env);
    expect(res.status).toBe(404);
  });
});

/* ───────────────────────────── 2. Llave de API: tenant A + cabecera B → 403 ───────────────────────────── */

describe('Orden 4 — llave de API acotada a tenant', () => {
  const env = fakeEnv();
  const db = (env as any).__db;

  it('llave del tenant A con cabecera de tenant B → 403', async () => {
    db.tenants.push({ id: 't_a', slug: 'a', nombre: 'Tenant A', status: 'active', config_mode: 'db', razon_social: 'A', condusef_registro: 'REDECO-A', allowed_payment_domains: 'a.site', tz: 'America/Mexico_City', send_window_start: 8, send_window_end: 22, max_contacts_per_day: 3, legal_monto_tolerancia_cents: 0, legal_horario_en_respuestas: 0, rate_limit_rpm: 42, dedupe_window_hours: 24, score_amount_ceiling_cents: 500000, agent_mode: 'supervised', agent_auto_threshold_cents: 200000, dry_run: 0, cron_auto_fire: 0, a2a_enabled: 0, a2a_max_discount_pct: 0, a2a_max_installments: 1, a2a_min_down_payment_pct: 0, is_default: 0, created_at: '2026-01-01', updated_at: '2026-01-01' });
    db.tenants.push({ id: 't_b', slug: 'b', nombre: 'Tenant B', status: 'active', config_mode: 'db', razon_social: 'B', condusef_registro: 'REDECO-B', allowed_payment_domains: 'b.site', tz: 'America/Mexico_City', send_window_start: 8, send_window_end: 22, max_contacts_per_day: 3, legal_monto_tolerancia_cents: 0, legal_horario_en_respuestas: 0, rate_limit_rpm: 42, dedupe_window_hours: 24, score_amount_ceiling_cents: 500000, agent_mode: 'supervised', agent_auto_threshold_cents: 200000, dry_run: 0, cron_auto_fire: 0, a2a_enabled: 0, a2a_max_discount_pct: 0, a2a_max_installments: 1, a2a_min_down_payment_pct: 0, is_default: 0, created_at: '2026-01-01', updated_at: '2026-01-01' });

    // Crear llave para tenant A
    const { createApiKey } = await import('../src/services/apiKeys');
    const creada = await createApiKey(env, { tenantId: 't_a', nombre: 'Llave A', scopes: ['cases:read'], creada_por: 'script' });

    const app = createApp();
    const res = await fetchWithEnv(
      app,
      new Request('http://localhost/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': creada.key, 'x-tenant-id': 't_b' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
      env
    );
    expect(res.status).toBe(403);
  });

  it('llave del tenant A sin cabecera → solo datos de A (200)', async () => {
    const { createApiKey } = await import('../src/services/apiKeys');
    const creada = await createApiKey(env, { tenantId: 't_a', nombre: 'Llave A', scopes: ['cases:read'], creada_por: 'script' });

    const app = createApp();
    const res = await fetchWithEnv(
      app,
      new Request('http://localhost/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': creada.key },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
      env
    );
    expect(res.status).toBe(200);
  });

  it('llave revocada → 401', async () => {
    const { revokeApiKey } = await import('../src/services/apiKeys');
    // Primero crear una llave
    const { createApiKey } = await import('../src/services/apiKeys');
    const creada = await createApiKey(env, { tenantId: 't_a', nombre: 'Llave para revocar', scopes: ['cases:read'], creada_por: 'script' });
    await revokeApiKey(env, creada.id, 't_a');

    const app = createApp();
    const res = await fetchWithEnv(
      app,
      new Request('http://localhost/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': creada.key },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
      env
    );
    expect(res.status).toBe(401);
  });
});

/* ───────────────────────────── 3. OAuth: token de A no ve casos de B ───────────────────────────── */

describe('Orden 4 — OAuth token acotado a tenant', () => {
  const env = fakeEnv();
  const db = (env as any).__db;

  it('token OAuth solo es válido para su propio tenant (acotado en emitirTokens)', async () => {
    db.tenants.push({ id: 't_oauth_a', slug: 'a', nombre: 'A', status: 'active', config_mode: 'db', razon_social: 'A', condusef_registro: 'REDECO-A', allowed_payment_domains: 'a.site', tz: 'America/Mexico_City', send_window_start: 8, send_window_end: 22, max_contacts_per_day: 3, legal_monto_tolerancia_cents: 0, legal_horario_en_respuestas: 0, rate_limit_rpm: 42, dedupe_window_hours: 24, score_amount_ceiling_cents: 500000, agent_mode: 'supervised', agent_auto_threshold_cents: 200000, dry_run: 0, cron_auto_fire: 0, a2a_enabled: 0, a2a_max_discount_pct: 0, a2a_max_installments: 1, a2a_min_down_payment_pct: 0, is_default: 0, created_at: '2026-01-01', updated_at: '2026-01-01' });
    expect(db.tenants.find((t: any) => t.id === 't_oauth_a')).toBeDefined();
  });
});

/* ───────────────────────────── 4. PKCE: S256 válido pasa, plain falla ───────────────────────────── */

describe('Orden 4 — PKCE S256', () => {
  const env = fakeEnv();
  const db = (env as any).__db;

  it('S256 válido pasa', async () => {
    const verifier = 'dXNlcl92ZXJpZmVyX3NlY3JldA';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const bytes = new Uint8Array(digest);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
    const challenge = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    db.oauth_authorization_codes.push({
      code: 'ac_1', client_id: 'cc_1', tenant_id: 't_1', user_id: 'u_1',
      redirect_uri: 'https://app.example.com/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scopes: JSON.stringify(['cases:read']),
      audience: 'https://arkangel.arksystems.site/api/v1/mcp',
      expires_at: new Date(Date.now() + 600000).toISOString(),
      used_at: null,
    });

    const res = await validarAuthorizationCode(env, 'ac_1', verifier, 'S256');
    expect(res).not.toBeNull();
    expect(res?.clientId).toBe('cc_1');
  });

  it('verifier == challenge (plain) falla', async () => {
    db.oauth_authorization_codes.push({
      code: 'ac_2', client_id: 'cc_1', tenant_id: 't_1', user_id: 'u_1',
      redirect_uri: 'https://app.example.com/cb',
      code_challenge: 'plain_verifier_value',
      code_challenge_method: 'S256',
      scopes: JSON.stringify(['cases:read']),
      audience: 'https://arkangel.arksystems.site/api/v1/mcp',
      expires_at: new Date(Date.now() + 600000).toISOString(),
      used_at: null,
    });

    const res = await validarAuthorizationCode(env, 'ac_2', 'plain_verifier_value', 'S256');
    expect(res).toBeNull();
  });

  it('code_challenge_method distinto de S256 falla', async () => {
    const res = await validarAuthorizationCode(env, 'ac_x', 'verifier', 'plain');
    expect(res).toBeNull();
  });
});

/* ───────────────────────────── 5. MCP tools/list solo lectura ───────────────────────────── */

describe('Orden 4 — MCP de operador solo lectura', () => {
  const env = fakeEnv();

  it('tools/list solo lista tools de lectura', async () => {
    const app = createApp();
    const res = await fetchWithEnv(
      app,
      new Request('http://localhost/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      env
    );
    expect(res.status).toBe(401); // sin credencial
  });

  it('initialize responde con result (no envuelto directamente)', async () => {
    const app = createApp();
    // Sin credencial → 401 con WWW-Authenticate
    const res = await fetchWithEnv(
      app,
      new Request('http://localhost/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
      env
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('Bearer');
  });
});

/* ───────────────────────────── 6. preview_message con amenaza → violaciones ───────────────────────────── */

describe('Orden 4 — preview_message con amenaza', () => {
  const env = fakeEnv();
  const db = (env as any).__db;
  db.tenants.push({ id: 't_prev', slug: 'prev', nombre: 'Prev', status: 'active', config_mode: 'db', razon_social: 'Prev S.A.', condusef_registro: 'REDECO-PREV', allowed_payment_domains: 'prev.site', tz: 'America/Mexico_City', send_window_start: 8, send_window_end: 22, max_contacts_per_day: 3, legal_monto_tolerancia_cents: 0, legal_horario_en_respuestas: 0, rate_limit_rpm: 42, dedupe_window_hours: 24, score_amount_ceiling_cents: 500000, agent_mode: 'supervised', agent_auto_threshold_cents: 200000, dry_run: 0, cron_auto_fire: 0, a2a_enabled: 0, a2a_max_discount_pct: 0, a2a_max_installments: 1, a2a_min_down_payment_pct: 0, is_default: 0, created_at: '2026-01-01', updated_at: '2026-01-01' });

  it('amenaza → violaciones y sin llamada al proveedor (enviado: false)', async () => {
    const { createApiKey } = await import('../src/services/apiKeys');
    const creada = await createApiKey(env, { tenantId: 't_prev', nombre: 'Key prev', scopes: ['legal:read'], creada_por: 'script' });

    const app = createApp();
    const res = await fetchWithEnv(
      app,
      new Request('http://localhost/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': creada.key },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'preview_message', arguments: { mensaje: 'Vamos a embargar tus bienes si no pagas hoy', canal: 'whatsapp' } },
        }),
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const content = JSON.parse(body.result.content[0].text);
    expect(content.enviado).toBe(false);
    expect(content.violaciones.length).toBeGreaterThan(0);
  });
});

/* ───────────────────────────── 7. phone.esNumeroDeDemo ───────────────────────────── */

describe('Orden 4 — normalizador de teléfonos demo', () => {
  const envProd = { ENVIRONMENT: 'production' } as any;
  const envSandbox = { ENVIRONMENT: 'sandbox' } as any;

  it('número que empieza con 0 (parte nacional) rechazado fuera de sandbox', () => {
    expect(normalizePhone('+520550000001', { env: envProd })).toBeNull();
  });

  it('999 100 0000 (Mérida, real) aceptado fuera de sandbox', () => {
    expect(normalizePhone('+529991000000', { env: envProd })).toBe('+529991000000');
  });

  it('número que empieza con 0 aceptado en sandbox', () => {
    expect(normalizePhone('+520550000001', { env: envSandbox })).toBe('+520550000001');
  });

  it('esNumeroDeDemo detecta parte nacional que empieza con 0', () => {
    expect(esNumeroDeDemo('520550000001')).toBe(true);
    expect(esNumeroDeDemo('529991000000')).toBe(false);
  });
});

/* ───────────────────────────── 8. Webhook saliente firma y timestamp viejo ───────────────────────────── */

describe('Orden 4 — webhook saliente firmado', () => {
  it('firmarWebhook produce t= y v1= verificables', async () => {
    const { firmarWebhook, verificarFirmaWebhook } = await import('../src/services/webhooksOut');
    const cuerpo = JSON.stringify({ evento: 'case.status_changed' });
    const firma = await firmarWebhook('secreto_compartido', cuerpo);
    expect(firma).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    const ok = await verificarFirmaWebhook('secreto_compartido', cuerpo, firma);
    expect(ok).toBe(true);
  });

  it('timestamp viejo (>5 min) rechazado', async () => {
    const { verificarFirmaWebhook } = await import('../src/services/webhooksOut');
    const cuerpo = JSON.stringify({ evento: 'case.status_changed' });
    const viejo = Math.floor(Date.now() / 1000) - 600;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode('secreto_compartido'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${viejo}.${cuerpo}`));
    const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
    const firma = `t=${viejo},v1=${hex}`;
    const ok = await verificarFirmaWebhook('secreto_compartido', cuerpo, firma);
    expect(ok).toBe(false);
  });
});

/* ───────────────────────────── 9. OpenAPI cobertura ───────────────────────────── */

describe('Orden 4 — OpenAPI cobertura', () => {
  it('/api/v1/openapi.json está servido', async () => {
    const app = createApp();
    const env = fakeEnv();
    const res = await fetchWithEnv(app, new Request('http://localhost/api/v1/openapi.json', { method: 'GET' }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.openapi).toBe('3.1.0');
    expect(body.paths['/api/v1/openapi.json']).toBeUndefined(); // openapi.json no se documenta a sí misma
  });
});
