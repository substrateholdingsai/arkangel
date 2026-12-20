import { Hono } from 'hono';
import { logger } from '../lib/logger';
import { resolveTenantContextDeRequest } from '../tenancy/context';
import {
  verifyDebtorIdentity,
  getA2ASettlementTerms,
  evaluateA2AOffer,
  getA2AAgreement,
  A2aDeshabilitadoError,
} from '../services/a2a';
import {
  verificarTokenSesionPortal,
  type ClaimSesionPortal,
} from '../lib/portal-token';
import type { A2AAuthChallenge, A2AOfferRequest } from '../types/a2a';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import { errorUnauthorized, errorNotFound } from '../lib/error';

export const a2a = new Hono<{ Bindings: Env; Variables: AuthVars }>();

const MCP_PROTOCOL_VERSION = '2026-07-28';

function leerTokenSesion(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const header = c.req.header('authorization');
  if (header?.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return null;
}

/**
 * Exige una sesión de deudor válida (HMAC, ≤ 30 min) y que el caso del token
 * coincida con el caso solicitado. Sin token → 401 con código -32001.
 */
async function exigirSesionDeCaso(
  c: { env: Env; req: { header: (name: string) => string | undefined; raw: Request } },
  caseId: string
): Promise<{ ok: true; claim: ClaimSesionPortal } | { ok: false; response: Response }> {
  const token = leerTokenSesion(c);
  if (!token) {
    return { ok: false, response: errorUnauthorized('Se requiere una sesión de deudor válida (arkangel_a2a_auth).', -32001) };
  }

  let claim: ClaimSesionPortal | null = null;
  try {
    claim = await verificarTokenSesionPortal(c.env, token);
  } catch {
    return { ok: false, response: errorUnauthorized('Sesión de deudor inválida o expirada.', -32001) };
  }
  if (!claim) {
    return { ok: false, response: errorUnauthorized('Sesión de deudor inválida o expirada.', -32001) };
  }
  if (claim.caseId !== caseId) {
    return { ok: false, response: errorUnauthorized('La sesión no corresponde al caso solicitado.', -32001) };
  }
  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw);
  if (claim.tenantId !== ctx.tenantId) {
    return { ok: false, response: errorUnauthorized('La sesión no pertenece al tenant del caso.', -32001) };
  }
  return { ok: true, claim };
}

/**
 * POST /api/v1/a2a/auth
 * Autentica al deudor a través de su agente externo (RFC / PIN).
 * Emite un token de sesión corto (HMAC, tenant + caso + expiración ≤ 30 min).
 * Límite de intentos por caso y por IP.
 */
a2a.post('/auth', async (c) => {
  try {
    const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw);
    const body = await c.req.json<A2AAuthChallenge>();

    if (!body.caseId) {
      return c.json(
        { error: 'caseId_required', message: 'Se requiere el identificador de caso (caseId).' },
        400
      );
    }

    const ip = c.req.header('cf-connecting-ip') ?? 'desconocida';
    const result = await verifyDebtorIdentity(ctx, {
      caseId: body.caseId,
      phone: body.phone,
      rfcLast4: body.rfcLast4,
      pin: body.pin,
    }, ip);

    if (!result.verified) {
      if (result.error === 'case_not_found') {
        return c.json(
          { verified: false, error: 'case_not_found', message: 'El caso no fue localizado.' },
          404
        );
      }
      if (result.error === 'account_closed') {
        return c.json(
          { verified: false, error: 'account_closed', message: 'Esta cuenta ya está liquidada.' },
          410
        );
      }
      if (result.error === 'rate_limited') {
        return c.json(
          {
            verified: false,
            error: 'rate_limited',
            message: 'Demasiados intentos de autenticación. Intente de nuevo más tarde.',
          },
          429
        );
      }
      return c.json(
        {
          verified: false,
          error: 'auth_failed',
          message: 'Factor de autenticación inválido (RFC o PIN incorrecto).',
        },
        401
      );
    }

    return c.json({
      verified: true,
      sessionToken: result.sessionToken,
      debtorSummary: result.debtorSummary,
    });
  } catch (error: any) {
    if (error instanceof A2aDeshabilitadoError) {
      return c.json({ error: 'a2a_deshabilitado', message: error.message }, 403);
    }
    logger.error('Error en /a2a/auth', { error: error?.message });
    return c.json({ error: 'internal_error', message: error?.message }, 500);
  }
});

