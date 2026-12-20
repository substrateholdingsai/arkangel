import { Hono } from 'hono';
import {
  logger,
  traceMiddleware,
  getTraceContext,
  generateTraceId,
  generateSpanId,
} from './lib/logger';
import { authenticateRequest, type AuthVars } from './auth/middleware';
import type { CobranzaQueueMessage, ContabilidadRetryMessage, Env } from './types/env';
import { MONTAJES } from './routes/montajes';
import { logEventForTenant } from './services/eventos';
import { consumeBatch } from './orquestacion/consumidor';
import { handleScheduled } from './cron/manana';
import { handleContabilidadDaily } from './cron/contabilidadDaily';
import { CallLockDO } from './durable/call-lock';
import { RateLimiterDO } from './durable/rate-limiter';
import { CallSessionDO } from './durable/call-session';
import { HermesSandboxDO } from './durable/hermes-sandbox';
import { FrequencyCapDO } from './durable/frequency-cap';
import { CampaignRunnerDO } from './durable/campaign-runner';
import { TrunkGovernorDO } from './durable/trunk-governor';

export {
  CallLockDO,
  RateLimiterDO,
  CallSessionDO,
  HermesSandboxDO,
  FrequencyCapDO,
  CampaignRunnerDO,
  TrunkGovernorDO,
};

const app = new Hono<{ Bindings: Env; Variables: AuthVars }>();

function originPermitido(origin: string, appUrl: string | undefined): string | null {
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return null;
  }
  const permitidos = new Set<string>();
  if (appUrl) {
    try {
      permitidos.add(new URL(appUrl).origin);
    } catch {
      /* ignore */
    }
  }
  // Desarrollo local
  permitidos.add('http://localhost:5173');
  permitidos.add('http://127.0.0.1:5173');
  permitidos.add('http://localhost:8788');
  permitidos.add('http://127.0.0.1:8788');
  if (permitidos.has(originUrl.origin)) return originUrl.origin;
  // Subdominios de arksystems.site
  if (originUrl.hostname === 'arksystems.site' || originUrl.hostname.endsWith('.arksystems.site')) {
    return originUrl.origin;
  }
  return null;
}

// Trace middleware - adds trace context to all requests
app.use('*', traceMiddleware());

app.use('/api/*', async (c, next) => {
  await next();
  const origin = c.req.header('origin');
  const allowedOrigin = origin ? originPermitido(origin, c.env.APP_URL) : null;
   if (allowedOrigin) {
    c.header('Access-Control-Allow-Origin', allowedOrigin);
    c.header('Access-Control-Allow-Credentials', 'true');
  }
  if (allowedOrigin) {
    c.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-admin-token, x-intake-token, x-grok-bot-token, x-tenant-id, x-tenant-slug'
    );
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  }
  if (c.req.method === 'OPTIONS') {
    return allowedOrigin ? c.body(null, 204) : c.json({ error: 'origin_not_allowed' }, 403);
  }
  return undefined;
});

// Identidad nativa: resuelve la cookie `ark_session` una sola vez por
// petición y la deja en el contexto. No bloquea: las rutas de máquina
// (ingesta, agente) se autentican con token, no con sesión.
app.use('/api/v1/*', authenticateRequest);

// Auditoría de uso de llaves de API por tenant: cada petición autenticada
// con una llave queda registrada (llave, ruta, resultado).
app.use('/api/v1/*', async (c, next) => {
  await next();
  const principal = c.get('principal');
  if (principal?.kind === 'apikey' && principal.tenantId) {
    try {
      await logEventForTenant(c.env, principal.tenantId, 'api_key.use', {
        payload: {
          keyId: principal.actorId,
          path: c.req.path,
          method: c.req.method,
          resultado: c.res.status < 400 ? 'ok' : 'error',
        },
      });
    } catch {
      // La auditoría no puede tumbar la petición.
    }
  }
});

// Todos los routers del Worker, en orden (src/routes/montajes.ts). El test de
// cobertura del OpenAPI recorre esta misma lista.
for (const { prefijo, router } of MONTAJES) {
  app.route(prefijo, router);
}

// Cualquier ruta bajo /api/, /webhooks/ o /.well-known/ que no coincida con
// un endpoint registrado devuelve 404 JSON: nunca el HTML de la SPA.
app.all('/api/*', (c) =>
  c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
);
app.all('/webhooks/*', (c) =>
  c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
);
app.all('/.well-known/*', (c) =>
  c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
);

app.notFound((c) =>
  c.json({ error: { code: 'not_found', message: 'endpoint_no_existente' } }, 404)
);

/** SPA: sirve el dashboard compilado y cae a index.html en rutas de cliente. */
app.all('*', async (c) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return c.json({ error: 'method_not_allowed' }, 405);
  }

  const url = new URL(c.req.url);
  const assetUrl = new URL(url.pathname === '/' ? '/index.html' : url.pathname, url.origin);

  let response = await c.env.ASSETS.fetch(new Request(assetUrl, { method: 'GET' }));

  if (response.status === 404) {
    response = await c.env.ASSETS.fetch(
      new Request(new URL('/index.html', url.origin), { method: 'GET' })
    );
  }

  return response;
});

app.onError((error, c) => {
  const traceCtx = getTraceContext(c);
  logger.error('Error no controlado', {
    path: c.req.path,
    error: error instanceof Error ? error.message : String(error),
    traceId: traceCtx.traceId,
    spanId: traceCtx.spanId,
  });
  return c.json({ error: 'internal_error' }, 500);
});

export default {
  fetch: app.fetch,
  queue: async (batch: MessageBatch<unknown>, env: Env) => {
    // Extract trace context from first message or generate new
    const firstMsg = batch.messages[0]?.body as
      CobranzaQueueMessage | ContabilidadRetryMessage | undefined;
    const traceId = firstMsg?.traceId ?? generateTraceId();
    const spanId = generateSpanId();
    const traceCtx = { traceId, spanId, sampled: true };

    logger.info('Queue batch received', {
      traceId,
      spanId,
      batchSize: batch.messages.length,
    });

    await consumeBatch(
      batch as MessageBatch<CobranzaQueueMessage | ContabilidadRetryMessage>,
      env,
      traceCtx
    );
  },
  scheduled: async (controller: ScheduledController, env: Env) => {
    const traceId = generateTraceId();
    const spanId = generateSpanId();
    const traceCtx = { traceId, spanId, sampled: true };

    logger.info('Scheduled trigger', {
      traceId,
      spanId,
      scheduledTime: controller.scheduledTime,
      cron: controller.cron,
    });

    const scheduledTime = new Date(controller.scheduledTime);
    if (scheduledTime.getUTCHours() === 5 && scheduledTime.getUTCMinutes() === 59) {
      await handleContabilidadDaily(env, undefined, traceCtx);
      return;
    }
    await handleScheduled(env, scheduledTime, traceCtx);
  },
} satisfies ExportedHandler<Env>;
