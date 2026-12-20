// Resend API (email) — https://resend.com/docs/api-reference
import { fetchJson } from '../lib/http';
import { logger } from '../lib/logger';
import { esSandbox } from '../lib/env';
import type { Env } from '../types/env';
import {
  isDryRun,
  type ChannelAdapter,
  type InboundMessage,
  type ParsedInbound,
  type SendParams,
  type SendResult,
  type StatusUpdate,
} from './types';

const enc = new TextEncoder();

/**
 * Verifica la firma Svix de un webhook de Resend.
 *
 * Svix envía `Svix-Signature: v1,<base64sig> [v1,<base64sig> …]` (lista
 * separada por espacios). El signing secret es `whsec_<base64>`: se quita el
 * prefijo `whsec_` y el resto se decodifica de base64 a bytes para usarlo como
 * clave HMAC-SHA256. La firma es base64 (no hex) sobre
 * `${svix-id}.${svix-timestamp}.${rawBody}`. `svix-timestamp` va en segundos
 * (no milisegundos), y se rechazan timestamps con más de 300 segundos de
 * diferencia respecto al reloj actual.
 */
export async function verifySvixSignature(
  signingSecret: string,
  id: string,
  timestamp: string,
  payload: string,
  signatureHeader: string | null | undefined
): Promise<boolean> {
  if (!signingSecret || !id || !timestamp || !signatureHeader) return false;

  // El secreto de Svix tiene la forma whsec_<base64>.
  const secretoB64 =
    signingSecret.startsWith('whsec_') ? signingSecret.slice('whsec_'.length) : signingSecret;
  let claveBytes: Uint8Array;
  try {
    claveBytes = base64AAbytes(secretoB64);
  } catch {
    return false;
  }

  // Marca temporal (segundos): rechazar si está fuera de ±300 segundos.
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  const ahora = Math.floor(Date.now() / 1000);
  const tolerancia = 300;
  if (Math.abs(ahora - ts) > tolerancia) return false;

  const contenidoFirmado = `${id}.${timestamp}.${payload}`;

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      claveBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(contenidoFirmado));
    const expectedB64 = arrayABase64(new Uint8Array(sigBuf));

    // Svix-Signature: v1,<base64> [v1,<base64> …] (separado por espacios).
    const firmas = signatureHeader.trim().split(/\s+/);
    for (const firma of firmas) {
      const m = /^v1,(.+)$/i.exec(firma.trim());
      if (!m || !m[1]) continue;
      const provB64 = m[1].trim();
      if (timingSafeEqual(expectedB64, provB64)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function base64AAbytes(base64: string): Uint8Array {
  const binario = atob(base64);
  const bytes = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);
  return bytes;
}

function arrayABase64(bytes: Uint8Array): string {
  let binario = '';
  for (const b of bytes) binario += String.fromCharCode(b);
  return btoa(binario);
}

/**
 * Comparación en tiempo constante de dos strings (evita timing attacks).
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface ResendInbound {
  from?: string;
  to?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  envelope?: { from?: string };
  message_id?: string;
}

export function parseResendPayload(payload: unknown): ParsedInbound {
  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];

  const body = (payload ?? {}) as ResendInbound;
  if (!body.from || !body.text) return { messages, statuses };

  messages.push({
    channel: 'email',
    providerId: body.message_id ?? `resend_${Date.now()}`,
    from: body.envelope?.from ?? body.from,
    to: Array.isArray(body.to) ? body.to[0] : body.to,
    body: body.text,
    receivedAt: new Date().toISOString(),
    meta: { subject: body.subject ?? '' },
  });

  return { messages, statuses };
}

export async function sendResendEmail(env: Env, params: SendParams): Promise<SendResult> {
  // Fail-closed: solo credenciales propias del tenant, sin fallback a
  // RESEND_API_KEY / RESEND_FROM_EMAIL.
  const email = params.credentials?.email;
  const apiKey = email?.api_key;
  const fromEmail = email?.from_email;

  if (!apiKey || !fromEmail) {
    logger.error('Credenciales de email incompletas para el tenant', { caseId: params.caseId });
    return {
      ok: false,
      channel: 'email',
      status: 'failed',
      error: 'Email no configurado para el tenant: falta api_key o from_email en tenant_channels',
    };
  }

  // En sandbox ningún adapter de canal hace red, pase lo que pase.
  if (esSandbox(env)) {
    logger.info('SANDBOX: red de canal desactivada', { channel: 'email', to: params.to, caseId: params.caseId });
    return { ok: true, channel: 'email', providerId: `sandbox_${params.caseId ?? 'sin_ref'}`, status: 'sent' };
  }

  if (isDryRun(env, params.dryRun)) {
    logger.info('DRY_RUN resend omitido', { to: params.to, caseId: params.caseId });
    return { ok: true, channel: 'email', providerId: `dry_run_${params.caseId}`, status: 'sent' };
  }

  const url = 'https://api.resend.com/emails';
  const response = await fetchJson<{ id?: string; message?: string }>(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      from: fromEmail,
      to: [params.to],
      subject: params.subject ?? 'Recordatorio de pago',
      text: params.body,
      html: params.body.replace(/\n/g, '<br/>'),
      headers: { 'X-Arkangel-Case': params.caseId },
      tags: [{ name: 'case', value: params.caseId }],
    }),
    idempotencyKey: params.idempotencyKey,
    retries: 1,
  });

  if (!response.ok) {
    const message = response.data?.message ?? response.error ?? 'resend_error';
    logger.error('Resend send falló', { caseId: params.caseId, error: message });
    return { ok: false, channel: 'email', status: 'failed', error: message };
  }

  const providerId = response.data?.id;
  logger.info('Resend email enviado', { caseId: params.caseId, providerId });
  return { ok: true, channel: 'email', providerId, status: 'sent' };
}

export const resendAdapter: ChannelAdapter = {
  name: 'email',
  send: sendResendEmail,
  parseInbound(rawBody: string): ParsedInbound {
    try {
      return parseResendPayload(JSON.parse(rawBody));
    } catch {
      return { messages: [], statuses: [] };
    }
  },
};
