/**
 * Tokens firmados para el Portal de Autoservicio del Deudor.
 *
 * Enlaces de pago: HMAC-SHA256 sobre el base64url del payload {tenantId, caseId, iat, expiracion}.
 * Máximo 7 días de vigencia. Fail-closed: sin token válido, no hay portal.
 *
 * Sesiones de verificación del titular: HMAC-SHA256 sobre el base64url del payload
 * {tenantId, caseId, clientId, iat, expiracion} (30 min). Se persisten en KV y se
 * consultan en cada operación sensible (datos de pago, confirmación, documento).
 *
 * Formato del token: `${base64url(payload)}.${base64url(hmac)}`. Se firma y se
 * verifica sobre la misma cadena (el base64url del payload). `safeCompare` se
 * espera siempre: es async y una Promise sin await es siempre truthy.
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

/** Devuelve solo la firma HMAC-SHA256 (base64url), nunca el texto. */
async function hmacSha256Firma(texto: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
  const firma = await crypto.subtle.sign('HMAC', key, ENCODER.encode(texto));
  return base64UrlEncode(firma);
}

/**
 * Secreto para firmar enlaces y sesiones del portal.
 *
 * Fail-closed: sin PORTAL_ENLACE_SECRET el portal no opera. No hay respaldos
 * con CHANNEL_CREDENTIALS_KEY ni cadenas fijas: eso permitiría falsificar tokens
 * con claves que otros componentes conocen.
 */
export function obtenerSecretoPortal(env: Env): string {
  const secreto = env.PORTAL_ENLACE_SECRET;
  if (!secreto) {
    throw new Error('PORTAL_ENLACE_SECRET no configurado: el portal de autoservicio no puede operar.');
  }
  return secreto;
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
  const textoB64 = base64UrlEncode(JSON.stringify(payload));
  const firma = await hmacSha256Firma(textoB64, obtenerSecretoPortal(env));
  return `${textoB64}.${firma}`;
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
  const firmaEsperada = await hmacSha256Firma(textoB64, obtenerSecretoPortal(env));
  if (!(await safeCompare(firmaB64, firmaEsperada))) return null;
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
  const textoB64 = base64UrlEncode(JSON.stringify(payload));
  const firma = await hmacSha256Firma(textoB64, obtenerSecretoPortal(env));
  return `${textoB64}.${firma}`;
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
  const firmaEsperada = await hmacSha256Firma(textoB64, obtenerSecretoPortal(env));
  if (!(await safeCompare(firmaB64, firmaEsperada))) return null;
  return payload;
}

export const CLAVE_KV_SESION_PORTAL = (caseId: string) => `portal:sesion:${caseId}`;
export const LIMITE_INTENTOS_CONFIRMACION = 5;

export const LIMITE_INTENTOS_VERIFICACION = 5;
export const VENTANA_VERIFICACION_MIN = 30;
export const BLOQUEO_VERIFICACION_MIN = 60;

export const CLAVE_KV_INTENTOS_VERIFICACION = (caseId: string) => `portal:verify_intentos:${caseId}`;
export const CLAVE_KV_BLOQUEO_VERIFICACION = (caseId: string) => `portal:verify_bloqueo:${caseId}`;
