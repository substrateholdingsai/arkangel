import { classifyInbound, draftReply } from '../ai/agent';
import type { InboundMessage } from '../channels/types';
import { configLegal, assertTenantListoParaOperar } from '../legal/config';
import { enviarConCumplimiento } from '../legal/despacho';
import { IdempotencyKey, reserveOnceConLegado } from '../lib/idempotencia';
import { logger } from '../lib/logger';
import { normalizePhone } from '../lib/phone';
import type { Env } from '../types/env';
import { findClientsByContact, findOpenCase, markDoNotDisturb } from '../services/clientes';
import { nowIso } from '../services/db';
import { updateCase } from '../services/casos';
import { listPendingDebts, markDebtStatus } from '../services/deudas';
import {
  actualizarMetaMensaje,
  recordMessage,
} from '../services/mensajes';
import { recordPromise } from '../services/promesas';
import { logEvent } from '../services/eventos';
import { resolveTenantContext } from '../tenancy/context';
import type { TenantContext } from '../tenancy/types';

export interface InboundResult {
  handled: boolean;
  reason?: string;
  intent?: string;
  replied?: boolean;
}

/**
 * Procesa un mensaje entrante: registra, clasifica con IA, actualiza el caso
 * y responde por el mismo canal cuando la confianza es suficiente.
 */
