/**
 * OpenAPI 3.1 de Arkangel Cobranza (Orden 4, Parte E; completado en la 4c).
 *
 * El documento se genera a partir de `CATALOGO`: una entrada por ruta
 * registrada en los routers que monta `src/index.ts` (ver
 * `src/routes/montajes.ts`). El test "OpenAPI cobertura" de
 * `tests/order4.test.ts` recorre los routers montados y exige que cada ruta
 * esté aquí o en su lista explícita de excluidas, y que nada documentado
 * falte en los routers.
 */

import { Hono } from 'hono';
import type { Env } from '../types/env';

export const openapi = new Hono<{ Bindings: Env }>();

type Metodo = 'get' | 'post' | 'put' | 'delete';

/**
 * Cómo se autentica la ruta.
 * - operador: credencial de operador (OAuth 2.1 Bearer, llave de API de
 *   tenant o cookie de sesión). Sin credencial → 401; sin scope → 403.
 * - publico: sin credencial.
 * - deudor: token de sesión de deudor de /api/v1/a2a/auth (Bearer).
 * - portal: enlace firmado (?token=) y, tras verificar, X-Portal-Session.
 * - sesion: cookie de sesión del panel (ark_session).
 * - proveedor: webhook entrante firmado por el proveedor (Meta, Telnyx,
 *   Resend, Cobre, Conekta). Firma inválida → 401.
 */
type Auth = 'operador' | 'publico' | 'deudor' | 'portal' | 'sesion' | 'proveedor';

type Cuerpo = 'json' | 'multipart' | 'form' | 'ninguno';

interface RutaDoc {
  metodo: Metodo;
  /** Ruta en formato OpenAPI (`{param}`), con el prefijo de montaje. */
  ruta: string;
  resumen: string;
  tag: string;
  auth: Auth;
  /** Scope que exige la guardia de la ruta (solo auth = operador). */
  scope?: string;
  /** Por defecto: json en POST/PUT, ninguno en GET/DELETE. */
  cuerpo?: Cuerpo;
  /** Propiedades conocidas del cuerpo JSON (documentación, no validación). */
  campos?: Record<string, { type: string; description?: string }>;
  requeridos?: string[];
  /** Código de éxito (por defecto 200). */
  exito?: string;
  /** Respuesta de éxito no JSON. */
  tipoExito?: 'text/plain' | 'text/html';
  descripcion?: string;
  deprecated?: boolean;
}

/* ─────────────────────────────── Catálogo ─────────────────────────────── */

