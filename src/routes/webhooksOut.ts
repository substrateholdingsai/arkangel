/**
 * CRUD de webhooks salientes por tenant (Orden 4, Parte E).
 * Scope `webhooks:manage` (subset de TENANT_SCOPES; sin keys:manage ni users:manage).
 */

import { Hono } from 'hono';
import { exigePrincipalConScope } from './guard';
import { resolveTenantContextDeRequest } from '../tenancy/context';
import {
  listarEndpoints,
  crearEndpoint,
  desactivarEndpoint,
  dispararEvento,
  esEventoValido,
} from '../services/webhooksOut';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import type { Scope } from '../auth/scopes';

export const webhooksOut = new Hono<{ Bindings: Env; Variables: AuthVars }>();

webhooksOut.get('/', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'webhooks:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere un tenant.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const endpoints = await listarEndpoints(c.env, ctx.tenantId);
  return c.json({ ok: true, endpoints, total: endpoints.length });
});

webhooksOut.post('/', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'webhooks:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere un tenant.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const body = await c.req.json<{ url: string; eventos: string[]; secreto: string }>();

  if (!body.url || !body.secreto || !Array.isArray(body.eventos) || body.eventos.length === 0) {
    return c.json(
      { error: { code: 'invalid_payload', message: 'url, secreto y eventos (no vacío) son requeridos.' } },
      400
    );
  }

  try {
    const ep = await crearEndpoint(c.env, {
      tenantId: ctx.tenantId,
      url: body.url,
      eventos: body.eventos,
      secreto: body.secreto,
      creadoPor: principal.actorId,
    });
    return c.json({ ok: true, endpoint: { id: ep.id, url: ep.url, eventos: ep.eventos, activo: ep.activo } }, 201);
  } catch (error: any) {
    return c.json({ error: { code: 'invalid_payload', message: error?.message } }, 400);
  }
});

webhooksOut.delete('/:id', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'webhooks:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere un tenant.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const id = c.req.param('id');
  const desactivada = await desactivarEndpoint(c.env, id, ctx.tenantId);
  if (!desactivada) {
    return c.json({ error: { code: 'not_found', message: 'Endpoint no encontrado.' } }, 404);
  }
  return c.json({ ok: true });
});

/** Disparo manual de un evento (para pruebas del administrador del tenant). */
webhooksOut.post('/eventos/:evento', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'webhooks:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere un tenant.' } }, 400);
  }

  const evento = c.req.param('evento');
  if (!esEventoValido(evento)) {
    return c.json({ error: { code: 'evento_invalido', message: 'Evento no válido.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const payload = await c.req.json<unknown>();
  const res = await dispararEvento(c.env, ctx.tenantId, evento, payload);
  return c.json({ ok: true, ...res });
});

export type { Scope };