export async function handleInbound(env: Env, inbound: InboundMessage): Promise<InboundResult> {
  const ctx = await resolveTenantContext(env, { tenantId: inbound.tenantId });
  const dedupeKey = IdempotencyKey.forTenantInbound(
    ctx.tenantId,
    inbound.channel,
    inbound.providerId
  );
  const legacyKey = IdempotencyKey.forInbound(inbound.channel, inbound.providerId);
  const isNew = await reserveOnceConLegado(env.KV, dedupeKey, legacyKey, 7 * 24 * 3600, {
    at: Date.now(),
  });
  if (!isNew) return { handled: false, reason: 'duplicado' };

  const phone = normalizePhone(inbound.from);
  const clients = await findClientsByContact(ctx, {
    phone,
    email: inbound.channel === 'email' ? inbound.from : null,
  });

  if (clients.length === 0) {
    await logEvent(ctx, 'inbound.cliente_desconocido', {
      payload: { channel: inbound.channel, from: inbound.from },
    });
    return { handled: false, reason: 'cliente desconocido' };
  }

  if (clients.length > 1) {
    // Más de un cliente con el mismo contacto: no se responde automáticamente.
    // Pasa a humano el caso abierto de CADA cliente que coincida para que un
    // operador lo resuelva sin revelar datos de uno a otro.
    for (const cliente of clients) {
      const openCase = await findOpenCase(ctx, cliente.id);
      if (openCase) {
        await updateCase(ctx, openCase.id, { status: 'human' });
        await logEvent(ctx, 'inbound.contacto_ambiguo', {
          caseId: openCase.id,
          clientId: cliente.id,
          payload: {
            channel: inbound.channel,
            from: inbound.from,
            clientes: clients.map((c) => c.id),
          },
        });
      }
    }
    return { handled: true, intent: 'contacto_ambiguo', replied: false };
  }

  const client = clients[0];
  if (!client) {
    return { handled: false, reason: 'cliente sin datos' };
  }
  const legal = configLegal(ctx);

  const openCase = await findOpenCase(ctx, client.id);
  const caseId = openCase?.id ?? `cas_${client.id}`;

  const inboundRow = await recordMessage(ctx, {
    caseId,
    clientId: client.id,
    channel: inbound.channel,
    direction: 'inbound',
    providerId: inbound.providerId,
    body: inbound.body,
    status: 'received',
    meta: { contactName: inbound.contactName },
  });

  const debts = await listPendingDebts(ctx, client.id);
  const amountCents = debts.reduce((sum, debt) => sum + debt.amount_cents, 0);
  const dueDate =
    debts[0]?.due_date ?? openCase?.case_date ?? new Date().toISOString().slice(0, 10);

  const classification = await classifyInbound(env, {
    clientName: client.name,
    amountCents,
    dueDate,
    channel: inbound.channel,
    inbound: inbound.body,
  });

  if (inbound.meta?.is_opt_out) {
    classification.intent = 'molesto';
    classification.confidence = 1.0;
    classification.source = 'heuristic';
  }

  await logEvent(ctx, 'inbound.clasificado', {
    caseId,
    clientId: client.id,
    payload: {
      intent: classification.intent,
      confidence: classification.confidence,
      source: classification.source,
    },
  });

  await actualizarMetaMensaje(ctx, inboundRow.id, {
    contactName: inbound.contactName,
    intent: classification.intent,
    confidence: classification.confidence,
    intent_source: classification.source,
  });

  let replied = false;

  switch (classification.intent) {
    case 'paga': {
      // El deudor reporta que ya pagó: no se tocan las deudas, no se cierra el
      // caso, no se registra promesa. El caso pasa a payment_reported, se
      // registra el evento y se pausan los envíos salientes (default 72 h).
      await logEvent(ctx, 'pago.reportado_por_deudor', {
        caseId,
        clientId: client.id,
        payload: {
          amountCents,
          channel: inbound.channel,
          source: 'inbound_ia',
          intent: classification.intent,
        },
      });
      await updateCase(ctx, caseId, { status: 'payment_reported', pagoReportadoAt: nowIso() });
      replied = await reply(
        env,
        ctx,
        inbound,
        client.id,
        caseId,
        client.name,
        classification.intent,
        legal.nombreLegal,
        legal.condusef
      );
      break;
    }

    case 'promete': {
      const promised = classification.montoPrometidoCents ?? amountCents;
      const guardada = await recordPromise(ctx, {
        tenantId: ctx.tenantId,
        caseId,
        clientId: client.id,
        amountCents: promised,
        promisedDate: classification.fechaPrometida,
        confidence: classification.confidence,
        source: classification.source,
      });
      if (guardada) {
        for (const debt of debts) await markDebtStatus(ctx, debt.id, 'promised');
        await updateCase(ctx, caseId, { status: 'promised' });
      } else {
        await updateCase(ctx, caseId, { status: 'human' });
      }
      replied = await reply(
        env,
        ctx,
        inbound,
        client.id,
        caseId,
        client.name,
        classification.intent,
        legal.nombreLegal,
        legal.condusef
      );
      break;
    }

    case 'molesto': {
      await markDoNotDisturb(ctx, client.id, true);
      await updateCase(ctx, caseId, { status: 'human' });
      replied = await reply(
        env,
        ctx,
        inbound,
        client.id,
        caseId,
        client.name,
        classification.intent,
        legal.nombreLegal,
        legal.condusef
      );
      break;
    }

    case 'numero_equivocado': {
      // No se revela nada del caso ni de la deuda. Se marca como inválido solo
      // ese contacto para este cliente (supresión del número), dejando los
      // demás canales activos. El caso pasa a humano.
      if (phone) {
        await ctx.env.DB.prepare(
          `INSERT OR IGNORE INTO comm_suppressions (id, tenant_id, contacto, reason, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(
            `supp_${ctx.tenantId}_${phone}_blocked`,
            ctx.tenantId,
            phone,
            'blocked',
            'numero_equivocado_deudor',
            nowIso()
          )
          .run();
      }
      await updateCase(ctx, caseId, { status: 'human' });
      await logEvent(ctx, 'inbound.numero_equivocado', {
        caseId,
        clientId: client.id,
        payload: { channel: inbound.channel, from: inbound.from, contacto: phone ?? null },
      });
      break;
    }

    case 'rechaza':
    case 'pide_factura':
    case 'pide_info': {
      await updateCase(ctx, caseId, { status: 'human' });
      replied = await reply(
        env,
        ctx,
        inbound,
        client.id,
        caseId,
        client.name,
        classification.intent,
        legal.nombreLegal,
        legal.condusef
      );
      break;
    }

    default: {
      if (classification.confidence >= 0.6) {
        replied = await reply(
          env,
          ctx,
          inbound,
          client.id,
          caseId,
          client.name,
          classification.intent,
          legal.nombreLegal,
          legal.condusef
        );
      } else {
        await updateCase(ctx, caseId, { status: 'human' });
      }
    }
  }

  return { handled: true, intent: classification.intent, replied };
}

async function reply(
  env: Env,
  ctx: TenantContext,
  inbound: InboundMessage,
  clientId: string,
  caseId: string,
  clientName: string,
  intent: string,
  nombreLegal?: string,
  condusef?: string
): Promise<boolean> {
  try {
    // Fail-closed: tenant en modo db sin identidad legal no puede operar
    assertTenantListoParaOperar(ctx);

    const body = await draftReply(env, {
      clientName,
      channel: inbound.channel,
      intent,
      inbound: inbound.body,
      nombreLegal,
      condusef,
    });

    // Bug Telnyx: `inbound.to` es el número del tenant, no el del deudor. El
    // destino de la respuesta es siempre el remitente (normalizado); para
    // email, la dirección From.
    const destination =
      inbound.channel === 'email' ? inbound.from : normalizePhone(inbound.from);
    if (!destination) return false;

    const legal = configLegal(ctx);

    // ── Motor de cumplimiento también sobre la respuesta automática ──
    const resultado = await enviarConCumplimiento(ctx, {
      canal: inbound.channel,
      mensaje: body,
      asunto: 'Re: tu mensaje',
      destinatario: destination,
      clienteId: clientId,
      clienteNombre: clientName,
      telefono: inbound.channel === 'email' ? null : inbound.from,
      email: inbound.channel === 'email' ? inbound.from : null,
      montoCents: 0,
      esRespuesta: true,
      respuestaExenta: !legal.horarioEnRespuestas,
      perfil: 'cobranza',
    });

    const veredicto = resultado.veredicto;

    if (!resultado.enviado) {
      logger.warn('Respuesta automática bloqueada por el motor legal', {
        regla: veredicto.bloqueadoPor,
        caseId,
      });
      await logEvent(ctx, 'respuesta.bloqueada_legal', {
        caseId,
        clientId,
        payload: { regla: veredicto.bloqueadoPor },
      });
      return false;
    }

    logger.info('Respuesta enviada', { channel: inbound.channel, intent, ok: resultado.sendResult?.ok });
    return resultado.sendResult?.ok ?? false;
  } catch (error) {
    logger.error('Falló la respuesta automática', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
