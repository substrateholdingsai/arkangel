/**
 * Lista única de routers que monta el Worker (src/index.ts), en orden.
 *
 * src/index.ts monta exactamente esta lista; el test "OpenAPI cobertura"
 * (tests/order4.test.ts) la recorre para comprobar que cada ruta registrada
 * está documentada en src/routes/openapi.ts o excluida explícitamente.
 */

import type { Hono } from 'hono';
import { a2a } from './a2a';
import { agent } from './agent';
import { api } from './api';
import { apiKeys } from './apiKeys';
import { autenticacion } from './autenticacion';
import { comunicacion } from './comunicacion';
import { contabilidad } from './contabilidad';
import { health } from './health';
import { hermes } from './hermes';
import { ingest } from './ingest';
import { mcp } from './mcp';
import { nom151 } from './nom151';
import { oauth } from './oauth';
import { openapi } from './openapi';
import { portal } from './portal';
import { publico } from './publico';
import { spike } from './spike';
import { webhooks } from './webhooks';
import { webhooksOut } from './webhooksOut';

export interface Montaje {
  prefijo: string;
  // Los routers tienen tipos de Variables distintos; para montar basta Hono.
  router: Hono<any, any, any>;
}

export const MONTAJES: readonly Montaje[] = [
  { prefijo: '/api/auth', router: autenticacion },
  { prefijo: '/api/v1', router: health },
  { prefijo: '/api/v1', router: ingest },
  { prefijo: '/api/v1', router: api },
  { prefijo: '/api/v1', router: agent },
  { prefijo: '/api/v1', router: contabilidad },
  { prefijo: '/api/v1/a2a', router: a2a },
  { prefijo: '/api/v1/keys', router: apiKeys },
  { prefijo: '/api/v1/portal', router: portal },
  { prefijo: '/api/v1/nom151', router: nom151 },
  { prefijo: '/api/v1/hermes', router: hermes },
  { prefijo: '/api/v1', router: comunicacion },
  { prefijo: '/api/v1/mcp', router: mcp },
  { prefijo: '/webhooks', router: webhooks },
  { prefijo: '/api/v1/webhooks/endpoints', router: webhooksOut },
  { prefijo: '/', router: oauth },
  { prefijo: '/', router: openapi },
  { prefijo: '/', router: publico },
  // Spike de voz (EXPERIMENTAL): sus rutas responden 404 mientras
  // SPIKE_VOZ_ENABLED no sea 'true' (ver src/routes/spike.ts).
  { prefijo: '/spike', router: spike },
];
