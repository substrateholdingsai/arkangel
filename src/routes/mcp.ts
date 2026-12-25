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
import { resolveTenantContextDeRequest, TenantMismatchError } from '../tenancy/context';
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
import {
  SKILLS_EXTENSION,
  SKILL_URI,
  SKILL_URI_RESPALDO,
  SKILL_PROMPT_NAME,
  SKILL_TTL_MS,
  skillTexto,
  skillEntrada,
} from '../mcp/skillOperador';
import { nowIso, todayIso } from '../services/db';
import { dayBoundsUtc } from '../services/db';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import type { Scope } from '../auth/scopes';

export const mcp = new Hono<{ Bindings: Env; Variables: AuthVars }>();

const MCP_PROTOCOL_VERSION = '2026-07-28';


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

/** 401 con WWW-Authenticate: Bearer (RFC 6750 + MCP Authorization). */
function unauthorizedMCP(id: unknown, appUrl: string | undefined): Response {
  const base = appUrl ?? 'https://arkangel.arksystems.site';
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32001, message: 'credencial_requerida: token OAuth 2.1 o llave de API de tenant' },
    }),
    {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'WWW-Authenticate': `Bearer realm="arkangel-mcp", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      },
    }
  );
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

function jsonRpcResult(id: unknown, result: unknown, status = 200): Response {
  return jsonRpcResponse(id, { result }, status);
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
    return unauthorizedMCP(id, c.env.APP_URL);
  }

  const { principal, tenantId } = resuelto;
  if (!canActOnTenant(principal, tenantId)) {
    return jsonRpcResponse(id, { error: { code: -32001, message: 'tenant_forbidden' } }, 403);
  }

  let ctx: any;
  try {
    ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  } catch (error: any) {
    if (error instanceof TenantMismatchError) {
      return jsonRpcResponse(id, { error: { code: -32001, message: 'tenant_forbidden' } }, 403);
    }
    throw error;
  }

  /* ── initialize / server/discover ── */
  // La extensión de skills se declara en server/discover (revisión
  // 2026-07-28); también va en initialize para clientes que solo llaman ése.
  const capabilities = {
    tools: {},
    resources: {},
    prompts: {},
    extensions: { [SKILLS_EXTENSION]: {} },
  };

  if (method === 'server/discover') {
    return jsonRpcResult(id, {
      resultType: 'complete',
      capabilities,
      serverInfo: { name: 'arkangel-mcp-operador', version: '1.0.0' },
    }, 200);
  }

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities,
      serverInfo: { name: 'arkangel-mcp-operador', version: '1.0.0' },
      instructions:
        'MCP de operador de Arkangel, SOLO LECTURA. Las herramientas no contactan deudores ni cambian datos. ' +
        'Autenticación: token OAuth 2.1 (Authorization: Bearer) o llave de API de tenant (X-API-Key). ' +
        'Carga la skill arkangel-operador (skills/list) o, si tu cliente no soporta skills, el recurso/prompt "operador-skill" para la guía del agente: primero sandbox/dry_run, el motor legal decide, ' +
        'el agente propone y nunca ejecuta fuera del gate. La escritura llega en la Orden 5 con aprobación humana.',
    }, 200);
  }

  if (method === 'notifications/initialized') {
    return new Response(null, { status: 202 });
  }

  /* ── tools/list ── */
  if (method === 'tools/list') {
    return jsonRpcResult(id, {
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

  /* ── Skills sobre MCP (io.modelcontextprotocol/skills) ── */

  if (method === 'skills/list') {
    return jsonRpcResult(id, {
      resultType: 'complete',
      skills: [await skillEntrada()],
      ttlMs: SKILL_TTL_MS,
      cacheScope: 'public',
    }, 200);
  }

  if (method === 'skills/get') {
    const uri = params?.uri;
    if (uri !== SKILL_URI) {
      return jsonRpcResponse(id, { error: { code: -32602, message: `No skill is served at ${uri}` } }, 200);
    }
    return jsonRpcResult(id, {
      resultType: 'complete',
      skill: await skillEntrada(),
      ttlMs: SKILL_TTL_MS,
      cacheScope: 'public',
    }, 200);
  }

  /* ── resources/list y prompts/list (skill + respaldo) ── */

  if (method === 'resources/list') {
    return jsonRpcResult(id, {
      resources: [
        {
          uri: SKILL_URI,
          name: 'arkangel-operador (SKILL.md)',
          mimeType: 'text/markdown',
          description: 'Skill del operador servida por la extensión io.modelcontextprotocol/skills.',
        },
        {
          uri: SKILL_URI_RESPALDO,
          name: 'Skill del operador — Arkangel MCP',
          mimeType: 'text/markdown',
          description: 'Guía del agente autorizado: sandbox primero, motor legal al mando, escritura solo con aprobación humana (Orden 5).',
        },
      ],
    }, 200);
  }

  if (method === 'prompts/list') {
    return jsonRpcResult(id, {
      prompts: [
        {
          name: SKILL_PROMPT_NAME,
          title: 'Skill del operador',
          description: `Mismo texto que la skill ${SKILL_URI}, para clientes MCP que no soportan skills.`,
        },
      ],
    }, 200);
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri === SKILL_URI || uri === SKILL_URI_RESPALDO) {
      return jsonRpcResult(id, {
        contents: [{ uri, mimeType: 'text/markdown', text: skillTexto() }],
      }, 200);
    }
    return jsonRpcResponse(id, { error: { code: -32602, message: `Recurso no encontrado: ${uri}` } }, 400);
  }

  if (method === 'prompts/get') {
    const name = params?.name;
    if (name === SKILL_PROMPT_NAME) {
      const texto = skillTexto();
      return jsonRpcResult(id, {
        description: texto.slice(0, 200),
        messages: [{ role: 'user', content: { type: 'text', text: texto } }],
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
        const fecha = String(args.fecha ?? todayIso(ctx.config.tz));
        const { dailyMetrics } = await import('../services/metricas');
        const metrics = await dailyMetrics(ctx, fecha);
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_daily_overview', { fecha }, 'ok');
        return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify(metrics, null, 2) }] }, 200);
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
        const rows = await ctx.env.DB.prepare(sql).bind(...binds).all();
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
        return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify({ casos, total: casos.length, fullDatosCliente: full }, null, 2) }] }, 200);
      }

      if (toolName === 'get_case_workspace') {
        const denegado = await bloqueo('cases:read');
        if (denegado) return denegado;
        const caseId = String(args.caseId ?? '');
        if (!caseId) return jsonRpcResponse(id, { error: { code: -32602, message: 'caseId requerido' } }, 400);
        const caseRow = await ctx.env.DB.prepare(
          `SELECT * FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseId).first();
        if (!caseRow) return jsonRpcResponse(id, { error: { code: -32604, message: 'Caso no encontrado' } }, 404);
        const clientRow = await ctx.env.DB.prepare(
          `SELECT * FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseRow.client_id).first();
        const messages = await ctx.env.DB.prepare(
          `SELECT id, channel, direction, body, status, created_at FROM messages WHERE tenant_id = ? AND client_id = ? ORDER BY created_at DESC LIMIT 20`
        ).bind(ctx.tenantId, caseRow.client_id).all();
        const promises = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, promised_date, status, confidence FROM promises WHERE tenant_id = ? AND case_id = ? ORDER BY created_at DESC LIMIT 10`
        ).bind(ctx.tenantId, caseId).all();
        const notesRows = await ctx.env.DB.prepare(
          `SELECT id, payload, created_at FROM events WHERE tenant_id = ? AND case_id = ? AND type = 'operador.nota_interna' ORDER BY created_at DESC LIMIT 20`
        ).bind(ctx.tenantId, caseId).all();
        const full = hasScope(principal, 'clients:read');
        const canReadMessages = hasScope(principal, 'messages:read');
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_case_workspace', { caseId, fullDatos: full }, 'ok');
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({
            caso: { id: caseRow.id, caseDate: caseRow.case_date, amountCents: caseRow.amount_cents, status: caseRow.status, score: caseRow.score },
            cliente: enmascararCliente(clientRow, full),
            mensajes: (messages.results ?? []).map((m: any) => ({ id: m.id, canal: m.channel, direccion: m.direction, estado: m.status, fecha: m.created_at, texto: canReadMessages ? m.body : null })),
            promesas: (promises.results ?? []).map((p: any) => ({ id: p.id, montoCents: p.amount_cents, fechaPrometida: p.promised_date, estado: p.status })),
            notas: (notesRows.results ?? []).map((r: any) => {
              let parsed: any = {};
              try { parsed = r.payload ? JSON.parse(r.payload) : {}; } catch { parsed = {}; }
              return { id: r.id, nota: parsed.note ?? '', actor: parsed.actor ?? 'operador', created_at: r.created_at };
            }),
            permisosFaltantes: canReadMessages ? [] : ['messages:read'],
          }, null, 2)}]}, 200);
      }

      if (toolName === 'get_contact_eligibility') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const caseId = String(args.caseId ?? '');
        if (!caseId) return jsonRpcResponse(id, { error: { code: -32602, message: 'caseId requerido' } }, 400);
        const canal = args.canal ? String(args.canal) : 'whatsapp';
        const { contactEligibility } = await import('../services/elegibilidad');
        let eleg = null as any;
        try {
          eleg = await contactEligibility(ctx, caseId, { canal, ahora: new Date() });
        } catch (e: any) {
          return jsonRpcResponse(id, { error: { code: -32604, message: e?.message || 'No encontrado' } }, 404);
        }
        const payload = {
          caseId,
          canal,
          enHorario: eleg.enHorario,
          elegible: eleg.elegible,
          motivos: eleg.motivos,
          contactos24h: eleg.contactos24h,
          maxContactos24h: eleg.maxContactos24h,
          doNotDisturb: eleg.doNotDisturb,
          esRespuesta: false,
        };
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_contact_eligibility', { caseId, fullDatos: hasScope(principal, 'clients:read') }, 'ok');
        return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }, 200);
      }

      if (toolName === 'list_legal_rules') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const reglas = catalogoReglas();
        await registrarLlamadaMCP(c.env, tenantId, principal, 'list_legal_rules', {}, 'ok');
        return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify({ reglas, total: reglas.length }, null, 2) }] }, 200);
      }

      if (toolName === 'get_payment_status') {
        const denegado = await bloqueo('cases:read');
        if (denegado) return denegado;
        const caseId = String(args.caseId ?? '');
        if (!caseId) return jsonRpcResponse(id, { error: { code: -32602, message: 'caseId requerido' } }, 400);
        const caseRow = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, status, pago_reportado_at FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
        ).bind(ctx.tenantId, caseId).first();
        if (!caseRow) return jsonRpcResponse(id, { error: { code: -32604, message: 'Caso no encontrado' } }, 404);
        const deudas = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, status, due_date FROM debts WHERE tenant_id = ? AND client_id = (SELECT client_id FROM cases WHERE id = ? AND tenant_id = ? LIMIT 1)`
        ).bind(ctx.tenantId, caseId, ctx.tenantId).all();
        const promesas = await ctx.env.DB.prepare(
          `SELECT id, amount_cents, promised_date, status FROM promises WHERE tenant_id = ? AND case_id = ? ORDER BY created_at DESC LIMIT 10`
        ).bind(ctx.tenantId, caseId).all();
        await registrarLlamadaMCP(c.env, tenantId, principal, 'get_payment_status', { caseId }, 'ok');
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({
            caseId, montoCents: caseRow.amount_cents, estado: caseRow.status, pagoReportadoAt: caseRow.pago_reportado_at,
            deudas: (deudas.results ?? []).map((d: any) => ({ id: d.id, montoCents: d.amount_cents, estado: d.status, vencimiento: d.due_date })),
            promesas: (promesas.results ?? []).map((p: any) => ({ id: p.id, montoCents: p.amount_cents, fechaPrometida: p.promised_date, estado: p.status })),
          }, null, 2)}]}, 200);
      }

      if (toolName === 'audit_day') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const fecha = String(args.fecha ?? todayIso(ctx.config.tz));
        const { start, end } = dayBoundsUtc(ctx.config.tz, fecha);
        const events = await ctx.env.DB.prepare(
          `SELECT id, type, case_id, client_id, payload, created_at FROM events WHERE tenant_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 100`
        ).bind(ctx.tenantId, start, end).all();
        await registrarLlamadaMCP(c.env, tenantId, principal, 'audit_day', { fecha }, 'ok');
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ fecha, total: (events.results ?? []).length, eventos: events.results ?? [] }, null, 2)}]}, 200);
      }

      if (toolName === 'preview_message') {
        const denegado = await bloqueo('legal:read');
        if (denegado) return denegado;
        const mensaje = typeof args.mensaje === 'string' ? args.mensaje : '';
        const canal = args.canal ?? 'whatsapp';
        const esRespuesta = Boolean(args.esRespuesta);
        const caseIdArg = args.caseId ? String(args.caseId) : '';
        if (!mensaje) return jsonRpcResponse(id, { error: { code: -32602, message: 'mensaje requerido' } }, 400);
        const config = configLegal(ctx);
        const ahora = new Date();

        let clienteId = caseIdArg || '';
        let clienteNombre = '';
        let telefono: string | null = null;
        let email: string | null = null;
        let montoCents = 0;
        let fechaVencimiento: string | null = null;
        let contactos24h = 0;
        let contrato: any = null;
        if (caseIdArg) {
          const caseRow = await ctx.env.DB.prepare(
            `SELECT * FROM cases WHERE tenant_id = ? AND id = ? LIMIT 1`
          ).bind(ctx.tenantId, caseIdArg).first();
          if (!caseRow) {
            return jsonRpcResponse(id, { error: { code: -32604, message: 'Caso no encontrado' } }, 404);
          }
            const clientRow = await ctx.env.DB.prepare(
              `SELECT * FROM clients WHERE tenant_id = ? AND id = ? LIMIT 1`
            ).bind(ctx.tenantId, caseRow.client_id).first();
            const contractRow = await ctx.env.DB.prepare(
              `SELECT * FROM contracts WHERE tenant_id = ? AND client_id = ? ORDER BY updated_at DESC LIMIT 1`
            ).bind(ctx.tenantId, caseRow.client_id).first();
            const debts = await ctx.env.DB.prepare(
              `SELECT due_date FROM debts WHERE tenant_id = ? AND client_id = ? AND status IN ('pending','promised') ORDER BY due_date ASC LIMIT 1`
            ).bind(ctx.tenantId, caseRow.client_id).first();
            const c24 = await ctx.env.DB.prepare(
              `SELECT COUNT(*) AS total FROM messages WHERE tenant_id = ? AND client_id = ? AND direction = 'outbound' AND created_at >= ?`
            ).bind(ctx.tenantId, caseRow.client_id, new Date(Date.now() - 24 * 3600 * 1000).toISOString()).first();
            clienteId = clientRow?.id ?? caseIdArg;
            clienteNombre = clientRow?.name ?? '';
            telefono = clientRow?.phone ?? null;
            email = clientRow?.email ?? null;
            montoCents = caseRow.amount_cents ?? 0;
            fechaVencimiento = debts?.due_date ?? null;
            contactos24h = Number(c24?.total ?? 0);
            contrato = contractRow ?? null;
        }

        const resultadoMotor = evaluarMensaje({
          ahora,
          canal: canal as 'whatsapp' | 'sms' | 'email' | 'voz',
          mensaje,
          perfil: 'cobranza',
          nombreLegal: config.nombreLegal,
          condusef: config.condusef,
          clienteId,
          clienteNombre,
          telefono,
          email,
          montoCents,
          contrato,
          fechaVencimiento,
          contactos24h,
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
          ...(caseIdArg ? {} : { alcance: 'evaluado solo por contenido' }),
        };
        await registrarLlamadaMCP(c.env, tenantId, principal, 'preview_message', { canal, esRespuesta, mensajeLargo: mensaje.length }, 'ok');
        return jsonRpcResult(id, { content: [{ type: 'text', text: JSON.stringify(resultado, null, 2) }] }, 200);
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


