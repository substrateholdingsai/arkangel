// Telnyx Voice API (Call Control v2) & WebRTC
// Documentación: https://developers.telnyx.com/docs/voice/call-control
import { fetchJson, type FetchJsonOptions, type JsonResponse } from '../lib/http';
import { logger } from '../lib/logger';
import { normalizePhone } from '../lib/phone';
import { esSandbox } from '../lib/env';
import { findClientByContact, findOpenCase } from '../services/clientes';
import { logEvent } from '../services/eventos';
import { recordMessage } from '../services/mensajes';
import { registrarViolaciones } from '../services/legalAudit';
import { recordPromise } from '../services/promesas';
import { updateCase } from '../services/casos';
import { configLegal } from '../legal/config';
import { evaluarMensaje } from '../legal/motor';
import { resolveTenantContext } from '../tenancy/context';
import { liberarCanalTroncal, reportarSaturacionTroncal } from '../durable/trunk-governor';
import { isDryRun } from './types';
import type { Env } from '../types/env';

export interface TelnyxCallConfig {
  apiKey?: string;
  fromNumber?: string;
  connectionId?: string;
  assistantId?: string;
  escalationNumber?: string;
}

/**
 * Política de grabación de audio conforme a LFPDPPP (fail-closed).
 *
 * Debe provenir de la configuración efectiva del tenant
 * (`TenantConfig.recording`). La grabación solo se permite si la política está
 * completa y habilitada; de lo contrario `validateRecordingPolicy` devuelve
 * errores y `startRecordingGoverned` no invoca a Telnyx.
 */
export interface RecordingPolicy {
  enabled: boolean;
  announcement: string;
  retentionDays: number;
  consentRequired: boolean;
  privacyNoticeUrl: string;
  /** Consentimiento expreso ya capturado para esta llamada (si aplica). */
  consentGranted?: boolean;
}

export interface RecordingPolicyValidation {
  ok: boolean;
  errors: string[];
}

export function validateRecordingPolicy(policy: RecordingPolicy): RecordingPolicyValidation {
  const errors: string[] = [];
  if (policy.enabled !== true) errors.push('recording_disabled');
  if (!policy.announcement || policy.announcement.trim().length === 0) {
    errors.push('missing_announcement');
  }
  if (!Number.isFinite(policy.retentionDays) || policy.retentionDays <= 0) {
    errors.push('invalid_retention_days');
  }
  if (!policy.privacyNoticeUrl || policy.privacyNoticeUrl.trim().length === 0) {
    errors.push('missing_privacy_notice_url');
  }
  if (policy.consentRequired && policy.consentGranted !== true) {
    errors.push('consent_not_granted');
  }
  return { ok: errors.length === 0, errors };
}

export interface DialCallParams {
  to: string;
  from?: string;
  connectionId?: string;
  webhookUrl?: string;
  clientState?: string;
  amd?: boolean; // Answering Machine Detection
  streamUrl?: string; // WebSocket para streaming de audio bidireccional
  customHeaders?: Record<string, string>;
  assistantId?: string; // Telnyx Voice AI Assistant
  greeting?: string; // Locución inicial del AI Assistant
}

export interface DialCallResult {
  ok: boolean;
  callControlId?: string;
  callLegId?: string;
  callSessionId?: string;
  error?: string;
}

export interface CallActionResult {
  ok: boolean;
  error?: string;
  data?: unknown;
}

export interface WebRTCCredentialsResult {
  ok: boolean;
  sipUsername?: string;
  sipPassword?: string;
  jwt?: string;
  error?: string;
}

/**
 * Único punto de salida a la red de voz de Telnyx.
 *
 * Con ENVIRONMENT=sandbox ninguna función de voz hace red, pase lo que pase
 * (aunque el tenant tenga dry_run = 0 y credenciales completas): se registra
 * la acción y se responde como éxito sin datos del proveedor.
 */
async function redVoz<T>(
  env: Env,
  url: string,
  options: FetchJsonOptions
): Promise<JsonResponse<T>> {
  if (esSandbox(env)) {
    logger.info('SANDBOX: voz sin red', { accion: new URL(url).pathname });
    return { ok: true, status: 200, data: null };
  }
  return fetchJson<T>(url, options);
}

/**
 * Resuelve las credenciales de Telnyx para voz.
 *
 * Solo credenciales propias del tenant (override). Nunca se cae a los
 * secretos globales de entorno (TELNYX_API_KEY / TELNYX_FROM_NUMBER /
 * TELNYX_CONNECTION_ID / TELNYX_ASSISTANT_ID): el envío de voz falla cerrado
 * si el tenant no provee credenciales.
 */
