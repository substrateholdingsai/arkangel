/**
 * Acceso a D1 del catálogo de tenants y sus canales.
 *
 * En esta fase (multi-tenant · Fase 2) el catálogo es de una sola tabla más sus
 * canales; las tablas de negocio todavía no llevan `tenant_id` (eso es la Fase 4,
 * donde `ctx` se propaga a todos los servicios).
 */

import { parseJson } from '../services/db';
import {
  cargarLlavero,
  cifrarCredenciales,
  descifrarCredenciales,
  obtenerClave,
  versionActual,
  type AadContext,
} from '../lib/credentials';
import { logger } from '../lib/logger';
import type { Env } from '../types/env';
import type {
  Tenant,
  TenantChannel,
  TenantChannelCredentials,
  TenantConfigMode,
  TenantStatus,
} from './types';

export type { TenantChannelCredentials };

const SQL_TENANT_POR_ID = 'SELECT * FROM tenants WHERE id = ? LIMIT 1';
const SQL_TENANT_POR_SLUG = 'SELECT * FROM tenants WHERE slug = ? LIMIT 1';
const SQL_TENANT_POR_DEFECTO = 'SELECT * FROM tenants WHERE is_default = 1 LIMIT 1';
const SQL_CANALES_DEL_TENANT =
  "SELECT * FROM tenant_channels WHERE tenant_id = ? AND status = 'active' ORDER BY created_at DESC";

interface TenantRow {
  id: string;
  slug: string;
  nombre: string;
  status: string;
  config_mode: string;
  razon_social: string;
  condusef_registro: string;
  allowed_payment_domains: string;
  tz: string;
  send_window_start: number;
  send_window_end: number;
  max_contacts_per_day: number;
  legal_monto_tolerancia_cents: number;
  legal_horario_en_respuestas: number;
  rate_limit_rpm: number;
  dedupe_window_hours: number;
  score_amount_ceiling_cents: number;
  agent_mode: string;
  agent_auto_threshold_cents: number;
  dry_run: number;
  cron_auto_fire: number;
  is_default: number;
  created_at: string;
  updated_at: string;
  parent_tenant_id?: string | null;
  tenant_level?: string | null;
  marca_comercial?: string | null;
  comm_max_por_semana?: number | null;
  comm_optout_scope?: string | null;
  clabe_cobro?: string | null;
  promesa_gracia_dias?: number | null;
}

export interface TenantChannelRow {
  id: string;
  tenant_id: string;
  channel: string;
  provider_account_id: string | null;
  credentials: string | null;
  credentials_encrypted: string | null;
  credentials_iv: string | null;
  key_version: number;
  status: string;
  created_at: string;
  updated_at?: string;
}

function mapTenant(row: TenantRow): Tenant {
  return {
    id: row.id,
    slug: row.slug,
    nombre: row.nombre,
    status: row.status as TenantStatus,
    config_mode: row.config_mode as TenantConfigMode,
    razon_social: row.razon_social ?? '',
    condusef_registro: row.condusef_registro ?? '',
    allowed_payment_domains: row.allowed_payment_domains ?? '',
    tz: row.tz,
    send_window_start: Number(row.send_window_start),
    send_window_end: Number(row.send_window_end),
    max_contacts_per_day: Number(row.max_contacts_per_day),
    legal_monto_tolerancia_cents: Number(row.legal_monto_tolerancia_cents),
    legal_horario_en_respuestas: Number(row.legal_horario_en_respuestas),
    rate_limit_rpm: Number(row.rate_limit_rpm),
    dedupe_window_hours: Number(row.dedupe_window_hours),
    score_amount_ceiling_cents: Number(row.score_amount_ceiling_cents),
    agent_mode: row.agent_mode,
    agent_auto_threshold_cents: Number(row.agent_auto_threshold_cents),
    dry_run: Number(row.dry_run),
    cron_auto_fire: Number(row.cron_auto_fire),
    is_default: Number(row.is_default),
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...mapJerarquia(row),
    clabe_cobro: row.clabe_cobro ?? null,
    promesa_gracia_dias: row.promesa_gracia_dias ?? 1,
  };
}

/**
 * Campos de jerarquía y comunicación (migración 0017). Si la columna no existe
 * todavía no se añade la propiedad: el objeto de cobranza queda idéntico.
 */
