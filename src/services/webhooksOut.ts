/**
 * Webhooks salientes por tenant (Orden 4, Parte E).
 *
 * Endpoints HTTPS propios del tenant con eventos, secreto cifrado (AES-GCM como
 * las credenciales de canal) y entrega firmada HMAC-SHA256 sobre
 * `${timestamp}.${cuerpo}` con cabecera `Arkangel-Signature: t=...,v1=...`,
 * tolerancia de 5 min, reintentos con backoff y registro de entregas.
 */

import { timingSafeEqual } from '../lib/crypto';
import { newId, nowIso } from './db';
import { cargarLlavero, cifrarCredenciales, descifrarCredenciales } from '../lib/credentials';
import { esSandbox } from '../lib/env';
import { logger } from '../lib/logger';
import { fetchJson } from '../lib/http';
import type { Env } from '../types/env';

const EVENTOS_VALIDOS = [
  'case.status_changed',
  'payment.reported',
  'payment.reconciled',
  'legal.blocked',
  'approval.required',
] as const;

export function esEventoValido(evento: string): evento is (typeof EVENTOS_VALIDOS)[number] {
  return EVENTOS_VALIDOS.includes(evento as any);
}

export interface WebhookEndpointRow {
  id: string;
  tenant_id: string;
  url: string;
  /** JSON almacenado en DB (texto); se parsea al listar/obtener. */
  eventos: string;
  activo: number;
  created_at: string;
  updated_at: string;
  /** Solo se rellena al crear; nunca se devuelve tras la creación. */
  secreto?: string;
}

/** Firma HMAC-SHA256 sobre "timestamp.cuerpo". */
export async function firmarWebhook(secreto: string, cuerpo: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const contenido = `${timestamp}.${cuerpo}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secreto),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(contenido));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestamp},v1=${hex}`;
}

/** Verifica una firma entrante HMAC-SHA256 (tolerancia 5 minutos). */
export async function verificarFirmaWebhook(
  secreto: string,
  cuerpo: string,
  firma: string | null | undefined
): Promise<boolean> {
  if (!firma) return false;
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(firma.trim());
  if (!m) return false;
  const ts = Number.parseInt(m[1] ?? '', 10);
  const ahora = Math.floor(Date.now() / 1000);
  if (Math.abs(ahora - ts) > 5 * 60) return false;
  const contenido = `${ts}.${cuerpo}`;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secreto),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(contenido));
  const esperado = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return timingSafeEqual(esperado, m[2] ?? '');
}

async function llavero(env: Env) {
  return cargarLlavero(env);
}

export async function listarEndpoints(env: Env, tenantId: string): Promise<WebhookEndpointRow[]> {
  const result = await env.DB.prepare(
    `SELECT id, tenant_id, url, eventos, activo, created_at, updated_at
     FROM webhook_endpoints WHERE tenant_id = ? ORDER BY created_at DESC`
  )
    .bind(tenantId)
    .all<WebhookEndpointRow>();
  return (result.results ?? []).map((row) => ({
    ...row,
    eventos: JSON.parse(row.eventos ?? '[]') as string[],
  })) as unknown as WebhookEndpointRow[];
}

export async function obtenerEndpoint(
  env: Env,
  id: string,
  tenantId: string
): Promise<{ row: WebhookEndpointRow; secretoPlano: string } | null> {
  const row = await env.DB.prepare(
    `SELECT id, tenant_id, url, eventos, secreto_encrypted, secreto_iv, key_version, activo
     FROM webhook_endpoints WHERE id = ? AND tenant_id = ? LIMIT 1`
  )
    .bind(id, tenantId)
    .first<any>();
  if (!row || !row.activo) return null;

  const llav = await llavero(env);
  if (!llav) return null;
  const secreto = await descifrarCredenciales(
    row.secreto_encrypted,
    row.secreto_iv,
    llav,
    { tenantId, canal: 'webhook', version: row.key_version ?? 1 }
  );

  return {
    row: {
      id: row.id,
      tenant_id: row.tenant_id,
      url: row.url,
      eventos: JSON.parse(row.eventos ?? '[]') as string[],
      activo: row.activo,
      created_at: row.created_at,
      updated_at: row.updated_at,
    } as unknown as WebhookEndpointRow,
    secretoPlano: secreto,
  };
}

