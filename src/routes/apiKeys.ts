/**
 * Rutas de llaves de API por tenant (Orden 4, Parte B).
 * Scopes: `keys:manage`. El tenant es el del principal autenticado.
 */

import { Hono } from 'hono';
import { logger } from '../lib/logger';
import { exigePrincipalConScope } from './guard';
import { resolveTenantContextDeRequest } from '../tenancy/context';
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
  scopesPermitidosParaLlave,
  scopesValidosParaLlave,
} from '../services/apiKeys';
import type { Env } from '../types/env';
import type { AuthVars } from '../auth/middleware';
import type { Scope } from '../auth/scopes';
import { errorNotFound } from '../lib/error';

export const apiKeys = new Hono<{ Bindings: Env; Variables: AuthVars }>();

/** Scope permitido para llaves: TENANT_SCOPES menos keys:manage y users:manage. */
const SCOPES_LLAVE: Scope[] = scopesPermitidosParaLlave().filter(
  (s) => s !== 'keys:manage' && s !== 'users:manage'
);

apiKeys.post('/', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'keys:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere operar sobre un tenant.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const body = await c.req.json<{
    nombre: string;
    scopes?: Scope[];
    expiresAt?: string | null;
    prefixo?: string | null;
  }>();

  if (!body.nombre || body.nombre.trim().length === 0) {
    return c.json({ error: { code: 'invalid_payload', message: 'nombre requerido' } }, 400);
  }

  const scopes = body.scopes ?? SCOPES_LLAVE.slice(0, 4);
  if (!scopesValidosParaLlave(scopes)) {
    return c.json(
      { error: { code: 'invalid_scopes', message: `Scopes permitidos: ${SCOPES_LLAVE.join(', ')}` } },
      400
    );
  }

  try {
    const creada = await createApiKey(c.env, {
      tenantId: ctx.tenantId,
      nombre: body.nombre.trim(),
      scopes,
      creada_por: principal.actorId,
      expiresAt: body.expiresAt ?? null,
      prefixo: body.prefixo ?? undefined,
    });
    return c.json({ ok: true, apiKey: creada }, 201);
  } catch (error: any) {
    logger.error('Error creando llave de API', { error: error?.message, tenantId: ctx.tenantId });
    return c.json({ error: { code: 'internal_error', message: error?.message } }, 500);
  }
});

apiKeys.get('/', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'keys:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere operar sobre un tenant.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const keys = await listApiKeys(c.env, ctx.tenantId);
  return c.json({ ok: true, apiKeys: keys, total: keys.length });
});

apiKeys.delete('/:id', async (c) => {
  const guardia = await exigePrincipalConScope(c, 'keys:manage');
  if (!guardia.ok) return guardia.response;
  const { principal } = guardia;
  if (!principal.tenantId) {
    return c.json({ error: { code: 'tenant_requerido', message: 'Se requiere operar sobre un tenant.' } }, 400);
  }

  const ctx = await resolveTenantContextDeRequest(c.env, c.req.raw, { principal });
  const keyId = c.req.param('id');
  if (!keyId) {
    return c.json({ error: { code: 'id_required', message: 'Identificador de llave requerido' } }, 400);
  }

  const revocada = await revokeApiKey(c.env, keyId, ctx.tenantId);
  if (!revocada) {
    return errorNotFound('llave_no_encontrada');
  }
  return c.json({ ok: true });
});

export type { Scope };
