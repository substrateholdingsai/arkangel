/**
 * Punto único de salida de mensajes hacia un deudor.
 *
 * Todo envío (saliente o respuesta) pasa por aquí: se arma el ContextoLegal,
 * se ejecuta el motor legal, se auditan las violaciones y, solo si el veredicto
 * lo permite, se despacha con las credenciales propias del tenant y se registra
 * el mensaje. Fail-closed: si el motor bloquea, no se envía nada y queda el
 * evento de auditoría.
 */

import { adapters } from '../channels';
import type { ChannelName, SendResult, WhatsAppTemplateRef } from '../channels/types';
import {
  configLegal,
  assertTenantListoParaOperar,
} from './config';
import { evaluarMensaje, reporteReglasPorPerfil, type ResumenRegla } from './motor';
import type {
  ContextoLegal,
  ContratoLegal,
  PerfilLegal,
  ResultadoLegal,
} from './tipos';
import { registrarViolaciones } from '../services/legalAudit';
import {
  countContactos24h,
  countSentForCase,
  recordMessage,
} from '../services/mensajes';
import type { MessageRow } from '../types/cobranza';
import { logEvent } from '../services/eventos';
import { mergeChannelCredentials } from '../tenancy/channels';
import type { TenantContext } from '../tenancy/types';

export interface IntentoEnvio {
  canal: ChannelName;
  mensaje: string;
  asunto?: string;
  destinatario: string;
  clienteId: string;
  clienteNombre: string;
  telefono?: string | null;
  email?: string | null;
  montoCents: number;
  contrato?: ContratoLegal | null;
  fechaVencimiento?: string | null;
  esRespuesta?: boolean;
  respuestaExenta?: boolean;
  perfil?: PerfilLegal;
  idempotencyKey?: string;
  caseId?: string;
  /** Plantilla de WhatsApp (Meta). Se pasa al adapter para campañas de plantilla. */
  template?: WhatsAppTemplateRef;
  /** Si es true, no se envía realmente al proveedor (dry run). Gana el valor más restrictivo. */
  dryRun?: boolean;
  /** Contador de envíos propios del CRM para la regla 8.7. Lo pasa el consumidor. */
  logsCrm?: number;
}

export interface DespachoResultado {
  veredicto: ResultadoLegal;
  enviado: boolean;
  sendResult: SendResult | null;
  /** Fila registrada en messages (solo cuando hay caseId y no es dry run). */
  message?: MessageRow | null;
}

/**
 * Intenta enviar un mensaje con cumplimiento legal.
 *
 * - Arma el ContextoLegal (config del tenant, contrato, contactos 24h, logs reales).
 * - Ejecuta evaluarMensaje y registra cada violación en legal_audit.
 * - Si hay bloqueo: no envía, deja el evento y devuelve enviado = false.
 * - Si permite: envía con mergeChannelCredentials, registra en messages y devuelve
 *   el veredicto más el SendResult del proveedor.
 */