export async function crearEndpoint(
  env: Env,
  input: {
    tenantId: string;
    url: string;
    eventos: string[];
    secreto: string;
    creadoPor: string;
  }
): Promise<WebhookEndpointRow & { secreto: string }> {
  if (!/^https:\/\//.test(input.url)) {
    throw new Error('url_invalida: solo se aceptan URLs https://');
  }
  const invalidos = input.eventos.filter((e) => !esEventoValido(e));
  if (invalidos.length > 0) {
    throw new Error(`eventos_invalidos: ${invalidos.join(', ')}`);
  }

  const llav = await llavero(env);
  if (!llav) throw new Error('cifrado_no_disponible: configura CHANNEL_CREDENTIALS_KEY');
  const { cifrado, iv, version } = await cifrarCredenciales(input.secreto, llav, {
    tenantId: input.tenantId,
    canal: 'webhook',
    version: 1,
  });

  const id = newId('wh');
  const createdAt = nowIso();
  await env.DB.prepare(
    `INSERT INTO webhook_endpoints (id, tenant_id, url, eventos, secreto_encrypted, secreto_iv, key_version, activo, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  )
    .bind(
      id, input.tenantId, input.url, JSON.stringify(input.eventos), cifrado, iv, version,
      createdAt, createdAt
    )
    .run();

  return {
    id,
    tenant_id: input.tenantId,
    url: input.url,
    eventos: input.eventos as unknown as string,
    activo: 1,
    created_at: createdAt,
    updated_at: createdAt,
    secreto: input.secreto,
  } as WebhookEndpointRow & { secreto: string };
}

export async function desactivarEndpoint(
  env: Env,
  id: string,
  tenantId: string
): Promise<boolean> {
  const now = nowIso();
  const result = await env.DB.prepare(
    `UPDATE webhook_endpoints SET activo = 0, updated_at = ? WHERE id = ? AND tenant_id = ?`
  )
    .bind(now, id, tenantId)
    .run();
  return Boolean(result.success && (result.meta?.changes ?? 0) > 0);
}

/** Entrega un evento a todos los endpoints activos del tenant que lo escuchen. */
export async function dispararEvento(
  env: Env,
  tenantId: string,
  evento: string,
  payload: unknown
): Promise<{ entregas: number; fallidas: number }> {
  const endpoints = await listarEndpoints(env, tenantId);
  const cuerpo = JSON.stringify(payload);
  let entregas = 0;
  let fallidas = 0;

  for (const ep of endpoints) {
    if (!ep.eventos.includes(evento)) continue;

    let secreto: string | null = null;
    try {
      const resuelto = await obtenerEndpoint(env, ep.id, tenantId);
      secreto = resuelto?.secretoPlano ?? null;
    } catch {
      secreto = null;
    }
    if (!secreto) {
      fallidas++;
      continue;
    }

    const firma = await firmarWebhook(secreto, cuerpo);
    const entregado = await entregarConReintentos(env, ep.url, cuerpo, firma);
    await registrarDelivery(env, ep.id, evento, cuerpo, entregado.status, 1, entregado.ok ? new Date().toISOString() : null, entregado.error);
    if (entregado.ok) entregas++;
    else fallidas++;
  }
  return { entregas, fallidas };
}

interface Intento {
  status: number | null;
  ok: boolean;
  error?: string;
}

async function entregarConReintentos(
  env: Env,
  url: string,
  cuerpo: string,
  firma: string,
  maxIntentos = 3
): Promise<Intento> {
  const delaysMs = [0, 5000, 30000];
  let ultimo: Intento = { status: null, ok: false, error: 'sin_intentos' };

  for (let i = 0; i < maxIntentos; i++) {
    if (i > 0) {
      await new Promise((r) => setTimeout(r, delaysMs[i] ?? delaysMs[delaysMs.length - 1]));
    }

    if (esSandbox(env)) {
      ultimo = { status: 200, ok: true };
      logger.info('SANDBOX: webhook sin red', { url });
      break;
    }

    try {
      const resp = await fetchJson<{ ok?: boolean }>(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Arkangel-Signature': firma,
          'Idempotency-Key': `wh|${await sha256Hex(cuerpo)}`,
        },
        body: cuerpo,
        retries: 0,
      });
      ultimo = { status: resp.ok ? 200 : resp.status ?? 0, ok: resp.ok };
      if (resp.ok) break;
      ultimo.error = `HTTP ${resp.status}`;
    } catch (error: unknown) {
      ultimo = { status: null, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return ultimo;
}

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function registrarDelivery(
  env: Env,
  endpointId: string,
  evento: string,
  cuerpo: string,
  status: number | null,
  intento: number,
  entregadoAt: string | null,
  error?: string
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (id, endpoint_id, evento, payload_hash, status_code, intento, entregado_at, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        newId('wd'), endpointId, evento, await sha256Hex(cuerpo),
        status ?? null, intento, entregadoAt, error ?? null, nowIso()
      )
      .run();
  } catch {
    // El registro de entrega no puede tumbar la entrega.
  }
}
