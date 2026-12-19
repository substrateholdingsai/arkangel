// Re-encriptado de credenciales de canal en reposo.
//
// Recorre todos los tenants y, para cada fila de `tenant_channels` cuyas
// credenciales estén cifradas con una clave_version distinta a la actual del
// llavero, las descifra (con la clave de esa versión) y las vuelve a cifrar con
// la clave actual (AES-GCM + AAD `tenant_id|canal|version`).
//
// También hace backfill de filas escritas en texto plano antes de la
// migración 0020 (columna `credentials` con valor, `credentials_encrypted`
// vacía): las cifra con la versión actual y deja `credentials = NULL` en el
// mismo UPDATE.
//
// Es idempotente: volver a ejecutarlo no daña filas ya al día. En modo
// `dry_run` solo devuelve contadores sin escribir.
//
// Se invoca desde el endpoint de administración
// `POST /admin/canales/credenciales/re-encriptar` (protegido con
// `CHANNEL_CREDENTIALS_KEY`/scope `keys:manage`), nunca directamente con
// `wrangler eval`.

import {
  cargarLlavero,
  cifrarCredenciales,
  descifrarCredenciales,
  obtenerClave,
  versionActual,
  type AadContext,
} from '../src/lib/credentials';
import { logger } from '../src/lib/logger';
import { listTenants } from '../src/tenancy/repository';
import type { Env } from '../src/types/env';

export interface ReEncryptCounters {
  tenants: number;
  filasProcesadas: number;
  filasBackfill: number;
  filasReencriptadas: number;
  filasYaActualizadas: number;
  filasSinCredenciales: number;
  filasNoDescifrables: number;
  errores: number;
}

const SQL_CANALES_POR_TENANT =
  'SELECT id, tenant_id, channel, provider_account_id, credentials, credentials_encrypted, credentials_iv, key_version, status, created_at, updated_at FROM tenant_channels WHERE tenant_id = ?';

async function listCanalesRaw(env: Env, tenantId: string) {
  const result = await env.DB.prepare(SQL_CANALES_POR_TENANT)
    .bind(tenantId)
    .all<{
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
      updated_at: string;
    }>();
  return result.results ?? [];
}

function aadDe(tenantId: string, canal: string, version: number): AadContext {
  return { tenantId, canal, version } as AadContext;
}

/**
 * Re-encripta las credenciales de canal y hace backfill de filas en texto plano.
 *
 * - `dryRun === true`: solo cuenta, no escribe.
 * - `dryRun === false`: re-escribe las filas cuyo `key_version` dista de la
 *   versión actual del llavero y cifra las filas en texto plano.
 *
 * Devuelve contadores separados para backfill, re-encriptado, ya-actualizadas,
 * sin-credenciales y no-descifrables.
 */
export async function reEncryptCredentials(
  env: Env,
  opts?: { dryRun?: boolean }
): Promise<ReEncryptCounters> {
  const llavero = await cargarLlavero(env);
  if (!llavero) {
    throw new Error('CHANNEL_CREDENTIALS_KEY no configurada: no se puede re-encriptar');
  }
  const version = versionActual(llavero);
  const dryRun = opts?.dryRun ?? false;

  const counters: ReEncryptCounters = {
    tenants: 0,
    filasProcesadas: 0,
    filasBackfill: 0,
    filasReencriptadas: 0,
    filasYaActualizadas: 0,
    filasSinCredenciales: 0,
    filasNoDescifrables: 0,
    errores: 0,
  };

  const tenants = await listTenants(env);
  counters.tenants = tenants.length;

  for (const tenant of tenants) {
    try {
      const canales = await listCanalesRaw(env, tenant.id);
      for (const canal of canales) {
        counters.filasProcesadas++;

        const tieneCifrado =
          canal.credentials_encrypted && canal.credentials_encrypted.trim().length > 0;
        const tieneTextoPlano =
          canal.credentials && canal.credentials.trim().length > 0;

        // Sin credenciales en ninguna columna: nada que hacer.
        if (!tieneCifrado && !tieneTextoPlano) {
          counters.filasSinCredenciales++;
          continue;
        }

        // Ya cifrada con la versión actual: idempotente, no re-escribir.
        if (tieneCifrado && canal.key_version === version) {
          counters.filasYaActualizadas++;
          continue;
        }

        // Obtener el texto plano: legacy en texto plano (backfill) o descifrado
        // de una versión antigua.
        let textoPlano: string | null = null;
        let esBackfill = false;

        if (tieneTextoPlano) {
          // Backfill: la columna `credentials` aún tiene el texto plano.
          textoPlano = canal.credentials;
          esBackfill = true;
        } else if (tieneCifrado) {
          // Versión antigua: descifrar con la clave de su key_version.
          const clave = obtenerClave(llavero, canal.key_version);
          if (!clave) {
            counters.filasNoDescifrables++;
            continue;
          }
          try {
            textoPlano = await descifrarCredenciales(
              canal.credentials_encrypted!,
              canal.credentials_iv!,
              llavero,
              { tenantId: canal.tenant_id, canal: canal.channel, version: canal.key_version } as AadContext
            );
          } catch {
            counters.filasNoDescifrables++;
            continue;
          }
        } else {
          counters.filasSinCredenciales++;
          continue;
        }

        if (dryRun) {
          if (esBackfill) counters.filasBackfill++;
          else counters.filasReencriptadas++;
          continue;
        }

        try {
          const cifrado = await cifrarCredenciales(
            textoPlano!,
            llavero,
            aadDe(canal.tenant_id, canal.channel, version)
          );
          await env.DB.prepare(
            `UPDATE tenant_channels
             SET credentials = NULL, credentials_encrypted = ?, credentials_iv = ?, key_version = ?, updated_at = ?
             WHERE id = ?`
          )
            .bind(
              cifrado.cifrado,
              cifrado.iv,
              version,
              new Date().toISOString(),
              canal.id
            )
            .run();
          if (esBackfill) counters.filasBackfill++;
          else counters.filasReencriptadas++;
        } catch (error) {
          logger.error('Re-encriptado: error guardando fila', {
            fila_id: canal.id,
            tenant_id: canal.tenant_id,
            canal: canal.channel,
            backfill: esBackfill,
            error: error instanceof Error ? error.message : String(error),
          });
          counters.errores++;
        }
      }
    } catch (error) {
      logger.error('Re-encriptado: error procesando tenant', {
        tenant_id: tenant.id,
        error: error instanceof Error ? error.message : String(error),
      });
      counters.errores++;
    }
  }

  return counters;
}
