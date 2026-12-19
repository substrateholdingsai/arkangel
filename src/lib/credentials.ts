// Cifrado de credenciales de canal en reposo (AES-GCM vía WebCrypto).
//
// La clave maestra deriva del secreto del Worker `CHANNEL_CREDENTIALS_KEY`
// (SHA-256 del secreto -> clave de 256 bits para AES-GCM, de modo que cualquier
// longitud de secreto es válida). `key_version` registra la versión de la clave
// usada para cifrar cada fila y permite rotación: al rotar el secreto se
// incrementa la versión y las filas viejas siguen descifrando con el secreto
// histórico hasta que el backfill de re-cifrado las toca.
//
// El ciphertext de WebCrypto ya trae appended el tag de autenticación GCM.

const CREDENTIALS_KEY_VERSION = 1;
const enc = new TextEncoder();
const dec = new TextDecoder();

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

async function claveMaestra(secreto: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest('SHA-256', enc.encode(secreto));
  return await crypto.subtle.importKey(
    'raw',
    material,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

export function generarIv(): Uint8Array {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  return iv;
}

/** Versión de clave que usa el cifrado actual. */
export function keyVersion(): number {
  return CREDENTIALS_KEY_VERSION;
}

/**
 * Cifra un texto plano (credenciales serializadas en JSON) y devuelve el
 * ciphertext, el IV y la versión de clave, todo en base64, listo para guardar.
 */
export async function cifrarCredenciales(
  textoPlano: string,
  secreto: string
): Promise<{ cifrado: string; iv: string; version: number }> {
  const key = await claveMaestra(secreto);
  const iv = generarIv();
  const cifrado = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(textoPlano));
  return {
    cifrado: arrayABase64(new Uint8Array(cifrado)),
    iv: arrayABase64(iv),
    version: CREDENTIALS_KEY_VERSION,
  };
}

/**
 * Descifra credenciales almacenadas. Lanza si el secreto es erróneo, el IV o
 * el ciphertext están corruptos, o falla la autenticación GCM.
 */
export async function descifrarCredenciales(
  cifradoB64: string,
  ivB64: string,
  secreto: string
): Promise<string> {
  const key = await claveMaestra(secreto);
  const descifrado = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64AAbytes(ivB64) },
    key,
    base64AAbytes(cifradoB64) as BufferSource
  );
  return dec.decode(new Uint8Array(descifrado));
}

/** Lee el secreto de cifrado del entorno; lanza si no está configurado. */
export function leerSecretoCredenciales(
  env: { CHANNEL_CREDENTIALS_KEY?: string | undefined }
): string {
  const secreto = env.CHANNEL_CREDENTIALS_KEY;
  if (!secreto) throw new Error('CHANNEL_CREDENTIALS_KEY no configurada en el entorno del Worker');
  return secreto;
}
