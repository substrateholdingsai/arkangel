import { redactMessage } from '../ai/agent';
import { resolveChannels } from '../channels';
import { configLegal, assertTenantListoParaOperar } from '../legal/config';
import { enviarConCumplimiento } from '../legal/despacho';
import { IdempotencyKey, reserveOnceConLegado } from '../lib/idempotencia';
import { TraceContext } from '../lib/logger';
import { createTracer } from '../lib/logger';
import { isWithinSendWindow } from '../lib/score';
import type { Env } from '../types/env';
import type { CobranzaQueueMessage, ContabilidadRetryMessage } from '../types/env';
import { getCase, readChannelState, updateCase, type ChannelState } from '../services/casos';
import { getClient } from '../services/clientes';
import { getContractByClient } from '../services/contratos';
import { listPendingDebts } from '../services/deudas';
import { logEvent } from '../services/eventos';
import { reintentarEnvioAlegra } from '../contabilidad/sendToAlegra';
import { hasOpenPromise } from '../services/promesas';
import { acquireClientLock, releaseClientLock } from '../durable/call-lock';
import { resolveTenantContext } from '../tenancy/context';
import type { TenantContext } from '../tenancy/types';

export class DeferredError extends Error {
  constructor(
    message: string,
    public delaySeconds: number
  ) {
    super(message);
    this.name = 'DeferredError';
  }
}

/**
 * Throttle suave por proveedor: máximo N envíos por minuto y canal.
 *
 * El contador es POR TENANT: el límite de RPM pertenece a la cuenta del
 * cliente, no a la plataforma. Usa un Durable Object por tenant+canal para
 * evitar race conditions que tenía la implementación basada en KV.
 */
async function acquireRateSlot(ctx: TenantContext, channel: string): Promise<boolean> {
  const rpm = ctx.config.rateLimitRpm;
  const doId = ctx.env.RATE_LIMITER.idFromName(`${ctx.tenantId}:${channel}`);
  const stub = ctx.env.RATE_LIMITER.get(doId);

  const response = await stub.fetch(`https://rate-limiter/acquire?rpm=${rpm}`, { method: 'POST' });

  if (!response.ok) {
    if (response.status === 429) {
      const data = await response.json<{ retryAfter: number }>();
      throw new DeferredError(`Throttle de ${channel}`, data.retryAfter);
    }
    return false;
  }

  return true;
}

function diasDeRetraso(dueDate: string): number {
  const due = new Date(`${dueDate}T00:00:00Z`).getTime();
  if (Number.isNaN(due)) return 0;
  return Math.max(0, Math.floor((Date.now() - due) / 86_400_000));
}

/**
 * Procesa un caso de cobranza: redacta con IA, envía por el canal disponible
 * y registra el resultado. Respeta opt-in, dedupe 24h, ventana legal y throttling.
 */
