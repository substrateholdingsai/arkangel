import { Hono } from 'hono';
import { parseCobreWebhook, verifyCobreHmac } from '../channels/cobre';
import { parseConektaWebhook, verifyConektaDigest } from '../channels/conekta';
import { parseResendPayload, verifySvixSignature } from '../channels/resend';
import { parseTelnyxPayload } from '../channels/telnyx';
import {
  isTelnyxVoiceEvent,
  parseTelnyxVoiceEvent,
  processTelnyxVoiceEvent,
  type TelnyxCallConfig,
} from '../channels/telnyxVoice';
import {
  parseWhatsAppPayload,
  verifyWhatsAppSignature,
  whatsappChallengeResponse,
} from '../channels/whatsapp';
import { verifyEd25519 } from '../lib/crypto';
import { logger } from '../lib/logger';
import type { AuthVars } from '../auth/middleware';
import type { Env } from '../types/env';
import { handleInbound } from '../orquestacion/inbound';
import { updateMessageStatus } from '../services/mensajes';
import { actualizarEstadoEnvio, procesarInboundOptOut } from '../services/comunicacion';
import { normalizePhone } from '../lib/phone';
import { reconcilePayment } from '../services/pagos';
import {
  getTenantByProviderAccountId,
  getTenantByEmailRouting,
  listTenantChannels,
} from '../tenancy/repository';
import { resolveTenantContext, resolveTenantIdForInbound } from '../tenancy/context';
import type { ChannelSetting } from '../channels/types';

export const webhooks = new Hono<{ Bindings: Env; Variables: AuthVars }>();

