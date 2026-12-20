/**
 * Rutas de OAuth 2.1 para el MCP de operador (Orden 4, Parte B).
 *
 * · GET /.well-known/oauth-protected-resource            (RFC 9728, sin /metadata)
 * · GET /.well-known/oauth-protected-resource/api/v1/mcp (recurso con ruta)
 * · GET /.well-known/oauth-authorization-server          (RFC 8414)
 * · POST /oauth/register                                  (registro dinámico, RFC 7591)
 * · GET/POST /oauth/authorize   (consentimiento con sesión de usuario, CSRF)
 * · POST /oauth/token           (código/refresh → access token, errores RFC 6749 §5.2)
 * · POST /oauth/revoke          (revoca tokens)
 */

import { Hono } from 'hono';
import { validateSession } from '../auth/native';
import {
  firmarCsrfConsentimiento,
  verificarCsrfConsentimiento,
  idSesionDeCookie,
} from '../auth/csrfConsentimiento';
import { logEventForTenant } from '../services/eventos';
import {
  getOAuthClient,
  createAuthorizationCode,
  validarAuthorizationCode,
  emitirTokens,
  renovarAccessToken,
  revocarToken,
  validarClientSecret,
  scopesOAuthPermitidos,
  oauthError,
  registerOAuthClient,
  interseccionScopes,
} from '../auth/oauth';
import { scopesForRole } from '../auth/scopes';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import type { Scope } from '../auth/scopes';

export const oauth = new Hono<{ Bindings: Env; Variables: AuthVars }>();

/** Origen del recurso (misma URL pública del panel). */
function recursoBase(c: { env: Env }): string {
  return c.env.APP_URL ?? 'https://arkangel.arksystems.site';
}

/* ── Metadatos del recurso protegido (RFC 9728 / MCP Authorization) ─── */

/** RFC 9728: metadatos del recurso protegido en /.well-known/oauth-protected-resource */
oauth.get('/.well-known/oauth-protected-resource', async (c) => {
  const base = recursoBase(c);
  const resource = `${base}/api/v1/mcp`;
  return c.json({
    resource,
    authorization_servers: [base],
    scopes_supported: scopesOAuthPermitidos(),
    bearer_methods_supported: ['header'],
  });
});

/** RFC 9728: metadatos específicos del recurso con ruta (/api/v1/mcp). */
oauth.get('/.well-known/oauth-protected-resource/api/v1/mcp', async (c) => {
  const base = recursoBase(c);
  const resource = `${base}/api/v1/mcp`;
  return c.json({
    resource,
    authorization_servers: [base],
    scopes_supported: scopesOAuthPermitidos(),
    bearer_methods_supported: ['header'],
  });
});

/* ── Metadatos del servidor de autorización (RFC 8414) ──────────────── */

oauth.get('/.well-known/oauth-authorization-server', async (c) => {
  const base = recursoBase(c);
  return c.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    revocation_endpoint: `${base}/oauth/revoke`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
    scopes_supported: scopesOAuthPermitidos(),
  });
});

/* ── Registro dinámico de clientes (RFC 7591) ───────────────────────── */

oauth.post('/oauth/register', async (c) => {
  const body = await c.req.json<{
    redirect_uris: string[];
    client_name?: string;
    scope?: string;
    token_endpoint_auth_method?: string;
  }>();

  if (!body.redirect_uris || !Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
    return oauthError('invalid_request', 'redirect_uris requerido', 400);
  }

  // El registro dinámico se hace sin autenticación previa (RFC 7591 permite
  // registro abierto); el tenant se deja por defecto (demo) y se ajusta tras
  // el primer consentimiento. Para registro con tenant, usar la ruta keys:manage.
  const tenantId = 'demo';

  try {
    const registrado = await registerOAuthClient(c.env, {
      tenantId,
      nombre: body.client_name ?? 'Cliente MCP',
      redirect_uris: body.redirect_uris,
      scope: body.scope,
      client_name: body.client_name,
      token_endpoint_auth_method: body.token_endpoint_auth_method,
    });
    return c.json(registrado, 201);
  } catch (error: any) {
    return oauthError('invalid_request', error?.message || 'Registro fallido', 400);
  }
});

