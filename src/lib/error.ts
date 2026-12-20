/**
 * Formato de error común de Arkangel.
 *
 * Todas las respuestas de error del Worker usan este contrato:
 *   { error: { code, message, regla? } }
 *
 * `code` es un identificador estable (por regla de negocio o HTTP) que el
 * cliente puede comparar sin depender del texto del mensaje. `regla` solo va
 * cuando el bloqueo viene del motor legal (422 `legal_blocked` con la regla).
 */

export interface ErrorBody {
  error: {
    code: string | number;
    message: string;
    regla?: string;
  };
}

export function errorJson(
  code: string | number,
  message: string,
  status: number,
  opts?: { regla?: string; headers?: Record<string, string> }
): Response {
  const body: ErrorBody = { error: { code, message } };
  if (opts?.regla) body.error.regla = opts.regla;
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(opts?.headers ?? {}) },
  });
}

/** 401 sin credencial de sesión válida (JSON-RPC -32001 para A2A/MCP). */
export function errorUnauthorized(message = 'credencial_requerida', code: string | number = -32001): Response {
  return errorJson(code, message, 401);
}

/** 403 sin alcance sobre el recurso. */
export function errorForbidden(message = 'alcance_insuficiente'): Response {
  return errorJson('forbidden', message, 403);
}

/** 404 sin exponer si existe el recurso. */
export function errorNotFound(message = 'no_encontrado'): Response {
  return errorJson('not_found', message, 404);
}

/** 422 bloqueo del motor legal: no se envía nada. */
export function errorLegalBlocked(regla: string, message = 'bloqueado_por_el_motor_legal'): Response {
  return errorJson('legal_blocked', message, 422, { regla });
}
