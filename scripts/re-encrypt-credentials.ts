/**
 * Backfill único: re-cifra las credenciales en texto plano de
 * `tenant_channels` escritas antes de la migración 0019.
 *
 * Uso dentro del entorno del Worker (por ejemplo mediante `wrangler eval` o
 * un script administrativo de un solo uso), una vez configurado el secreto
 * `CHANNEL_CREDENTIALS_KEY`:
 *
 *   const { reEncryptCredentials } = require('./scripts/re-encrypt-credentials');
 *   await reEncryptCredentials({ DB, CHANNEL_CREDENTIALS_KEY });
 *
 * Es idempotente: solo toca filas con `credentials` en texto plano y
 * `credentials_encrypted` vacía.
 */
import {
  cifrarCredenciales,
  leerSecretoCredenciales,
} from '../src/lib/credentials';
import type { Env } from '../src/types/env';

export interface ReEncryptResult {
  procesadas: number;
  cifradas: number;
  omitidas: number;
  errores: number;
}

/**
 * Cifra en reposo todas las filas de tenant_channels que aún llevan
 * credenciales en texto plano. Devuelve un resumen; nunca imprime secretos.
 */
export async function reEncryptCredentials(
  env: Pick<Env, 'DB' | 'CHANNEL_CREDENTIALS_KEY'>
): Promise<ReEncryptResult> {
  const secreto = leerSecretoCredenciales(env);
  let procesadas = 0;
  let cifradas = 0;
  let omitidas = 0;
  let errores = 0;

  const filas = await env.DB.prepare(
    `SELECT id, tenant_id, channel, provider_account_id, credentials, credentials_encrypted, credentials_iv, key_version, status, created_at, updated_at
     FROM tenant_channels
     WHERE credentials IS NOT NULL AND credentials IS NOT ''
       AND (credentials_encrypted IS NULL OR credentials_encrypted = '')
     ORDER BY created_at ASC`
  ).all<{
    id: string;
    tenant_id: string;
    channel: string;
    provider_account_id: string | null;
    credentials: string;
    credentials_encrypted: string | null;
    credentials_iv: string | null;
    key_version: number;
    status: string;
    created_at: string;
    updated_at: string;
  }>();

  for (const fila of (filas.results ?? [])) {
    procesadas++;
    try {
      const cifrado = await cifrarCredenciales(fila.credentials, secreto);
      await env.DB.prepare(
        `UPDATE tenant_channels
         SET credentials = NULL, credentials_encrypted = ?, credentials_iv = ?, key_version = ?, updated_at = ?
         WHERE id = ?`
      )
        .bind(cifrado.cifrado, cifrado.iv, cifrado.version, new Date().toISOString(), fila.id)
        .run();
      cifradas++;
    } catch {
      // Fila individual corrupta: se omite y se sigue con la siguiente;
      // nunca se deja texto plano expuesto por un fallo parcial.
      errores++;
    }
  }

  omitidas = procesadas - cifradas - errores;
  return { procesadas, cifradas, omitidas, errores };
}

/** Punto de entrada cuando se ejecuta como script independiente. */
async function main(): Promise<void> {
  const secreto = process.env.CHANNEL_CREDENTIALS_KEY;
  if (!secreto) {
    console.error('Falta CHANNEL_CREDENTIALS_KEY en el entorno');
    process.exit(1);
  }

  console.error(
    're-encrypt-credentials: debe ejecutarse dentro del entorno del Worker con el binding DB. Ejemplo:\n'
    + '  wrangler eval scripts/re-encrypt-credentials.ts --variable CHANNEL_CREDENTIALS_KEY=<secreto>'
  );
  console.error(`Secreto presente: ${secreto.length > 0}`);
  process.exit(0);
}

if (import.meta.main) {
  void main();
}