export async function processCase(
  ctx: TenantContext,
  msg: CobranzaQueueMessage,
  traceCtx: TraceContext
): Promise<void> {
  const tracer = createTracer('processCase');
  const { log } = tracer.startSpan(traceCtx, `processCase:${msg.caseId}`);

  // Fail-closed: tenant en modo db sin identidad legal no puede operar
  assertTenantListoParaOperar(ctx);

  const collectionCase = await getCase(ctx, msg.caseId);
  if (!collectionCase) {
    log.warn('Caso no encontrado', { caseId: msg.caseId, traceId: traceCtx.traceId });
    tracer.endSpan(log);
    return;
  }

  // Casos terminales o bloqueados: no se envía.
  if (['replied', 'promised', 'paid', 'failed', 'human'].includes(collectionCase.status)) {
    tracer.endSpan(log, { skipped: true, status: collectionCase.status });
    return;
  }

  // Pausa por "ya pagó" reportado por el deudor: no se envía mientras dure la
  // pausa (default 72 h). Transcurrida, el caso vuelve a 'human' y el
  // operador decide si se retoma.
  if (collectionCase.status === 'payment_reported') {
    const pausaHoras = Number(
      (ctx.env as unknown as Record<string, string | undefined>).PAUSA_PAGO_REPORTADO_H ?? 72
    );
    const desde = collectionCase.pagoReportadoAt ? new Date(collectionCase.pagoReportadoAt).getTime() : 0;
    const expirado = !desde || Date.now() - desde >= pausaHoras * 3600 * 1000;
    if (!expirado) {
      tracer.endSpan(log, { skipped: true, status: 'payment_reported' });
      return;
    }
    await updateCase(ctx, collectionCase.id, { status: 'human' });
    await logEvent(ctx, 'pago.pausa_terminada', {
      caseId: collectionCase.id,
      clientId: collectionCase.client_id,
      payload: { desde: collectionCase.pagoReportadoAt ?? null },
    });
    // Continúa como caso humano: no se envía automáticamente.
    tracer.endSpan(log, { skipped: true, status: 'human' });
    return;
  }

  const client = await getClient(ctx, collectionCase.client_id);
  if (!client) {
    log.warn('Cliente no encontrado', {
      clientId: collectionCase.client_id,
      traceId: traceCtx.traceId,
    });
    tracer.endSpan(log, { error: 'client_not_found' });
    return;
  }

  if (client.do_not_disturb) {
    await updateCase(ctx, collectionCase.id, { status: 'human' });
    await logEvent(ctx, 'cobranza.dnd', { caseId: collectionCase.id, clientId: client.id });
    tracer.endSpan(log, { dnd: true });
    return;
  }

  if (await hasOpenPromise(ctx, client.id)) {
    await updateCase(ctx, collectionCase.id, { status: 'promised' });
    tracer.endSpan(log, { promised: true });
    return;
  }

  const contratoClabe = (await getContractByClient(ctx, client.id))?.clabe || ctx.tenant?.clabe_cobro || null;
  if (!contratoClabe) {
    await updateCase(ctx, collectionCase.id, { status: 'human' });
    await logEvent(ctx, 'cobranza.sin_clabe', { caseId: collectionCase.id, clientId: client.id });
    tracer.endSpan(log, { skipped: true, reason: 'sin_clabe' });
    return;
  }

  const startHour = ctx.config.horaInicio;
  const endHour = ctx.config.horaFin;
  if (!isWithinSendWindow(new Date(), startHour, endHour, ctx.config.tz)) {
    tracer.endSpan(log, { deferred: true, reason: 'outside_window' });
    throw new DeferredError('Fuera de la ventana legal de contacto', 1800);
  }

  const channels = resolveChannels(client, collectionCase.score_band, ctx.channels);
  if (channels.length === 0) {
    await updateCase(ctx, collectionCase.id, { status: 'failed' });
    await logEvent(ctx, 'cobranza.sin_canal', {
      caseId: collectionCase.id,
      clientId: client.id,
      payload: { band: collectionCase.score_band },
    });
    tracer.endSpan(log, { failed: true, reason: 'no_channels' });
    return;
  }

  const locked = await acquireClientLock(ctx.env, client.id);
  if (!locked) {
    tracer.endSpan(log, { deferred: true, reason: 'client_locked' });
    throw new DeferredError('Cliente ya tiene un envío en curso', 60);
  }

  try {
    const state: ChannelState = readChannelState(collectionCase.channel_state);
    const debts = await listPendingDebts(ctx, client.id);
    const dueDate = debts[0]?.due_date ?? collectionCase.case_date;
    const amountCents =
      debts.reduce((sum, debt) => sum + debt.amount_cents, 0) || collectionCase.amount_cents;

    const dedupeWindow = ctx.config.dedupeWindowHours * 3600;
    let sent = false;

    const legal = configLegal(ctx);
    const contrato = await getContractByClient(ctx, client.id);

    for (const channel of channels) {
      const { log: channelLog } = tracer.startSpan(traceCtx, `send:${channel}`);

      const dedupeKey = IdempotencyKey.forTenantCase(ctx.tenantId, collectionCase.id, channel);
      const legacyKey = IdempotencyKey.forCase(collectionCase.id, channel);
      const reserved = await reserveOnceConLegado(ctx.env.KV, dedupeKey, legacyKey, dedupeWindow, {
        at: Date.now(),
      });
      if (!reserved) {
        state[channel] = 'duplicado';
        tracer.endSpan(channelLog, { duplicate: true });
        continue;
      }

      const destination = channel === 'email' ? client.email : client.phone;
      if (!destination) {
        await ctx.env.KV.delete(dedupeKey);
        tracer.endSpan(channelLog, { no_destination: true });
        continue;
      }

      await acquireRateSlot(ctx, channel);

      const drafted = await redactMessage(ctx.env, {
        channel,
        clientName: client.name,
        amountCents,
        dueDate,
        diasRetraso: diasDeRetraso(dueDate),
        band: collectionCase.score_band,
        nombreLegal: legal.nombreLegal,
        condusef: legal.condusef,
      });

      // ── Motor de cumplimiento y envío únicos: src/legal/despacho.ts ──
      const resultado = await enviarConCumplimiento(ctx, {
        canal: channel,
        mensaje: drafted.body,
        asunto: drafted.subject,
        destinatario: destination,
        clienteId: client.id,
        clienteNombre: client.name,
        telefono: client.phone,
        email: client.email,
        montoCents: amountCents,
        contrato,
        fechaVencimiento: dueDate,
        caseId: collectionCase.id,
        esRespuesta: false,
        perfil: 'cobranza',
        idempotencyKey: dedupeKey,
        logsCrm: state.attempts ?? 0,
      });

      const veredicto = resultado.veredicto;

      if (!resultado.enviado) {
        // Fail-closed: no se reintenta por otro canal, el caso va a humano.
        await ctx.env.KV.delete(dedupeKey);
        state[channel] = `bloqueado:${veredicto.bloqueadoPor}`;
        await updateCase(ctx, collectionCase.id, {
          status: 'human',
          channelState: state as unknown as Record<string, unknown>,
        });
        await logEvent(ctx, 'cobranza.bloqueado_legal', {
          caseId: collectionCase.id,
          clientId: client.id,
          payload: {
            regla: veredicto.bloqueadoPor,
            violaciones: veredicto.violaciones.map((v) => ({
              regla: v.reglaId,
              accion: v.accion,
              detalle: v.detalle,
              articulo: v.articulo,
            })),
          },
        });
        tracer.endSpan(channelLog, { blocked: true, reason: veredicto.bloqueadoPor });
        tracer.endSpan(log, { blocked: true });
        return;
      }

      const result = resultado.sendResult!;

      if (result.ok) {
        state[channel] = 'sent';
        state.lastChannel = channel;
        state.attempts = (state.attempts ?? 0) + 1;
        sent = true;
        if (veredicto.requiereHumano) {
          await updateCase(ctx, collectionCase.id, {
            status: 'human',
            channelState: state as unknown as Record<string, unknown>,
          });
          await logEvent(ctx, 'cobranza.escalado_legal', {
            caseId: collectionCase.id,
            clientId: client.id,
            payload: { canal: channel },
          });
        }
        tracer.endSpan(channelLog, { sent: true });
        tracer.endSpan(log, { sent: true });
        break;
      }

      state[channel] = 'failed';
      await ctx.env.KV.delete(dedupeKey);
      await logEvent(ctx, 'cobranza.envio_fallido', {
        caseId: collectionCase.id,
        clientId: client.id,
        payload: { channel, error: result.error },
      });
      tracer.endSpan(channelLog, { failed: true, error: result.error });
    }

    await updateCase(ctx, collectionCase.id, {
      status: sent ? 'sent' : 'failed',
      channelState: state as unknown as Record<string, unknown>,
    });

    if (sent) {
      await logEvent(ctx, 'cobranza.enviado', {
        caseId: collectionCase.id,
        clientId: client.id,
        payload: { state },
      });
    }
    tracer.endSpan(log, { finalStatus: sent ? 'sent' : 'failed' });
  } finally {
    await releaseClientLock(ctx.env, client.id);
  }
}

