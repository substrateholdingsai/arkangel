/**
 * Servidor de autorización OAuth 2.1 para el MCP de operador (Orden 4, Parte B).
 *
 * Implementa el flujo de código de autorización con PKCE (RFC 7636) sobre
 * el que se asienta la sección Authorization de la especificación MCP
 * 2026-07-28:
 *   · Metadatos del servidor de autorización en
 *     /.well-known/oauth-authorization-server
 *   · Metadatos del recurso protegido en
 *     /.well-known/oauth-protected-resource/metadata (audiencia = MCP)
 *   · /oauth/authorize (pantalla de consentimiento: elige tenant y scopes)
 *   · /oauth/token (código → access token + refresh token; refresh → acceso)
 *   · /oauth/revoke (revocación de refresh/access)
 *
 * Tokens opacos (no JWT): solo se guarda su hash SHA-256. Los access token
 * son de vida corta; los refresh token son revocables.
 */

import { sha256, randomToken } from '../auth/native';
import { newId, nowIso } from '../services/db';
import { logEventForTenant } from '../services/eventos';
import { timingSafeEqual } from '../lib/crypto';
import type { Env } from '../types/env';
import type { Scope } from './scopes';

/** Audiencia de los tokens del MCP: el endpoint del recurso protegido. */
export function audienciaRecurso(env: Env): string {
  return `${env.APP_URL ?? 'https://arkangel.arksystems.site'}/api/v1/mcp`;
}

/**
 * Error de token OAuth 2.1 conforme a RFC 6749 §5.2.
 *
 * Formato: {"error": "<código>", "error_description": "<texto>"}
 * (no el objeto envuelto {error: {code, message}} del resto de la API).
 */
