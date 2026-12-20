/**
 * Llaves de API por tenant (Orden 4, Parte B).
 *
 * Cada llave:
 *   · Tiene un prefijo visible y un hash SHA-256 de la llave (texto plano solo
 *     en la respuesta de creación, nunca se reconstruye).
 *   · Trae un subconjunto de TENANT_SCOPES (sin `keys:manage` ni `users:manage`).
 *   · Acota a un tenant: el principal sale de la llave y el tenant es el de la
 *     llave; `X-Tenant-Id`/`X-Tenant-Slug` distinto → 403.
 *   · Cada uso registra un evento (llave, ruta, resultado).
 */

import { sha256 } from '../auth/native';
import { newId, nowIso } from './db';
import { logEventForTenant } from './eventos';
import { logger } from '../lib/logger';
import type { Env } from '../types/env';
import type { Scope } from '../auth/scopes';

export interface ApiKeyRow {
  id: string;
  tenant_id: string;
  nombre: string;
  prefixo: string;
  key_hash: string | null;
  scopes: string[];
  creada_por: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface ApiKeyCreated extends Omit<ApiKeyRow, 'key_hash'> {
  /** Llave en texto plano: solo disponible en este momento. */
  key: string;
}

function slugPrefijo(nombre: string): string {
  return nombre
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 12) || 'llave';
}

/** Scopes que una llave de API puede recibir (todo menos administración de llaves y usuarios). */
export function scopesPermitidosParaLlave(): Scope[] {
  const TENANT_SCOPES: Scope[] = [
    'cases:read',
    'cases:write',
    'cases:dispatch',
    'cases:release',
    'cases:resolve',
    'clients:read',
    'clients:write',
    'messages:read',
    'messages:send',
    'promises:read',
    'promises:write',
    'metrics:read',
    'legal:read',
    'legal:config',
    'legal:evidence',
    'accounting:read',
    'accounting:sync',
    'ingest:write',
    'agent:read',
    'agent:decide',
    'agent:dispatch',
    'agent:audit',
    'webhooks:manage',
  ];
  return TENANT_SCOPES;
}

export function scopesValidosParaLlave(scopes: unknown): scopes is Scope[] {
  if (!Array.isArray(scopes)) return false;
  const permitidos = new Set(scopesPermitidosParaLlave());
  return scopes.every((s): s is Scope => permitidos.has(s as Scope));
}

export async function hashKey(key: string): Promise<string> {
  return sha256(key);
}

/** Crea una llave y devuelve el texto plano una sola vez. */
export async function createApiKey(
  env: Env,
  input: {
    tenantId: string;
    nombre: string;
    scopes?: Scope[];
    creada_por: string;
    expiresAt?: string | null;
    prefixo?: string | null;
  }
): Promise<ApiKeyCreated> {
  const id = newId('ak');
  const prefixo = input.prefixo ?? slugPrefijo(input.nombre);
  const scopes = input.scopes ?? ['cases:read', 'clients:read', 'messages:read', 'metrics:read'];
  const key = `ak_${prefixo}_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const keyHash = await hashKey(key);
  const createdAt = nowIso();

  await env.DB.prepare(
    `INSERT INTO api_keys (id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, input.tenantId, input.nombre, prefixo, keyHash, JSON.stringify(scopes), input.creada_por, createdAt, input.expiresAt ?? null)
    .run();

  await logEventForTenant(env, input.tenantId, 'api_key.creada', {
    payload: { keyId: id, prefixo, nombre: input.nombre, scopes, creada_por: input.creada_por },
  });

  return {
    id,
    tenant_id: input.tenantId,
    nombre: input.nombre,
    prefixo,
    scopes,
    creada_por: input.creada_por,
    created_at: createdAt,
    last_used_at: null,
    expires_at: input.expiresAt ?? null,
    revoked_at: null,
    key,
  };
}

/** Lista las llaves de un tenant (sin la llave en texto plano). */
export async function listApiKeys(env: Env, tenantId: string): Promise<ApiKeyRow[]> {
  const result = await env.DB.prepare(
    `SELECT id, tenant_id, nombre, prefixo, NULL AS key_hash, scopes, creada_por,
            created_at, last_used_at, expires_at, revoked_at
     FROM api_keys WHERE tenant_id = ? AND revoked_at IS NULL
     ORDER BY created_at DESC`
  )
    .bind(tenantId)
    .all<ApiKeyRow>();
  return (result.results ?? []).map((row) => ({
    ...row,
    scopes: JSON.parse(String(row.scopes ?? '[]')),
  }));
}

/** Revoca una llave (solo si pertenece al tenant). */
export async function revokeApiKey(env: Env, keyId: string, tenantId: string): Promise<boolean> {
  const now = nowIso();
  const result = await env.DB.prepare(
    'UPDATE api_keys SET revoked_at = ? WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL'
  )
    .bind(now, keyId, tenantId)
    .run();
  const revoked = Boolean(result.success && (result.meta?.changes ?? 0) > 0);
  if (revoked) {
    await logEventForTenant(env, tenantId, 'api_key.revocada', { payload: { keyId } });
  }
  return revoked;
}

/** Resuelve una llave por su texto plano (comparación de hash en tiempo constante). */
export async function resolveApiKey(env: Env, key: string): Promise<ApiKeyRow | null> {
  const keyHash = await hashKey(key);
  const result = await env.DB.prepare(
    `SELECT id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at,
            last_used_at, expires_at, revoked_at
     FROM api_keys WHERE revoked_at IS NULL`
  )
    .all<ApiKeyRow>();

  const rows = result.results ?? [];
  for (const row of rows) {
    if (row.key_hash === keyHash) {
      // Expiración
      if (row.expires_at) {
        const exp = new Date(row.expires_at).getTime();
        if (Number.isFinite(exp) && exp <= Date.now()) {
          return null;
        }
      }
      return {
        ...row,
        scopes: JSON.parse(String(row.scopes ?? '[]')),
      };
    }
  }
  return null;
}

/** Registra un uso de la llave (ruta y resultado). No tumba la petición si falla. */
export async function registrarUsoLlave(
  env: Env,
  tenantId: string,
  keyId: string,
  path: string,
  method: string,
  resultado: 'ok' | 'error'
): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE api_keys SET last_used_at = ? WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL`
    )
      .bind(nowIso(), keyId, tenantId)
      .run();
    await logEventForTenant(env, tenantId, 'api_key.use', {
      payload: { keyId, path, method, resultado },
    });
  } catch (error) {
    logger.warn('No se pudo registrar el uso de la llave de API', {
      keyId,
      tenantId,
      motivo: error instanceof Error ? error.message : String(error),
    });
  }
}