function mapJerarquia(row: TenantRow): Partial<Tenant> {
  const out: Partial<Tenant> = {};
  if (row.parent_tenant_id !== undefined) out.parent_tenant_id = row.parent_tenant_id ?? null;
  if (row.tenant_level !== undefined && row.tenant_level !== null) {
    out.tenant_level =
      row.tenant_level === 'platform' || row.tenant_level === 'socio'
        ? row.tenant_level
        : 'organizacion';
  }
  if (row.marca_comercial !== undefined) out.marca_comercial = row.marca_comercial ?? '';
  if (row.comm_max_por_semana !== undefined && row.comm_max_por_semana !== null) {
    out.comm_max_por_semana = Number(row.comm_max_por_semana);
  }
  if (row.comm_optout_scope !== undefined && row.comm_optout_scope !== null) {
    out.comm_optout_scope = row.comm_optout_scope === 'organizacion' ? 'organizacion' : 'marca';
  }
  return out;
}

function mapChannel(env: Env, row: TenantChannelRow): Promise<TenantChannel> {
  return (async () => {
    const base: TenantChannel = {
      id: row.id,
      tenant_id: row.tenant_id,
      channel: row.channel as TenantChannel['channel'],
      provider_account_id: row.provider_account_id,
      credentials: null,
      key_version: row.key_version ?? 1,
      status: row.status === 'inactive' ? 'inactive' : 'active',
      created_at: row.created_at,
    };

    const llavero = await cargarLlavero(env);
    const permitirTextoPlano = env.ALLOW_PLAINTEXT_CHANNEL_CREDENTIALS === 'true';

    // Preferencia: columnas cifradas (post-migración 0020). Se descifra con la
    // clave de la versión registrada en la fila y el AAD vinculado al tenant.
    if (row.credentials_encrypted && row.credentials_iv) {
      if (!llavero) {
        logger.error('Descifrado fallido: CHANNEL_CREDENTIALS_KEY no configurada', {
          fila_id: row.id,
          tenant_id: row.tenant_id,
          canal: row.channel,
          version: row.key_version,
        });
        return base;
      }
      const clave = obtenerClave(llavero, row.key_version);
      if (!clave) {
        logger.error('Descifrado fallido: clave de versión ausente', {
          fila_id: row.id,
          tenant_id: row.tenant_id,
          canal: row.channel,
          version: row.key_version,
        });
        return base;
      }
      try {
        const texto = await descifrarCredenciales(
          row.credentials_encrypted,
          row.credentials_iv,
          llavero,
          { tenantId: row.tenant_id, canal: row.channel, version: row.key_version }
        );
        base.credentials = parseJson<TenantChannelCredentials | null>(texto, null);
        return base;
      } catch (error) {
        // Descifrado falló (clave rotada, fila corrupta o AAD no coincidente):
        // fail-closed. Se registra la fila afectada pero nunca los valores.
        logger.error('Descifrado de credenciales falló (fail-closed)', {
          fila_id: row.id,
          tenant_id: row.tenant_id,
          canal: row.channel,
          version: row.key_version,
          error: error instanceof Error ? error.message : String(error),
        });
        return base;
      }
    }

    // Columnas cifradas presentes pero no hay llavero cargado: no se puede
    // descifrar, fail-closed.
    if (row.credentials_encrypted || row.credentials_iv) {
      logger.error('Descifrado fallido: columnas cifradas sin llavero disponible', {
        fila_id: row.id,
        tenant_id: row.tenant_id,
        canal: row.channel,
        version: row.key_version,
      });
      return base;
    }

    // Compatibilidad legacy: filas escritas antes de la migración 0020. La
    // lectura en texto plano está detrás de ALLOW_PLAINTEXT_CHANNEL_CREDENTIALS
    // (desactivada por defecto) con una advertencia por lectura.
    if (row.credentials) {
      if (permitirTextoPlano) {
        logger.warn('Lectura de credenciales en texto plano (legacy)', {
          fila_id: row.id,
          tenant_id: row.tenant_id,
          canal: row.channel,
        });
        base.credentials = parseJson<TenantChannelCredentials | null>(row.credentials, null);
      } else {
        logger.warn('Fila con credenciales en texto plano ignorada (cifrado requerido)', {
          fila_id: row.id,
          tenant_id: row.tenant_id,
          canal: row.channel,
        });
      }
    }
    return base;
  })();
}

