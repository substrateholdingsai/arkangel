/**
 * Rutas de Constancias de Notificación Digital NOM-151-SCFI-2016,
 * Conector ATEB Servicios PSC y Cuaderno Judicial de Pruebas Informáticas.
 *
 * Expone:
 * 1. Endpoints públicos para cotejo y verificación de validez probatoria ante juzgados y CONDUSEF.
 * 2. Endpoints protegidos para consulta y emisión de constancias dentro del expediente del caso.
 * 3. Endpoints para configuración del PSC (ATEB) por tenant.
 * 4. Endpoints para generación y visualización imprimible del Expediente Judicial / Materialidad Fiscal.
 *
 * Scopes (cada ruta autenticada usa exigePrincipalConScope + tenantContextDeRequest):
 *   GET/POST /psc/settings                      legal:config   (credenciales del PSC)
 *   GET      /cases/:caseId                     legal:read
 *   GET      /cases/:caseId/docket[/printable]  legal:evidence
 *   GET      /cases/:caseId/worm-chain          legal:evidence
 *   POST     /cases/:caseId/issue               legal:evidence
 * /:folio y /:folio/document son públicas, detrás de NOM151_PUBLIC_VERIFY.
 */

import { Hono } from 'hono';
import { logger } from '../lib/logger';
import {
  getNom151CertificateByFolio,
  generateNom151PrintableDocument,
  listNom151CertificatesByCase,
  issueNom151Certificate,
  type IssueNom151Input,
} from '../services/nom151';
import {
  getTenantPscSettings,
  upsertTenantPscSettings,
  type TenantPscSettings,
} from '../services/atebPscClient';
import { generateCaseJudicialDocket, renderJudicialDocketHtml } from '../services/judicialDocket';
import { verifyWormChain } from '../services/custodyWorm';
import { exigePrincipalConScope } from './guard';
import { tenantContextDeRequest } from './tenant';
import { errorNotFound } from '../lib/error';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';

export const nom151 = new Hono<{ Bindings: Env; Variables: AuthVars }>();

/**
 * GET /api/v1/nom151/psc/settings
 * Consulta la configuración de ATEB PSC del tenant.
 */
nom151.get('/psc/settings', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:config');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  try {
    const settings = await getTenantPscSettings(c.env, ctx.tenantId);
    return c.json({
      success: true,
      settings: {
        ...settings,
        // Enmascarar la API key por seguridad
        atebApiKey: settings.atebApiKey ? '••••••••' + settings.atebApiKey.slice(-4) : null,
      },
    });
  } catch (error: any) {
    logger.error('Error consultando settings de ATEB PSC', { error: error?.message });
    return c.json({ error: 'settings_query_failed', message: error?.message }, 500);
  }
});

/**
 * POST /api/v1/nom151/psc/settings
 * Guarda o actualiza credenciales y opciones de ATEB PSC del tenant.
 */
nom151.post('/psc/settings', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:config');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  try {
    const body = await c.req.json<Partial<TenantPscSettings>>();

    const updated = await upsertTenantPscSettings(c.env, {
      ...body,
      tenantId: ctx.tenantId,
    });

    return c.json({
      success: true,
      settings: {
        ...updated,
        atebApiKey: updated.atebApiKey ? '••••••••' + updated.atebApiKey.slice(-4) : null,
      },
    });
  } catch (error: any) {
    logger.error('Error guardando settings de ATEB PSC', { error: error?.message });
    return c.json({ error: 'settings_save_failed', message: error?.message }, 500);
  }
});

/**
 * GET /api/v1/nom151/cases/:caseId/docket
 * Compila los datos completos del expediente judicial y de materialidad fiscal del caso.
 */
nom151.get('/cases/:caseId/docket', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:evidence');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  const caseId = c.req.param('caseId');
  if (!caseId) {
    return c.json({ error: 'case_id_required', message: 'Identificador de caso requerido' }, 400);
  }

  try {
    const docket = await generateCaseJudicialDocket(ctx, caseId);
    if (!docket) {
      return c.json({ error: 'case_not_found', message: 'Caso no encontrado' }, 404);
    }

    return c.json({ success: true, docket });
   } catch (error: any) {
    if (error?.message === 'identidad_legal_faltante') {
      return c.json({ error: 'identidad_legal_faltante', message: 'identidad_legal_faltante' }, 422);
    }
    logger.error('Error generando expediente judicial', { caseId, error: error?.message });
    return c.json({ error: 'docket_generation_failed', message: error?.message }, 500);
  }
});

/**
 * GET /api/v1/nom151/cases/:caseId/docket/printable
 * Renderiza el Cuaderno Judicial y de Materialidad en HTML listo para impresión o PDF oficial.
 */
nom151.get('/cases/:caseId/docket/printable', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:evidence');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  const caseId = c.req.param('caseId');
  if (!caseId) {
    return c.text('Identificador de caso requerido', 400);
  }

  try {
    const docket = await generateCaseJudicialDocket(ctx, caseId);
    if (!docket) {
      return c.text('Caso no encontrado', 404);
    }

    const html = renderJudicialDocketHtml(docket);
    return c.html(html);
   } catch (error: any) {
    if (error?.message === 'identidad_legal_faltante') {
      return c.text('identidad_legal_faltante', 422);
    }
    logger.error('Error generando vista imprimible de expediente judicial', {
      caseId,
      error: error?.message,
    });
    return c.text('Error generando el expediente judicial: ' + error?.message, 500);
  }
});

/**
 * GET /api/v1/nom151/cases/:caseId/worm-chain
 * Verifica matemáticamente la cadena de custodia WORM del caso.
 */