/* ── Consentimiento (requiere sesión de usuario) ────────────────────── */

function leerSesionCookie(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const cookie = c.req.header('cookie');
  if (!cookie) return null;
  const pair = cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('ark_session='));
  return pair ? pair.slice('ark_session='.length) : null;
}

oauth.get('/oauth/authorize', async (c) => {
  const token = leerSesionCookie(c);
  const sesion = token ? await validateSession(c.env, new Request('https://x/', { headers: { cookie: `ark_session=${token}` } })) : null;
  if (!sesion) {
    return c.redirect(`${recursoBase(c)}/auth?login_required=1`, 302);
  }

  const clientId = c.req.query('client_id');
  const redirectUri = c.req.query('redirect_uri');
  const scope = c.req.query('scope') ?? '';
  const codeChallenge = c.req.query('code_challenge') ?? '';
  const codeChallengeMethod = c.req.query('code_challenge_method') ?? 'S256';
  const state = c.req.query('state') ?? '';

  if (codeChallengeMethod !== 'S256') {
    return oauthError('invalid_request', 'code_challenge_method debe ser S256.', 400);
  }

  if (!clientId || !redirectUri || !codeChallenge) {
    return oauthError('invalid_request', 'Parámetros de autorización incompletos.', 400);
  }

  const client = await getOAuthClient(c.env, clientId);
  if (!client) {
    return oauthError('unauthorized_client', 'Cliente OAuth no encontrado.', 400);
  }

  const redirectUris: string[] = JSON.parse(client.redirect_uris ?? '[]');
  if (!redirectUris.includes(redirectUri)) {
    return oauthError('invalid_request', 'redirect_uri no registrada para este cliente.', 400);
  }

  const memberships = sesion.memberships.filter((m) => m.tenantId);
  const scopesSolicitados = scope.split(' ').filter((s) => s.length > 0);

  // El rol del usuario en cada membresía determina qué puede otorgar.
  const scopesPorMiembro: Record<string, Scope[]> = {};
  for (const m of memberships) {
    const rol = m.role ?? 'viewer';
    scopesPorMiembro[m.tenantId] = [...scopesForRole(rol as any)];
  }

  const scopesOferta = scopesSolicitados.filter((s) =>
    scopesOAuthPermitidos().includes(s as Scope)
  );

  // Token anti-CSRF atado a esta sesión y a este cliente, con vencimiento corto.
  const csrf = await firmarCsrfConsentimiento(c.env, await idSesionDeCookie(token!), clientId);
  if (!csrf) {
    return oauthError('server_error', 'El servidor no tiene secreto para proteger el consentimiento.', 500);
  }

  const html = `
<!DOCTYPE html>
<html lang="es-MX"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Arkangel — Autorizar acceso al MCP</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1120;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#111827;border:1px solid #334155;border-radius:12px;padding:32px;width:min(460px,92vw);box-shadow:0 20px 50px rgba(0,0,0,.5)}
h1{font-size:18px;margin:0 0 8px;color:#10b981}
p.sub{font-size:13px;color:#94a3b8;margin-bottom:24px}
.client{font-size:12px;color:#cbd5e1;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid #334155}
label{display:block;font-size:12px;font-weight:600;color:#94a3b8;margin:14px 0 6px;text-transform:uppercase;letter-spacing:.06em}
.tenant{display:flex;align-items:center;gap:10px;padding:10px;border:1px solid #334155;border-radius:8px;margin-bottom:8px;cursor:pointer}
.tenant input{accent-color:#10b981}
.tenant.selected{border-color:#10b981;background:#064e3b}
.scope{display:flex;align-items:center;gap:8px;font-size:13px;margin:6px 0}
.scope input{accent-color:#10b981}
.scope kbd{font-size:11px;padding:1px 6px;border-radius:4px;background:#0b1120;border:1px solid #334155;margin-left:auto;color:#10b981}
.actions{display:flex;gap:10px;margin-top:26px}
button{flex:1;padding:10px 14px;border-radius:8px;border:none;font-weight:700;font-size:14px;cursor:pointer}
button.allow{background:#10b981;color:#022c22}
button.allow:disabled{opacity:.5;cursor:not-allowed}
button.cancel{background:transparent;color:#94a3b8;border:1px solid #334155}
.notice{font-size:12px;color:#64748b;margin-top:16px}
</style></head><body><div class="card">
<h1>Autorizar acceso al MCP de Arkangel</h1>
<p class="sub">El cliente <strong>${escapeHtml(client.nombre)}</strong> quiere operar en nombre de tu usuario en uno de tus despachos.</p>
<div class="client">Cliente: ${escapeHtml(clientId)} · Audiencia (recurso): ${escapeHtml(`${recursoBase(c)}/api/v1/mcp`)}</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
<input type="hidden" name="scope" value="${escapeHtml(scope)}">
<input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
<input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
<input type="hidden" name="state" value="${escapeHtml(state)}">
<input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">
<label>Despacho (tenant) al que se otorga acceso</label>
${memberships.map((m: any) => {
    const miembroScopes = scopesPorMiembro[m.tenantId] ?? [];
    const otorgables = scopesOferta.filter((s) => miembroScopes.includes(s as Scope));
    return `
<div class="tenant" onclick="this.querySelector('input').checked=true"><input type="radio" name="tenant_id" value="${escapeHtml(m.tenantId)}" ${memberships.indexOf(m)===0?'checked':''}> ${escapeHtml(m.tenantName)} (${escapeHtml(m.tenantSlug)})</div>
<label style="margin-top:6px">Scopes otorgables en ${escapeHtml(m.tenantName)} (rol ${escapeHtml(m.role ?? 'viewer')}):</label>
${otorgables.map((s: string) => `<div class="scope"><input type="checkbox" name="scope" value="${escapeHtml(s)}" checked><strong>${escapeHtml(s)}</strong></div>`).join('')}
`;
  }).join('')}
<div class="notice">El token de acceso caduca en 1 hora. El refresh token se puede revocar desde la consola de operadores.</div>
<div class="actions"><button type="submit" class="allow">Autorizar</button><button type="button" class="cancel" onclick="location.href='${escapeHtml(redirectUri)}?error=access_denied&state=${escapeHtml(state)}'">Cancelar</button></div>
</form></div></body></html>`;
  return c.html(html);
});

