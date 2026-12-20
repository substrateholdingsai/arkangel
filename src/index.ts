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
import { api } from './routes/api';
import { agent } from './routes/agent';
import { apiKeys } from './routes/apiKeys';
import { autenticacion } from './routes/autenticacion';
import { contabilidad } from './routes/contabilidad';
import { health } from './routes/health';
import { ingest } from './routes/ingest';
import { webhooks } from './routes/webhooks';
import { webhooksOut } from './routes/webhooksOut';
import { openapi } from './routes/openapi';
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
import { spike } from './routes/spike';
import { a2a } from './routes/a2a';
import { mcp } from './routes/mcp';
import { oauth } from './routes/oauth';
import { portal } from './routes/portal';
import { nom151 } from './routes/nom151';
import { hermes } from './routes/hermes';
import { comunicacion } from './routes/comunicacion';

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

app.route('/api/auth', autenticacion);
app.route('/api/v1', health);
app.route('/api/v1', ingest);
app.route('/api/v1', api);
app.route('/api/v1', agent);
app.route('/api/v1', contabilidad);
app.route('/api/v1/a2a', a2a);
app.route('/api/v1/keys', apiKeys);
app.route('/api/v1/portal', portal);
app.route('/api/v1/nom151', nom151);
app.route('/api/v1/hermes', hermes);
app.route('/api/v1', comunicacion);
app.route('/api/v1/mcp', mcp);
app.route('/webhooks', webhooks);
app.route('/api/v1/webhooks/endpoints', webhooksOut);
app.route('/', oauth);
app.use('/api/v1/openapi.json', openapi as any);
app.get('/llms.txt', (c) =>
  c.text(
    `# Arkangel Cobranza — documentación para máquinas

OpenAPI: {APP_URL}/api/v1/openapi.json
MCP de operador (Streamable HTTP, solo lectura): {APP_URL}/api/v1/mcp
OAuth 2.1 (servidor de autorización): {APP_URL}/.well-known/oauth-authorization-server
Recurso protegido (MCP Authorization): {APP_URL}/.well-known/oauth-protected-resource/metadata

Sistema de falla cerrada: sin credencial válida, 401. Sin datos legales del tenant, no se envía nada.
`
    .replace(/\{APP_URL\}/g, c.env.APP_URL ?? 'https://arkangel.arksystems.site'),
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
  app.get(ruta, async (c) => {
    const url = new URL(asset, c.req.url);
    const res = await c.env.ASSETS.fetch(url);
    if (res.status === 404) {
      return c.text('En preparación', 200, { 'content-type': 'text/plain; charset=utf-8' });
    }
    return res;
  });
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

// Spike de voz (EXPERIMENTAL). Las rutas responden 404 mientras
// SPIKE_VOZ_ENABLED no sea 'true' (ver src/routes/spike.ts).
app.route('/spike', spike);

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
