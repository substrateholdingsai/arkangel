/**
 * Rutas públicas de documentación: llms.txt y avisos legales.
 *
 * Viven en un router propio (y no sueltas en src/index.ts) para que la lista
 * de montajes de src/routes/montajes.ts cubra todas las rutas del Worker y el
 * test de cobertura del OpenAPI pueda recorrerlas.
 */

import { Hono } from 'hono';
import type { Env } from '../types/env';

export const publico = new Hono<{ Bindings: Env }>();

publico.get('/llms.txt', (c) =>
  c.text(
    `# Arkangel Cobranza — documentación para máquinas

OpenAPI: {APP_URL}/api/v1/openapi.json
MCP de operador (Streamable HTTP): {APP_URL}/api/v1/mcp
OAuth 2.1 (servidor de autorización): {APP_URL}/.well-known/oauth-authorization-server
Recurso protegido (MCP Authorization): {APP_URL}/.well-known/oauth-protected-resource/api/v1/mcp

Sistema de falla cerrada: sin credencial válida, 401. Sin datos legales del tenant, no se envía nada.
`.replace(/\{APP_URL\}/g, c.env.APP_URL ?? 'https://arkangel.arksystems.site'),
    200,
    { 'content-type': 'text/plain; charset=utf-8' }
  )
);

// Aviso de Privacidad, Términos y Seguridad: texto desde archivos del repo.
// Si el archivo no existe, la ruta muestra "En preparación".
const AVISOS: Record<string, string> = {
  '/privacidad': '/privacidad.txt',
  '/terminos': '/terminos.txt',
  '/seguridad': '/seguridad.txt',
};
for (const [ruta, asset] of Object.entries(AVISOS)) {
  publico.get(ruta, async (c) => {
    const url = new URL(asset, c.req.url);
    const res = await c.env.ASSETS.fetch(url);
    if (res.status === 404) {
      return c.text('En preparación', 200, { 'content-type': 'text/plain; charset=utf-8' });
    }
    return res;
  });
}
