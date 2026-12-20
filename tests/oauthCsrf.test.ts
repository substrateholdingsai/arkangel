/**
 * Orden 4c, punto 2 — CSRF del consentimiento OAuth (POST /oauth/authorize).
 *
 * El token lo firma GET /oauth/authorize con HMAC sobre (sesión, client_id,
 * expiración corta). POST lo verifica: ausente, alterado, de otra sesión, de
 * otro cliente o vencido → 400. Con el token bueno, el flujo sigue hasta el
 * código de autorización (302).
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Env } from '../src/types/env';

const SESION_A = 'a'.repeat(64);
const SESION_B = 'b'.repeat(64);
const CLIENTE = 'cli_muses';
const OTRO_CLIENTE = 'cli_otro';
const REDIRECT = 'https://muses.example/callback';

// Sesión nativa: cualquier cookie ark_session con forma válida es un usuario
// owner del tenant t1. La identidad de la sesión la da la cookie misma.
vi.mock('../src/auth/native', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/auth/native')>();
  return {
    ...real,
    validateSession: vi.fn(async (_env: Env, req: Request) => {
      const cookie = req.headers.get('cookie') ?? '';
      if (!/ark_session=[0-9a-f]{64}/.test(cookie)) return null;
      return {
        user: { id: 'u1', email: 'op@despacho.mx', fullName: 'Operador' },
        memberships: [{ tenantId: 't1', tenantSlug: 'despacho', tenantName: 'Despacho', role: 'owner' }],
      };
    }),
  };
});

// Cliente OAuth y emisión de código sin D1: el resto de auth/oauth es real.
vi.mock('../src/auth/oauth', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/auth/oauth')>();
  const cliente = (id: string) => ({
    id,
    nombre: 'Muses',
    redirect_uris: JSON.stringify([REDIRECT]),
    scopes: JSON.stringify(['cases:read']),
  });
  return {
    ...real,
    getOAuthClient: vi.fn(async (_env: Env, id: string) =>
      id === CLIENTE || id === OTRO_CLIENTE ? cliente(id) : null
    ),
    createAuthorizationCode: vi.fn(async () => 'code_123'),
  };
});

const { oauth } = await import('../src/routes/oauth');
const {
  firmarCsrfConsentimiento,
  verificarCsrfConsentimiento,
  idSesionDeCookie,
  CSRF_TTL_SEGUNDOS,
} = await import('../src/auth/csrfConsentimiento');

function env(over: Partial<Env> = {}): Env {
  return {
    APP_URL: 'https://arkangel.arksystems.site',
    CHANNEL_CREDENTIALS_KEY: 'llave-maestra-de-prueba',
    ...over,
  } as unknown as Env;
}

async function pedirFormulario(sesion: string, clientId = CLIENTE, e = env()): Promise<string> {
  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: 'cases:read',
    code_challenge: 'x'.repeat(43),
    code_challenge_method: 'S256',
    state: 'st',
  });
  const res = await oauth.request(`/oauth/authorize?${qs}`, { headers: { cookie: `ark_session=${sesion}` } }, e);
  expect(res.status).toBe(200);
  const html = await res.text();
  const m = /name="csrf_token" value="([^"]+)"/.exec(html);
  expect(m).not.toBeNull();
  return m![1]!;
}

async function consentir(
  sesion: string,
  csrf: string | undefined,
  clientId = CLIENTE,
  e = env()
): Promise<Response> {
  const form = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: 'x'.repeat(43),
    code_challenge_method: 'S256',
    state: 'st',
    tenant_id: 't1',
    scope: 'cases:read',
  });
  if (csrf !== undefined) form.set('csrf_token', csrf);
  return oauth.request(
    '/oauth/authorize',
    {
      method: 'POST',
      headers: { cookie: `ark_session=${sesion}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    },
    e
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Orden 4c — CSRF del consentimiento OAuth (ruta real)', () => {
  it('token emitido por GET para esta sesión y este cliente → 302 con código', async () => {
    const csrf = await pedirFormulario(SESION_A);
    const res = await consentir(SESION_A, csrf);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('code=code_123');
  });

  it('token ausente → 400', async () => {
    const res = await consentir(SESION_A, undefined);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error_description).toContain('ausente');
  });

  it('token vacío o cualquier valor arbitrario → 400 (ya no basta "no vacío")', async () => {
    expect((await consentir(SESION_A, '')).status).toBe(400);
    expect((await consentir(SESION_A, 'cualquier-cosa')).status).toBe(400);
  });

  it('token alterado (firma o expiración) → 400', async () => {
    const csrf = await pedirFormulario(SESION_A);
    const [exp, mac] = csrf.split('.') as [string, string];
    const macAlterada = mac.slice(0, -1) + (mac.endsWith('0') ? '1' : '0');
    expect((await consentir(SESION_A, `${exp}.${macAlterada}`)).status).toBe(400);
    expect((await consentir(SESION_A, `${Number(exp) - 1}.${mac}`)).status).toBe(400);
  });

  it('token de otra sesión → 400', async () => {
    const csrfDeB = await pedirFormulario(SESION_B);
    const res = await consentir(SESION_A, csrfDeB);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error_description).toContain('firma_invalida');
  });

  it('token emitido para otro client_id → 400', async () => {
    const csrfOtro = await pedirFormulario(SESION_A, OTRO_CLIENTE);
    expect((await consentir(SESION_A, csrfOtro, CLIENTE)).status).toBe(400);
  });

  it('token vencido → 400', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    const csrf = await pedirFormulario(SESION_A);
    vi.setSystemTime(new Date(Date.parse('2026-12-20T12:00:00Z') + (CSRF_TTL_SEGUNDOS + 1) * 1000));
    const res = await consentir(SESION_A, csrf);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error_description).toContain('vencido');
  });

  it('token firmado con otro secreto del Worker → 400', async () => {
    const csrf = await pedirFormulario(SESION_A, CLIENTE, env({ OAUTH_CSRF_SECRET: 'otro-secreto' }));
    expect((await consentir(SESION_A, csrf)).status).toBe(400);
  });
});

describe('Orden 4c — módulo csrfConsentimiento', () => {
  it('sin secreto en el Worker no emite ni acepta tokens (falla cerrada)', async () => {
    const sinSecreto = { } as unknown as Env;
    const id = await idSesionDeCookie(SESION_A);
    expect(await firmarCsrfConsentimiento(sinSecreto, id, CLIENTE)).toBeNull();
    const bueno = (await firmarCsrfConsentimiento(env(), id, CLIENTE))!;
    expect(await verificarCsrfConsentimiento(sinSecreto, bueno, id, CLIENTE)).toEqual({ ok: false, motivo: 'sin_secreto' });
  });

  it('rechaza una expiración más lejana que el TTL del servidor', async () => {
    const id = await idSesionDeCookie(SESION_A);
    const ahora = 1_800_000_000;
    const futuro = (await firmarCsrfConsentimiento(env(), id, CLIENTE, ahora + 3600))!;
    expect(await verificarCsrfConsentimiento(env(), futuro, id, CLIENTE, ahora)).toEqual({ ok: false, motivo: 'vencido' });
  });

  it('OAUTH_CSRF_SECRET tiene prioridad sobre la derivación', async () => {
    const id = await idSesionDeCookie(SESION_A);
    const conPropio = env({ OAUTH_CSRF_SECRET: 's1' });
    const t = (await firmarCsrfConsentimiento(conPropio, id, CLIENTE))!;
    expect(await verificarCsrfConsentimiento(conPropio, t, id, CLIENTE)).toEqual({ ok: true });
    expect((await verificarCsrfConsentimiento(env(), t, id, CLIENTE)).ok).toBe(false);
  });
});
