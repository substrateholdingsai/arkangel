// WhatsApp API (Telnyx WhatsApp v2 con fallback Meta Graph)
import { bytesToHex, timingSafeEqual } from '../lib/crypto';
import { fetchJson } from '../lib/http';
import { logger } from '../lib/logger';
import { esSandbox } from '../lib/env';
import type { Env } from '../types/env';
import { parseTelnyxPayload } from './telnyx';
import {
  envioRef,
  isDryRun,
  mapProviderStatus,
  type ChannelAdapter,
  type InboundMessage,
  type ParsedInbound,
  type SendParams,
  type SendResult,
  type StatusUpdate,
} from './types';

const GRAPH_VERSION = 'v19.0';

/**
 * Verifica la firma HMAC-SHA256 de Meta (`X-Hub-Signature-256: sha256=<hex>`).
 * Devuelve `false` si el encabezado falta, no tiene prefijo `sha256=` o no coincide.
 */
export async function verifyWhatsAppSignature(
  appSecret: string,
  rawBody: string,
  signatureHeader: string | null | undefined
): Promise<boolean> {
  if (!appSecret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  if (!/^sha256=[0-9a-f]{64}$/i.test(trimmed)) return false;
  const providedHex = trimmed.slice('sha256='.length).toLowerCase();

  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(appSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
    const expectedHex = bytesToHex(new Uint8Array(sigBuf));
    return timingSafeEqual(expectedHex, providedHex);
  } catch {
    return false;
  }
}

interface MetaMessage {
  id?: string;
  status?: string;
  recipient_id?: string;
  timestamp?: string;
  errors?: Array<{ code?: number; title?: string; message?: string }>;
}

interface MetaValue {
  messaging_product?: string;
  metadata?: { display_phone_number?: string; phone_number_id?: string };
  contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
  messages?: MetaMessage[];
  statuses?: MetaMessage[];
}

export function parseWhatsAppPayload(payload: unknown): ParsedInbound {
  if (payload && typeof payload === 'object') {
    const raw = payload as Record<string, unknown>;
    // Si viene en formato de webhook de Telnyx
    if (raw.data && typeof raw.data === 'object') {
      const parsed = parseTelnyxPayload(payload);
      for (const msg of parsed.messages) {
        msg.channel = 'whatsapp';
      }
      for (const st of parsed.statuses) {
        st.channel = 'whatsapp';
      }
      return parsed;
    }
  }

  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];

  const entries =
    (payload as { entry?: Array<{ changes?: Array<{ value?: MetaValue }> }> })?.entry ?? [];

  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;

      for (const message of value.messages ?? []) {
        if (!message.id) continue;
        const contact = value.contacts?.[0];
        messages.push({
          channel: 'whatsapp',
          providerId: message.id,
          from: contact?.wa_id ?? '',
          body: extractText(message as unknown as Record<string, unknown>),
          receivedAt: message.timestamp
            ? new Date(Number(message.timestamp) * 1000).toISOString()
            : new Date().toISOString(),
          contactName: contact?.profile?.name,
          meta: { phone_number_id: value.metadata?.phone_number_id },
        });
      }

      for (const status of value.statuses ?? []) {
        if (!status.id) continue;
        statuses.push({
          channel: 'whatsapp',
          providerId: status.id,
          status: mapProviderStatus(status.status),
          meta: { recipient_id: status.recipient_id, errors: status.errors },
        });
      }
    }
  }

  return { messages, statuses };
}

function extractText(message: Record<string, unknown>): string {
  const type = message.type as string | undefined;
  if (type === 'text') {
    const text = message.text as { body?: string } | undefined;
    return text?.body ?? '';
  }
  if (type === 'button') {
    const button = message.button as { text?: string } | undefined;
    return button?.text ?? '';
  }
  if (type === 'interactive') {
    const interactive = message.interactive as { button_reply?: { title?: string } } | undefined;
    return interactive?.button_reply?.title ?? '';
  }
  if (typeof message.caption === 'string') return message.caption;
  return '';
}

export function isWhatsAppVerification(request: Request): boolean {
  const url = new URL(request.url);
  return (
    request.method === 'GET' &&
    url.searchParams.get('hub.mode') === 'subscribe' &&
    url.searchParams.has('hub.verify_token')
  );
}

export function whatsappChallengeResponse(
  request: Request,
  expectedToken: string
): Response | null {
  if (!isWhatsAppVerification(request)) return null;
  const url = new URL(request.url);
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge') ?? '';

  if (token !== expectedToken) {
    return new Response('Forbidden', { status: 403 });
  }
  return new Response(challenge, {
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
  });
}

/**
 * Cuerpo `template`/`text` del mensaje, común a Meta Graph y Telnyx.
 *
 * Orden de precedencia:
 *   1. `params.template` (plantilla elegida para este mensaje, comunicación general).
 *   2. Plantilla única del tenant (cobranza): el texto va como parámetro {{1}}.
 *   3. Texto libre (sólo respuestas, `meta.reply`).
 */