export async function enviarConCumplimiento(
  ctx: TenantContext,
  intento: IntentoEnvio
): Promise<DespachoResultado> {
  const perfil: PerfilLegal = intento.perfil ?? 'cobranza';
  const legal = configLegal(ctx);
  const ahora = new Date();

  // Fail-closed: el tenant debe tener identidad legal configurada antes de operar.
  // En perfil 'comunicacion' solo se exige marca; en 'cobranza', marca + REDECO.
  assertTenantListoParaOperar(ctx, perfil);

  const contexto: ContextoLegal = {
    ahora,
    canal: intento.canal,
    mensaje: intento.mensaje,
    asunto: intento.asunto,
    perfil,
    nombreLegal: legal.nombreLegal,
    condusef: legal.condusef,
    clienteId: intento.clienteId,
    clienteNombre: intento.clienteNombre,
    telefono: intento.telefono ?? null,
    email: intento.email ?? null,
    montoCents: intento.montoCents,
    contrato: intento.contrato ?? null,
    fechaVencimiento: intento.fechaVencimiento ?? null,
    contactos24h: 0,
    logsReales: 0,
    dominiosPermitidos: legal.dominiosPermitidos,
    maxContactos24h: legal.maxContactos24h,
    ventanaContacto: { inicio: legal.horaInicio, fin: legal.horaFin },
    toleranciaCents: legal.montoToleranciaCents,
    zonaHoraria: ctx.config.tz,
    caseId: intento.caseId ?? null,
    esRespuesta: intento.esRespuesta ?? false,
    respuestaExenta: intento.respuestaExenta,
    logsCrm: intento.logsCrm ?? 0,
  };

  if (intento.caseId) {
    const [contactos24h, logsReales] = await Promise.all([
      countContactos24h(ctx, intento.clienteId),
      countSentForCase(ctx, intento.caseId),
    ]);
    contexto.contactos24h = contactos24h;
    contexto.logsReales = logsReales;
    contexto.logsCrm = intento.logsCrm ?? logsReales;
  }

  const veredicto = evaluarMensaje(contexto);

  if (veredicto.violaciones.length > 0) {
    await registrarViolaciones(ctx, veredicto.violaciones, {
      caseId: contexto.caseId ?? null,
      clientId: intento.clienteId,
      canal: intento.canal,
    });
  }

  if (!veredicto.permitido) {
    await logEvent(ctx, 'envio.bloqueado_legal', {
      caseId: contexto.caseId ?? null,
      clientId: intento.clienteId,
      payload: {
        canal: intento.canal,
        perfil,
        regla: veredicto.bloqueadoPor,
        violaciones: veredicto.violaciones.map((v) => ({
          regla: v.reglaId,
          accion: v.accion,
          detalle: v.detalle,
          articulo: v.articulo,
        })),
      },
    });
    return { veredicto, enviado: false, sendResult: null };
  }

  // Supresión del contacto (opt-out / "número equivocado"): nunca se despacha
  // a un contacto suprimido, en ningún perfil (cobranza y comunicación).
  // Lectura directa: src/legal no importa de src/comunicacion (aislamiento de
  // dominios, tests/comunicacionAislamiento.test.ts).
  let suprimido = false;
  try {
    const row = await ctx.env.DB.prepare(
      `SELECT id FROM comm_suppressions WHERE tenant_id = ? AND contacto = ? LIMIT 1`
    )
      .bind(ctx.tenantId, intento.destinatario)
      .first<{ id: string }>();
    suprimido = Boolean(row);
  } catch {
    // Fail-closed: si no se puede leer la lista, no se envía.
    suprimido = true;
  }
  if (suprimido) {
    await logEvent(ctx, 'envio.bloqueado_supresion', {
      caseId: contexto.caseId ?? null,
      clientId: intento.clienteId,
      payload: { canal: intento.canal, destinatario: intento.destinatario, perfil, motivo: 'suprimido' },
    });
    return {
      veredicto: {
        permitido: false,
        mensaje: intento.mensaje,
        violaciones: [],
        bloqueadoPor: 'suprimido',
        requiereHumano: false,
      },
      enviado: false,
      sendResult: null,
    };
  }

  const dryRun = intento.dryRun === true || ctx.config.dryRun;
  const credenciales = mergeChannelCredentials(ctx.channels);

  let sendResult: SendResult | null = null;
  if (!dryRun) {
    sendResult = await adapters[intento.canal].send(ctx.env, {
      to: intento.destinatario,
      body: veredicto.mensaje,
      subject: intento.asunto,
      caseId: contexto.caseId ?? undefined,
      clientId: intento.clienteId,
      idempotencyKey: intento.idempotencyKey,
      template: intento.template,
      credentials: credenciales,
      dryRun: false,
      meta: {
        source: 'despacho',
        perfil,
        legal: veredicto.violaciones.map((v) => `${v.reglaId}:${v.accion}`).join(','),
      },
    });
  } else {
    sendResult = {
      ok: true,
      channel: intento.canal,
      providerId: 'dry_run',
      status: 'sent' as const,
    };
  }

  // Escribir en messages solo cuando haya un caso (perfil cobranza). El perfil
  // 'comunicacion' ya deja constancia en comm_envios y no escribe en messages.
  let messageRow: MessageRow | null = null;
  if (contexto.caseId && sendResult) {
    messageRow = await recordMessage(ctx, {
      caseId: contexto.caseId,
      clientId: intento.clienteId,
      channel: intento.canal,
      direction: 'outbound',
      providerId: sendResult.providerId ?? null,
      body: veredicto.mensaje,
      status: sendResult.ok ? 'sent' : 'failed',
      error: sendResult.error ?? null,
      meta: {
        source: 'despacho',
        perfil,
        legal: veredicto.violaciones.map((v) => `${v.reglaId}:${v.accion}`).join(','),
      },
    });
  }

  return { veredicto, enviado: true, sendResult, message: messageRow };
}

/**
 * Tabla de qué regla del catálogo aplica a cada perfil. Se usa en el reporte
 * de cumplimiento y en los tests de arquitectura del motor legal.
 */
export function tablaReglasPorPerfil(): Record<PerfilLegal, string[]> {
  const reporte = reporteReglasPorPerfil();
  return {
    cobranza: reporte.cobranza.map((r: ResumenRegla) => r.id),
    comunicacion: reporte.comunicacion.map((r: ResumenRegla) => r.id),
  };
}
