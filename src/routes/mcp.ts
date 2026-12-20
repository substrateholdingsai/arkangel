/**
 * MCP de operador — solo lectura (Orden 4, Parte C).
 *
 * Endpoint `/api/v1/mcp` con transporte Streamable HTTP (respuesta directa,
 * JSON-RPC 2.0). Acepta token OAuth 2.1 (Authorization: Bearer) o llave de API
 * de tenant (X-API-Key / Authorization: Bearer).
 *
 * Solo tools de solo lectura: no contactan deudores y no cambian datos.
 * Cada tool declara su scope y su nivel (todas "Auto" de lectura). Los datos
 * del deudor van enmascarados por defecto; el dato completo requiere
 * `clients:read` y queda registrado.
 *
 * Cada llamada queda en un evento `mcp.call` visible en `audit_day`.
 */

import { Hono } from 'hono';
import { logger } from '../lib/logger';
import { resolveTenantContextDeRequest } from '../tenancy/context';
import {
  canActOnTenant,
  hasScope,
  type Principal,
} from '../auth/principal';
import { evaluarMensaje } from '../legal/motor';
import { configLegal } from '../legal/config';
import { catalogoReglas } from '../legal/motor';
import { logEventForTenant } from '../services/eventos';
import { maskPhone } from '../lib/phone';
import { nowIso } from '../services/db';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import type { Scope } from '../auth/scopes';

export const mcp = new Hono<{ Bindings: Env; Variables: AuthVars }>();

const MCP_PROTOCOL_VERSION = '2026-07-28';

const SKILL_TEXTO = `# Skill del operador — Arkangel MCP (v1, solo lectura)

**Versión:** 1.0.0  
**Ámbito:** consola de operadores de despachos de cobranza.  
**Estado:** solo lectura. Las herramientas de escritura (\`send_message\`, \`run_campaign\`, \`place_voice_call\`, \`quote_settlement\`, …) llegan en la Orden 5, sobre \`enviarConCumplimiento\` y con una cola de aprobación humana.

---

## 1. Primero sandbox / dry_run

Nunca operes sobre cartera real sin confirmación humana explícita. En entorno \`sandbox\` los adaptadores de canal (WhatsApp, SMS, email, voz) no hacen red pase lo que pase. El motor legal funciona en modo dry-run para previsiones: \`preview_message\` evalúa y devuelve violaciones, pero **no envía nada y no guarda token de envío**.

---

## 2. El motor legal decide qué está permitido

El agente **propone**; el motor legal **decide**. Cada regla de esta skill ya la aplica el Worker: motor legal, scopes de la llave/token OAuth, enmascaramiento de datos del deudor y el gate de envío. La skill guía, no protege: si la skill y el código discrepan, gana el código.

Nunca intentes rodear el gate: no firmes mensajes, no reintentes un bloqueo cambiando el canal, no uses credenciales de otro tenant.

---

## 3. Identidad del remitente (regla 1.1)

- **Acreedor directo:** escribe en su propio nombre (razón social del tenant).
- **Despacho de terceros:** siempre se identifica como despacho de cobranza y nombra al acreedor por cuenta de quien cobra.
- **Nunca** se presenta como abogado ni como autoridad judicial.

Negociación y montos: fuera de WhatsApp (canales adecuados y con el consentimiento del titular).

---

## 4. Evidencia por acción

Cada acción queda registrada (evento de auditoría con tenant, principal, tool, argumentos sin PII y resultado), visible en \`audit_day\`. La CLABE de liquidación solo se comunica tras un acuerdo válido (convenio aceptado dentro del margen autorizado por el tenant).

---

## 5. Qué NO hacer

- Amenazar, intimidar o coercitivo.
- Contactar a terceros o hacer referencias a terceros.
- Revelar la deuda a quien no sea el titular de la deuda.
- Prometer quitas o plazos que el tenant no haya autorizado (respeta \`a2a_max_discount_pct\` y \`a2a_max_installments\`).
- Suplantar identidad legal del tenant.

---

## 6. Cómo usar las tools de esta v1 (recorrido sugerido)

1. \`get_daily_overview\` — estado del día del tenant.
2. \`list_cases\` — casos con deudor enmascarado.
3. \`get_contact_eligibility\` — ¿se puede contactar hoy? (motor legal, dry-run).
4. \`preview_message\` — borrador → texto saneado + violaciones; si hay \`legal_blocked\`, no envíes.
5. \`get_case_workspace\` / \`get_payment_status\` — contexto del caso y pagos.
6. \`list_legal_rules\` — catálogo de reglas aplicables.
7. \`audit_day\` — qué se hizo hoy y quién lo hizo.

La escritura (envío de mensajes, campañas, llamadas de voz, quitas) llega en la Orden 5, solo tras aprobación humana que marque el nivel de operación.
`;