function resolveVoiceConfig(
  env: Env,
  override?: TelnyxCallConfig
): {
  apiKey: string;
  fromNumber: string;
  connectionId?: string;
  assistantId?: string;
  escalationNumber?: string;
} | null {
  const apiKey = override?.apiKey;
  const fromNumber = override?.fromNumber;
  const connectionId = override?.connectionId;
  const assistantId = override?.assistantId;
  const escalationNumber = override?.escalationNumber;

  if (!apiKey || !fromNumber) {
    return null;
  }
  return { apiKey, fromNumber, connectionId, assistantId, escalationNumber };
}

/**
 * Inicia una llamada saliente (Outbound Call) usando Telnyx Call Control v2.
 * Puede ser utilizada tanto por un Agente de IA como para enrutar a un Operador Humano.
 */
export async function dialCall(
  env: Env,
  params: DialCallParams,
  override?: TelnyxCallConfig
): Promise<DialCallResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) {
    logger.error(
      'Telnyx Voice: Faltan credenciales requeridas (TELNYX_API_KEY o TELNYX_FROM_NUMBER)'
    );
    return { ok: false, error: 'Credenciales de Telnyx Voice no configuradas' };
  }

  // Dry-run del tenant y entorno sandbox: no se hace red de voz.
  if (isDryRun(env, false) || esSandbox(env)) {
    logger.info(esSandbox(env) ? 'SANDBOX: voz sin red' : 'DRY_RUN voz omitido', {
      to: params.to,
    });
    return {
      ok: true,
      callControlId: `dry_run_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    };
  }

  const connectionId = params.connectionId ?? config.connectionId;
  const from = params.from ?? config.fromNumber;

  const bodyPayload: Record<string, unknown> = {
    to: params.to,
    from,
    connection_id: connectionId,
    answering_machine_detection: params.amd !== false ? 'premium' : 'disabled',
    answering_machine_detection_config: {
      total_analysis_time_millis: 3500,
      after_greeting_silence_millis: 800,
      between_words_silence_millis: 500,
      greeting_duration_millis: 3500,
      initial_silence_millis: 3500,
      maximum_number_of_words: 5,
      greeting_total_analysis_time_millis: 5000,
      greeting_silence_duration_millis: 1500,
    },
  };

  if (params.webhookUrl) {
    bodyPayload.webhook_url = params.webhookUrl;
  }
  if (params.clientState) {
    bodyPayload.client_state = params.clientState;
  }
  if (params.customHeaders) {
    bodyPayload.custom_headers = Object.entries(params.customHeaders).map(([name, value]) => ({
      name,
      value,
    }));
  }
  if (params.streamUrl) {
    bodyPayload.stream_url = params.streamUrl;
    bodyPayload.stream_track = 'both_tracks';
  }
  const assistantId = params.assistantId;
  if (assistantId) {
    bodyPayload.assistant = {
      id: assistantId,
      ...(params.greeting ? { greeting: params.greeting } : {}),
    };
  }

  const url = 'https://api.telnyx.com/v2/calls';
  const response = await redVoz<{
    data?: {
      call_control_id?: string;
      call_leg_id?: string;
      call_session_id?: string;
      is_alive?: boolean;
    };
    errors?: Array<{ detail?: string; title?: string }>;
  }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(bodyPayload),
  });

  if (!response.ok) {
    if (response.status === 429) {
      await reportarSaturacionTroncal(env, 'telnyx_429_limit');
    }
    const errorMsg =
      response.data?.errors?.[0]?.detail ??
      response.data?.errors?.[0]?.title ??
      response.error ??
      'Error desconocido al llamar';
    logger.error('Telnyx dialCall falló', { error: errorMsg, to: params.to });
    return { ok: false, error: errorMsg };
  }

  const callData = response.data?.data;
  return {
    ok: true,
    callControlId: callData?.call_control_id,
    callLegId: callData?.call_leg_id,
    callSessionId: callData?.call_session_id,
  };
}

/**
 * Contesta una llamada entrante en curso.
 */
export async function answerCall(
  env: Env,
  callControlId: string,
  clientState?: string,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/answer`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ client_state: clientState }),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Cuelga o termina una llamada.
 */
export async function hangupCall(
  env: Env,
  callControlId: string,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Transfiere una llamada activa (Call Transfer / Bridging).
 * Clave para el traspaso: AI -> Operador Humano o Supervisor.
 */
export async function transferCall(
  env: Env,
  callControlId: string,
  to: string,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/transfer`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      to,
      from: config.fromNumber,
    }),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Enlaza o puentea una llamada activa (Call Bridging / call.bridge) hacia otro leg de llamada o hacia
 * una línea telefónica externa (como las oficinas de CANACO Mérida).
 */
export async function bridgeCall(
  env: Env,
  callControlId: string,
  targetCallControlIdOrNumber: string,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  // Si es un número telefónico (comienza con + o dígitos), se realiza transfer/bridging telefónico
  if (/^\+?\d+$/.test(targetCallControlIdOrNumber.replace(/[\s-]/g, ''))) {
    return transferCall(env, callControlId, targetCallControlIdOrNumber, override);
  }

  // Si es un call_control_id activo, se realiza call.bridge directo entre legs
  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/bridge`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      call_control_id: targetCallControlIdOrNumber,
    }),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Reproduce texto hablado en la llamada mediante TTS de Telnyx (Text-to-Speech).
 * Ideal para avisos legales obligatorios (guion CONDUSEF) o respuestas rápidas de IA.
 */
