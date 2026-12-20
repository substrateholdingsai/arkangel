/**
 * Rutas del Portal de Autoservicio del Deudor (Self-Service Debtor Portal).
 *
 * Enlaces firmados con HMAC (máximo 7 días): sin token válido → 404.
 * Monto, CLABE y documento solo se exponen tras verificar al titular
 * (RFC/PIN como /a2a/auth). POST /:id/confirm exige sesión verificada con
 * límite de intentos.
 */

import { Hono } from 'hono';
import { logger } from '../lib/logger';
import {
  getDebtorPortalData,
  confirmDebtorPayment,
  getDebtorLegalDocument,
  type DebtorPaymentConfirmation,
} from '../services/debtorPortal';
import {
  firmarTokenEnlacePago,
  verificarTokenEnlacePago,
  firmarTokenSesionPortal,
  verificarTokenSesionPortal,
  CLAVE_KV_SESION_PORTAL,
  LIMITE_INTENTOS_CONFIRMACION,
} from '../lib/portal-token';
import { exigePrincipalConScope } from './guard';
import { verifyDebtorIdentity } from '../services/a2a';
import { resolveTenantContext } from '../tenancy/context';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import type { Principal } from '../auth/principal';
import type { Scope } from '../auth/scopes';
import type { TenantContext } from '../tenancy/types';

export const portal = new Hono<{ Bindings: Env; Variables: AuthVars }>();

/**
 * POST /api/v1/portal/:id/link
 * El operador (panel autenticado) solicita el enlace de pago firmado para un caso.
 * El enlace expira a los 7 días y lleva el tenant y el caso embebidos.
 */
portal.post('/:id/link', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'messages:send');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;

  const ctxResuelto = await tenantContextFromRequest(c.env, c.req.raw, principal);
  if (!ctxResuelto.ok) return ctxResuelto.response;
  const ctx = ctxResuelto.ctx;

  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'id_required' }, 400);
  }

  const data = await getDebtorPortalData(c.env, id, { tenantId: ctx.tenantId });
  if (!data) {
    return c.json({ error: 'portal_not_found' }, 404);
  }

  const token = await firmarTokenEnlacePago(c.env, { tenantId: ctx.tenantId, caseId: id });
  const enlace = `/api/v1/portal/${id}?token=${token}`;
  return c.json({
    ok: true,
    enlace,
    token,
    expira_en: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
  });
});

function leerSesionPortal(c: { req: { header: (name: string) => string | undefined } }): string | null {
  return c.req.header('X-Portal-Session') ?? null;
}

/**
 * GET /api/v1/portal/:id
 * Consulta del convenio/caso. Exige token de enlace válido (sin token → 404).
 * Los datos de pago (monto, CLABE) solo aparecen con sesión verificada.
 */
portal.get('/:id', async (c) => {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'id_required' }, 400);
  }

  const token = c.req.query('token');
  const claim = token ? await verificarTokenEnlacePago(c.env, token) : null;
  if (!claim) {
    return c.json(
      {
        error: 'portal_not_found',
        message: 'El enlace de pago no es válido o ha expirado.',
      },
      404
    );
  }

  const sesion = leerSesionPortal(c)
    ? await verificarTokenSesionPortal(c.env, leerSesionPortal(c)!)
    : null;
  const sesionValida = !!sesion && sesion.caseId === id && sesion.tenantId === claim.tenantId;

  try {
    const data = await getDebtorPortalData(c.env, id, {
      tenantId: claim.tenantId,
      verified: sesionValida,
    });
    if (!data) {
      return c.json(
        {
          error: 'portal_not_found',
          message: 'El enlace de pago o convenio no se encuentra activo.',
        },
        404
      );
    }

    return c.json({ success: true, portal: data, verificado: sesionValida });
  } catch (error: any) {
    logger.error('Error consultando portal deudor', { id, error: error?.message });
    return c.json({ error: 'internal_error', message: 'No se pudo cargar el portal de pago' }, 500);
  }
});

/**
 * POST /api/v1/portal/:id/verify
 * Verifica al titular con RFC (últimos 4) o PIN, como /a2a/auth, y emite
 * una sesión de portal válida 30 minutos.
 */
portal.post('/:id/verify', async (c) => {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'id_required' }, 400);
  }

  const token = c.req.query('token');
  const claim = token ? await verificarTokenEnlacePago(c.env, token) : null;
  if (!claim) {
    return c.json({ error: 'enlace_invalido' }, 404);
  }

  const ctxResuelto = await resolveTenantContext(c.env, { tenantId: claim.tenantId });
  const tenantCtx: TenantContext = {
    env: c.env,
    tenantId: claim.tenantId,
    tenant: ctxResuelto.tenant,
    config: ctxResuelto.config,
    channels: [],
    principal: { kind: 'platform', actorId: 'portal-deudor', role: 'viewer', tenantId: claim.tenantId, scopes: new Set<Scope>() },
  };

  const body = (await c.req
    .json<{ rfc?: string; pin?: string; phone?: string }>()
    .catch(() => ({}))) as { rfc?: string; pin?: string; phone?: string };

  // El id del enlace puede ser un acuerdo (agr_...) o un caso directo (cas_...);
  // la verificación de titular opera sobre el caso.
  let casoId = id;
  if (id.startsWith('agr_')) {
    const agr = await c.env.DB.prepare(
      'SELECT case_id FROM a2a_agreements WHERE id = ? AND tenant_id = ? LIMIT 1'
    )
      .bind(id, claim.tenantId)
      .first<{ case_id: string }>();
    if (!agr) {
      return c.json({ error: 'enlace_invalido' }, 404);
    }
    casoId = agr.case_id;
  }

  const resultado = await verifyDebtorIdentity(tenantCtx, {
    caseId: casoId,
    rfcLast4: body.rfc,
    pin: body.pin,
    phone: body.phone,
  });

  if (!resultado.verified) {
    logger.warn('Verificación de titular fallida en portal', {
      caseId: id,
      tenantId: claim.tenantId,
      error: resultado.error,
    });
    return c.json({ ok: false, error: resultado.error ?? 'auth_failed' }, 401);
  }

  const sessionToken = await firmarTokenSesionPortal(c.env, {
    tenantId: claim.tenantId,
    caseId: id,
    clientId: id,
  });

  await c.env.KV.put(
    CLAVE_KV_SESION_PORTAL(id),
    JSON.stringify({
      clientId: id,
      tenantId: claim.tenantId,
      exp: Math.floor(Date.now() / 1000) + 1800,
      attempts: 0,
    }),
    { expirationTtl: 1800 }
  );

  logger.info('Titular verificado en portal de autoservicio', { caseId: id, tenantId: claim.tenantId });
  return c.json({ ok: true, verificado: true, sesion: sessionToken });
});