nom151.get('/cases/:caseId/worm-chain', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:evidence');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  const caseId = c.req.param('caseId');
  if (!caseId) {
    return c.json({ error: 'case_id_required', message: 'Identificador de caso requerido' }, 400);
  }

  try {
    const verification = await verifyWormChain(c.env, ctx.tenantId, caseId);
    return c.json({ success: true, verification });
  } catch (error: any) {
    logger.error('Error verificando cadena WORM', { caseId, error: error?.message });
    return c.json({ error: 'worm_verification_failed', message: error?.message }, 500);
  }
});

/**
 * GET /api/v1/nom151/:folio
 * Cotejo público e inalterable de una Constancia NOM-151.
 * Retorna estado de verificación criptográfica (SHA-256 digest + digital seal match).
 */
nom151.get('/:folio', async (c) => {
  const folio = c.req.param('folio');
  if (!folio) {
    return c.json({ error: 'folio_required', message: 'Folio NOM-151 requerido' }, 400);
  }

  // El verificador público está apagado por defecto (NOM151_PUBLIC_VERIFY).
  // Solo se enciende cuando el tenant tiene constancias de PSC (ATEB).
  if (c.env.NOM151_PUBLIC_VERIFY !== 'true') {
    return errorNotFound('verificador_publico_desactivado');
  }

  try {
    const verification = await getNom151CertificateByFolio(c.env, folio);
    if (!verification) {
      return errorNotFound('constancia_no_encontrada');
    }

    const cert = verification.certificate;
    const esConstanciaPSC = cert.pscProvider === 'ateb_psc';

    // Respuesta mínima: folio, fecha, digest, proveedor, id de constancia del PSC, valid.
    // valid = true solo si hay constancia de PSC; las internas no son constancia NOM-151.
    const cuerpo: Record<string, unknown> = {
      folio: verification.folio,
      fecha: cert.timestampUtc,
      digest: cert.messageDigestSha256,
      proveedor: cert.pscProvider,
      constanciaId: cert.pscConstanciaId,
      valid: esConstanciaPSC && verification.valid,
    };
    if (!esConstanciaPSC) {
      cuerpo.mensaje = 'evidencia interna, no constancia NOM-151';
    }
    return c.json(cuerpo);
  } catch (error: any) {
    logger.error('Error verificando constancia NOM-151', { folio, error: error?.message });
    return c.json(
      { error: { code: 'internal_error', message: 'No se pudo verificar la constancia NOM-151' } },
      500
    );
  }
});

/**
 * GET /api/v1/nom151/:folio/document
 * Genera la representación imprimible oficial de la Constancia NOM-151 con fundamentación jurídica.
 */
nom151.get('/:folio/document', async (c) => {
  const folio = c.req.param('folio');
  if (!folio) {
    return c.json({ error: 'folio_required', message: 'Folio NOM-151 requerido' }, 400);
  }

  if (c.env.NOM151_PUBLIC_VERIFY !== 'true') {
    return errorNotFound('verificador_publico_desactivado');
  }

  try {
    const doc = await generateNom151PrintableDocument(c.env, folio);
    if (!doc) {
      return errorNotFound('documento_no_encontrado');
    }

    return c.json({ success: true, document: doc });
  } catch (error: any) {
    logger.error('Error generando documento NOM-151', { folio, error: error?.message });
    return c.json(
      { error: { code: 'internal_error', message: 'No se pudo generar el documento NOM-151' } },
      500
    );
  }
});

/**
 * GET /api/v1/nom151/cases/:caseId
 * Consulta autenticada de constancias NOM-151 emitidas para un caso de cobranza.
 */
nom151.get('/cases/:caseId', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:read');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  const caseId = c.req.param('caseId');
  if (!caseId) {
    return c.json({ error: 'case_id_required', message: 'Identificador de caso requerido' }, 400);
  }

  try {
    const certs = await listNom151CertificatesByCase(ctx, caseId);
    return c.json({ success: true, certificates: certs });
  } catch (error: any) {
    logger.error('Error listando constancias NOM-151 por caso', { caseId, error: error?.message });
    return c.json(
      { error: 'internal_error', message: 'No se pudieron consultar las constancias NOM-151' },
      500
    );
  }
});

/**
 * POST /api/v1/nom151/cases/:caseId/issue
 * Emisión manual o asistida de una Constancia NOM-151 desde el expediente.
 */
nom151.post('/cases/:caseId/issue', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'legal:evidence');
  if (!guardia.ok) return guardia.response;
  const resultado = await tenantContextDeRequest(c, guardia.principal, guardia.origen);
  if (!resultado.ok) return resultado.response;
  const ctx = resultado.ctx;
  const caseId = c.req.param('caseId');
  if (!caseId) {
    return c.json({ error: 'case_id_required', message: 'Identificador de caso requerido' }, 400);
  }

  try {
    const body = await c.req.json<Partial<IssueNom151Input>>();

    if (!body.clientId || !body.tipoNotificacion || !body.channel || !body.messageContent) {
      return c.json(
        {
          error: 'invalid_payload',
          message: 'Campos obligatorios: clientId, tipoNotificacion, channel y messageContent.',
        },
        400
      );
    }

    const cert = await issueNom151Certificate(ctx, {
      caseId,
      clientId: body.clientId,
      tipoNotificacion: body.tipoNotificacion,
      channel: body.channel,
      messageContent: body.messageContent,
      messageId: body.messageId || null,
      providerId: body.providerId || null,
      metadata: body.metadata || null,
    });

    return c.json({ success: true, certificate: cert });
  } catch (error: any) {
    logger.error('Error emitiendo constancia NOM-151', { caseId, error: error?.message });
    return c.json(
      {
        error: 'issue_failed',
        message: error?.message || 'No se pudo emitir la constancia NOM-151',
      },
      500
    );
  }
});
