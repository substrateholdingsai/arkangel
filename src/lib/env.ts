/**
 * Detección de entorno de sandbox.
 *
 * `ENVIRONMENT=sandbox` es un entorno sintético sin deudores reales: los
 * adaptadores de canal nunca hacen red, pase lo que pase (no solo cuando el
 * tenant pida dry_run).
 */

export function esSandbox(env: { ENVIRONMENT?: string }): boolean {
  return env.ENVIRONMENT === 'sandbox';
}

export function esProduccion(env: { ENVIRONMENT?: string }): boolean {
  return env.ENVIRONMENT === 'production';
}