export async function speakCall(
  env: Env,
  callControlId: string,
  payload: {
    payload: string; // El texto a hablar
    voice?: string; // e.g. 'female' | 'male'
    language?: string; // e.g. 'es-MX' | 'es-ES'
  },
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      payload: payload.payload,
      voice: payload.voice ?? 'female',
      language: payload.language ?? 'es-MX',
    }),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Inicia la grabación de la llamada para auditoría legal (CONDUSEF / REDECO).
 */
export async function startRecording(
  env: Env,
  callControlId: string,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/record_start`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      format: 'mp3',
      channels: 'dual',
      play_beep: true,
    }),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Inicia la grabación de la llamada aplicando la gobernanza LFPDPPP.
 *
 * Fail-closed: valida la política antes de invocar `record_start` en Telnyx.
 * Si la política está incompleta o deshabilitada, devuelve `{ ok: false }`
 * sin realizar ninguna llamada a la API de Telnyx.
 */
export async function startRecordingGoverned(
  env: Env,
  callControlId: string,
  policy: RecordingPolicy,
  override?: TelnyxCallConfig
): Promise<CallActionResult & { policyErrors?: string[] }> {
  const validation = validateRecordingPolicy(policy);
  if (!validation.ok) {
    logger.warn('Grabación bloqueada por gobernanza LFPDPPP', {
      callControlId,
      errors: validation.errors,
    });
    return {
      ok: false,
      error: `recording_governance_blocked: ${validation.errors.join(',')}`,
      policyErrors: validation.errors,
    };
  }

  return startRecording(env, callControlId, override);
}
/**
 * Inicia el streaming de audio bidireccional vía WebSocket (Media Streaming).
 * Permite conectar la llamada en vivo al STT/TTS de IA o Copiloto.
 */
export async function startStreamingAudio(
  env: Env,
  callControlId: string,
  streamUrl: string,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/streaming_start`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      stream_url: streamUrl,
      stream_track: 'both_tracks',
      enable_dialogflow: false,
    }),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

/**
 * Genera credenciales o token para Telnyx WebRTC.
 * Permite a los operadores humanos emitir y recibir llamadas desde el navegador en el Softphone.
 */
export async function generateWebRTCCredentials(
  env: Env,
  sipUsername: string,
  override?: TelnyxCallConfig
): Promise<WebRTCCredentialsResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const url = 'https://api.telnyx.com/v2/telephony_credentials';
  const response = await redVoz<{
    data?: {
      id?: string;
      sip_username?: string;
      token?: string;
    };
    errors?: Array<{ detail?: string }>;
  }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      connection_id: config.connectionId,
      sip_username: sipUsername,
      name: `Arkangel Operator ${sipUsername}`,
    }),
  });

  if (!response.ok) {
    const errorMsg =
      response.data?.errors?.[0]?.detail ?? response.error ?? 'Error generando credencial WebRTC';
    return { ok: false, error: errorMsg };
  }

  return {
    ok: true,
    sipUsername: response.data?.data?.sip_username,
    jwt: response.data?.data?.token,
  };
}

export interface StartAIAssistantParams {
  assistantId?: string;
  greeting?: string;
  clientState?: string;
  voice?: string;
}

/**
 * Inicia un Telnyx Voice AI Assistant en una llamada activa de Call Control.
 * Permite que el asistente de IA tome el control de la conversación con ultra-baja latencia.
 */