oauth.post('/oauth/authorize', async (c) => {
  const token = leerSesionCookie(c);
  const sesion = token ? await validateSession(c.env, new Request('https://x/', { headers: { cookie: `ark_session=${token}` } })) : null;
  if (!sesion) return oauthError('unauthorized', 'Sesión requerida.', 401);

  const body = await c.req.parseBody();
  const clientId = String(body.client_id ?? '');
  const redirectUri = String(body.redirect_uri ?? '');
  const codeChallenge = String(body.code_challenge ?? '');
  const codeChallengeMethod = String(body.code_challenge_method ?? 'S256');
  const state = String(body.state ?? '');
  const tenantId = String(body.tenant_id ?? '');
  const csrfToken = String(body.csrf_token ?? '');
  const scopes: string[] = Array.isArray(body.scope) ? body.scope.map(String) : (body.scope ? [String(body.scope)] : []);

  // CSRF: el token lo firmó GET /oauth/authorize para esta sesión y este
  // client_id, y vence en minutos. Ausente, alterado, de otra sesión, de otro
  // cliente o vencido → 400 sin tocar nada más.
  const csrf = await verificarCsrfConsentimiento(
    c.env,
    csrfToken,
    await idSesionDeCookie(token!),
    clientId
  );
  if (!csrf.ok) {
    return oauthError('invalid_request', `csrf_token inválido (${csrf.motivo}).`, 400);
  }

  if (codeChallengeMethod !== 'S256') {
    return oauthError('invalid_request', 'code_challenge_method debe ser S256.', 400);
  }

  const client = await getOAuthClient(c.env, clientId);
  if (!client) return oauthError('unauthorized_client', 'Cliente OAuth no encontrado.', 400);

  const miembro = sesion.memberships.find((m) => m.tenantId === tenantId);
  if (!miembro) return oauthError('access_denied', 'No eres miembro de ese despacho.', 403);

  const redirectUris: string[] = JSON.parse(client.redirect_uris ?? '[]');
  if (!redirectUris.includes(redirectUri)) return oauthError('invalid_request', 'redirect_uri no válida.', 400);

  const rol = miembro.role ?? 'viewer';
  const rolScopes: Scope[] = [...scopesForRole(rol as any)];
  const clientePermitidos: Scope[] = JSON.parse(client.scopes ?? '[]') as Scope[];
  const concedidos = interseccionScopes(rolScopes, scopes as Scope[], clientePermitidos);

  const code = await createAuthorizationCode(c.env, {
    clientId,
    tenantId,
    userId: sesion.user.id,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    scopes: concedidos,
    audience: `${recursoBase(c)}/api/v1/mcp`,
  });

  const url = new URL(redirectUri);
  url.searchParams.set('code', code);
  if (state) url.searchParams.set('state', state);
  return c.redirect(url.toString(), 302);
});

