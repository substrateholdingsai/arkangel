// Normalización de teléfonos orchestration (MX por defecto).

import type { Env } from '../types/env';

export function digitsOnly(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\D/g, '');
}

/**
 * Números obviamente ficticios (datos de demostración):
 *   · seis o más ceros seguidos,
 *   · los diez dígitos nacionales todos iguales,
 *   · línea nacional que empieza con 0000.
 *
 * Dentro de sandbox se aceptan; fuera de sandbox el normalizador los rechaza
 * (devuelve null) para que ningún dato de demo salga por un canal real.
 */
export function esNumeroDeDemo(digits: string): boolean {
  if (/0{6,}/.test(digits)) return true;
  const nacional = digits.length > 10 ? digits.slice(-10) : digits;
  return /^0{4}/.test(nacional) || /^(.)\1{9}$/.test(nacional);
}

/**
 * Normaliza a E.164. Reglas:
 *  - 10 dígitos  -> +52 (MX por defecto)
 *  - 52 + 1 + 10 -> +52 (quita el "1" de móvil de larga distancia)
 *  - 11 dígitos empezando con 1 -> +52
 *  - ya en E.164 (+52...) -> se respeta
 *
 * Cuando se pasa `env` y el número es de demostración, fuera de sandbox se
 * rechaza (null); en sandbox se devuelve normalizado.
 */
export function normalizePhone(
  raw: string | null | undefined,
  opts?: { env?: Env }
): string | null {
  if (!raw) return null;

  let digits = digitsOnly(raw);
  if (!digits) return null;

  // Quita prefijos de salida internacional heredados.
  if (digits.startsWith('00')) digits = digits.slice(2);

  if (digits.startsWith('521') && digits.length === 13) {
    digits = `52${digits.slice(3)}`;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    digits = `52${digits.slice(1)}`;
  } else if (digits.length === 10) {
    digits = `52${digits}`;
  } else if (digits.length === 11 && digits.startsWith('52')) {
    // 52 + 10 dígitos, ya bien.
  } else if (digits.length > 12 && digits.startsWith('52')) {
    digits = `52${digits.slice(2)}`;
  }

  if (digits.length < 10) return null;
  const resultado = `+${digits}`;

  if (esNumeroDeDemo(digits)) {
    if (opts?.env?.ENVIRONMENT === 'sandbox') return resultado;
    return null;
  }
  return resultado;
}

export function maskPhone(raw: string | null | undefined): string {
  const digits = digitsOnly(raw);
  if (digits.length < 4) return '••••';
  return `••• ••• ${digits.slice(-4)}`;
}