/** Consumidor de la cola de cobranza. */
export async function consumeBatch(
  batch: MessageBatch<CobranzaQueueMessage | ContabilidadRetryMessage>,
  env: Env,
  parentTraceCtx?: TraceContext
): Promise<void> {
  const contextos = new Map<string, TenantContext>();
  const tracer = createTracer('consumidor');

  const contextoPara = async (tenantId?: string): Promise<TenantContext> => {
    const clave = tenantId ?? 'default';
    let ctx = contextos.get(clave);
    if (!ctx) {
      ctx = await resolveTenantContext(env, { tenantId });
      contextos.set(clave, ctx);
    }
    return ctx;
  };

  for (const message of batch.messages) {
    const body = message.body;
    // Use trace context from message or parent
    const traceCtx: TraceContext = {
      traceId: body.traceId ?? parentTraceCtx?.traceId ?? '',
      spanId: body.spanId ?? parentTraceCtx?.spanId ?? '',
      sampled: true,
    };

    const { log } = tracer.startSpan(traceCtx, `process:${body.type}`);

    // ── Módulo contable: reintento de Alegra ──
    if (body && body.type === 'contabilidad.reintento') {
      try {
        const ctx = await contextoPara(body.tenantId);
        const resultado = await reintentarEnvioAlegra(ctx, body.fechaCorte, body.attempt);
        if (resultado.ok) {
          message.ack();
          tracer.endSpan(log, { ok: true });
          continue;
        }
        if (resultado.reintentoProgramado) {
          message.ack();
          tracer.endSpan(log, { reintentoProgramado: true });
          continue;
        }
        throw new Error(resultado.motivo ?? 'falló el reintento contable');
      } catch (error) {
        log.error('Falló el reintento contable contra Alegra', {
          fechaCorte: body.fechaCorte,
          attempt: body.attempt,
          error: error instanceof Error ? error.message : String(error),
          traceId: traceCtx.traceId,
        });
        message.retry();
      }
      continue;
    }

    try {
      const ctx = await contextoPara(body.tenantId);
      await processCase(ctx, body as CobranzaQueueMessage, traceCtx);
      message.ack();
      tracer.endSpan(log, { ok: true });
    } catch (error) {
      if (error instanceof DeferredError) {
        log.info('Mensaje diferido', { reason: error.message, delay: error.delaySeconds });
        message.retry({ delaySeconds: error.delaySeconds });
        tracer.endSpan(log, { deferred: true, delay: error.delaySeconds });
        continue;
      }
      log.error('Fallo procesando caso', {
        caseId: (body as CobranzaQueueMessage)?.caseId,
        error: error instanceof Error ? error.message : String(error),
        traceId: traceCtx.traceId,
      });
      message.retry();
      tracer.endSpan(log, { error: true });
    }
  }
}
