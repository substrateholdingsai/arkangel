/**
 * Tokens firmados para el Portal de Autoservicio del Deudor.
 *
 * Enlaces de pago: HMAC-SHA256 sobre {tenantId, caseId, iat, expiracion}.
 * Máximo 7 días de vigencia. Fail-closed: sin token válido, no hay portal.
 *
 * Sesiones de verificación del titular: HMAC-SHA256 sobre {tenantId, caseId,
 * clientId, iat, expiracion} (30 min). Se persisten en KV y se consultan en
 * cada operación sensible (datos de pago, confirmación, documento).
 */

import { safeCompare } from './crypto';
import type { Env } from '../types/env';

const ENCODER = new TextEncoder();
const MAX_DIAS_VIGENCIA_ENLACE = 7;
const TOKEN_SESION_TTL_MS = 30 * 60 * 1000;

export interface ClaimEnlacePago {
  tenantId: string;
  caseId: string;
  iat: number;
  exp: number;
}

export interface ClaimSesionPortal {
  tenantId: string;
  caseId: string;
  clientId: string;
  iat: number;
  exp: number;
}

function base64UrlEncode(data: string | ArrayBuffer): string {
  let bytes: Uint8Array;
  if (typeof data === 'string') bytes = ENCODER.encode(data);
  else bytes = new Uint8Array(data);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i] ?? 0);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(input: string): string {
  let b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function hmacSha256Texto(texto: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
  const firma = await crypto.subtle.sign('HMAC', key, ENCODER.encode(texto));
  return `${base64UrlEncode(texto)}.${base64UrlEncode(firma)}`;
}

export function obtenerSecretoPortal(env: Env): string {
  return env.PORTAL_ENLACE_SECRET ?? env.CHANNEL_CREDENTIALS_KEY ?? 'portal-dev-cambio-en-produccion';
}

/**
 * Firma un enlace de pago temporal. `expDias` se clampea a 7 días máximos.
 */
export async function firmarTokenEnlacePago(
  env: Env,
  claim: { tenantId: string; caseId: string; expDias?: number }
): Promise<string> {
  const ahora = Math.floor(Date.now() / 1000);
  const expDias: number = Math.min(
    Math.max(claim.expDias ?? MAX_DIAS_VIGENCIA_ENLACE, 1),
    MAX_DIAS_VIGENCIA_ENLACE
  );
  const payload: ClaimEnlacePago = {
    tenantId: claim.tenantId,
    caseId: claim.caseId,
    iat: ahora,
    exp: ahora + expDias * 86400,
  };
  const texto = JSON.stringify(payload);
  const firma = await hmacSha256Texto(texto, obtenerSecretoPortal(env));
  return `${base64UrlEncode(texto)}.${firma}`;
}

/**
 * Verifica un enlace de pago. Retorna el claim si es válido y no expiró.
 */
export async function verificarTokenEnlacePago(
  env: Env,
  token: string
): Promise<ClaimEnlacePago | null> {
  const [textoB64, firmaB64] = String(token).split('.');
  if (!textoB64 || !firmaB64) return null;
  let payload: ClaimEnlacePago;
  try {
    payload = JSON.parse(base64UrlDecode(textoB64)) as ClaimEnlacePago;
  } catch {
    return null;
  }
  if (!payload.tenantId || !payload.caseId || !payload.iat || !payload.exp) return null;
  const ahora = Math.floor(Date.now() / 1000);
  if (payload.exp <= ahora) return null;
  if (payload.exp - payload.iat > MAX_DIAS_VIGENCIA_ENLACE * 86400) return null;
  const firmaEsperada = await hmacSha256Texto(textoB64, obtenerSecretoPortal(env));
  if (!safeCompare(firmaB64, firmaEsperada)) return null;
  return payload;
}

export async function firmarTokenSesionPortal(
  env: Env,
  claim: { tenantId: string; caseId: string; clientId: string }
): Promise<string> {
  const ahora = Math.floor(Date.now() / 1000);
  const payload: ClaimSesionPortal = {
    tenantId: claim.tenantId,
    caseId: claim.caseId,
    clientId: claim.clientId,
    iat: ahora,
    exp: ahora + Math.floor(TOKEN_SESION_TTL_MS / 1000),
  };
  const texto = JSON.stringify(payload);
  const firma = await hmacSha256Texto(texto, obtenerSecretoPortal(env));
  return `${base64UrlEncode(texto)}.${firma}`;
}

export async function verificarTokenSesionPortal(
  env: Env,
  token: string
): Promise<ClaimSesionPortal | null> {
  const [textoB64, firmaB64] = String(token).split('.');
  if (!textoB64 || !firmaB64) return null;
  let payload: ClaimSesionPortal;
  try {
    payload = JSON.parse(base64UrlDecode(textoB64)) as ClaimSesionPortal;
  } catch {
    return null;
  }
  if (!payload.tenantId || !payload.caseId || !payload.clientId || !payload.iat || !payload.exp)
    return null;
  const ahora = Math.floor(Date.now() / 1000);
  if (payload.exp <= ahora) return null;
  const firmaEsperada = await hmacSha256Texto(textoB64, obtenerSecretoPortal(env));
  if (!safeCompare(firmaB64, firmaEsperada)) return null;
  return payload;
}

export const CLAVE_KV_SESION_PORTAL = (caseId: string) => `portal:sesion:${caseId}`;
export const LIMITE_INTENTOS_CONFIRMACION = 5;