const SKILL_URI = 'skill://arkangel/operador';
const SKILL_PROMPT_NAME = 'operador-skill';

function skillTexto(): string {
  return SKILL_TEXTO;
}

/* ── Resolución del principal: OAuth 2.1 o llave de API ─────────────── */

interface PrincipalResuelto {
  principal: Principal;
  tenantId: string;
}

async function resolverPrincipalMCP(
  env: Env,
  request: Request
): Promise<PrincipalResuelto | null> {
  const header = request.headers.get('authorization') ?? '';
  const xApiKey = request.headers.get('x-api-key') ?? '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : null;
  const key = token ?? (xApiKey || null);
  if (!key) return null;

  // 1) OAuth 2.1 access token
  const { validarAccessToken } = await import('../auth/oauth');
  const oauth = await validarAccessToken(env, key);
  if (oauth) {
    const principal: Principal = {
      kind: 'oauth',
      actorId: oauth.userId,
      tenantId: oauth.tenantId,
      role: 'service_readonly',
      scopes: new Set<Scope>(oauth.scopes),
    };
    return { principal, tenantId: oauth.tenantId };
  }

  // 2) Llave de API de tenant
  const { resolveApiKey } = await import('../services/apiKeys');
  const row = await resolveApiKey(env, key);
  if (row) {
    const principal: Principal = {
      kind: 'apikey',
      actorId: row.id,
      tenantId: row.tenant_id,
      role: 'service_readonly',
      scopes: new Set<Scope>(row.scopes as Scope[]),
    };
    return { principal, tenantId: row.tenant_id };
  }

  return null;
}

function requiereScope(principal: Principal, scope: Scope): Response | null {
  if (!hasScope(principal, scope)) {
    return jsonRpcResponse(null, { error: { code: -32003, message: `alcance_insuficiente: '${scope}'` } }, 403);
  }
  return null;
}

/* ── Enmascaramiento de datos del deudor ────────────────────────────── */

function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!local || !domain) return '•••@•••';
  return `${local[0] ?? '•'}***@${domain}`;
}

function maskCurp(curp: string | null): string | null {
  if (!curp) return null;
  if (curp.length <= 4) return '••••••';
  return `•`.repeat(curp.length - 4) + curp.slice(-4);
}

function enmascararCliente(row: any, full: boolean): any {
  if (!row) return null;
  return {
    id: row.id,
    name: full ? row.name : row.name ? row.name[0] + '***'.repeat(Math.max(0, row.name.trim().split(/\s+/).pop().length)) : '••••',
    phone: full ? row.phone : maskPhone(row.phone),
    email: full ? row.email : maskEmail(row.email),
    curp: full ? row.curp : maskCurp(row.curp),
    rfc: full ? row.rfc : null,
  };
}

/** Argumentos de la tool sin PII, para la bitácora de auditoría. */
function argsSinPII(args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  const copia: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (/phone|email|curp|rfc|nombre|name|message|texto|body/.test(k)) {
      copia[k] = '[PII]';
    } else {
      copia[k] = v;
    }
  }
  return copia;
}