export const CATALOGO: readonly RutaDoc[] = [
  /* ── Autenticación del panel ── */
  { metodo: 'post', ruta: '/api/auth/register', resumen: 'Registro abierto deshabilitado: responde 403 registro_cerrado (alta solo por invitación)', tag: 'auth', auth: 'publico', cuerpo: 'ninguno', exito: '403' },
  { metodo: 'post', ruta: '/api/auth/login', resumen: 'Inicia sesión y emite la cookie ark_session', tag: 'auth', auth: 'publico', campos: { email: { type: 'string' }, password: { type: 'string' } }, requeridos: ['email', 'password'] },
  { metodo: 'post', ruta: '/api/auth/logout', resumen: 'Cierra la sesión actual', tag: 'auth', auth: 'sesion', cuerpo: 'ninguno' },
  { metodo: 'get', ruta: '/api/auth/session', resumen: 'Sesión actual y membresías del usuario', tag: 'auth', auth: 'sesion' },
  { metodo: 'post', ruta: '/api/auth/request-password-reset', resumen: 'Solicita un correo de restablecimiento de contraseña', tag: 'auth', auth: 'publico', campos: { email: { type: 'string' } }, requeridos: ['email'] },
  { metodo: 'post', ruta: '/api/auth/reset-password', resumen: 'Restablece la contraseña con el token del correo', tag: 'auth', auth: 'publico', campos: { token: { type: 'string' }, password: { type: 'string' } }, requeridos: ['token', 'password'] },
  { metodo: 'post', ruta: '/api/auth/change-password', resumen: 'Cambia la contraseña del usuario en sesión', tag: 'auth', auth: 'sesion', campos: { actual: { type: 'string' }, nueva: { type: 'string' } } },

  /* ── Salud ── */
  { metodo: 'get', ruta: '/api/v1/health', resumen: 'Health check del Worker', tag: 'health', auth: 'publico' },

  /* ── Ingesta ── */
  { metodo: 'post', ruta: '/api/v1/ingest/csv', resumen: 'Ingesta de cartera por CSV (deudores y casos)', tag: 'ingest', auth: 'operador', scope: 'ingest:write', cuerpo: 'multipart' },

  /* ── Casos ── */
  { metodo: 'get', ruta: '/api/v1/metrics/today', resumen: 'Métricas del día del tenant', tag: 'cases', auth: 'operador', scope: 'metrics:read' },
  { metodo: 'get', ruta: '/api/v1/cases/today', resumen: 'Casos programados para hoy', tag: 'cases', auth: 'operador', scope: 'cases:read' },
  { metodo: 'post', ruta: '/api/v1/disparar', resumen: 'Dispara la corrida de cobranza del día (pasa por el motor legal)', tag: 'cases', auth: 'operador', scope: 'cases:dispatch' },
  { metodo: 'get', ruta: '/api/v1/cases/{id}', resumen: 'Detalle de un caso', tag: 'cases', auth: 'operador', scope: 'cases:read' },
  { metodo: 'get', ruta: '/api/v1/cases/{id}/workspace', resumen: 'Espacio de trabajo del caso (historial, conversación, estado legal)', tag: 'cases', auth: 'operador', scope: 'cases:read' },
  { metodo: 'put', ruta: '/api/v1/cases/{id}/cfdi', resumen: 'Asocia o actualiza el CFDI del caso', tag: 'cases', auth: 'operador', scope: 'cases:write' },
  { metodo: 'post', ruta: '/api/v1/cases/{id}/notes', resumen: 'Agrega una nota interna al caso', tag: 'cases', auth: 'operador', scope: 'cases:write', campos: { texto: { type: 'string' } } },
  { metodo: 'post', ruta: '/api/v1/cases/{id}/reply', resumen: 'Responde al deudor por su canal (el motor legal decide si se envía)', tag: 'cases', auth: 'operador', scope: 'messages:send', campos: { body: { type: 'string', description: 'Texto del mensaje' }, channel: { type: 'string' } }, requeridos: ['body'], descripcion: 'Si el motor legal bloquea el envío responde 422 con la regla aplicada (campo regla) y sus violaciones.' },
  { metodo: 'post', ruta: '/api/v1/cases/{id}/resolve', resumen: 'Cierra el caso con un resultado', tag: 'cases', auth: 'operador', scope: 'cases:write' },
  { metodo: 'post', ruta: '/api/v1/cases/{id}/call', resumen: 'Inicia una llamada al deudor (horario y frecuencia del motor legal)', tag: 'voice', auth: 'operador', scope: 'messages:send', descripcion: 'Si el motor legal bloquea la llamada (horario, frecuencia, REPEP) no se marca.' },
  { metodo: 'post', ruta: '/api/v1/cases/{id}/call/transfer', resumen: 'Transfiere la llamada en curso a un operador humano', tag: 'voice', auth: 'operador', scope: 'messages:send' },
  { metodo: 'get', ruta: '/api/v1/telnyx/webrtc-token', resumen: 'Token WebRTC de Telnyx para el softphone del panel', tag: 'voice', auth: 'operador', scope: 'messages:send' },
  { metodo: 'post', ruta: '/api/v1/telnyx/assistant/sync', resumen: 'Sincroniza el asistente de voz de Telnyx con la configuración legal', tag: 'voice', auth: 'operador', scope: 'legal:config' },
  { metodo: 'post', ruta: '/api/v1/copilot/chat', resumen: 'Copiloto del operador sobre un caso (solo lectura)', tag: 'cases', auth: 'operador', scope: 'cases:read' },
  { metodo: 'post', ruta: '/api/v1/payments/reconcile', resumen: 'Concilia un pago contra los casos del tenant', tag: 'payments', auth: 'operador', scope: 'cases:write' },

  /* ── Clientes (deudores) ── */
  { metodo: 'get', ruta: '/api/v1/clients/{id}', resumen: 'Ficha del deudor', tag: 'clients', auth: 'operador', scope: 'clients:read' },
  { metodo: 'get', ruta: '/api/v1/clients/{id}/conversation', resumen: 'Conversación completa con el deudor', tag: 'clients', auth: 'operador', scope: 'messages:read' },

  /* ── Legal ── */
  { metodo: 'get', ruta: '/api/v1/legal/catalogo', resumen: 'Catálogo de reglas del motor legal', tag: 'legal', auth: 'operador', scope: 'legal:read' },
  { metodo: 'get', ruta: '/api/v1/legal/hoy', resumen: 'Estado legal del día (ventanas, bloqueos)', tag: 'legal', auth: 'operador', scope: 'legal:read' },
  { metodo: 'get', ruta: '/api/v1/system/status', resumen: 'Estado de canales y servicios del tenant', tag: 'system', auth: 'operador', scope: 'metrics:read' },

  /* ── Tenant ── */
  { metodo: 'get', ruta: '/api/v1/tenant/settings', resumen: 'Configuración del despacho (datos legales incluidos)', tag: 'tenant', auth: 'operador', scope: 'legal:read' },
  { metodo: 'put', ruta: '/api/v1/tenant/settings', resumen: 'Actualiza la configuración del despacho', tag: 'tenant', auth: 'operador', scope: 'legal:config' },
  { metodo: 'get', ruta: '/api/v1/tenant/members', resumen: 'Miembros del despacho', tag: 'tenant', auth: 'operador', scope: 'legal:read' },
  { metodo: 'post', ruta: '/api/v1/tenant/members/invite', resumen: 'Invita a un miembro al despacho', tag: 'tenant', auth: 'operador', scope: 'legal:config', campos: { email: { type: 'string' }, role: { type: 'string' } }, requeridos: ['email'] },
  { metodo: 'delete', ruta: '/api/v1/tenant/members/{userId}', resumen: 'Quita a un miembro del despacho', tag: 'tenant', auth: 'operador', scope: 'legal:config' },
  { metodo: 'get', ruta: '/api/v1/tenant/channels', resumen: 'Canales configurados (sin secretos)', tag: 'tenant', auth: 'operador', scope: 'legal:read' },
  { metodo: 'put', ruta: '/api/v1/tenant/channels', resumen: 'Configura credenciales de canal (se guardan cifradas)', tag: 'tenant', auth: 'operador', scope: 'legal:config' },
  { metodo: 'post', ruta: '/api/v1/tenant/channels/test', resumen: 'Prueba la conectividad de un canal', tag: 'tenant', auth: 'operador', scope: 'legal:read' },
  { metodo: 'get', ruta: '/api/v1/tenant/accounting-map', resumen: 'Mapa contable del tenant', tag: 'accounting', auth: 'operador', scope: 'accounting:read' },
  { metodo: 'put', ruta: '/api/v1/tenant/accounting-map', resumen: 'Actualiza el mapa contable del tenant', tag: 'accounting', auth: 'operador', scope: 'legal:config' },

  /* ── Agente (Muses) ── */
  { metodo: 'get', ruta: '/api/v1/state', resumen: 'Estado del tenant para el agente', tag: 'agent', auth: 'operador', scope: 'agent:read' },
  { metodo: 'post', ruta: '/api/v1/decide', resumen: 'Pide al motor una decisión para un caso (no envía)', tag: 'agent', auth: 'operador', scope: 'agent:decide' },
  { metodo: 'post', ruta: '/api/v1/dispatch', resumen: 'Despacha una acción decidida (el motor legal tiene la última palabra)', tag: 'agent', auth: 'operador', scope: 'agent:dispatch' },
  { metodo: 'post', ruta: '/api/v1/audit', resumen: 'Bitácora de auditoría de decisiones y envíos', tag: 'agent', auth: 'operador', scope: 'agent:audit' },
  { metodo: 'post', ruta: '/api/v1/classify', resumen: 'Clasifica un mensaje entrante del deudor', tag: 'agent', auth: 'operador', scope: 'agent:decide', campos: { inbound: { type: 'string' } }, requeridos: ['inbound'] },
  { metodo: 'post', ruta: '/api/v1/bot/classify', resumen: 'Alias de /api/v1/classify', tag: 'agent', auth: 'operador', scope: 'agent:decide', campos: { inbound: { type: 'string' } }, requeridos: ['inbound'], deprecated: true },
  { metodo: 'post', ruta: '/api/v1/scoring/calibrate', resumen: 'Recalibra el scoring de la cartera', tag: 'agent', auth: 'operador', scope: 'agent:decide', campos: { date: { type: 'string', description: 'YYYY-MM-DD (por defecto hoy en la zona del tenant)' } } },
  { metodo: 'post', ruta: '/api/v1/calibrate', resumen: 'Alias de /api/v1/scoring/calibrate', tag: 'agent', auth: 'operador', scope: 'agent:decide', deprecated: true },

  /* ── Contabilidad y reportes ── */
  { metodo: 'get', ruta: '/api/v1/contabilidad/resumen', resumen: 'Resumen contable del periodo', tag: 'accounting', auth: 'operador', scope: 'accounting:read' },
  { metodo: 'get', ruta: '/api/v1/reports/daily', resumen: 'Reporte diario', tag: 'reports', auth: 'operador', scope: 'metrics:read' },
  { metodo: 'post', ruta: '/api/v1/reports/daily/send', resumen: 'Envía el reporte diario por correo', tag: 'reports', auth: 'operador', scope: 'metrics:read' },

  /* ── Comunicación ── */
  { metodo: 'post', ruta: '/api/v1/comunicacion/preview', resumen: 'Vista previa de un mensaje con la decisión del motor legal', tag: 'comunicacion', auth: 'operador', scope: 'messages:send' },
  { metodo: 'post', ruta: '/api/v1/comunicacion/campaigns', resumen: 'Crea una campaña de comunicación', tag: 'comunicacion', auth: 'operador', scope: 'messages:send' },
  { metodo: 'get', ruta: '/api/v1/comunicacion/campaigns/{id}', resumen: 'Estado de una campaña', tag: 'comunicacion', auth: 'operador', scope: 'messages:read' },
  { metodo: 'post', ruta: '/api/v1/comunicacion/campaigns/{id}/pause', resumen: 'Pausa una campaña', tag: 'comunicacion', auth: 'operador', scope: 'messages:send', cuerpo: 'ninguno' },
  { metodo: 'post', ruta: '/api/v1/comunicacion/repep/upload', resumen: 'Carga la lista REPEP (no contactar)', tag: 'comunicacion', auth: 'operador', scope: 'legal:config', cuerpo: 'multipart' },
  { metodo: 'get', ruta: '/api/v1/comunicacion/repep/status', resumen: 'Estado de la lista REPEP del tenant', tag: 'comunicacion', auth: 'operador', scope: 'legal:read' },
  { metodo: 'post', ruta: '/api/v1/comunicacion/send', resumen: 'Envío transaccional (TransactionalDispatchV1)', tag: 'comunicacion', auth: 'operador', scope: 'messages:send' },

  /* ── A2A (deudor) ── */
  { metodo: 'post', ruta: '/api/v1/a2a/auth', resumen: 'Autentica al deudor para el canal A2A y emite sesión de ≤ 30 min', tag: 'a2a', auth: 'publico', campos: { caseId: { type: 'string' }, rfcLast4: { type: 'string' }, pin: { type: 'string' }, phone: { type: 'string' } }, requeridos: ['caseId'] },
  { metodo: 'get', ruta: '/api/v1/a2a/terms/{caseId}', resumen: 'Términos de deuda del caso', tag: 'a2a', auth: 'deudor' },
  { metodo: 'post', ruta: '/api/v1/a2a/negotiate', resumen: 'Evalúa una oferta de liquidación', tag: 'a2a', auth: 'deudor', campos: { caseId: { type: 'string' }, proposedAmountCents: { type: 'number' }, installments: { type: 'number' }, agentId: { type: 'string' } }, requeridos: ['caseId', 'proposedAmountCents'] },
  { metodo: 'get', ruta: '/api/v1/a2a/agreement/{id}', resumen: 'Convenio pactado y su CLABE SPEI', tag: 'a2a', auth: 'deudor' },
  { metodo: 'post', ruta: '/api/v1/a2a/mcp', resumen: 'MCP del deudor (JSON-RPC 2.0; los errores van en HTTP 200)', tag: 'mcp', auth: 'publico', descripcion: 'Las herramientas get_terms, submit_offer y get_agreement exigen el token de arkangel_a2a_auth.' },

  /* ── Llaves de API ── */
  { metodo: 'get', ruta: '/api/v1/keys', resumen: 'Lista llaves de API del tenant (sin la llave en texto plano)', tag: 'keys', auth: 'operador', scope: 'keys:manage' },
  { metodo: 'post', ruta: '/api/v1/keys', resumen: 'Crea una llave de API (se muestra una sola vez)', tag: 'keys', auth: 'operador', scope: 'keys:manage', campos: { nombre: { type: 'string' }, scopes: { type: 'array' }, expiresAt: { type: 'string' } }, requeridos: ['nombre'], exito: '201' },
  { metodo: 'delete', ruta: '/api/v1/keys/{id}', resumen: 'Revoca una llave de API', tag: 'keys', auth: 'operador', scope: 'keys:manage' },

  /* ── Portal del deudor ── */
  { metodo: 'post', ruta: '/api/v1/portal/{id}/link', resumen: 'Genera el enlace firmado del portal (≤ 7 días)', tag: 'portal', auth: 'operador', scope: 'messages:send' },
  { metodo: 'get', ruta: '/api/v1/portal/{id}', resumen: 'Datos del portal (sin monto ni CLABE hasta verificar)', tag: 'portal', auth: 'portal' },
  { metodo: 'post', ruta: '/api/v1/portal/{id}/verify', resumen: 'Verifica al titular (RFC/PIN) y emite X-Portal-Session', tag: 'portal', auth: 'portal' },
  { metodo: 'post', ruta: '/api/v1/portal/{id}/confirm', resumen: 'Confirma la promesa o el pago (con límite de intentos)', tag: 'portal', auth: 'portal' },
  { metodo: 'get', ruta: '/api/v1/portal/{id}/documento', resumen: 'Documento legal del caso', tag: 'portal', auth: 'portal', tipoExito: 'text/html' },
  { metodo: 'get', ruta: '/api/v1/portal/{id}/document', resumen: 'Alias de /api/v1/portal/{id}/documento', tag: 'portal', auth: 'portal', tipoExito: 'text/html', deprecated: true },

  /* ── NOM-151 ── */
  { metodo: 'get', ruta: '/api/v1/nom151/psc/settings', resumen: 'Configuración de ATEB PSC (API key enmascarada)', tag: 'nom151', auth: 'operador', scope: 'legal:config' },
  { metodo: 'post', ruta: '/api/v1/nom151/psc/settings', resumen: 'Guarda las credenciales y opciones de ATEB PSC', tag: 'nom151', auth: 'operador', scope: 'legal:config' },
  { metodo: 'get', ruta: '/api/v1/nom151/cases/{caseId}', resumen: 'Constancias NOM-151 del caso', tag: 'nom151', auth: 'operador', scope: 'legal:read' },
  { metodo: 'post', ruta: '/api/v1/nom151/cases/{caseId}/issue', resumen: 'Emite una constancia NOM-151 para el caso', tag: 'nom151', auth: 'operador', scope: 'legal:evidence' },
  { metodo: 'get', ruta: '/api/v1/nom151/cases/{caseId}/docket', resumen: 'Expediente probatorio del caso', tag: 'nom151', auth: 'operador', scope: 'legal:evidence' },
  { metodo: 'get', ruta: '/api/v1/nom151/cases/{caseId}/docket/printable', resumen: 'Expediente imprimible', tag: 'nom151', auth: 'operador', scope: 'legal:evidence', tipoExito: 'text/html' },
  { metodo: 'get', ruta: '/api/v1/nom151/cases/{caseId}/worm-chain', resumen: 'Cadena WORM de eventos del caso', tag: 'nom151', auth: 'operador', scope: 'legal:evidence' },
  { metodo: 'get', ruta: '/api/v1/nom151/{folio}', resumen: 'Verificador público NOM-151 (solo si NOM151_PUBLIC_VERIFY=true; si no, 404)', tag: 'nom151', auth: 'publico' },
  { metodo: 'get', ruta: '/api/v1/nom151/{folio}/document', resumen: 'Documento NOM-151 imprimible (solo si NOM151_PUBLIC_VERIFY=true)', tag: 'nom151', auth: 'publico', tipoExito: 'text/html' },

  /* ── Hermes (análisis asíncrono) ── */
  { metodo: 'post', ruta: '/api/v1/hermes/forensics/{caseId}', resumen: 'Lanza el análisis forense del caso', tag: 'hermes', auth: 'operador', scope: 'cases:resolve' },
  { metodo: 'post', ruta: '/api/v1/hermes/skip-trace/{clientId}', resumen: 'Lanza la localización del deudor', tag: 'hermes', auth: 'operador', scope: 'clients:read' },
  { metodo: 'post', ruta: '/api/v1/hermes/docket-synthesis/{caseId}', resumen: 'Lanza la síntesis del expediente', tag: 'hermes', auth: 'operador', scope: 'cases:write' },
  { metodo: 'get', ruta: '/api/v1/hermes/jobs/{jobId}', resumen: 'Estado de un trabajo de Hermes', tag: 'hermes', auth: 'operador', scope: 'cases:read' },
  { metodo: 'get', ruta: '/api/v1/hermes/cases/{caseId}/jobs', resumen: 'Trabajos de Hermes del caso', tag: 'hermes', auth: 'operador', scope: 'cases:read' },
  { metodo: 'get', ruta: '/api/v1/hermes/clients/{clientId}/jobs', resumen: 'Trabajos de Hermes del deudor', tag: 'hermes', auth: 'operador', scope: 'clients:read' },

  /* ── MCP de operador ── */
  { metodo: 'post', ruta: '/api/v1/mcp', resumen: 'MCP de operador (Streamable HTTP, JSON-RPC 2.0)', tag: 'mcp', auth: 'operador', descripcion: 'Cada herramienta exige su propio scope; sin credencial responde 401 con WWW-Authenticate.' },

  /* ── Webhooks salientes ── */
  { metodo: 'get', ruta: '/api/v1/webhooks/endpoints', resumen: 'Lista endpoints de webhooks salientes', tag: 'webhooks', auth: 'operador', scope: 'webhooks:manage' },
  { metodo: 'post', ruta: '/api/v1/webhooks/endpoints', resumen: 'Registra un endpoint de webhook saliente (secreto cifrado)', tag: 'webhooks', auth: 'operador', scope: 'webhooks:manage', campos: { url: { type: 'string' }, eventos: { type: 'array' }, secreto: { type: 'string' } }, requeridos: ['url', 'eventos', 'secreto'], exito: '201' },
  { metodo: 'delete', ruta: '/api/v1/webhooks/endpoints/{id}', resumen: 'Desactiva un endpoint de webhook saliente', tag: 'webhooks', auth: 'operador', scope: 'webhooks:manage' },
  { metodo: 'post', ruta: '/api/v1/webhooks/endpoints/eventos/{evento}', resumen: 'Dispara un evento a los endpoints que lo escuchan', tag: 'webhooks', auth: 'operador', scope: 'webhooks:manage' },

  /* ── Webhooks entrantes de proveedores ── */
  { metodo: 'get', ruta: '/webhooks/whatsapp', resumen: 'Verificación del webhook de WhatsApp Cloud API (hub.challenge)', tag: 'webhooks-entrantes', auth: 'publico', tipoExito: 'text/plain' },
  { metodo: 'post', ruta: '/webhooks/whatsapp', resumen: 'Eventos de WhatsApp Cloud API (X-Hub-Signature-256)', tag: 'webhooks-entrantes', auth: 'proveedor' },
  { metodo: 'post', ruta: '/webhooks/telnyx', resumen: 'Eventos de Telnyx (SMS y voz, firma Ed25519)', tag: 'webhooks-entrantes', auth: 'proveedor' },
  { metodo: 'post', ruta: '/webhooks/resend', resumen: 'Eventos de Resend (firma Svix)', tag: 'webhooks-entrantes', auth: 'proveedor' },
  { metodo: 'post', ruta: '/webhooks/cobre', resumen: 'Eventos de pago de Cobre', tag: 'webhooks-entrantes', auth: 'proveedor' },
  { metodo: 'post', ruta: '/webhooks/conekta', resumen: 'Eventos de pago de Conekta', tag: 'webhooks-entrantes', auth: 'proveedor' },

  /* ── OAuth 2.1 ── */
  { metodo: 'get', ruta: '/.well-known/oauth-protected-resource', resumen: 'Metadatos del recurso protegido (RFC 9728)', tag: 'oauth', auth: 'publico' },
  { metodo: 'get', ruta: '/.well-known/oauth-protected-resource/api/v1/mcp', resumen: 'Metadatos del recurso protegido del MCP (MCP Authorization)', tag: 'oauth', auth: 'publico' },
  { metodo: 'get', ruta: '/.well-known/oauth-authorization-server', resumen: 'Metadatos del servidor de autorización (RFC 8414)', tag: 'oauth', auth: 'publico' },
  { metodo: 'post', ruta: '/oauth/register', resumen: 'Registro dinámico de cliente (RFC 7591)', tag: 'oauth', auth: 'publico', exito: '201' },
  { metodo: 'get', ruta: '/oauth/authorize', resumen: 'Pantalla de consentimiento (exige sesión del panel; sin ella redirige a login)', tag: 'oauth', auth: 'sesion', tipoExito: 'text/html' },
  { metodo: 'post', ruta: '/oauth/authorize', resumen: 'Concede la autorización y redirige con el código (PKCE S256)', tag: 'oauth', auth: 'sesion', cuerpo: 'form', exito: '302', descripcion: 'Exige csrf_token: HMAC firmado por el Worker sobre (sesión, client_id, expiración) emitido por GET /oauth/authorize. Ausente, alterado, de otra sesión o vencido → 400.' },
  { metodo: 'post', ruta: '/oauth/token', resumen: 'Intercambia el código por access + refresh token, o renueva', tag: 'oauth', auth: 'publico', cuerpo: 'form' },
  { metodo: 'post', ruta: '/oauth/revoke', resumen: 'Revoca un access o refresh token (RFC 7009)', tag: 'oauth', auth: 'publico', cuerpo: 'form' },

  /* ── Documentación y avisos ── */
  { metodo: 'get', ruta: '/llms.txt', resumen: 'Puntero de documentación para máquinas', tag: 'docs', auth: 'publico', tipoExito: 'text/plain' },
  { metodo: 'get', ruta: '/privacidad', resumen: 'Aviso de privacidad', tag: 'docs', auth: 'publico', tipoExito: 'text/plain' },
  { metodo: 'get', ruta: '/terminos', resumen: 'Términos de servicio', tag: 'docs', auth: 'publico', tipoExito: 'text/plain' },
  { metodo: 'get', ruta: '/seguridad', resumen: 'Política de seguridad', tag: 'docs', auth: 'publico', tipoExito: 'text/plain' },
];

