// Resend API (email) — https://resend.com/docs/api-reference
import { bytesToHex, timingSafeEqual } from '../lib/crypto';
import { fetchJson } from '../lib/http';
import { logger } from '../lib/logger';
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
 * Verifica la firma Svix de un webhook (`Svix-Signature: v1=<hex>`).
 * Svix firma `id.timestamp.payload` con HMAC-SHA256 sobre el signing secret.
 */
export async function verifySvixSignature(
  signingSecret: string,
  id: string,
  timestamp: string,
  payload: string,
  signatureHeader: string | null | undefined
): Promise<boolean> {
  if (!signingSecret || !id || !timestamp || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  const m = /^v1=([0-9a-f]{64})$/i.exec(trimmed);
  if (!m || !m[1]) return false;
  const providedHex = m[1].toLowerCase();
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(signingSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign(
      'HMAC',
      key,
      enc.encode(`${id}.${timestamp}.${payload}`)
    );
    const expectedHex = bytesToHex(new Uint8Array(sigBuf));
    return timingSafeEqual(expectedHex, providedHex);
  } catch {
    return false;
  }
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