async function processParsed(
  env: Env,
  parsed: {
    messages: import('../channels/types').InboundMessage[];
    statuses: import('../channels/types').StatusUpdate[];
  }
): Promise<void> {
  for (const status of parsed.statuses) {
    await updateMessageStatus(env, status.providerId, status.status);
    await actualizarEstadoEnvio(env, status.providerId, status.status);
  }

  for (const message of parsed.messages) {
    try {
      // El tenant se deduce del enrutado del proveedor, no de lo que diga el
      // cliente: es lo que evita que un deudor de la empresa A se atribuya a la B.
      message.tenantId = await resolveTenantIdForInbound(env, message);

      // Verificación prioritaria de solicitud de baja (Opt-out anti-spam)
      const phone = normalizePhone(message.from) ?? message.from;
      const optOut = await procesarInboundOptOut(env, phone, message.body, message.tenantId);
      if (optOut.handled) {
        logger.info('Opt-out procesado desde webhook inbound', {
          contacto: phone,
          tenantsAfectados: optOut.tenantsAfectados,
        });
      }

      await handleInbound(env, message);
    } catch (error) {
      logger.error('Error procesando inbound', {
        channel: message.channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Credenciales de verificación de webhook de un tenant para un canal.
 *
 * El secreto se lee de `credentials.<canal>.webhook_secret` de
 * `tenant_channels` (cifrado en reposo): la llave pública Ed25519 de Telnyx
 * o el app secret de Meta (WhatsApp), y los equivalentes de Cobre/Conekta.
 */
/**
 * Credenciales de verificación de webhook de un tenant para un canal.
 *
 * El secreto se lee de `credentials.<canal>.webhook_secret` de
 * `tenant_channels` (cifrado en reposo). Cuando `providerAccountId` se
 * proporciona (WhatsApp/SMS, enrutado por número o perfil) se requiere
 * coincidencia; para Cobre/Conekta se omite porque la CLABE es de contrato,
 * no el identificador de enrutado del canal, y el tenant ya se resolvió por
 * CLABE en `contracts`.
 */
async function secretoWebhookDelTenant(
  env: Env,
  tenantId: string,
  canal: ChannelSetting,
  providerAccountId?: string
): Promise<string | null> {
  try {
    const canales = await listTenantChannels(env, tenantId);
    const fila = canales.find(
      (c) =>
        c.channel === canal &&
        c.status === 'active' &&
        (providerAccountId === undefined || c.provider_account_id === providerAccountId)
    );
    if (!fila?.credentials) return null;
    const credenciales: Record<string, unknown> | undefined =
      fila.credentials[canal as keyof typeof fila.credentials];
    const secreto =
      credenciales && typeof credenciales === 'object'
        ? (credenciales as Record<string, unknown>).webhook_secret
        : undefined;
    return typeof secreto === 'string' && secreto.trim() ? secreto.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resuelve el tenant de un webhook entrante a partir del identificador de
 * enrutado del proveedor (phone_number_id de Meta, messaging_profile_id de
 * Telnyx, número de teléfono o dominio receptor). Nunca se confía en un
 * tenant_id que envíe el cliente.
 */
async function tenantPorRuteo(
  env: Env,
  canal: ChannelSetting,
  routingId: string
): Promise<{ tenantId: string } | null> {
  if (!routingId) return null;
  const tenant = await getTenantByProviderAccountId(env, canal, routingId);
  return tenant ? { tenantId: tenant.id } : null;
}

/** phone_number_id de Meta (WhatsApp Cloud API) o número destino / messaging_profile_id de Telnyx. */
function routingIdDeWhatsapp(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null;
  const root = json as Record<string, unknown>;

  // Meta Graph: entry[].changes[].value.metadata.phone_number_id
  const entries = root.entry as
    | Array<{
        changes?: Array<{
          value?: { metadata?: { phone_number_id?: string } };
        }>;
      }>
    | undefined;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        const id = change?.value?.metadata?.phone_number_id;
        if (typeof id === 'string' && id.trim()) return id.trim();
      }
    }
  }

  // Telnyx v2: dirección del evento. outbound → from (quien envía),
  // inbound → to[0].phone_number (quien recibe). Fallback a
  // messaging_profile_id.
  const data = root.data as
    | {
        payload?: {
          to?: Array<{ phone_number?: string }> | { phone_number?: string } | null;
          from?: { phone_number?: string } | string | null;
          direction?: 'inbound' | 'outbound';
          messaging_profile_id?: string;
        };
      }
    | undefined;
  const payload = data?.payload;
  if (payload) {
    const direccion =
      typeof payload.direction === 'string' ? payload.direction : undefined;
    const from =
      payload.from && typeof payload.from === 'object'
        ? (payload.from as { phone_number?: string }).phone_number
        : typeof payload.from === 'string'
          ? payload.from
          : undefined;
    const to = payload.to;
    let toNumber: string | undefined;
    if (Array.isArray(to)) toNumber = to[0]?.phone_number;
    else if (to && typeof to === 'object') toNumber = (to as { phone_number?: string }).phone_number;

    if (direccion === 'outbound') {
      if (typeof from === 'string' && from.trim()) return from.trim();
    } else if (direccion === 'inbound') {
      if (typeof toNumber === 'string' && toNumber.trim()) return toNumber.trim();
    } else {
      // Sin dirección explícita: mantener el enrutado previo por to[0].
      if (typeof toNumber === 'string' && toNumber.trim()) return toNumber.trim();
    }
    if (typeof payload.messaging_profile_id === 'string' && payload.messaging_profile_id.trim()) {
      return payload.messaging_profile_id.trim();
    }
  }
  return null;
}

function routingIdDeTelnyxSms(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null;
  const root = json as Record<string, unknown>;
  const data = root.data as { payload?: Record<string, unknown> } | undefined;
  const payload = data?.payload;
  if (!payload) return null;

  // provider_account_id de las filas SMS es messaging_profile_id (lo guarda el
  // API de settings). Se prefiere porque está presente en ambas direcciones;
  // el número de teléfono solo se usa como fallback.
  const id = payload.messaging_profile_id ?? (root as { messaging_profile_id?: string }).messaging_profile_id;
  if (typeof id === 'string' && id.trim()) return id.trim();

  const direccion =
    typeof payload.direction === 'string' ? payload.direction : undefined;
  const from =
    payload.from && typeof payload.from === 'object'
      ? (payload.from as { phone_number?: string }).phone_number
      : typeof payload.from === 'string'
        ? payload.from
        : undefined;
  const to = payload.to;
  let toNumber: string | undefined;
  if (Array.isArray(to)) toNumber = to[0]?.phone_number;
  else if (to && typeof to === 'object') toNumber = (to as { phone_number?: string }).phone_number;

  // Dirección del evento: outbound → from (quien envía), inbound → to (quien recibe).
  if (direccion === 'outbound') {
    if (typeof from === 'string' && from.trim()) return from.trim();
  } else if (direccion === 'inbound') {
    if (typeof toNumber === 'string' && toNumber.trim()) return toNumber.trim();
  }
  return null;
}

// ── WhatsApp (Telnyx API v2 / Meta Graph) ──────────────────────────────────
webhooks.get('/whatsapp', (c) => {
  const verifyToken = c.env.WHATSAPP_VERIFY_TOKEN;
  if (!verifyToken) return c.text('ok');
  const response = whatsappChallengeResponse(c.req.raw, verifyToken);
  return response ?? c.text('ok');
});

webhooks.post('/whatsapp', async (c) => {
  const raw = await c.req.text();
  const json = safeJson(raw);

  // 1. Resolver el tenant por el número/ID de destino, antes de verificar nada.
  const routingId = routingIdDeWhatsapp(json);
  if (!routingId) {
    logger.warn('Webhook de WhatsApp sin routing identificable: se rechaza');
    return c.json({ error: 'routing_no_identificado' }, 401);
  }
  const resuelto = await tenantPorRuteo(c.env, 'whatsapp', routingId);
  if (!resuelto) {
    logger.warn('Webhook de WhatsApp sin tenant conocido: se rechaza', { routingId });
    return c.json({ error: 'tenant_desconocido' }, 401);
  }

  // 2. Verificar la firma con el secreto de ESE tenant (nunca con uno global).
  const secreto = await secretoWebhookDelTenant(
    c.env,
    resuelto.tenantId,
    'whatsapp',
    routingId
  );
  if (!secreto) {
    logger.warn('Webhook de WhatsApp: tenant sin secreto de verificación', {
      tenantId: resuelto.tenantId,
      routingId,
    });
    return c.json({ error: 'webhook_not_configured' }, 503);
  }

  const telnyxSig = c.req.header('telnyx-signature-ed25519');
  const telnyxTs = c.req.header('telnyx-timestamp');

  if (telnyxSig || telnyxTs) {
    if (!telnyxSig || !telnyxTs) return c.json({ error: 'missing_signature' }, 401);
    const valid = await verifyEd25519(secreto, telnyxSig, telnyxTs, raw);
    if (!valid) {
      logger.warn('Firma Ed25519 de Telnyx WhatsApp inválida para el tenant', {
        tenantId: resuelto.tenantId,
        routingId,
      });
      return c.json({ error: 'invalid_signature' }, 401);
    }
  } else {
    const signature = c.req.header('x-hub-signature-256');
    if (!signature) return c.json({ error: 'missing_signature' }, 401);
    const valid = await verifyWhatsAppSignature(secreto, raw, signature);
    if (!valid) {
      logger.warn('Firma HMAC de Meta WhatsApp inválida para el tenant', {
        tenantId: resuelto.tenantId,
        routingId,
      });
      return c.json({ error: 'invalid_signature' }, 401);
    }
  }

  const parsed = parseWhatsAppPayload(json);
  await processParsed(c.env, parsed);
  return c.json({ ok: true });
});

// ── Telnyx (SMS y WhatsApp) ───────────────────────────────────────────
webhooks.post('/telnyx', async (c) => {
  const raw = await c.req.text();
  const json = safeJson(raw);

  if (isTelnyxVoiceEvent(json)) {
    const voiceEvent = parseTelnyxVoiceEvent(json);
    if (voiceEvent) {
      // Voz: dirección del evento. outbound → from (quien llama), inbound → to
      // (quien recibe la llamada en el número del tenant).
      const direccion = voiceEvent.direction === 'outbound' ? voiceEvent.from : voiceEvent.to;
      const routingId = direccion ?? voiceEvent.connectionId;
      if (!routingId) {
        logger.warn('Webhook de voz de Telnyx sin número ni connection_id: se rechaza');
        return c.json({ error: 'routing_no_identificado' }, 401);
      }
      // Para voz se prefiere el connection_id (credenciales.voice.connection_id)
      // antes que el número de teléfono.
      let resuelto = null;
      if (voiceEvent.connectionId) {
        resuelto = await tenantPorRuteo(c.env, 'voice', voiceEvent.connectionId);
      }
      if (!resuelto && routingId !== voiceEvent.connectionId) {
        resuelto = await tenantPorRuteo(c.env, 'voice', routingId);
      }
      if (!resuelto) {
        logger.warn('Webhook de voz de Telnyx sin tenant conocido: se rechaza', {
          to: voiceEvent.to,
          from: voiceEvent.from,
          connection_id: voiceEvent.connectionId,
        });
        return c.json({ error: 'tenant_desconocido' }, 401);
      }

      // El secreto de verificación se busca con el mismo identificador de
      // enrutado que resolvió al tenant: connection_id (provider_account_id de
      // la fila voice) cuando la resolución fue por connection_id, o el número
      // de teléfono en caso contrario. Usar el teléfono aquí falla porque
      // provider_account_id de voice es el connection_id, no el número.
      const providerAccountId = voiceEvent.connectionId ? voiceEvent.connectionId : routingId;
      const secreto = await secretoWebhookDelTenant(
        c.env,
        resuelto.tenantId,
        'voice',
        providerAccountId
      );
      if (!secreto) {
        logger.warn('Webhook de voz: tenant sin secreto de verificación', {
          tenantId: resuelto.tenantId,
          routingId: providerAccountId,
        });
        return c.json({ error: 'webhook_not_configured' }, 503);
      }
      const signature = c.req.header('telnyx-signature-ed25519');
      const timestamp = c.req.header('telnyx-timestamp');
      if (!signature || !timestamp) return c.json({ error: 'missing_signature' }, 401);
      const valid = await verifyEd25519(secreto, signature, timestamp, raw);
      if (!valid) {
        logger.warn('Firma de Telnyx voz inválida para el tenant', {
          tenantId: resuelto.tenantId,
        });
        return c.json({ error: 'invalid_signature' }, 401);
      }

      // Cargar las credenciales de voz del tenant y pasarlas como override a
      // cada acción de llamada (startAIAssistant, bridgeCall, hangupCall...).
      const canalesVoz = await listTenantChannels(c.env, resuelto.tenantId);
      const filaVoz = canalesVoz.find((c) => c.channel === 'voice' && c.status === 'active');
      const credsVoz = filaVoz?.credentials?.voice;
      const voiceOverride: TelnyxCallConfig = {
        apiKey: credsVoz?.api_key,
        fromNumber: credsVoz?.from_number,
        connectionId: credsVoz?.connection_id,
        assistantId: credsVoz?.assistant_id,
        escalationNumber: credsVoz?.escalation_number,
      };

      await processTelnyxVoiceEvent(c.env, voiceEvent, voiceOverride);
    }
    return c.json({ ok: true, type: 'voice' });
  }

  const routingId = routingIdDeTelnyxSms(json);
  if (!routingId) {
    logger.warn('Webhook de Telnyx sin routing identificable: se rechaza');
    return c.json({ error: 'routing_no_identificado' }, 401);
  }
  const resuelto = await tenantPorRuteo(c.env, 'sms', routingId);
  if (!resuelto) {
    logger.warn('Webhook de Telnyx sin tenant conocido: se rechaza', { routingId });
    return c.json({ error: 'tenant_desconocido' }, 401);
  }

  const secreto = await secretoWebhookDelTenant(c.env, resuelto.tenantId, 'sms', routingId);
  if (!secreto) {
    logger.warn('Webhook de Telnyx: tenant sin secreto de verificación', {
      tenantId: resuelto.tenantId,
      routingId,
    });
    return c.json({ error: 'webhook_not_configured' }, 503);
  }

  const signature = c.req.header('telnyx-signature-ed25519');
  const timestamp = c.req.header('telnyx-timestamp');
  if (!signature || !timestamp) return c.json({ error: 'missing_signature' }, 401);
  const valid = await verifyEd25519(secreto, signature, timestamp, raw);
  if (!valid) {
    logger.warn('Firma de Telnyx inválida para el tenant', {
      tenantId: resuelto.tenantId,
      routingId,
    });
    return c.json({ error: 'invalid_signature' }, 401);
  }

  const parsed = parseTelnyxPayload(json);
  await processParsed(c.env, parsed);
  return c.json({ ok: true, type: 'messaging' });
});

// ── Resend (email entrante) ────────────────────────────────────────────
webhooks.post('/resend', async (c) => {
  const contentType = c.req.header('content-type') ?? '';
  const rawBody = await c.req.text();

  let from = '';
  let toCandidatos: string[] = [];
  let subject = '';
  let text = '';
  let html = '';

  const esMultipart = contentType.includes('multipart/form-data');
  const esUrlEncoded = contentType.includes('application/x-www-form-urlencoded');

  if (esMultipart || esUrlEncoded) {
    const form =
      esMultipart ? await c.req.formData() : new URLSearchParams(rawBody);
    const get = (name: string) => {
      const v = form.get(name);
      return typeof v === 'string' ? v : '';
    };
    from = get('from');
    const toRaw = get('to');
    toCandidatos = toRaw ? [toRaw] : [];
    subject = get('subject');
    text = get('text');
    html = get('html');
  } else {
    const json = safeJson(rawBody);
    from = typeof (json as { from?: unknown })?.from === 'string' ? (json as { from: string }).from : '';
    const toRaw = (json as { to?: unknown })?.to;
    if (Array.isArray(toRaw)) {
      toCandidatos = toRaw.filter((t): t is string => typeof t === 'string');
    } else if (typeof toRaw === 'string') {
      toCandidatos = [toRaw];
    }
    // data.to de Resend (objeto envuelto)
    const dataTo = (json as { data?: { to?: unknown } })?.data?.to;
    if (Array.isArray(dataTo)) {
      toCandidatos.push(...dataTo.filter((t): t is string => typeof t === 'string'));
    } else if (typeof dataTo === 'string') {
      toCandidatos.push(dataTo);
    }
    subject = typeof (json as { subject?: unknown })?.subject === 'string' ? (json as { subject: string }).subject : '';
    text = typeof (json as { text?: unknown })?.text === 'string' ? (json as { text: string }).text : '';
    html = typeof (json as { html?: unknown })?.html === 'string' ? (json as { html: string }).html : '';
  }

  // Resolver el tenant por la primera dirección de destino que enrute a un
  // tenant conocido. Nunca hay fallback a un tenant por defecto.
  let tenantId: string | null = null;
  let toResuelto = '';
  for (const candidato of toCandidatos) {
    if (!candidato) continue;
    const candidatoTenant = await getTenantByEmailRouting(c.env, candidato);
    if (candidatoTenant) {
      tenantId = candidatoTenant;
      toResuelto = candidato;
      break;
    }
  }
  if (!tenantId) {
    logger.warn('Webhook de Resend: destinatario desconocido: se rechaza', {
      to: toCandidatos.join(', ') || '<vacío>',
    });
    return c.json({ error: 'destinatario_desconocido' }, 401);
  }

  const parsed = parseResendPayload({
    from,
    to: toResuelto,
    subject,
    text,
    html,
  });

  // Verificar la firma Svix con el secreto de email de ESE tenant.
  const secreto = await secretoWebhookDelTenant(c.env, tenantId, 'email');
  if (!secreto) {
    logger.warn('Webhook de Resend: tenant sin secreto de verificación', { tenantId });
    return c.json({ error: 'webhook_not_configured' }, 503);
  }
  const svixSignature = c.req.header('svix-signature');
  const svixId = c.req.header('svix-id') ?? '';
  const svixTimestamp = c.req.header('svix-timestamp') ?? '';
  const valido = await verifySvixSignature(secreto, svixId, svixTimestamp, rawBody, svixSignature);
  if (!valido) {
    logger.warn('Firma Svix de Resend inválida para el tenant', { tenantId });
    return c.json({ error: 'invalid_signature' }, 401);
  }

  await processParsed(c.env, parsed);
  return c.json({ ok: true });
});

// ── Cobre (Cash-In SPEI / CLABEs Virtuales) ───────────────────────────
webhooks.post('/cobre', async (c) => {
  const raw = await c.req.text();
  const payment = parseCobreWebhook(safeJson(raw));

  if (!payment) {
    return c.json({ ok: true, ignored: true });
  }

  if (!payment.clabe) {
    // No se logra el payload completo (no verificado): solo el id de evento,
    // si lo trae.
    const eventoId = (safeJson(raw) as { id?: string })?.id ?? '<desconocido>';
    logger.warn('Webhook de Cobre sin CLABE: no se puede resolver el tenant', {
      evento_id: eventoId,
    });
    return c.json({ error: 'clabe_requerida' }, 400);
  }

  // 1. Resolver el tenant dueño de la CLABE virtual en contracts (nunca metadata).
  let tenantId: string | undefined;
  try {
    const row = await c.env.DB.prepare(
      'SELECT tenant_id FROM contracts WHERE clabe = ? ORDER BY updated_at DESC LIMIT 1'
    )
      .bind(payment.clabe)
      .first<{ tenant_id: string }>();
    if (row?.tenant_id) tenantId = row.tenant_id;
  } catch {
    /* no hay fallback al tenant por defecto */
  }
  if (!tenantId) {
    logger.warn('Webhook de Cobre: CLABE sin tenant conocido: se rechaza', {
      clabe: payment.clabe,
    });
    return c.json({ error: 'tenant_desconocido' }, 401);
  }

  // 2. Verificar con el secreto de ESE tenant (never con COBRE_WEBHOOK_SECRET global).
  const secreto = await secretoWebhookDelTenant(c.env, tenantId, 'cobre');
  if (!secreto) {
    logger.warn('Webhook de Cobre: tenant sin secreto de verificación', { tenantId });
    return c.json({ error: 'webhook_not_configured' }, 503);
  }
  const sig = c.req.header('x-cobre-signature') ?? c.req.header('cobre-signature') ?? '';
  if (!sig) return c.json({ error: 'missing_signature' }, 401);
  const valid = await verifyCobreHmac(secreto, raw, sig);
  if (!valid) {
    logger.warn('Firma HMAC de Cobre inválida para el tenant', { tenantId });
    return c.json({ error: 'invalid_signature' }, 401);
  }

  const ctx = await resolveTenantContext(c.env, { tenantId });
  const result = await reconcilePayment(ctx, payment);

  logger.info('Webhook de Cobre procesado', {
    tenantId: ctx.tenantId,
    status: result.status,
    clabe: payment.clabe,
    amountCents: payment.amountCents,
    trackingKey: payment.trackingKey,
  });

  return c.json({ ok: true, result });
});

// ── Conekta (SPEI CLABE / OXXO Pay · `order.paid` & `charge.paid`) ─────
webhooks.post('/conekta', async (c) => {
  const raw = await c.req.text();
  const parsedJson = safeJson(raw);
  const payment = parseConektaWebhook(parsedJson);
  if (!payment) {
    logger.warn('Webhook de Conekta sin payload reconocible: se ignora');
    return c.json({ ok: true, ignored: true });
  }
  if (!payment.clabe) {
    const eventoId = (safeJson(raw) as { id?: string })?.id ?? '<desconocido>';
    logger.warn('Webhook de Conekta sin CLABE: no se puede resolver el tenant', {
      evento_id: eventoId,
    });
    return c.json({ error: 'clabe_requerida' }, 400);
  }

  // 1. Resolver el tenant por CLABE en contracts (fuente de verdad). Nunca se
  // usa metadata.tenant_id del payload (no verificado) para resolver el tenant.
  let tenantId: string | undefined;
  try {
    const row = await c.env.DB.prepare(
      'SELECT tenant_id FROM contracts WHERE clabe = ? ORDER BY updated_at DESC LIMIT 1'
    )
      .bind(payment.clabe)
      .first<{ tenant_id: string }>();
    if (row?.tenant_id) tenantId = row.tenant_id;
  } catch {
    /* no hay fallback al tenant por defecto */
  }
  if (!tenantId) {
    const eventoId = (safeJson(raw) as { id?: string })?.id ?? '<desconocido>';
    logger.warn('Webhook de Conekta: CLABE sin tenant conocido: se rechaza', {
      evento_id: eventoId,
    });
    return c.json({ error: 'tenant_desconocido' }, 401);
  }

  // 2. Verificar con el secreto de ESE tenant (never con CONEKTA_WEBHOOK_PUBLIC_KEY global).
  const secreto = await secretoWebhookDelTenant(c.env, tenantId, 'conekta');
  if (!secreto) {
    logger.warn('Webhook de Conekta: tenant sin secreto de verificación', { tenantId });
    return c.json({ error: 'webhook_not_configured' }, 503);
  }
  const digest = c.req.header('digest') ?? c.req.header('DIGEST') ?? '';
  if (!digest) return c.json({ error: 'missing_digest' }, 401);
  const valid = await verifyConektaDigest(secreto, raw, digest);
  if (!valid) {
    logger.warn('Firma RSA DIGEST de Conekta inválida para el tenant', { tenantId });
    return c.json({ error: 'invalid_digest' }, 401);
  }

  const ctx = await resolveTenantContext(c.env, { tenantId });
  const result = await reconcilePayment(ctx, payment);

  logger.info('Webhook de Conekta procesado', {
    tenantId: ctx.tenantId,
    status: result.status,
    clabe: payment.clabe,
    amountCents: payment.amountCents,
    trackingKey: payment.trackingKey,
  });

  return c.json({ ok: true, result });
});

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