/* ─────────────────────────────── Generación ─────────────────────────────── */

const SECURITY_SCHEMES = {
  BearerAuth: {
    type: 'http',
    scheme: 'bearer',
    description:
      'Token de acceso OAuth 2.1 o llave de API de tenant (ak_...). Para el canal A2A, el token de sesión de deudor.',
  },
  ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key', description: 'Llave de API de tenant.' },
  SessionCookie: { type: 'apiKey', in: 'cookie', name: 'ark_session', description: 'Sesión del panel.' },
  PortalSession: {
    type: 'apiKey',
    in: 'header',
    name: 'X-Portal-Session',
    description: 'Sesión del portal del deudor, emitida por POST /api/v1/portal/{id}/verify.',
  },
} as const;

const ERROR_RESPONSE = {
  description: 'Error (formato común)',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          error: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  code: { description: 'Código estable de error' },
                  message: { type: 'string' },
                  regla: { type: 'string', description: 'Regla del motor legal cuando code = legal_blocked' },
                },
              },
            ],
          },
        },
      },
      example: { error: { code: 'legal_blocked', message: 'bloqueado por el motor legal', regla: '4.1' } },
    },
  },
} as const;

const SEGURIDAD: Record<Auth, readonly Record<string, string[]>[]> = {
  operador: [{ BearerAuth: [] }, { ApiKeyAuth: [] }, { SessionCookie: [] }],
  publico: [],
  deudor: [{ BearerAuth: [] }],
  portal: [{}, { PortalSession: [] }],
  sesion: [{ SessionCookie: [] }],
  proveedor: [],
};