export function construirMensajeWhatsApp(
  params: SendParams,
  templateName?: string,
  templateLang?: string
): Record<string, unknown> {
  if (params.template) {
    return {
      type: 'template',
      template: {
        name: params.template.name,
        language: { code: params.template.lang || 'es_MX' },
        components: params.template.components,
      },
    };
  }
  const useTemplate = Boolean(templateName) && !params.meta?.reply;
  return useTemplate
    ? {
        type: 'template',
        template: {
          name: templateName,
          language: { code: templateLang ?? 'es_MX' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: params.body }] }],
        },
      }
    : { type: 'text', text: { body: params.body } };
}

async function sendMetaWhatsApp(
  token: string,
  phoneNumberId: string,
  env: Env,
  params: SendParams,
  templateName?: string,
  templateLang?: string
): Promise<SendResult> {
  const mensaje = construirMensajeWhatsApp(params, templateName, templateLang);
  const payload =
    mensaje.type === 'text'
      ? {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: params.to,
          type: 'text',
          text: { preview_url: false, body: params.body },
        }
      : {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: params.to,
          ...mensaje,
        };

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;
  const response = await fetchJson<{
    messages?: Array<{ id?: string }>;
    error?: { message?: string };
  }>(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
    idempotencyKey: params.idempotencyKey,
    retries: 1,
  });

  if (!response.ok) {
    const message = response.data?.error?.message ?? response.error ?? 'whatsapp_error';
    logger.error('WhatsApp send falló (Meta)', {
      caseId: params.caseId,
      campaignId: params.campaignId,
      error: message,
    });
    return { ok: false, channel: 'whatsapp', status: 'failed', error: message };
  }

  const providerId = response.data?.messages?.[0]?.id;
  logger.info('WhatsApp enviado vía Meta Graph', {
    caseId: params.caseId,
    campaignId: params.campaignId,
    providerId,
  });
  return { ok: true, channel: 'whatsapp', providerId, status: 'sent' };
}

export async function sendWhatsApp(env: Env, params: SendParams): Promise<SendResult> {
  // Fail-closed: solo credenciales propias del tenant, sin fallback a
  // TELNYX_API_KEY / TELNYX_WHATSAPP_FROM / TELNYX_FROM_NUMBER /
  // WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID.
  const wa = params.credentials?.whatsapp;
  const apiKey = wa?.api_key ?? wa?.token;
  const phoneNumberId = wa?.phone_number_id;
  const fromNumber = wa?.from_number ?? phoneNumberId;

  if (!apiKey || !fromNumber) {
    logger.error('Credenciales de WhatsApp incompletas para el tenant', { caseId: params.caseId });
    return {
      ok: false,
      channel: 'whatsapp',
      status: 'failed',
      error: 'WhatsApp no configurado para el tenant: falta api_key/token o from_number en tenant_channels',
    };
  }

  // En sandbox ningún adapter de canal hace red, pase lo que pase.
  if (esSandbox(env)) {
    logger.info('SANDBOX: red de canal desactivada', { channel: 'whatsapp', to: params.to, caseId: params.caseId });
    return {
      ok: true,
      channel: 'whatsapp',
      providerId: `sandbox_${envioRef(params)}`,
      status: 'sent',
    };
  }

  if (isDryRun(env, params.dryRun)) {
    logger.info('DRY_RUN whatsapp omitido', { to: params.to, caseId: params.caseId });
    return {
      ok: true,
      channel: 'whatsapp',
      providerId: `dry_run_${envioRef(params)}`,
      status: 'sent',
    };
  }

  const templateName = wa?.template_name;
  const templateLang = wa?.template_lang;

  // Si se configuró específicamente un token de Meta Graph (prefijo EAA) y el phone_number_id del tenant
  if (apiKey.startsWith('EAA') && phoneNumberId) {
    return sendMetaWhatsApp(
      apiKey,
      phoneNumberId,
      env,
      params,
      templateName,
      templateLang
    );
  }

  // Telnyx WhatsApp API v2
  const whatsappMessage = construirMensajeWhatsApp(params, templateName, templateLang);

  const payload = {
    from: fromNumber,
    to: params.to,
    whatsapp_message: whatsappMessage,
  };

  const url = 'https://api.telnyx.com/v2/messages/whatsapp';
  const response = await fetchJson<{
    data?: { id?: string; record_type?: string };
    errors?: Array<{ code?: string; title?: string; detail?: string }>;
  }>(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(payload),
    idempotencyKey: params.idempotencyKey,
    retries: 1,
  });

  if (!response.ok) {
    const message =
      response.data?.errors?.[0]?.detail ??
      response.data?.errors?.[0]?.title ??
      response.error ??
      'telnyx_whatsapp_error';
    logger.error('Telnyx WhatsApp send falló', { caseId: params.caseId, error: message });
    return { ok: false, channel: 'whatsapp', status: 'failed', error: message };
  }

  const providerId = response.data?.data?.id;
  logger.info('WhatsApp enviado vía Telnyx', { caseId: params.caseId, providerId });
  return { ok: true, channel: 'whatsapp', providerId, status: 'sent' };
}

export const whatsappAdapter: ChannelAdapter = {
  name: 'whatsapp',
  send: sendWhatsApp,
  parseInbound(rawBody: string): ParsedInbound {
    try {
      return parseWhatsAppPayload(JSON.parse(rawBody));
    } catch {
      return { messages: [], statuses: [] };
    }
  },
};