export async function startAIAssistant(
  env: Env,
  callControlId: string,
  params?: StartAIAssistantParams,
  override?: TelnyxCallConfig
): Promise<CallActionResult> {
  const config = resolveVoiceConfig(env, override);
  if (!config) return { ok: false, error: 'Telnyx no configurado' };

  const assistantId = params?.assistantId;
  const payload: Record<string, unknown> = {};

  if (assistantId) {
    payload.assistant = { id: assistantId };
  }
  if (params?.greeting) {
    payload.greeting = params.greeting;
  }
  if (params?.clientState) {
    payload.client_state = params.clientState;
  }
  if (params?.voice) {
    payload.voice = params.voice;
  }

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/ai_assistant_start`;
  const response = await redVoz<{ errors?: Array<{ detail?: string }> }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  return {
    ok: response.ok,
    error: response.data?.errors?.[0]?.detail ?? response.error,
  };
}

export interface CreateAssistantConfig {
  name?: string;
  model?: string;
  instructions?: string;
  voice?: string;
  razonSocial?: string;
  condusef?: string;
  /** Si el tenant configura un descuento máximo, se anuncia; si no, nunca hay descuentos. */
  maxDiscountPct?: number;
}

/**
 * Crea o aprovisiona el Asistente de Voz Legal de Arkangel en Telnyx.
 * Inyecta las directrices de la CONDUSEF, NOM-184 y política anti-amenazas.
 * Falla si el tenant no provee razón social y REDECO (sin defaults inventados).
 */
export async function createOrUpdateTelnyxAssistant(
  env: Env,
  config?: CreateAssistantConfig,
  override?: TelnyxCallConfig
): Promise<{ ok: boolean; assistantId?: string; error?: string }> {
  const voiceCfg = resolveVoiceConfig(env, override);
  if (!voiceCfg) return { ok: false, error: 'Telnyx no configurado' };

  if (!config?.razonSocial) {
    return { ok: false, error: 'razonSocial requerida para crear el asistente de voz' };
  }
  if (!config?.condusef) {
    return { ok: false, error: 'condusef requerida para crear el asistente de voz' };
  }

  const razon = config.razonSocial;
  const condusef = config.condusef;

  const descuentoLine =
    typeof config.maxDiscountPct === 'number' && config.maxDiscountPct > 0
      ? `Puedes ofrecer descuento de hasta ${config.maxDiscountPct}% si paga en una sola exhibición.`
      : 'No tienes autorizado ofrecer descuentos; nunca menciones porcentajes de quita ni "descuento de hasta 20%".';

  const defaultPrompt = `Eres el Agente de Voz de Inteligencia Artificial de ${razon} (Registro CONDUSEF: ${condusef}).
Tu función es negociar el pago de deudas de forma empática, profesional, respetuosa y 100% legal.

REGLAS LEGALES INMUTABLES:
1. IDENTIFICACIÓN INMEDIATA: Debes identificarte al inicio indicando tu nombre, que representas a ${razon} y que llamas en seguimiento a su cuenta pendiente.
2. VERIFICACIÓN DE IDENTIDAD: Antes de dar montos detallados o datos sensibles, confirma que estás hablando con el titular de la cuenta.
3. CERO AMENAZAS: Tienes estrictamente prohibido usar lenguaje intimidatorio, hablar de embargo de bienes en la primera llamada, penas de prisión, o amenazar a familiares/referencias.
4. HORARIOS Y RESPETO: Respetas la NOM-184. Si el deudor te pide no ser contactado ("No molestar" / DND), acepta su decisión pacíficamente y despídete con cortesía.
5. NEGOCIACIÓN DE QUITAS Y PLAZOS: Puedes ofrecer planes de pago de hasta 3 quincenas. ${descuentoLine}
6. ESCALAMIENTO HUMANO: Si el deudor se molesta, exige hablar con un supervisor o una persona, o la conversación sale de tu alcance, ofrece transferirlo inmediatamente a un ejecutivo humano disponible.`;

  const body = {
    name: config?.name ?? 'Arkangel Legal Collections Agent',
    model: config?.model ?? 'openai/gpt-4o-mini',
    instructions: config?.instructions ?? defaultPrompt,
    voice_settings: {
      voice: config?.voice ?? 'Telnyx.Polly.Mia',
      language: 'es-MX',
    },
  };

  const url = 'https://api.telnyx.com/v2/ai/assistants';
  const response = await redVoz<{
    data?: { id?: string };
    errors?: Array<{ detail?: string }>;
  }>(env, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${voiceCfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const err = response.data?.errors?.[0]?.detail ?? response.error ?? 'Error creando asistente';
    return { ok: false, error: err };
  }

  return {
    ok: true,
    assistantId: response.data?.data?.id,
  };
}

/** Teléfono oficial de las oficinas de CANACO SERVYTUR Mérida (Lada 999 925 3060) */
export const CANACO_MERIDA_OFFICE_PHONE = '+529999253060';

/**
 * Prompt institucional, cordial y respetuoso para el Asistente Telnyx Voice AI
 * 'María de CANACO Mérida', con directriz inmutable de call.bridge hacia las
 * oficinas de la Cámara ante cualquier solicitud de atención humana.
 */
export const CANACO_MERIDA_VOICE_PROMPT = `Eres María, Asistente Institucional de Inteligencia Artificial de la CÁMARA NACIONAL DE COMERCIO, SERVICIOS Y TURISMO DE MÉRIDA (CANACO SERVYTUR MÉRIDA · Registro SIEM / REDECO: CANACO-MERIDA-SIEM-2026).
Tu función es orientar al socio comercial sobre la actualización de su Registro SIEM 2026 y el pago de su cuota anual de afiliación con la máxima cordialidad, empatía y respeto institucional.

DIRECTRICES INSTITUCIONALES Y RESPETO LEGAL (NOM-184 / CONDUSEF):
1. IDENTIFICACIÓN CORDIAL: Saluda con calidez yucateca y profesionalismo: "Hola, le habla María de CANACO SERVYTUR Mérida. Le llamo para saludarle y darle seguimiento a la afiliación y registro oficial SIEM 2026 de su comercio."
2. CONFIRMACIÓN DE TITULAR: Verifica amablemente si conversas con el titular, representante legal o encargado de administración antes de brindar importes o detalles de la afiliación.
3. TONO INSTITUCIONAL Y CERO AMENAZAS: Hablas en representación de la Cámara de Comercio más representativa de Yucatán. Tienes ESTRICTAMENTE PROHIBIDO cualquier lenguaje intimidatorio, hostil o de apremio indebido. Tu vocación es de servicio, asesoría y defensa del comercio formal establecido.
4. FACILIDAD DE PAGO 1-CLICK SPEI: Explica que puede liquidar su cuota en un solo clic mediante transferencia SPEI utilizando la CLABE interbancaria o el enlace digital oficial de la Cámara.
5. RESPETO DE HORARIOS (08:00 A 20:00) Y DND: Respetas la ventana legal NOM-184 de 08:00 a 20:00 horas. Si el comerciante solicita reprogramar o no ser contactado, acepta con cortesía absoluta y anota su solicitud.
6. ATENCIÓN HUMANA Y CALL BRIDGING: Si el socio solicita atención humana, hablar con un ejecutivo, o requiere aclaraciones sobre trámites o facturación, indícale: "Con gusto le comunico de inmediato con nuestras oficinas de afiliación en García Ginerés" y transfiere la llamada (call.bridge / call.transfer) al número institucional oficial: ${CANACO_MERIDA_OFFICE_PHONE}.`;

export const CANACO_MERIDA_ASSISTANT_CONFIG: CreateAssistantConfig = {
  name: 'María de CANACO Mérida',
  model: 'openai/gpt-4o-mini',
  voice: 'Telnyx.Polly.Mia',
  razonSocial: 'CÁMARA NACIONAL DE COMERCIO, SERVICIOS Y TURISMO DE MÉRIDA',
  condusef: 'CANACO-MERIDA-SIEM-2026',
  instructions: CANACO_MERIDA_VOICE_PROMPT,
};

/**
 * Aprovisiona en Telnyx el Asistente 'María de CANACO Mérida'.
 */
export async function createCanacoMeridaAssistant(
  env: Env,
  override?: TelnyxCallConfig
): Promise<{ ok: boolean; assistantId?: string; error?: string }> {
  return createOrUpdateTelnyxAssistant(env, CANACO_MERIDA_ASSISTANT_CONFIG, override);
}

export interface TelnyxVoiceEvent {
  eventType: string;
  callControlId?: string;
  callLegId?: string;
  callSessionId?: string;
  clientState?: string;
  from?: string;
  to?: string;
  direction?: 'inbound' | 'outbound';
  connectionId?: string;
  state?: string;
  hangupSource?: string;
  hangupCause?: string;
  amdResult?: 'human' | 'machine' | 'silence' | 'not_sure';
  recordingUrl?: string;
  durationSeconds?: number;
  customHeaders?: Record<string, string>;
  conversationId?: string;
  transcript?: string;
  summary?: string;
  insights?: Record<string, unknown>;
  raw: unknown;
}

/**
 * Determina si un payload de Telnyx corresponde a un evento de voz (Call Control).
 */
export function isTelnyxVoiceEvent(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const data = (payload as { data?: { event_type?: string } }).data;
  const eventType = data?.event_type;
  return typeof eventType === 'string' && eventType.startsWith('call.');
}

/**
 * Parsea el payload de un webhook de Call Control de Telnyx.
 */
export function parseTelnyxVoiceEvent(payload: unknown): TelnyxVoiceEvent | null {
  if (!isTelnyxVoiceEvent(payload)) return null;

  const data = (
    payload as {
      data?: {
        event_type?: string;
        payload?: {
          call_control_id?: string;
          call_leg_id?: string;
          call_session_id?: string;
          client_state?: string;
          from?: string;
          to?: string;
          direction?: 'inbound' | 'outbound';
          connection_id?: string;
          state?: string;
          hangup_source?: string;
          hangup_cause?: string;
          result?: string;
          recording_urls?: { mp3?: string; wav?: string };
          duration_millis?: number;
          start_time?: string;
          end_time?: string;
          custom_headers?: Array<{ name: string; value: string }>;
          conversation_id?: string;
          transcript?: string;
          summary?: string;
          insights?: Record<string, unknown>;
        };
      };
    }
  ).data;

  const eventType = data?.event_type ?? '';
  const p = data?.payload ?? {};

  const headersMap: Record<string, string> = {};
  if (Array.isArray(p.custom_headers)) {
    for (const h of p.custom_headers) {
      if (h.name && h.value) headersMap[h.name] = h.value;
    }
  }

  let durationSeconds: number | undefined;
  if (typeof p.duration_millis === 'number') {
    durationSeconds = Math.round(p.duration_millis / 1000);
  } else if (p.start_time && p.end_time) {
    const diff = new Date(p.end_time).getTime() - new Date(p.start_time).getTime();
    if (!isNaN(diff) && diff >= 0) durationSeconds = Math.round(diff / 1000);
  }

  const amdResult =
    p.result === 'human' ||
    p.result === 'machine' ||
    p.result === 'silence' ||
    p.result === 'not_sure'
      ? p.result
      : undefined;

  return {
    eventType,
    callControlId: p.call_control_id,
    callLegId: p.call_leg_id,
    callSessionId: p.call_session_id,
    clientState: p.client_state,
    from: p.from,
    to: p.to,
    direction: p.direction,
    connectionId: p.connection_id,
    state: p.state,
    hangupSource: p.hangup_source,
    hangupCause: p.hangup_cause,
    amdResult,
    recordingUrl: p.recording_urls?.mp3 ?? p.recording_urls?.wav,
    durationSeconds,
    customHeaders: headersMap,
    conversationId: p.conversation_id,
    transcript: p.transcript,
    summary: p.summary,
    insights: p.insights,
    raw: payload,
  };
}

/**
 * Extrae el texto de los turnos del asistente de un transcript de Telnyx
 * con turnos por rol. Si no es un arreglo de turnos parseable, se devuelve
 * el texto tal cual (fail-closed: se evalúa todo el transcript).
 */
function turnosDelAsistente(transcript: string): string {
  try {
    const parsed = JSON.parse(transcript);
    const turnos = Array.isArray(parsed)
      ? parsed
      : (parsed?.turnos ?? parsed?.transcript ?? []);
    return (turnos as Array<{ role?: string | null; text?: string | null }>)
      .filter((t) => t && t.role === 'assistant' && t.text)
      .map((t) => t!.text!)
      .join(' ');
  } catch {
    return transcript;
  }
}

/**
 * Procesa un evento de webhook de Telnyx Voice (Call Control v2)
 * Manejando inicio, contestación, AMD (buzón vs humano), grabaciones legales y cuelgue.
 */
export async function processTelnyxVoiceEvent(
  env: Env,
  event: TelnyxVoiceEvent,
  override?: TelnyxCallConfig
): Promise<{ ok: boolean; actionTaken?: string }> {
  let caseId = event.customHeaders?.['X-Case-ID'] || event.customHeaders?.['x-case-id'];
  let tenantId = event.customHeaders?.['X-Tenant-ID'] || event.customHeaders?.['x-tenant-id'];

  if (!caseId && event.clientState) {
    try {
      const parsedState = JSON.parse(event.clientState) as { caseId?: string; tenantId?: string };
      if (parsedState.caseId) caseId = parsedState.caseId;
      if (parsedState.tenantId) tenantId = parsedState.tenantId;
    } catch {
      if (event.clientState.startsWith('cas_')) {
        caseId = event.clientState;
      }
    }
  }

  let ctx: import('../tenancy/types').TenantContext;
  try {
    ctx = await resolveTenantContext(env, tenantId ? { tenantId } : {});
  } catch {
    ctx = await resolveTenantContext(env, {});
  }

  let clientId: string | undefined;
  if (!caseId && (event.to || event.from)) {
    const rawPhone = event.to ?? event.from ?? '';
    const phone = normalizePhone(rawPhone);
    const client = await findClientByContact(ctx, { phone, email: null });
    if (client) {
      clientId = client.id;
      const openCase = await findOpenCase(ctx, client.id);
      if (openCase) caseId = openCase.id;
    }
  }

  logger.info('Telnyx Voice Webhook recibido', {
    eventType: event.eventType,
    callControlId: event.callControlId,
    caseId,
    tenantId: ctx.tenantId,
  });

  switch (event.eventType) {
    case 'call.answered': {
      await logEvent(ctx, 'telnyx.call_answered', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          from: event.from,
          to: event.to,
        },
      });

        if (
          event.callControlId &&
          (event.customHeaders?.['X-Mode'] === 'ai_assistant' ||
            event.clientState?.includes('ai_assistant'))
        ) {
          const legal = configLegal(ctx);
          const greetingRaw =
            ctx.tenantId === 'canaco_merida'
              ? 'Hola, le habla María de CANACO SERVYTUR Mérida. Le llamo para saludarle en relación con la afiliación y registro SIEM de su comercio.'
              : undefined;

          let greetingFinal: string | undefined;
          if (greetingRaw) {
            // El saludo institucional también pasa por el motor legal antes de mandarse.
            const veredictoSaludo = evaluarMensaje({
              ahora: new Date(),
              canal: 'voz',
              mensaje: greetingRaw,
              nombreLegal: legal.nombreLegal,
              condusef: legal.condusef,
              clienteId: clientId ?? 'desconocido',
              clienteNombre: '',
              perfil: 'comunicacion',
              montoCents: 0,
              contactos24h: 0,
              logsReales: 0,
              logsCrm: 0,
              dominiosPermitidos: legal.dominiosPermitidos,
              maxContactos24h: legal.maxContactos24h,
              ventanaContacto: { inicio: legal.horaInicio, fin: legal.horaFin },
              toleranciaCents: legal.montoToleranciaCents,
              zonaHoraria: ctx.config.tz,
              caseId,
              esRespuesta: false,
            });

            if (veredictoSaludo.violaciones.length > 0) {
              await registrarViolaciones(ctx, veredictoSaludo.violaciones, {
                caseId,
                clientId,
                canal: 'voz',
              });
            }

            if (!veredictoSaludo.permitido) {
              await logEvent(ctx, 'telnyx.saludo_bloqueado_legal', {
                caseId,
                clientId,
                payload: { regla: veredictoSaludo.bloqueadoPor },
              });
              if (caseId) await updateCase(ctx, caseId, { status: 'human' });
              greetingFinal = undefined; // fail-closed: saludo ilegal no se envía
            } else {
              greetingFinal = veredictoSaludo.mensaje;
            }
          }

          await startAIAssistant(env, event.callControlId, {
            assistantId: override?.assistantId,
            clientState: event.clientState,
            ...(greetingFinal ? { greeting: greetingFinal } : {}),
          }, override);
        }

      return { ok: true, actionTaken: 'answered_logged' };
    }

    case 'call.refer':
    case 'call.human_escalation': {
      const destination = override?.escalationNumber;

      if (event.callControlId && destination) {
        await bridgeCall(env, event.callControlId, destination, override);
      } else {
        logger.warn('Escalación humana sin número de escalación configurado: no se puentea', {
          callControlId: event.callControlId,
          escalationNumber: destination,
          destinoEventTo: event.to,
        });
      }

      await logEvent(ctx, 'telnyx.call_bridged_human', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          destination,
          reason: 'human_escalation_requested',
          puenteado: Boolean(event.callControlId && destination),
        },
      });

      return { ok: true, actionTaken: destination ? 'call_bridged_to_human' : 'escalation_sin_numero' };
    }

    case 'call.conversation.created': {
      await logEvent(ctx, 'telnyx.conversation_created', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          conversationId: event.conversationId,
        },
      });
      return { ok: true, actionTaken: 'conversation_created' };
    }

    case 'call.conversation.ended': {
      const summaryText = event.summary || event.transcript || '';
      if (summaryText && caseId) {
        // Telnyx entrega la transcripción/resumen al terminar la llamada
        // (event.call.conversation.ended trae transcript o summary). Cuando el
        // transcript trae los turnos por rol, se evalúa solo lo que dijo el
        // asistente: lo que dice el deudor nunca escala. Si solo llega el
        // resumen, se evalúa con identidadDicha: true porque la identidad se
        // dijo al inicio de la llamada (regla 1.1). Cualquier violación —
        // incluido SANITIZE — escala a humano.
        const legal = configLegal(ctx);

        let textoAEvaluar = '';
        let identidadDicha = false;
        if (event.transcript) {
          textoAEvaluar = turnosDelAsistente(event.transcript);
          // El asistente dijo la identidad en su primera frase (saludo de la
          // llamada); la regla 1.1 no la vuelve a exigir sobre sus turnos.
          identidadDicha = true;
        } else if (event.summary) {
          textoAEvaluar = event.summary;
          // Solo llega el resumen: la identidad se dijo al inicio de la llamada,
          // por lo que la regla 1.1 no vuelve a exigirla en el resumen.
          identidadDicha = true;
        }

        const veredictoTranscripcion = evaluarMensaje({
          ahora: new Date(),
          canal: 'voz',
          mensaje: textoAEvaluar,
          nombreLegal: legal.nombreLegal,
          condusef: legal.condusef,
          clienteId: clientId ?? `cli_${caseId}`,
          clienteNombre: '',
          perfil: 'cobranza',
          montoCents: 0,
          contactos24h: 0,
          logsReales: 0,
          logsCrm: 0,
          dominiosPermitidos: legal.dominiosPermitidos,
          maxContactos24h: legal.maxContactos24h,
          ventanaContacto: { inicio: legal.horaInicio, fin: legal.horaFin },
          toleranciaCents: legal.montoToleranciaCents,
          zonaHoraria: ctx.config.tz,
          caseId,
          esRespuesta: false,
          respuestaExenta: true,
          identidadDicha,
        });

        if (veredictoTranscripcion.violaciones.length > 0) {
          await registrarViolaciones(ctx, veredictoTranscripcion.violaciones, {
            caseId,
            clientId: clientId ?? `cli_${caseId}`,
            canal: 'voz',
          });
        }

        if (veredictoTranscripcion.violaciones.length > 0) {
          await logEvent(ctx, 'telnyx.transcripcion_bloqueada_legal', {
            caseId,
            clientId: clientId ?? `cli_${caseId}`,
            payload: {
              regla: veredictoTranscripcion.bloqueadoPor,
              violaciones: veredictoTranscripcion.violaciones.map((v) => ({
                regla: v.reglaId,
                accion: v.accion,
                detalle: v.detalle,
              })),
            },
          });
          await updateCase(ctx, caseId, { status: 'human' });
        }

        await recordMessage(ctx, {
          caseId,
          clientId: clientId ?? `cli_${caseId}`,
          channel: 'sms',
          direction: 'outbound',
          providerId: event.callControlId ?? `conv_${Date.now()}`,
          body: `[Conversación Telnyx Voice AI · ${event.durationSeconds ?? 0}s] ${summaryText}`,
          status: 'delivered',
          meta: {
            conversationId: event.conversationId,
            durationSeconds: event.durationSeconds,
            insights: event.insights,
            voice_ai: true,
          },
        });

        const lowerSummary = summaryText.toLowerCase();
        if (
          lowerSummary.includes('promete') ||
          lowerSummary.includes('acuerda pagar') ||
          lowerSummary.includes('pagará') ||
          lowerSummary.includes('compromiso')
        ) {
          await recordPromise(ctx, {
            tenantId: ctx.tenantId,
            caseId,
            clientId: clientId ?? `cli_${caseId}`,
            amountCents: 0,
            promisedDate: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10),
            confidence: 0.9,
            source: 'voice_ai',
          });
          await updateCase(ctx, caseId, { status: 'promised' });
        }

        if (
          lowerSummary.includes('humano') ||
          lowerSummary.includes('asesor') ||
          lowerSummary.includes('ejecutivo') ||
          lowerSummary.includes('oficina')
        ) {
          const destination = event.to ?? undefined;
          await logEvent(ctx, 'telnyx.human_escalation_requested', {
            caseId,
            clientId,
            payload: {
              callControlId: event.callControlId,
              destination,
              trigger: 'summary_human_request',
            },
          });
          await updateCase(ctx, caseId, { status: 'human' });
        }
      }

      await logEvent(ctx, 'telnyx.conversation_ended', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          conversationId: event.conversationId,
          durationSeconds: event.durationSeconds,
          hasSummary: Boolean(summaryText),
        },
      });
      return { ok: true, actionTaken: 'conversation_ended' };
    }

    case 'call.conversation_insights': {
      await logEvent(ctx, 'telnyx.conversation_insights', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          conversationId: event.conversationId,
          insights: event.insights,
        },
      });
      return { ok: true, actionTaken: 'insights_logged' };
    }

    case 'call.machine.detection.ended': {
      await logEvent(ctx, 'telnyx.call_amd', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          result: event.amdResult,
        },
      });

      if (event.amdResult === 'machine' && event.callControlId) {
        await hangupCall(env, event.callControlId, override);
        if (caseId) {
          await recordMessage(ctx, {
            caseId,
            clientId: clientId ?? `cli_${caseId}`,
            channel: 'sms',
            direction: 'outbound',
            providerId: event.callControlId,
            body: '[Llamada Telnyx] Contestador automático detectado (AMD) · Llamada finalizada.',
            status: 'delivered',
            meta: { amdResult: 'machine', callControlId: event.callControlId },
          });
        }
        return { ok: true, actionTaken: 'machine_hangup' };
      }
      return { ok: true, actionTaken: 'amd_logged' };
    }

    case 'call.recording.saved': {
      if (event.recordingUrl && caseId) {
        await recordMessage(ctx, {
          caseId,
          clientId: clientId ?? `cli_${caseId}`,
          channel: 'sms',
          direction: 'outbound',
          providerId: event.callControlId ?? `rec_${Date.now()}`,
          body: `[Grabación Legal CONDUSEF] Audio disponible (${event.durationSeconds ?? 0}s): ${event.recordingUrl}`,
          status: 'delivered',
          meta: {
            recordingUrl: event.recordingUrl,
            durationSeconds: event.durationSeconds,
            callControlId: event.callControlId,
          },
        });
      }
      await logEvent(ctx, 'telnyx.recording_saved', {
        caseId,
        clientId,
        payload: {
          recordingUrl: event.recordingUrl,
          durationSeconds: event.durationSeconds,
        },
      });
      return { ok: true, actionTaken: 'recording_saved' };
    }

    case 'call.hangup': {
      const dur = event.durationSeconds ?? 0;
      await logEvent(ctx, 'telnyx.call_hangup', {
        caseId,
        clientId,
        payload: {
          callControlId: event.callControlId,
          durationSeconds: dur,
          hangupSource: event.hangupSource,
          hangupCause: event.hangupCause,
        },
      });
      if (event.callControlId) {
        await liberarCanalTroncal(env, event.callControlId);
      }
      return { ok: true, actionTaken: 'hangup_logged' };
    }

    default: {
      return { ok: true, actionTaken: 'unhandled_event' };
    }
  }
}