function operacion(r: RutaDoc): Record<string, unknown> {
  const parametros = [...r.ruta.matchAll(/\{([^}]+)\}/g)].map((m) => ({
    name: m[1],
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
  if (r.auth === 'portal') {
    parametros.push({ name: 'token', in: 'query', required: false, schema: { type: 'string' } });
  }

  const cuerpo = r.cuerpo ?? (r.metodo === 'post' || r.metodo === 'put' ? 'json' : 'ninguno');
  let requestBody: Record<string, unknown> | undefined;
  if (cuerpo === 'json') {
    requestBody = {
      required: Boolean(r.requeridos?.length),
      content: {
        'application/json': {
          schema: {
            type: 'object',
            ...(r.campos ? { properties: r.campos } : {}),
            ...(r.requeridos?.length ? { required: r.requeridos } : {}),
          },
        },
      },
    };
  } else if (cuerpo === 'multipart') {
    requestBody = {
      required: true,
      content: {
        'multipart/form-data': {
          schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } },
        },
      },
    };
  } else if (cuerpo === 'form') {
    requestBody = {
      required: true,
      content: { 'application/x-www-form-urlencoded': { schema: { type: 'object' } } },
    };
  }

  const exito = r.exito ?? '200';
  const respuestas: Record<string, unknown> = {
    [exito]:
      exito === '302'
        ? { description: 'Redirección' }
        : {
            description: exito.startsWith('2') ? 'OK' : 'Respuesta fija de la ruta',
            content: r.tipoExito
              ? { [r.tipoExito]: { schema: { type: 'string' } } }
              : { 'application/json': { schema: { type: 'object' } } },
          },
  };
  if (requestBody || parametros.length) respuestas['400'] = ERROR_RESPONSE;
  if (r.auth !== 'publico') respuestas['401'] = ERROR_RESPONSE;
  if (r.auth === 'operador') respuestas['403'] = ERROR_RESPONSE;
  if (parametros.some((p) => p.in === 'path')) respuestas['404'] = ERROR_RESPONSE;

  return {
    operationId: `${r.metodo}_${r.ruta.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
    summary: r.resumen,
    ...(r.descripcion ? { description: r.descripcion } : {}),
    tags: [r.tag],
    security: SEGURIDAD[r.auth],
    ...(r.scope ? { 'x-required-scope': r.scope } : {}),
    ...(r.deprecated ? { deprecated: true } : {}),
    ...(parametros.length ? { parameters: parametros } : {}),
    ...(requestBody ? { requestBody } : {}),
    responses: respuestas,
  };
}

export function construirOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of CATALOGO) {
    (paths[r.ruta] ??= {})[r.metodo] = operacion(r);
  }
  const tags = [...new Set(CATALOGO.map((r) => r.tag))].map((name) => ({ name }));
  return {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'Arkangel Cobranza API',
      version: '1.0.0',
      description:
        'API de la plataforma Arkangel (cobranza en cumplimiento CONDUSEF). Sistema de falla cerrada: ' +
        'sin datos legales del tenant no se envía nada; sin credencial válida todo es 401. ' +
        'x-required-scope indica el scope que exige cada operación.',
    },
    servers: [{ url: 'https://arkangel.arksystems.site' }],
    paths,
    components: { securitySchemes: SECURITY_SCHEMES },
    tags,
  };
}

const OPENAPI = construirOpenApi();

openapi.get('/api/v1/openapi.json', (c) => c.json(OPENAPI));