/**
 * ¿El error es "la tabla X no existe"?
 *
 * Acotado a las tablas concretas: un fallo real de D1 (permisos, esquema
 * corrupto, otra tabla ausente) no debe convertirse en un modo degradado
 * silencioso con la configuración de la plataforma.
 */
export function esErrorDeTablaFaltante(error: unknown, tablas: string[]): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return tablas.some((tabla) => new RegExp(`no such table:\\s*${tabla}\\b`, 'i').test(message));
}

export async function getTenantById(env: Env, tenantId: string): Promise<Tenant | null> {
  const row = await env.DB.prepare(SQL_TENANT_POR_ID).bind(tenantId).first<TenantRow>();
  return row ? mapTenant(row) : null;
}

export async function getTenantBySlug(env: Env, slug: string): Promise<Tenant | null> {
  const row = await env.DB.prepare(SQL_TENANT_POR_SLUG).bind(slug).first<TenantRow>();
  return row ? mapTenant(row) : null;
}

export async function getDefaultTenant(env: Env): Promise<Tenant | null> {
  const row = await env.DB.prepare(SQL_TENANT_POR_DEFECTO).first<TenantRow>();
  return row ? mapTenant(row) : null;
}

export async function listTenantChannels(env: Env, tenantId: string): Promise<TenantChannel[]> {
  const result = await env.DB.prepare(SQL_CANALES_DEL_TENANT)
    .bind(tenantId)
    .all<TenantChannelRow>();
  return Promise.all((result.results ?? []).map((row) => mapChannel(env, row)));
}

/**
 * Lista todos los canales registrados de un despacho (activos e inactivos) para
 * el panel de configuración self-serve del Manager.
 */
export async function listAllTenantChannels(env: Env, tenantId: string): Promise<TenantChannel[]> {
  try {
    const result = await env.DB.prepare(
      'SELECT * FROM tenant_channels WHERE tenant_id = ? ORDER BY created_at DESC'
    )
      .bind(tenantId)
      .all<TenantChannelRow>();
    return Promise.all((result.results ?? []).map((row) => mapChannel(env, row)));
  } catch (error) {
    if (esErrorDeTablaFaltante(error, ['tenant_channels'])) return [];
    throw error;
  }
}

export interface UpsertTenantChannelInput {
  channel: TenantChannel['channel'];
  status: 'active' | 'inactive';
  providerAccountId: string | null;
  /**
   * `undefined` = mantener las credenciales ya almacenadas (no tocar);
   * `null` = borrar todas las credenciales del canal;
   * objeto = guardar estas credenciales (el llamante ya hizo el merge de
   * campos omitidos vs. nulos explícitos).
   */
  credentials: TenantChannelCredentials | null | undefined;
}

/**
 * Guarda la configuración de canales de un despacho mediante upsert
 * (`INSERT ... ON CONFLICT(tenant_id, channel) DO UPDATE`): nunca borra y
 * vuelve a insertar. Las credenciales nunca se escriben en texto plano.
 *
 * Lanza si se piden credenciales (item.credentials es un objeto) pero no hay
 * `CHANNEL_CREDENTIALS_KEY` configurada: escribir NULL sería pérdida de datos,
 * por lo que falla cerrado y el PUT devuelve 503.
 */