/**
 * GET /api/v1/a2a/terms/:caseId
 * Consulta los términos de deuda, quita máxima y ofertas estándar.
 * Exige sesión de deudor válida para este caso.
 */
a2a.get('/terms/:caseId', async (c) => {
  try {
    const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw);
    const caseId = c.req.param('caseId');

    const sesion = await exigirSesionDeCaso(c, caseId);
    if (!sesion.ok) return sesion.response;

    try {
      const terms = await getA2ASettlementTerms(ctx, caseId);
      return c.json(terms);
    } catch (error: any) {
      if (error instanceof A2aDeshabilitadoError) {
        return c.json({ error: 'a2a_deshabilitado', message: error.message }, 403);
      }
      throw error;
    }
  } catch (error: any) {
    if (error instanceof Error && error.message.startsWith('Caso no encontrado')) {
      return errorNotFound('Caso no encontrado');
    }
    logger.error('Error en /a2a/terms', { error: error?.message });
    return c.json({ error: 'terms_lookup_failed', message: error?.message }, 404);
  }
});

/**
 * POST /api/v1/a2a/negotiate
 * Recibe una propuesta económica del agente externo y evalúa quita matemáticamente.
 * Exige sesión de deudor válida para el caso de la oferta.
 */
a2a.post('/negotiate', async (c) => {
  try {
    const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw);
    const body = await c.req.json<A2AOfferRequest>();

    if (!body.caseId || typeof body.proposedAmountCents !== 'number') {
      return c.json(
        { error: 'invalid_payload', message: 'Se requiere caseId y proposedAmountCents numérico.' },
        400
      );
    }

    const sesion = await exigirSesionDeCaso(c, body.caseId);
    if (!sesion.ok) return sesion.response;

    try {
      const result = await evaluateA2AOffer(ctx, {
        caseId: body.caseId,
        proposedAmountCents: body.proposedAmountCents,
        installments: body.installments ?? 1,
        promiseDate: body.promiseDate,
        agentId: body.agentId ?? 'external_agent',
        notes: body.notes,
      });
      return c.json(result);
    } catch (error: any) {
      if (error instanceof A2aDeshabilitadoError) {
        return c.json({ error: 'a2a_deshabilitado', message: error.message }, 403);
      }
      throw error;
    }
  } catch (error: any) {
    if (error instanceof Error && error.message.startsWith('Caso no encontrado')) {
      return errorNotFound('Caso no encontrado');
    }
    logger.error('Error en /a2a/negotiate', { error: error?.message });
    return c.json({ error: 'negotiation_failed', message: error?.message }, 500);
  }
});

/**
 * GET /api/v1/a2a/agreement/:id
 * Consulta un convenio pactado entre agentes y su CLABE de liquidación.
 * Exige sesión de deudor válida para el caso del convenio.
 */
a2a.get('/agreement/:id', async (c) => {
  try {
    const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw);
    const agreementId = c.req.param('id');

    const row = await ctx.env.DB.prepare(
      'SELECT case_id, tenant_id FROM a2a_agreements WHERE id = ? LIMIT 1'
    )
      .bind(agreementId)
      .first<{ case_id: string; tenant_id: string }>();

    if (!row) {
      return errorNotFound('Convenio no encontrado');
    }

    const sesion = await exigirSesionDeCaso(c, row.case_id);
    if (!sesion.ok) return sesion.response;
    if (sesion.claim.tenantId !== row.tenant_id) {
      return errorUnauthorized('La sesión no pertenece al tenant del convenio.', -32001);
    }

    try {
      const agreement = await getA2AAgreement(ctx, agreementId);
      if (!agreement) {
        return errorNotFound('Convenio no encontrado');
      }
      return c.json(agreement);
    } catch (error: any) {
      if (error instanceof A2aDeshabilitadoError) {
        return c.json({ error: 'a2a_deshabilitado', message: error.message }, 403);
      }
      throw error;
    }
  } catch (error: any) {
    logger.error('Error en /a2a/agreement', { error: error?.message });
    return c.json({ error: 'agreement_lookup_failed', message: error?.message }, 500);
  }
});

/**
 * Respuesta JSON-RPC 2.0 siempre con HTTP 200 (errores en el cuerpo, conforme
 * a la especificación MCP vigente).
 */

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  status: number = 200
): Response {
  return cJsonRpc(id, { error: { code, message } }, status);
}

