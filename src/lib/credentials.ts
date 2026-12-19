// Cifrado de credenciales de canal en reposo (AES-GCM vía WebCrypto).
//
// Modelo de claves (item 7-10):
//  · `CHANNEL_CREDENTIALS_KEY` debe ser una clave base64 cruda de 32 bytes
//    (`openssl rand -base64 32`) O un llavero JSON:
//      {"current":2,"keys":{"1":"<b64 32B>","2":"<b64 32B>"}}
//  · Se valida al cargar: cualquier otro formato lanza.
//  · `key_version` registra qué versión cifró cada fila. Al descifrar se usa la
//    versión de la fila; al cifrar se usa la versión actual del llavero.
//  · El authenticated additional data (AAD) es `${tenant_id}|${channel}|${key_version}`,
//    de modo que el ciphertext de un tenant/canal no sirve en otro.
//  · Una falla de descifrado es fail-closed (credenciales nulas) y se registra
//    el error con id de fila, tenant_id, canal y key_version (nunca los valores
//    de las credenciales).

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface AadContext {
  tenantId: string;
  canal: string;
  version: number;
}

export interface CifradoResultado {
  cifrado: string;
  iv: string;
  version: number;
  additionalData: string;
}

export interface Llavero {
  actual: number;
  claves: Map<number, CryptoKey>;
}

interface KeyringSecret {
  current: number;
  keys: Record<string, unknown>;
}

function arrayABase64(bytes: Uint8Array): string {
  let binario = '';
  for (const b of bytes) binario += String.fromCharCode(b);
  return btoa(binario);
}

function base64AAbytes(base64: string): Uint8Array {
  const binario = atob(base64);
  const bytes = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);
  return bytes;
}

/** `valor` decodificado de base64 tiene exactamente 32 bytes. */
export function esClaveRaw32(valor: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(valor)) return false;
  try {
    return atob(valor).length === 32;
  } catch {
    return false;
  }
}

async function importarClave(valorB64: string): Promise<CryptoKey> {
  const bytes = base64AAbytes(valorB64);
  return await crypto.subtle.importKey(
    'raw',
    bytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Carga y valida el llavero de cifrado del entorno.
 *
 * Devuelve `null` cuando `CHANNEL_CREDENTIALS_KEY` no está configurada (modo
 * sin cifrado: solo filas legacy en texto plano si se permiten). Lanza cuando
 * el valor está presente pero no es una clave base64 raw de 32 bytes ni un
 * llavero JSON válido: falla cerrado al arranque, nunca en silencio.
 *
 * El llavero importado se cachea por isolate (clave = secreto crudo) para no
 * volver a importar claves criptográficas en cada fila de `mapChannel`.
 */
export async function cargarLlavero(
  env: { CHANNEL_CREDENTIALS_KEY?: string | undefined }
): Promise<Llavero | null> {
  const raw = env.CHANNEL_CREDENTIALS_KEY;
  if (!raw) return null;

  const cacheado = llaveroCache.get(raw);
  if (cacheado) return cacheado;

  const llavero = await cargarLlaveroSinCache(raw);
  llaveroCache.set(raw, llavero);
  return llavero;
}

/** Cache de llaveros por isolate, indexados por el secreto crudo. */
const llaveroCache = new Map<string, Llavero>();

async function cargarLlaveroSinCache(raw: string): Promise<Llavero> {
  const claves = new Map<number, CryptoKey>();
  let actual = 1;

  let secreto: KeyringSecret | null = null;
  try {
    secreto = JSON.parse(raw);
  } catch {
    secreto = null;
  }

  if (
    secreto &&
    typeof secreto.current === 'number' &&
    Number.isFinite(secreto.current) &&
    secreto.keys &&
    typeof secreto.keys === 'object' &&
    !Array.isArray(secreto.keys)
  ) {
    actual = secreto.current;
    for (const [versionStr, valor] of Object.entries(secreto.keys)) {
        const version = Number(versionStr);
      if (!Number.isFinite(version) || version < 1) continue;
      const valorStr = typeof valor === 'string' ? valor : undefined;
      if (!valorStr || !esClaveRaw32(valorStr)) {
        throw new Error(
          `CHANNEL_CREDENTIALS_KEY: la llave versión ${version} no es una clave base64 cruda de 32 bytes`
        );
      }
      claves.set(version, await importarClave(valorStr));
    }
    if (claves.size === 0) {
      throw new Error('CHANNEL_CREDENTIALS_KEY: el llavero JSON no contiene ninguna llave válida');
    }
  } else {
    if (!esClaveRaw32(raw)) {
      throw new Error(
        'CHANNEL_CREDENTIALS_KEY debe ser una clave base64 cruda de 32 bytes (openssl rand -base64 32) o un llavero JSON {"current":N,"keys":{...}}'
      );
    }
    claves.set(1, await importarClave(raw));
    actual = 1;
  }

  return { actual, claves };
}

/** Versión de clave que usa el cifrado actual del llavero. */
export function versionActual(llavero: Llavero): number {
  return llavero.actual;
}

/** Obtiene la clave criptográfica de una versión concreta (o null si no existe). */
export function obtenerClave(llavero: Llavero, version: number): CryptoKey | null {
  return llavero.claves.get(version) ?? null;
}

export function generarIv(): Uint8Array {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  return iv;
}

/**
 * Cifra un texto plano y devuelve ciphertext, IV, versión y AAD. El AAD
 * (`tenant_id|canal|version`) queda vinculado criptográficamente al ciphertext.
 */
export async function cifrarCredenciales(
  textoPlano: string,
  llavero: Llavero,
  ctx: AadContext
): Promise<CifradoResultado> {
  const clave = llavero.claves.get(ctx.version);
  if (!clave) throw new Error(`No existe la clave de cifrado versión ${ctx.version}`);
  const iv = generarIv();
  const additionalData = `${ctx.tenantId}|${ctx.canal}|${ctx.version}`;
  const cifrado = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(additionalData) },
    clave,
    enc.encode(textoPlano)
  );
  return {
    cifrado: arrayABase64(new Uint8Array(cifrado)),
    iv: arrayABase64(iv),
    version: ctx.version,
    additionalData,
  };
}

/**
 * Descifra credenciales usando la clave de la versión indicada en el contexto.
 * Lanza si el secreto/IV/ciphertext están corruptos, falla el GCM o no existe
 * la clave de esa versión.
 */
export async function descifrarCredenciales(
  cifradoB64: string,
  ivB64: string,
  llavero: Llavero,
  ctx: AadContext
): Promise<string> {
  const clave = llavero.claves.get(ctx.version);
  if (!clave) throw new Error(`No existe la clave de descifrado versión ${ctx.version}`);
  const additionalData = `${ctx.tenantId}|${ctx.canal}|${ctx.version}`;
  const descifrado = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: base64AAbytes(ivB64),
      additionalData: enc.encode(additionalData),
    },
    clave,
    base64AAbytes(cifradoB64) as BufferSource
  );
  return dec.decode(new Uint8Array(descifrado));
}

/** Lee y valida la configuración de cifrado; lanza si la clave es inválida. */
export async function leerConfiguracionCifrado(
  env: { CHANNEL_CREDENTIALS_KEY?: string | undefined }
): Promise<Llavero | null> {
  return cargarLlavero(env);
}