/** Registra la llamada MCP (visible en audit_day). No tumba la petición. */
async function registrarLlamadaMCP(
  env: Env,
  tenantId: string,
  principal: Principal,
  tool: string,
  args: unknown,
  resultado: 'ok' | 'error'
): Promise<void> {
  try {
    await logEventForTenant(env, tenantId, 'mcp.call', {
      caseId: null,
      clientId: null,
      payload: {
        tool,
        argumentos: argsSinPII(args),
        actor: principal.kind === 'oauth' ? `oauth:${principal.actorId}` : `apikey:${principal.actorId}`,
        resultado,
        ts: nowIso(),
      },
    });
  } catch (error) {
    logger.warn('No se pudo registrar la llamada MCP', { tool, motivo: error instanceof Error ? error.message : String(error) });
  }
}

/* ── JSON-RPC helpers ───────────────────────────────────────────────── */

function jsonRpcResponse(id: unknown, body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...body }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/* ── Montaje del router ─────────────────────────────────────────────── */

mcp.post('/', async (c) => {
  let body: any;
  try {
    body = await c.req.json<any>();
  } catch {
    return jsonRpcResponse(null, { error: { code: -32700, message: 'Parse error: JSON inválido' } }, 200);
  }

  const { jsonrpc, method, params, id } = body || {};
  if (jsonrpc !== '2.0') {
    return jsonRpcResponse(id, { error: { code: -32600, message: 'Invalid Request: jsonrpc must be 2.0' } }, 200);
  }

  const resuelto = await resolverPrincipalMCP(c.env, c.req.raw);
  if (!resuelto) {
    return jsonRpcResponse(id, { error: { code: -32001, message: 'credencial_requerida: token OAuth 2.1 o llave de API de tenant' } }, 401);
  }

  const { principal, tenantId } = resuelto;
  if (!canActOnTenant(principal, tenantId)) {
    return jsonRpcResponse(id, { error: { code: -32001, message: 'tenant_forbidden' } }, 403);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });

  /* ── initialize ── */
  if (method === 'initialize') {
    return jsonRpcResponse(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: {},
        resources: { uri: [SKILL_URI] },
        prompts: { name: [SKILL_PROMPT_NAME] },
      },
      serverInfo: { name: 'arkangel-mcp-operador', version: '1.0.0' },
      instructions:
        'MCP de operador de Arkangel, SOLO LECTURA. Las herramientas no contactan deudores ni cambian datos. ' +
        'Autenticación: token OAuth 2.1 (Authorization: Bearer) o llave de API de tenant (X-API-Key). ' +
        'Usa el recurso/prompt "operador-skill" para la guía del agente: primero sandbox/dry_run, el motor legal decide, ' +
        'el agente propone y nunca ejecuta fuera del gate. La escritura llega en la Orden 5 con aprobación humana.',
    }, 200);
  }

  if (method === 'notifications/initialized') {
    return new Response(null, { status: 204 });
  }

  /* ── tools/list ── */
  if (method === 'tools/list') {
    return jsonRpcResponse(id, {
      tools: [
        {
          name: 'get_daily_overview',
          description: 'Resumen del día del tenant: casos, mensajes, promesas y monto cobrado. Solo lectura.',
          inputSchema: { type: 'object', properties: { fecha: { type: 'string', description: 'YYYY-MM-DD; por defecto hoy' } } },
          annotations: { scope: 'metrics:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'list_cases',
          description: 'Lista casos del tenant con datos del deudor enmascarados (teléfono, email, CURP).',
          inputSchema: {
            type: 'object',
            properties: {
              limite: { type: 'number', description: 'Máximo de casos (default 50, máximo 200)' },
              estado: { type: 'string', description: 'Filtrar por estado del caso' },
            },
          },
          annotations: { scope: 'cases:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'get_case_workspace',
          description: 'Detalle de un caso y su cliente, últimos mensajes y promesas abiertas.',
          inputSchema: { type: 'object', properties: { caseId: { type: 'string' } }, required: ['caseId'] },
          annotations: { scope: 'cases:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'get_contact_eligibility',
          description: 'Elegibilidad de contacto del deudor según el motor legal (dry-run: no envía nada).',
          inputSchema: { type: 'object', properties: { caseId: { type: 'string' } }, required: ['caseId'] },
          annotations: { scope: 'legal:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'list_legal_rules',
          description: 'Catálogo de reglas del motor legal aplicables al tenant.',
          inputSchema: { type: 'object', properties: {} },
          annotations: { scope: 'legal:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'get_payment_status',
          description: 'Estado de pago de un caso (adeudo, promesas, pagos reportados).',
          inputSchema: { type: 'object', properties: { caseId: { type: 'string' } }, required: ['caseId'] },
          annotations: { scope: 'cases:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'audit_day',
          description: 'Eventos de auditoría del día (llaves de API, llamadas MCP, portal deudor).',
          inputSchema: { type: 'object', properties: { fecha: { type: 'string', description: 'YYYY-MM-DD; por defecto hoy' } } },
          annotations: { scope: 'legal:read', nivel: 'Auto', soloLectura: true },
        },
        {
          name: 'preview_message',
          description: 'Pasa un borrador por el motor legal y devuelve texto saneado + violaciones; NO envía nada.',
          inputSchema: {
            type: 'object',
            properties: {
              caseId: { type: 'string', description: 'Caso al que va dirigido el mensaje' },
              mensaje: { type: 'string', description: 'Texto del borrador a evaluar' },
              canal: { type: 'string', enum: ['whatsapp', 'sms', 'email', 'voz'], description: 'Canal previsto' },
              esRespuesta: { type: 'boolean', description: 'Si es respuesta a un mensaje del deudor' },
            },
            required: ['mensaje', 'canal'],
          },
          annotations: { scope: 'legal:read', nivel: 'Auto', soloLectura: true },
        },
      ],
    }, 200);
  }

  /* ── resources/list y prompts/list (skill de respaldo) ── */

  if (method === 'resources/list') {
    return jsonRpcResponse(id, {
      resources: [
        {
          uri: SKILL_URI,
          name: 'Skill del operador — Arkangel MCP',
          mimeType: 'text/markdown',
          description: 'Guía del agente autorizado: sandbox primero, motor legal al mando, escritura solo con aprobación humana (Orden 5).',
        },
      ],
    }, 200);
  }

  if (method === 'prompts/list') {
    return jsonRpcResponse(id, {
      prompts: [
        {
          name: SKILL_PROMPT_NAME,
          title: 'Skill del operador',
          description: 'Mismo texto que el recurso skill://arkangel/operador, para clientes MCP que no soportan skills.',
        },
      ],
    }, 200);
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri === SKILL_URI) {
      return jsonRpcResponse(id, {
        contents: [{ uri: SKILL_URI, mimeType: 'text/markdown', text: skillTexto() }],
      }, 200);
    }
    return jsonRpcResponse(id, { error: { code: -32602, message: `Recurso no encontrado: ${uri}` } }, 400);
  }

  if (method === 'prompts/get') {
    const name = params?.name;
    if (name === SKILL_PROMPT_NAME) {
      return jsonRpcResponse(id, {
        description: skillTexto().slice(0, 200),
        messages: [{ role: 'user', content: { type: 'text', text: skillTexto() } }],
      }, 200);
    }
    return jsonRpcResponse(id, { error: { code: -32602, message: `Prompt no encontrado: ${name}` } }, 400);
  }

  /* ── tools/call ── */
  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};

    const bloqueo = async (scope: Scope) => {
      const denegado = requiereScope(principal, scope);
      if (denegado) return denegado;
      return null;
    };

    try {
      if (toolName === 'get_daily_overview') {
        const denegado = await bloqueo('metrics:read');
        if (denegado) return denegado;
        const fecha = String(args.fecha ?? new Date().toISOString().slice(0, 10));
        const { dailyMetrics } = await import('../services/metricas');
        const metrics = await dailyMetrics(ctx, fecha);
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_daily_overview', { fecha }, 'ok');
        return jsonRpcResponse(id, { result: { content: [{ type: 'text', text: JSON.stringify(metrics, null, 2) }] } }, 200);
      }

      if (toolName === 'list_cases') {
        const denegado = await bloqueo('cases:read');
        if (denegado) return denegado;
        const limite = Math.min(Math.max(Number(args.limite ?? 50), 1), 200);
        const estado = args.estado ? String(args.estado) : null;
        let sql = `SELECT id, case_date, client_id, debt_id, name, phone, email, amount_cents, status, score, score_band, channel_state, source, created_at, updated_at, pago_reportado_at
                   FROM cases WHERE tenant_id = ?`;
        const binds: unknown[] = [ctx.tenantId];
        if (estado) { sql += ` AND status = ?`; binds.push(estado); }
        sql += ` ORDER BY updated_at DESC LIMIT ?`; binds.push(limite);
        const rows = await ctx.env.DB.prepare(sql).bind(...binds).all<any>();
        const full = hasScope(principal, 'clients:read');
        const casos = (rows.results ?? []).map((row: any) => ({
          id: row.id,
          caseDate: row.case_date,
          clientId: row.client_id,
          amountCents: row.amount_cents,
          status: row.status,
          score: row.score,
          scoreBand: row.score_band,
          client: enmascararCliente({
            id: row.client_id, name: row.name, phone: row.phone, email: row.email, curp: null, rfc: null,
          }, full),
        }));
        await registrarLlamadaMCP(c.env, tenantId, principal, 'list_cases', { limite, estado, fullDatos: full }, 'ok');
        return jsonRpcResponse(id, { result: { content: [{ type: 'text', text: JSON.stringify({ casos, total: casos.length, fullDatosCliente: full }, null, 2) }] } }, 200);
      }

      if (toolName === 'get_case_workspace') {
        const denegado = await bloqueo('cases:read');
        if (denegado) return denegado;
        const caseId = String(args.caseId ?? '');
        if (!caseId) return jsonRpcResponse(id, { error: { code: -32602, message: 'caseId requerido' } }, 400);
        const caseRow = await ctx.env.DB.prepare(
          `SELECT * FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseId).first<any>();
        if (!caseRow) return jsonRpcResponse(id, { error: { code: -32604, message: 'Caso no encontrado' } }, 404);
        const clientRow = await ctx.env.DB.prepare(
          `SELECT * FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseRow.client_id).first<any>();
        const messages = await ctx.env.DB.prepare(
          `SELECT id, channel, direction, body, status, created_at FROM messages WHERE tenant_id = ? AND case_id = ? ORDER BY created_at DESC LIMIT 20`
        ).bind(ctx.tenantId, caseId).all<any>();
        const promises = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, promised_date, status, confidence FROM promises WHERE tenant_id = ? AND case_id = ? ORDER BY created_at DESC LIMIT 10`
        ).bind(ctx.tenantId, caseId).all<any>();
        const full = hasScope(principal, 'clients:read');
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_case_workspace', { caseId, fullDatos: full }, 'ok');
        return jsonRpcResponse(id, {
          result: { content: [{ type: 'text', text: JSON.stringify({
            caso: { id: caseRow.id, caseDate: caseRow.case_date, amountCents: caseRow.amount_cents, status: caseRow.status, score: caseRow.score },
            cliente: enmascararCliente(clientRow, full),
            mensajes: (messages.results ?? []).map((m: any) => ({ id: m.id, canal: m.channel, direccion: m.direction, estado: m.status, fecha: m.created_at })),
            promesas: (promises.results ?? []).map((p: any) => ({ id: p.id, montoCents: p.amount_cents, fechaPrometida: p.promised_date, estado: p.status })),
          }, null, 2)}] } }, 200);
      }

      if (toolName === 'get_contact_eligibility') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const caseId = String(args.caseId ?? '');
        if (!caseId) return jsonRpcResponse(id, { error: { code: -32602, message: 'caseId requerido' } }, 400);
        const caseRow = await ctx.env.DB.prepare(
          `SELECT * FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseId).first<any>();
        if (!caseRow) return jsonRpcResponse(id, { error: { code: -32604, message: 'Caso no encontrado' } }, 404);
        const clientRow = await ctx.env.DB.prepare(
          `SELECT * FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseRow.client_id).first<any>();
        if (!clientRow) return jsonRpcResponse(id, { error: { code: -32604, message: 'Cliente no encontrado' } }, 404);
        const contactos24h = await ctx.env.DB.prepare(
          `SELECT COUNT(*) AS total FROM messages WHERE tenant_id = ? AND client_id = ? AND direction = 'outbound' AND created_at > datetime('now', '-24 hours')`
        ).bind(ctx.tenantId, caseRow.client_id).first<{ total: number }>();
        const config = configLegal(ctx);
        const ahora = new Date();
        const enHorario = ahora.getHours() >= config.horaInicio && ahora.getHours() < config.horaFin;
        const resultadoMotor = evaluarMensaje({
          ahora,
          canal: 'whatsapp',
          mensaje: 'consulta de elegibilidad de contacto (dry-run)',
          perfil: 'cobranza',
          nombreLegal: config.nombreLegal,
          condusef: config.condusef,
          clienteId: clientRow.id,
          clienteNombre: clientRow.name ?? '',
          telefono: clientRow.phone ?? null,
          email: clientRow.email ?? null,
          montoCents: caseRow.amount_cents,
          fechaVencimiento: null,
          contactos24h: Number(contactos24h?.total ?? 0),
          logsReales: 0,
          logsCrm: 0,
          dominiosPermitidos: config.dominiosPermitidos,
          maxContactos24h: config.maxContactos24h,
          ventanaContacto: { inicio: config.horaInicio, fin: config.horaFin },
          toleranciaCents: config.montoToleranciaCents,
          esRespuesta: true,
        });
        const elegible = resultadoMotor.permitido && resultadoMotor.violaciones.filter((v) => v.accion === 'BLOCK').length === 0;
        const motivos = resultadoMotor.violaciones.map((v) => `${v.reglaId}: ${v.detalle}`).slice(0, 5);
        const payload = {
          caseId, clienteId: clientRow.id,
          optInWhatsapp: clientRow.whatsapp_opt_in, doNotDisturb: clientRow.do_not_disturb,
          contactos24h: Number(contactos24h?.total ?? 0), maxContactos24h: config.maxContactos24h,
          enHorario, elegible, motivos,
        };
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_contact_eligibility', { caseId, fullDatos: hasScope(principal, 'clients:read') }, 'ok');
        return jsonRpcResponse(id, { result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] } }, 200);
      }

      if (toolName === 'list_legal_rules') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const reglas = catalogoReglas();
        await registrarLlamadaMCP(c.env, tenantId, principal, 'list_legal_rules', {}, 'ok');
        return jsonRpcResponse(id, { result: { content: [{ type: 'text', text: JSON.stringify({ reglas, total: reglas.length }, null, 2) }] } }, 200);
      }

      if (toolName === 'get_payment_status') {
        const denegado = await bloqueo('cases:read');
        if (denegado) return denegado;
        const caseId = String(args.caseId ?? '');
        if (!caseId) return jsonRpcResponse(id, { error: { code: -32602, message: 'caseId requerido' } }, 400);
        const caseRow = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, status, pago_reportado_at FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseId).first<any>();
        if (!caseRow) return jsonRpcResponse(id, { error: { code: -32604, message: 'Caso no encontrado' } }, 404);
        const deudas = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, status, due_date FROM debts WHERE tenant_id = ? AND client_id = (SELECT client_id FROM cases WHERE id = ? AND tenant_id = ? LIMIT 1)`
        ).bind(ctx.tenantId, caseId, ctx.tenantId).all<any>();
        const promesas = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, promised_date, status FROM promises WHERE tenant_id = ? AND case_id = ? ORDER BY created_at DESC LIMIT 10`
        ).bind(ctx.tenantId, caseId).all<any>();
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_payment_status', { caseId }, 'ok');
        return jsonRpcResponse(id, {
          result: { content: [{ type: 'text', text: JSON.stringify({
            caseId, montoCents: caseRow.amount_cents, estado: caseRow.status, pagoReportadoAt: caseRow.pago_reportado_at,
            deudas: (deudas.results ?? []).map((d: any) => ({ id: d.id, montoCents: d.amount_cents, estado: d.status, vencimiento: d.due_date })),
            promesas: (promesas.results ?? []).map((p: any) => ({ id: p.id, montoCents: p.amount_cents, fechaPrometida: p.promised_date, estado: p.status })),
          }, null, 2)}] } }, 200);
      }

      if (toolName === 'audit_day') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const fecha = String(args.fecha ?? new Date().toISOString().slice(0, 10));
        const events = await ctx.env.DB.prepare(
          `SELECT id, type, case_id, client_id, payload, created_at FROM events WHERE tenant_id = ? AND created_at LIKE ? ORDER BY created_at DESC LIMIT 100`
        ).bind(ctx.tenantId, `${fecha}%`).all<any>();
        await registrarLlamadaMCP(c.env, tenantId, principal, 'audit_day', { fecha }, 'ok');
        return jsonRpcResponse(id, {
          result: { content: [{ type: 'text', text: JSON.stringify({ fecha, total: (events.results ?? []).length, eventos: events.results ?? [] }, null, 2) }] } }, 200);
      }

      if (toolName === 'preview_message') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const mensaje = typeof args.mensaje === 'string' ? args.mensaje : '';
        const canal = args.canal ?? 'whatsapp';
        const esRespuesta = Boolean(args.esRespuesta);
        if (!mensaje) return jsonRpcResponse(id, { error: { code: -32602, message: 'mensaje requerido' } }, 400);
        const config = configLegal(ctx);
        const ahora = new Date();
        const resultadoMotor = evaluarMensaje({
          ahora,
          canal: canal as 'whatsapp' | 'sms' | 'email' | 'voz',
          mensaje,
          perfil: 'cobranza',
          nombreLegal: config.nombreLegal,
          condusef: config.condusef,
          clienteId: String(args.caseId ?? ''),
          clienteNombre: '',
          telefono: null,
          email: null,
          montoCents: 0,
          fechaVencimiento: null,
          contactos24h: 0,
          logsReales: 0,
          logsCrm: 0,
          dominiosPermitidos: config.dominiosPermitidos,
          maxContactos24h: config.maxContactos24h,
          ventanaContacto: { inicio: config.horaInicio, fin: config.horaFin },
          toleranciaCents: config.montoToleranciaCents,
          esRespuesta,
        });
        const resultado = {
          permitido: resultadoMotor.permitido,
          mensajeSaneado: resultadoMotor.mensaje,
          violaciones: resultadoMotor.violaciones.map((v) => ({
            regla: v.reglaId,
            seccion: v.seccion,
            conducta: v.conducta,
            ley: v.ley,
            articulo: v.articulo,
            accion: v.accion,
            detalle: v.detalle,
            evidencia: v.evidencia,
          })),
          bloqueadoPor: resultadoMotor.bloqueadoPor,
          requiereHumano: resultadoMotor.requiereHumano,
          enviado: false,
        };
        await registrarLlamadaMCP(c.env, tenantId, principal, 'preview_message', { canal, esRespuesta, mensajeLargo: mensaje.length }, 'ok');
        return jsonRpcResponse(id, { result: { content: [{ type: 'text', text: JSON.stringify(resultado, null, 2) }] } }, 200);
      }

      return jsonRpcResponse(id, { error: { code: -32601, message: `Tool no encontrada: ${toolName}` } }, 404);
    } catch (error: any) {
      await registrarLlamadaMCP(c.env, tenantId, principal, String(toolName), args, 'error');
      logger.error(`Error en tool MCP ${toolName}`, { error: error?.message });
      return jsonRpcResponse(id, { error: { code: -32603, message: error?.message || 'Error interno del tool' } }, 500);
    }
  }

  return jsonRpcResponse(id, { error: { code: -32601, message: `Método MCP no soportado: ${method}` } }, 404);
});

export type { PrincipalResuelto };
