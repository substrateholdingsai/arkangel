// Re-encriptado de credenciales de canal en reposo.
//
// Recorre todos los tenants y, para cada fila de `tenant_channels` cuyas
// credenciales estén cifradas con una clave_version distinta a la actual del
// llavero, las descifra con la clave de esa versión y las vuelve a cifrar con
// la clave actual (AES-GCM + AAD `tenant_id|canal|version`).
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
  versionActual,
} from '../src/lib/credentials';
import { logger } from '../src/lib/logger';
import { listAllTenantChannels, listTenants, saveTenantChannels } from '../src/tenancy/repository';
import type { Env } from '../src/types/env';

export interface ReEncryptCounters {
  tenants: number;
  filasProcesadas: number;
  filasReencriptadas: number;
  filasYaActualizadas: number;
  filasSinCredenciales: number;
  filasNoDescifrables: number;
  errores: number;
}

/**
 * Re-encripta las credenciales de canal que usen una clave_version antigua.
 *
 * - `dryRun === true`: solo cuenta, no escribe.
 * - `dryRun === false`: re-escribe las filas cuyo `key_version` dista de la
 *   versión actual del llavero.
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
      const canales = await listAllTenantChannels(env, tenant.id);
      for (const canal of canales) {
        counters.filasProcesadas++;

        // Sin credenciales (ni cifradas): nada que hacer.
        if (
          !canal.credentials &&
          canal.key_version === 1
        ) {
          counters.filasSinCredenciales++;
          continue;
        }

        // Ya está en la versión actual: idempotente, no re-escribir.
        if (canal.key_version === version) {
          counters.filasYaActualizadas++;
          continue;
        }

        // Clave antigua: las credenciales ya vienen descifradas por
        // mapChannel (plaintext). Re-criptar con la versión actual. Si no se
        // pudo descifrar (fail-closed), credentials === null y no hay nada que
        // re-escribir.
        if (canal.credentials === null) {
          counters.filasSinCredenciales++;
          continue;
        }

        if (dryRun) {
          counters.filasReencriptadas++;
          continue;
        }

        try {
          await saveTenantChannels(env, canal.tenant_id, [
            {
              channel: canal.channel,
              status: canal.status,
              providerAccountId: canal.provider_account_id,
              credentials: canal.credentials,
            },
          ]);
          counters.filasReencriptadas++;
        } catch (error) {
          logger.error('Re-encriptado: error guardando fila', {
            fila_id: canal.id,
            tenant_id: canal.tenant_id,
            canal: canal.channel,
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