export async function saveTenantChannels(
  env: Env,
  tenantId: string,
  items: UpsertTenantChannelInput[]
): Promise<TenantChannel[]> {
  const llavero = await cargarLlavero(env);
  const version = llavero ? versionActual(llavero) : 1;
  const ahora = new Date().toISOString();

  for (const item of items) {
    const providerAccountId =
      item.providerAccountId && item.providerAccountId.trim()
        ? item.providerAccountId.trim()
        : null;

    let credentialsEncrypted: string | null = null;
    let credentialsIv: string | null = null;
    let keyVersion = version;
    let mantenerExistentes = false;

    if (item.credentials === undefined) {
      mantenerExistentes = true;
    } else if (item.credentials !== null) {
      if (!llavero) {
        throw new Error(
          'CHANNEL_CREDENTIALS_KEY no configurada: no se pueden guardar credenciales de canal'
        );
      }
      const texto = JSON.stringify(item.credentials);
      const cifrado = await cifrarCredenciales(texto, llavero, {
        tenantId,
        canal: item.channel,
        version,
      } as AadContext);
      credentialsEncrypted = cifrado.cifrado;
      credentialsIv = cifrado.iv;
      keyVersion = cifrado.version;
    }

    if (mantenerExistentes) {
      const existente = await env.DB.prepare(
        'SELECT credentials_encrypted, credentials_iv, key_version FROM tenant_channels WHERE tenant_id = ? AND channel = ?'
      )
        .bind(tenantId, item.channel)
        .first<{
          credentials_encrypted: string | null;
          credentials_iv: string | null;
          key_version: number;
        }>();
      if (existente) {
        credentialsEncrypted = existente.credentials_encrypted;
        credentialsIv = existente.credentials_iv;
        keyVersion = existente.key_version;
      }
    }

    await env.DB.prepare(
      `INSERT INTO tenant_channels (id, tenant_id, channel, provider_account_id, credentials, credentials_encrypted, credentials_iv, key_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, channel) DO UPDATE SET
         channel = excluded.channel,
         provider_account_id = excluded.provider_account_id,
         credentials = excluded.credentials,
         credentials_encrypted = excluded.credentials_encrypted,
         credentials_iv = excluded.credentials_iv,
         key_version = excluded.key_version,
         status = excluded.status,
         updated_at = excluded.updated_at`
    )
      .bind(
        `tc_${tenantId}_${item.channel}`,
        tenantId,
        item.channel,
        providerAccountId,
        null,
        credentialsEncrypted,
        credentialsIv,
        keyVersion,
        item.status,
        ahora,
        ahora
      )
      .run();
  }

  return listAllTenantChannels(env, tenantId);
}

/**
 * Resuelve el tenant de un webhook entrante por su identificador de enrutado
 * (`phone_number_id` de Meta, `messaging_profile_id` de Telnyx, dominio receptor
 * de Resend). Es la pieza que permite que un mismo teléfono deudor sea de dos
 * empresas sin confusion.
 *
 * Si la tabla `tenant_channels` todavía no existe (migración 0004 sin aplicar)
 * no hay enrutado por tenant y se devuelve `null`: el mensaje se atribuye al
 * tenant por defecto, que es el comportamiento pre-multi-tenant.
 */
export async function getTenantByProviderAccountId(
  env: Env,
  channel: TenantChannel['channel'],
  providerAccountId: string
): Promise<Tenant | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT t.* FROM tenants t
       JOIN tenant_channels c ON c.tenant_id = t.id
       WHERE c.channel = ? AND c.provider_account_id = ? AND c.status = 'active'
       LIMIT 1`
    )
      .bind(channel, providerAccountId)
      .first<TenantRow>();
    return row ? mapTenant(row) : null;
  } catch (error) {
    if (esErrorDeTablaFaltante(error, ['tenant_channels'])) return null;
    throw error;
  }
}

/**
 * Resuelve el tenant dueño de una dirección de correo entrante, a partir del
 * dominio (o dirección completa) configurada en `tenant_channels.email.provider_account_id`.
 * Nunca hay fallback a un tenant por defecto.
 */
export async function getTenantByEmailRouting(
  env: Env,
  direccion: string
): Promise<string | null> {
  if (!direccion || !direccion.includes('@')) return null;
  const dominio = direccion.split('@').pop() ?? '';
  try {
    const row = await env.DB.prepare(
      `SELECT c.tenant_id FROM tenant_channels c
       WHERE c.channel = 'email' AND c.status = 'active'
         AND (c.provider_account_id = ? OR c.provider_account_id = ?)
       LIMIT 1`
    )
      .bind(dominio, direccion)
      .first<{ tenant_id: string }>();
    return row?.tenant_id ?? null;
  } catch (error) {
    if (esErrorDeTablaFaltante(error, ['tenant_channels'])) return null;
    throw error;
  }
}

/**
 * Lista todos los tenants activos (para el cron contable multi-tenant).
 */
export async function listTenants(env: Env): Promise<Tenant[]> {
  const result = await env.DB.prepare(
    'SELECT * FROM tenants WHERE status = ? ORDER BY created_at ASC'
  )
    .bind('active')
    .all<TenantRow>();
  return (result.results ?? []).map(mapTenant);
}