/* ── Intercambio de código y refresh ───────────────────────────────── */

oauth.post('/oauth/token', async (c) => {
  const body = await c.req.parseBody();
  const grantType = String(body.grant_type ?? '');

  if (grantType === 'authorization_code') {
    const code = String(body.code ?? '');
    const codeVerifier = String(body.code_verifier ?? '');
    const clientId = String(body.client_id ?? '');
    const clientSecret = String(body.client_secret ?? '');
    const redirectUri = String(body.redirect_uri ?? '');

    if (!code || !codeVerifier || !clientId || !redirectUri) {
      return oauthError('invalid_request', 'Faltan parámetros.', 400);
    }

    const client = clientSecret ? await validarClientSecret(c.env, clientId, clientSecret) : await getOAuthClient(c.env, clientId);
    if (!client) return oauthError('invalid_client', 'Cliente o secreto inválido.', 401);

    const concedido = await validarAuthorizationCode(c.env, code, codeVerifier);
    if (!concedido || concedido.clientId !== clientId) {
      return oauthError('invalid_grant', 'Código o verificador PKCE inválido.', 400);
    }
    if (concedido.redirectUri !== redirectUri) {
      return oauthError('invalid_grant', 'redirect_uri no coincide con la del código.', 400);
    }

    const tokens = await emitirTokens(c.env, {
      clientId,
      tenantId: concedido.tenantId,
      userId: concedido.userId,
      scopes: concedido.scopes,
      audience: concedido.audience,
    });

    await logEventForTenant(c.env, concedido.tenantId, 'oauth_token_exchangado', {
      payload: { clientId, userId: concedido.userId, scopes: concedido.scopes },
    });

    return c.json({
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      scope: concedido.scopes.join(' '),
    });
  }

  if (grantType === 'refresh_token') {
    const refreshToken = String(body.refresh_token ?? '');
    const clientId = String(body.client_id ?? '');
    const clientSecret = String(body.client_secret ?? '');
    if (!refreshToken || !clientId) {
      return oauthError('invalid_request', 'Faltan parámetros.', 400);
    }
    const client = clientSecret ? await validarClientSecret(c.env, clientId, clientSecret) : await getOAuthClient(c.env, clientId);
    if (!client) return oauthError('invalid_client', 'Cliente o secreto inválido.', 401);

    const renovado = await renovarAccessToken(c.env, refreshToken);
    if (!renovado) return oauthError('invalid_grant', 'Refresh token inválido o revocado.', 400);

    return c.json({
      access_token: renovado.accessToken,
      token_type: 'Bearer',
      expires_in: renovado.expiresIn,
      refresh_token: renovado.refreshToken,
    });
  }

  return oauthError('unsupported_grant_type', 'grant_type no soportado.', 400);
});

/* ── Revocación (RFC 7009) ─────────────────────────────────────────── */

oauth.post('/oauth/revoke', async (c) => {
  const body = await c.req.parseBody();
  const token = String(body.token ?? '');
  if (!token) return oauthError('invalid_request', 'token requerido.', 400);
  await revocarToken(c.env, token);
  return c.json({ ok: true });
});

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export type { Scope };