export function oauthError(code: string, description: string, status = 400): Response {
  return new Response(JSON.stringify({ error: code, error_description: description }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Scopes que puede otorgar un cliente OAuth (sin administración de llaves ni usuarios). */
export function scopesOAuthPermitidos(): Scope[] {
  return [
    'cases:read',
    'cases:write',
    'clients:read',
    'clients:write',
    'messages:read',
    'messages:send',
    'promises:read',
    'promises:write',
    'metrics:read',
    'legal:read',
    'legal:evidence',
    'accounting:read',
    'ingest:write',
    'agent:read',
    'agent:decide',
    'agent:audit',
  ];
}

/** Vida del access token: 1 hora. */
export const TTL_ACCESS_TOKEN_SECONDS = 60 * 60;
/** Vida del refresh token: 30 días. */
export const TTL_REFRESH_TOKEN_SECONDS = 60 * 60 * 24 * 30;
/** Vida del código de autorización: 10 minutos. */
export const TTL_AUTHORIZATION_CODE_SECONDS = 60 * 10;

interface OAuthClientRow {
  id: string;
  tenant_id: string;
  nombre: string;
  client_secret: string;
  redirect_uris: string;
  scopes: string;
  created_at: string;
  revoked_at: string | null;
}

interface AuthCodeRow {
  code: string;
  client_id: string;
  tenant_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  scopes: string;
  audience: string;
  expires_at: string;
  used_at: string | null;
}

interface OAuthTokenRow {
  id: string;
  client_id: string;
  tenant_id: string;
  user_id: string;
  access_token: string | null;
  refresh_token: string | null;
  access_token_expires_at: string;
  refresh_token_expires_at: string | null;
  scopes: string;
  audience: string;
  revoked_at: string | null;
  created_at: string;
}

export interface OAuthClientCreated {
  clientId: string;
  clientSecret: string;
  tenantId: string;
  nombre: string;
  redirectUris: string[];
  scopes: Scope[];
}

/** Crea un cliente OAuth. El secreto se devuelve una sola vez. */
export async function createOAuthClient(
  env: Env,
  input: {
    tenantId: string;
    nombre: string;
    redirectUris: string[];
    scopes: Scope[];
    creada_por: string;
  }
): Promise<OAuthClientCreated> {
  const clientId = `cc_${newId('cc').slice(4)}`;
  const clientSecret = `cs_${randomToken().slice(0, 40)}`;
  const scopes = input.scopes.length > 0 ? input.scopes : scopesOAuthPermitidos();

  await env.DB.prepare(
    `INSERT INTO oauth_clients (id, tenant_id, nombre, client_secret, redirect_uris, scopes, creada_por)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      clientId,
      input.tenantId,
      input.nombre,
      await sha256(clientSecret),
      JSON.stringify(input.redirectUris),
      JSON.stringify(scopes),
      input.creada_por
    )
    .run();

  await logEventForTenant(env, input.tenantId, 'oauth_cliente_creado', {
    payload: { clientId, nombre: input.nombre, redirectUris: input.redirectUris, scopes, creada_por: input.creada_por },
  });

  return {
    clientId,
    clientSecret,
    tenantId: input.tenantId,
    nombre: input.nombre,
    redirectUris: input.redirectUris,
    scopes,
  };
}

export async function getOAuthClient(env: Env, clientId: string): Promise<OAuthClientRow | null> {
  return env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ? LIMIT 1')
    .bind(clientId)
    .first<OAuthClientRow>();
}

/** Crea un código de autorización (un solo uso, ≤ 10 min). */
export async function createAuthorizationCode(
  env: Env,
  input: {
    clientId: string;
    tenantId: string;
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scopes: Scope[];
    audience: string;
  }
): Promise<string> {
  const code = `ac_${randomToken().slice(0, 32)}`;
  const expiresAt = new Date(Date.now() + TTL_AUTHORIZATION_CODE_SECONDS * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO oauth_authorization_codes (code, client_id, tenant_id, user_id, redirect_uri,
             code_challenge, code_challenge_method, scopes, audience, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      code, input.clientId, input.tenantId, input.userId, input.redirectUri,
      input.codeChallenge, input.codeChallengeMethod,
      JSON.stringify(input.scopes), input.audience, expiresAt
    )
    .run();

  return code;
}

/**
 * Valida el código y el verificador PKCE (S256, RFC 7636 §4.6).
 *
 * S256 real: code_challenge = base64url(SHA256(code_verifier)) sin padding.
 * Comparación en tiempo constante. Nunca se acepta verifier == challenge
 * (ese modo "plain" equivale a no tener PKCE: quien ve la URL de autorización
 * puede canjear un código robado).
 */
export async function validarAuthorizationCode(
  env: Env,
  code: string,
  codeVerifier: string,
  codeChallengeMethod: string = 'S256'
): Promise<{
  clientId: string;
  tenantId: string;
  userId: string;
  redirectUri: string;
  scopes: Scope[];
  audience: string;
} | null> {
  if (codeChallengeMethod !== 'S256') return null;

  const row = await env.DB.prepare(
    'SELECT * FROM oauth_authorization_codes WHERE code = ? AND used_at IS NULL LIMIT 1'
  )
    .bind(code)
    .first<AuthCodeRow>();
  if (!row) return null;

  const ahora = new Date().getTime();
  const exp = new Date(row.expires_at).getTime();
  if (!Number.isFinite(exp) || exp <= ahora) return null;

  if (row.code_challenge_method !== 'S256') return null;

  // code_challenge = base64url(SHA256(code_verifier)), sin padding.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const challenge = bytesToBase64UrlNoPad(new Uint8Array(digest));
  if (!timingSafeEqual(challenge, row.code_challenge)) return null;

  await env.DB.prepare(
    'UPDATE oauth_authorization_codes SET used_at = ? WHERE code = ?'
  ).bind(nowIso(), code).run();

  return {
    clientId: row.client_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    redirectUri: row.redirect_uri,
    scopes: JSON.parse(row.scopes ?? '[]') as Scope[],
    audience: row.audience,
  };
}

/** base64url sin padding. */
function bytesToBase64UrlNoPad(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Emite access token (corto) y refresh token (revocable). */
export async function emitirTokens(
  env: Env,
  input: {
    clientId: string;
    tenantId: string;
    userId: string;
    scopes: Scope[];
    audience: string;
  }
): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}> {
  const accessToken = `at_${randomToken().slice(0, 40)}`;
  const refreshToken = `rt_${randomToken().slice(0, 40)}`;
  const ahora = new Date().getTime();
  const accessExpires = new Date(ahora + TTL_ACCESS_TOKEN_SECONDS * 1000).toISOString();
  const refreshExpires = new Date(ahora + TTL_REFRESH_TOKEN_SECONDS * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO oauth_tokens (id, client_id, tenant_id, user_id, access_token,
             refresh_token, access_token_expires_at, refresh_token_expires_at, scopes, audience)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      newId('ot'), input.clientId, input.tenantId, input.userId,
      await sha256(accessToken), await sha256(refreshToken),
      accessExpires, refreshExpires,
      JSON.stringify(input.scopes), input.audience
    )
    .run();

  await logEventForTenant(env, input.tenantId, 'oauth_token_emitido', {
    payload: { clientId: input.clientId, scopes: input.scopes, audience: input.audience },
  });

  return { accessToken, refreshToken, expiresIn: TTL_ACCESS_TOKEN_SECONDS };
}

interface ValidToken {
  tenantId: string;
  userId: string;
  scopes: Scope[];
  audience: string;
  accessTokenHash: string;
}

/** Valida un access token (no revocado, no expirado). */
export async function validarAccessToken(
  env: Env,
  token: string
): Promise<ValidToken | null> {
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT * FROM oauth_tokens WHERE access_token = ? AND revoked_at IS NULL LIMIT 1`
  )
    .bind(tokenHash)
    .first<OAuthTokenRow>();
  if (!row) return null;

  const exp = new Date(row.access_token_expires_at).getTime();
  if (!Number.isFinite(exp) || exp <= new Date().getTime()) return null;

  return {
    tenantId: row.tenant_id,
    userId: row.user_id,
    scopes: JSON.parse(row.scopes ?? '[]') as Scope[],
    audience: row.audience,
    accessTokenHash: row.access_token ?? '',
  };
}

/** Reemplaza el refresh token por uno nuevo (rotación) y devuelve nuevo access token. */
export async function renovarAccessToken(
  env: Env,
  refreshToken: string
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number } | null> {
  const tokenHash = await sha256(refreshToken);
  const row = await env.DB.prepare(
    `SELECT * FROM oauth_tokens WHERE refresh_token = ? AND revoked_at IS NULL LIMIT 1`
  )
    .bind(tokenHash)
    .first<OAuthTokenRow>();
  if (!row) return null;
  const exp = new Date(row.refresh_token_expires_at ?? 0).getTime();
  if (!Number.isFinite(exp) || exp <= new Date().getTime()) return null;

  const ahora = new Date().getTime();
  const newAccess = `at_${randomToken().slice(0, 40)}`;
  const newRefresh = `rt_${randomToken().slice(0, 40)}`;
  const accessExpires = new Date(ahora + TTL_ACCESS_TOKEN_SECONDS * 1000).toISOString();
  const refreshExpires = new Date(ahora + TTL_REFRESH_TOKEN_SECONDS * 1000).toISOString();

  await env.DB.prepare(
    `UPDATE oauth_tokens SET access_token = ?, access_token_expires_at = ?,
             refresh_token = ?, refresh_token_expires_at = ?
     WHERE id = ?`
  )
    .bind(await sha256(newAccess), accessExpires, await sha256(newRefresh), refreshExpires, row.id)
    .run();

  return { accessToken: newAccess, refreshToken: newRefresh, expiresIn: TTL_ACCESS_TOKEN_SECONDS };
}

/** Revoca un token (access o refresh). */
export async function revocarToken(env: Env, token: string): Promise<boolean> {
  const tokenHash = await sha256(token);
  const result = await env.DB.prepare(
    `UPDATE oauth_tokens SET revoked_at = ? WHERE (access_token = ? OR refresh_token = ?) AND revoked_at IS NULL`
  )
    .bind(nowIso(), tokenHash, tokenHash)
    .run();
  return Boolean(result.success && (result.meta?.changes ?? 0) > 0);
}

/** Cliente OAuth por secreto (comparación de hash). */
export async function validarClientSecret(
  env: Env,
  clientId: string,
  clientSecret: string
): Promise<OAuthClientRow | null> {
  const client = await getOAuthClient(env, clientId);
  if (!client || client.revoked_at) return null;
  const coincide = await sha256(clientSecret) === client.client_secret;
  return coincide ? client : null;
}

/** Código aleatorio para state/nonce. */
export function stateToken(): string {
  return randomToken();
}

/**
 * Registro dinámico de clientes OAuth 2.1 (RFC 7591).
 * Devuelve client_id y client_secret (una sola vez).
 */
export async function registerOAuthClient(
  env: Env,
  input: {
    tenantId: string;
    nombre: string;
    redirect_uris: string[];
    scope?: string;
    client_name?: string;
    token_endpoint_auth_method?: string;
  }
): Promise<{
  client_id: string;
  client_secret: string;
  redirect_uris: string[];
  scope: string;
  client_name: string;
  token_endpoint_auth_method: string;
}> {
  const clientId = `cc_${newId('cc').slice(4)}`;
  const clientSecret = `cs_${randomToken().slice(0, 40)}`;
  const scopes = input.scope
    ? input.scope.split(' ').filter((s) => s.length > 0)
    : scopesOAuthPermitidos();
  const redirectUris = input.redirect_uris;

  await env.DB.prepare(
    `INSERT INTO oauth_clients (id, tenant_id, nombre, client_secret, redirect_uris, scopes, creada_por)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      clientId,
      input.tenantId,
      input.client_name ?? input.nombre,
      await sha256(clientSecret),
      JSON.stringify(redirectUris),
      JSON.stringify(scopes),
      'oauth-registro-dinamico'
    )
    .run();

  await logEventForTenant(env, input.tenantId, 'oauth_cliente_registrado', {
    payload: { clientId, nombre: input.client_name ?? input.nombre, redirectUris, scopes },
  });

  return {
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uris: redirectUris,
    scope: scopes.join(' '),
    client_name: input.client_name ?? input.nombre,
    token_endpoint_auth_method: input.token_endpoint_auth_method ?? 'client_secret_post',
  };
}

/**
 * Intersección de scopes: lo que el rol del usuario permite en ese tenant
 * ∩ lo que el cliente OAuth solicitó. Un 'viewer' no puede otorgar
 * messages:send aunque el cliente lo pida.
 */
export function interseccionScopes(
  rolScopes: Scope[],
  solicitados: Scope[],
  clientePermitidos: Scope[]
): Scope[] {
  const rolSet = new Set(rolScopes);
  const clienteSet = new Set(clientePermitidos);
  return solicitados.filter((s) => rolSet.has(s) && clienteSet.has(s));
}
