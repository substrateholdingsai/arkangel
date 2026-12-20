/**
 * Token anti-CSRF del consentimiento OAuth (POST /oauth/authorize).
 *
 * Formato: `<exp>.<hmac>`, con
 *   hmac = HMAC-SHA256(llave, "arkangel.oauth-consent.v1|<idSesion>|<client_id>|<exp>")
 *
 * · idSesion es el SHA-256 de la cookie `ark_session` (el mismo valor que
 *   auth_sessions.token_hash), así que el token solo vale para la sesión que
 *   abrió la pantalla de consentimiento.
 * · client_id ata el token al cliente que se está autorizando.
 * · exp es corto (CSRF_TTL_SEGUNDOS): un token viejo no sirve.
 *
 * La llave es `OAUTH_CSRF_SECRET` si está configurado; si no, se deriva de
 * `CHANNEL_CREDENTIALS_KEY` (secreto obligatorio del Worker) con una etiqueta
 * de dominio, de modo que nunca coincide con la llave de cifrado de canales.
 * Sin ninguno de los dos no se emite ni se acepta ningún token (falla cerrada).
 */

import type { Env } from '../types/env';

export const CSRF_TTL_SEGUNDOS = 10 * 60;

const ETIQUETA = 'arkangel.oauth-consent.v1';
const encoder = new TextEncoder();

function aHex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacHex(llave: Uint8Array | string, mensaje: string): Promise<string> {
  const crudo = typeof llave === 'string' ? encoder.encode(llave) : llave;
  const key = await crypto.subtle.importKey('raw', crudo, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return aHex(await crypto.subtle.sign('HMAC', key, encoder.encode(mensaje)));
}

/** Llave HMAC del token, o null si el Worker no tiene secreto con qué firmar. */
async function llaveCsrf(env: Env): Promise<string | null> {
  if (env.OAUTH_CSRF_SECRET) return env.OAUTH_CSRF_SECRET;
  if (!env.CHANNEL_CREDENTIALS_KEY) return null;
  return hmacHex(env.CHANNEL_CREDENTIALS_KEY, `${ETIQUETA}|derivacion`);
}

/** Id de sesión estable para el token: SHA-256 hex de la cookie ark_session. */
export async function idSesionDeCookie(cookieSesion: string): Promise<string> {
  return aHex(await crypto.subtle.digest('SHA-256', encoder.encode(cookieSesion)));
}

function iguales(a: string, b: string): boolean {
  let diferencia = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    diferencia |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diferencia === 0;
}

export async function firmarCsrfConsentimiento(
  env: Env,
  idSesion: string,
  clientId: string,
  ahoraSeg = Math.floor(Date.now() / 1000)
): Promise<string | null> {
  const llave = await llaveCsrf(env);
  if (!llave) return null;
  const exp = ahoraSeg + CSRF_TTL_SEGUNDOS;
  const mac = await hmacHex(llave, `${ETIQUETA}|${idSesion}|${clientId}|${exp}`);
  return `${exp}.${mac}`;
}

export type MotivoCsrf = 'ausente' | 'mal_formado' | 'vencido' | 'firma_invalida' | 'sin_secreto';

export async function verificarCsrfConsentimiento(
  env: Env,
  token: string,
  idSesion: string,
  clientId: string,
  ahoraSeg = Math.floor(Date.now() / 1000)
): Promise<{ ok: true } | { ok: false; motivo: MotivoCsrf }> {
  if (!token) return { ok: false, motivo: 'ausente' };
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token);
  if (!m) return { ok: false, motivo: 'mal_formado' };
  const exp = Number(m[1]);
  // Vencido, o con una expiración más lejana de lo que el servidor emite.
  if (exp <= ahoraSeg || exp > ahoraSeg + CSRF_TTL_SEGUNDOS) return { ok: false, motivo: 'vencido' };
  const llave = await llaveCsrf(env);
  if (!llave) return { ok: false, motivo: 'sin_secreto' };
  const esperado = await hmacHex(llave, `${ETIQUETA}|${idSesion}|${clientId}|${exp}`);
  return iguales(esperado, m[2]!) ? { ok: true } : { ok: false, motivo: 'firma_invalida' };
}