function cJsonRpc(id: unknown, body: Record<string, unknown>, status: number): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...body }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

/**
 * POST /api/v1/a2a/mcp
 * Endpoint JSON-RPC 2.0 compatible con el estándar Model Context Protocol
 * (MCP 2026-07-28).
 */
a2a.post('/mcp', async (c) => {
  try {
    const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw);
    let body: any;
    try {
      body = await c.req.json<any>();
    } catch {
      return cJsonRpc(null, { error: { code: -32700, message: 'Parse error: JSON inválido' } }, 200);
    }

    const { jsonrpc, method, params, id } = body || {};

    if (jsonrpc !== '2.0') {
      return cJsonRpc(id, { error: { code: -32600, message: 'Invalid Request: jsonrpc must be 2.0' } }, 200);
    }

    // ── Handshake MCP ──────────────────────────────────────────────

    if (method === 'initialize') {
      return cJsonRpc(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {},
          notifications: {},
        },
        serverInfo: {
          name: 'arkangel-a2a',
          version: '1.0.0',
        },
        instructions:
          'Primero autentíquese con arkangel_a2a_auth (token de sesión HMAC, ≤ 30 min). get_terms, submit_offer y get_agreement exigen ese token y que el caso coincida.',
      }, 200);
    }

    if (method === 'notifications/initialized') {
      return new Response(null, { status: 204 });
    }

    // ── Listado de tools ───────────────────────────────────────────

    if (method === 'tools/list') {
      return cJsonRpc(id, {
        result: {
          tools: [
          {
            name: 'arkangel_a2a_auth',
            description:
              'Verifica la identidad del deudor (mediante RFC o PIN) para acceder a los datos y opciones de liquidación protegidas por secreto financiero CONDUSEF. Emite una sesión de ≤ 30 minutos.',
            inputSchema: {
              type: 'object',
              properties: {
                caseId: {
                  type: 'string',
                  description: 'Identificador del caso o folio de cobranza',
                },
                rfcLast4: {
                  type: 'string',
                  description: 'Últimos 4 caracteres del RFC con homoclave',
                },
                pin: { type: 'string', description: 'PIN de autenticación de 4 dígitos' },
                phone: { type: 'string', description: 'Teléfono registrado del deudor' },
              },
              required: ['caseId'],
            },
          },
          {
            name: 'arkangel_a2a_get_terms',
            description:
              'Obtiene el desglose de adeudo, quita máxima autorizada y opciones estándar de pago para un caso ya autenticado. Exige sesión vigente para el caso.',
            inputSchema: {
              type: 'object',
              properties: {
                caseId: { type: 'string', description: 'Identificador del caso de cobranza' },
              },
              required: ['caseId'],
            },
          },
          {
            name: 'arkangel_a2a_submit_offer',
            description:
              'Envía una oferta económica formal para liquidar la deuda. Si está dentro del margen autorizado, genera un convenio legal con CLABE SPEI; si no, devuelve la mejor contraoferta disponible. Exige sesión vigente para el caso.',
            inputSchema: {
              type: 'object',
              properties: {
                caseId: { type: 'string', description: 'Identificador del caso de cobranza' },
                proposedAmountCents: {
                  type: 'number',
                  description: 'Monto ofrecido en centavos MXN (ej: 750000 para $7,500.00 MXN)',
                },
                installments: {
                  type: 'number',
                  description: 'Número de parcialidades deseadas (1 = pago único)',
                },
                agentId: {
                  type: 'string',
                  description: 'Identificador del agente emisor de la oferta',
                },
              },
              required: ['caseId', 'proposedAmountCents'],
            },
          },
          {
            name: 'arkangel_a2a_get_agreement',
            description:
              'Consulta los detalles y la CLABE SPEI de un convenio acordado previamente. Exige sesión vigente para el caso del convenio.',
            inputSchema: {
              type: 'object',
              properties: {
                agreementId: {
                  type: 'string',
                  description: 'Identificador del convenio (agr_...)',
                },
              },
              required: ['agreementId'],
            },
          },
        ],
      }
    }, 200);
    }

    // ── Ejecución de tools ─────────────────────────────────────────

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};

      const ip = c.req.header('cf-connecting-ip') ?? 'desconocida';

      if (toolName === 'arkangel_a2a_auth') {
        const res = await verifyDebtorIdentity(ctx, {
          caseId: args.caseId,
          rfcLast4: args.rfcLast4,
          pin: args.pin,
          phone: args.phone,
        }, ip);

        if (!res.verified) {
          if (res.error === 'case_not_found') {
            return jsonRpcError(id, -32603, 'El caso no fue localizado.');
          }
          if (res.error === 'account_closed') {
            return jsonRpcError(id, -32603, 'Esta cuenta ya está liquidada.');
          }
          if (res.error === 'rate_limited') {
            return jsonRpcError(id, -32603, 'Demasiados intentos de autenticación.');
          }
          return jsonRpcError(id, -32603, 'Factor de autenticación inválido.');
        }
        return cJsonRpc(id, {
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          },
        }, 200);
      }

      const exigir = async (caseId: string) => {
        const sesion = await exigirSesionDeCaso(c, caseId);
        if (!sesion.ok) return sesion.response;
        return null;
      };

      if (toolName === 'arkangel_a2a_get_terms') {
        const bloqueo = await exigir(args.caseId);
        if (bloqueo) return bloqueo;
        try {
          const terms = await getA2ASettlementTerms(ctx, args.caseId);
          return cJsonRpc(id, {
            result: {
              content: [{ type: 'text', text: JSON.stringify(terms, null, 2) }],
            },
          }, 200);
        } catch (error: any) {
          if (error instanceof A2aDeshabilitadoError) {
            return jsonRpcError(id, -32603, error.message, 403);
          }
          if (error instanceof Error && error.message.startsWith('Caso no encontrado')) {
            return jsonRpcError(id, -32603, 'Caso no encontrado.', 404);
          }
          return jsonRpcError(id, -32603, error?.message || 'Error consultando términos.', 500);
        }
      }

      if (toolName === 'arkangel_a2a_submit_offer') {
        const bloqueo = await exigir(args.caseId);
        if (bloqueo) return bloqueo;
        try {
          const offerResult = await evaluateA2AOffer(ctx, {
            caseId: args.caseId,
            proposedAmountCents: Number(args.proposedAmountCents),
            installments: args.installments ? Number(args.installments) : 1,
            agentId: args.agentId ?? 'mcp_client_agent',
          });
          return cJsonRpc(id, {
            result: {
              content: [{ type: 'text', text: JSON.stringify(offerResult, null, 2) }],
            },
          }, 200);
        } catch (error: any) {
          if (error instanceof A2aDeshabilitadoError) {
            return jsonRpcError(id, -32603, error.message, 403);
          }
          if (error instanceof Error && error.message.startsWith('Caso no encontrado')) {
            return jsonRpcError(id, -32603, 'Caso no encontrado.', 404);
          }
          return jsonRpcError(id, -32603, error?.message || 'Error evaluando la oferta.', 500);
        }
      }

      if (toolName === 'arkangel_a2a_get_agreement') {
        const row = await ctx.env.DB.prepare(
          'SELECT case_id, tenant_id FROM a2a_agreements WHERE id = ? LIMIT 1'
        )
          .bind(args.agreementId)
          .first<{ case_id: string; tenant_id: string }>();
        if (!row) {
          return jsonRpcError(id, -32603, 'Convenio no encontrado.', 404);
        }
        const bloqueo = await exigir(row.case_id);
        if (bloqueo) return bloqueo;
        try {
          const agr = await getA2AAgreement(ctx, args.agreementId);
          return cJsonRpc(id, {
            result: {
              content: [{ type: 'text', text: JSON.stringify(agr, null, 2) }],
            },
          }, 200);
        } catch (error: any) {
          if (error instanceof A2aDeshabilitadoError) {
            return jsonRpcError(id, -32603, error.message, 403);
          }
          return jsonRpcError(id, -32603, error?.message || 'Error consultando el convenio.', 500);
        }
      }

      return jsonRpcError(id, -32601, `Tool no encontrada: ${toolName}`, 404);
    }

    return jsonRpcError(id, -32601, `Método MCP no soportado: ${method}`, 404);
  } catch (error: any) {
    logger.error('Error en /a2a/mcp', { error: error?.message });
    return cJsonRpc(null, { error: { code: -32603, message: error?.message || 'Internal MCP error' } }, 500);
  }
});