/**
 * POST /api/v1/portal/:id/confirm
 * Reporte de transferencia SPEI por el titular. Exige sesión verificada y
 * respeta el límite de intentos.
 */
portal.post('/:id/confirm', async (c) => {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'id_required' }, 400);
  }

  const token = c.req.query('token');
  const claim = token ? await verificarTokenEnlacePago(c.env, token) : null;
  if (!claim) {
    return c.json({ error: 'enlace_invalido' }, 404);
  }

  const sesionRaw = await c.env.KV.get(CLAVE_KV_SESION_PORTAL(id));
  let sesion: { clientId: string; tenantId: string; exp: number; attempts: number } | null = null;
  if (sesionRaw) {
    try {
      sesion = JSON.parse(sesionRaw);
    } catch {
      sesion = null;
    }
  }
  const ahoraUnix = Math.floor(Date.now() / 1000);
  if (
    !sesion ||
    sesion.tenantId !== claim.tenantId ||
    sesion.exp <= ahoraUnix
  ) {
    return c.json({ ok: false, error: 'sesion_requerida' }, 401);
  }
  if (sesion.attempts >= LIMITE_INTENTOS_CONFIRMACION) {
    return c.json({ ok: false, error: 'intentos_agotados' }, 429);
  }

  const body = await c.req.json<DebtorPaymentConfirmation>().catch(() => ({})) as DebtorPaymentConfirmation;
  try {
    const result = await confirmDebtorPayment(c.env, id, body, {
      tenantId: claim.tenantId,
    });

    if (result.success) {
      sesion.attempts = LIMITE_INTENTOS_CONFIRMACION;
      await c.env.KV.put(CLAVE_KV_SESION_PORTAL(id), JSON.stringify(sesion), { expirationTtl: 1800 });
    } else {
      sesion.attempts += 1;
      await c.env.KV.put(CLAVE_KV_SESION_PORTAL(id), JSON.stringify(sesion), { expirationTtl: 1800 });
    }

    return c.json(result);
  } catch (error: any) {
    sesion.attempts += 1;
    await c.env.KV.put(CLAVE_KV_SESION_PORTAL(id), JSON.stringify(sesion), { expirationTtl: 1800 });
    logger.error('Error registrando confirmación de pago en portal', {
      id,
      error: error?.message,
    });
    return c.json(
      {
        ok: false,
        error: 'confirm_failed',
        message: error?.message || 'No se pudo registrar la confirmación del pago.',
      },
      400
    );
  }
});

/**
 * GET /api/v1/portal/:id/documento
 * Carta Convenio / Carta Finiquito. Exige sesión verificada.
 */
portal.get('/:id/documento', async (c) => {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'id_required' }, 400);
  }

  const token = c.req.query('token');
  const claim = token ? await verificarTokenEnlacePago(c.env, token) : null;
  if (!claim) {
    return c.json({ error: 'enlace_invalido' }, 404);
  }

  const sesionRaw = await c.env.KV.get(CLAVE_KV_SESION_PORTAL(id));
  let sesion: { exp: number; attempts: number } | null = null;
  if (sesionRaw) {
    try {
      sesion = JSON.parse(sesionRaw);
    } catch {
      sesion = null;
    }
  }
  if (!sesion || sesion.exp <= Math.floor(Date.now() / 1000)) {
    return c.json({ ok: false, error: 'sesion_requerida' }, 401);
  }

  try {
    const document = await getDebtorLegalDocument(c.env, id, {
      tenantId: claim.tenantId,
      verified: true,
    });
    if (!document) {
      return c.json(
        { error: 'document_not_found', message: 'Documento legal no disponible para este folio' },
        404
      );
    }

    return c.json({ success: true, document });
  } catch (error: any) {
    logger.error('Error generando documento legal en portal', { id, error: error?.message });
    return c.json(
      { error: 'internal_error', message: 'No se pudo generar el documento legal' },
      500
    );
  }
});

/** Resuelve el contexto de tenant del operador del panel que pide el enlace. */
async function tenantContextFromRequest(
  env: Env,
  _request: Request,
  principal: Principal
): Promise<
  | { ok: true; ctx: TenantContext }
  | { ok: false; response: Response }
> {
  const ctx = await resolveTenantContext(env, { tenantId: principal.tenantId ?? undefined });
  return { ok: true, ctx };
}
