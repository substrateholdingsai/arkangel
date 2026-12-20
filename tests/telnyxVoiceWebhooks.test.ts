import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { webhooks } from '../src/routes/webhooks';
import {
  cifrarCredenciales,
  cargarLlavero,
} from '../src/lib/credentials';
import type { TenantChannelRow } from '../src/tenancy/repository';
import type { Env } from '../src/types/env';

const CRED_KEY = btoa(String.fromCharCode(...new Uint8Array(32)));

const kvStore = new Map<string, string>();
const kvMock = {
  get: async (key: string): Promise<string | null> => kvStore.get(key) ?? null,
  put: async (_key: string, _value: string): Promise<void> => {},
  delete: async (_key: string): Promise<void> => {},
} as unknown as KVNamespace;

const TENANT_ID = 't_voz';
const CONNECTION_ID = 'conn_voz_123';
const VOZ_API_KEY = 'KEY_VOZ_TENANT';
const VOZ_FROM = '+525511112222';
const VOZ_ASSISTANT_ID = 'asst_voz_1';
const VOZ_ESCALATION = '+525599998888';
const SMS_PROFILE = 'prof_sms_1';
const WHATSAPP_NUMBER = '+525511112222';

const tenantRow: Record<string, unknown> = {
  id: TENANT_ID,
  slug: 'voz',
  nombre: 'Voz Tenant',
  status: 'active',
  config_mode: 'db',
  razon_social: 'Voz Tenant S.A. de C.V.',
  condusef_registro: 'REDECO-VOZ',
  tz: 'America/Mexico_City',
  send_window_start: 8,
  send_window_end: 22,
  max_contacts_per_day: 3,
  rate_limit_rpm: 42,
  dedupe_window_hours: 24,
  legal_monto_tolerancia_cents: 0,
  legal_horario_en_respuestas: 0,
  score_amount_ceiling_cents: 200000,
  agent_mode: 'supervised',
  agent_auto_threshold_cents: 200000,
  dry_run: 0,
  cron_auto_fire: 0,
  is_default: 0,
  allowed_payment_domains: '',
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
};

function envCon(d1: unknown): Env {
  return {
    CHANNEL_CREDENTIALS_KEY: CRED_KEY,
    DB: d1 as unknown as D1Database,
    KV: kvMock,
    TELNYX_API_KEY: 'KEY_DE_PLATAFORMA_NO_USAR',
    TELNYX_FROM_NUMBER: '+15550001111',
    TELNYX_MESSAGING_PROFILE_ID: 'prof_plataforma_no_usar',
  } as unknown as Env;
}

async function cifradaVoice(credenciales: Record<string, unknown>): Promise<TenantChannelRow> {
  const llavero = await cargarLlavero({ CHANNEL_CREDENTIALS_KEY: CRED_KEY });
  if (!llavero) throw new Error('sin llavero');
  const cifrado = await cifrarCredenciales(
    JSON.stringify({ voice: credenciales }),
    llavero,
    { tenantId: TENANT_ID, canal: 'voice', version: 1 } as { tenantId: string; canal: string; version: number }
  );
  return {
    id: `tc_${TENANT_ID}_voice`,
    tenant_id: TENANT_ID,
    channel: 'voice',
    provider_account_id: CONNECTION_ID,
    credentials: null,
    credentials_encrypted: cifrado.cifrado,
    credentials_iv: cifrado.iv,
    key_version: 1,
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
  };
}

async function cifradaCanal(
  canal: 'sms' | 'whatsapp',
  providerAccountId: string,
  credenciales: Record<string, unknown>
): Promise<TenantChannelRow> {
  const llavero = await cargarLlavero({ CHANNEL_CREDENTIALS_KEY: CRED_KEY });
  if (!llavero) throw new Error('sin llavero');
  const cifrado = await cifrarCredenciales(
    JSON.stringify({ [canal]: credenciales }),
    llavero,
    { tenantId: TENANT_ID, canal, version: 1 } as { tenantId: string; canal: string; version: number }
  );
  return {
    id: `tc_${TENANT_ID}_${canal}`,
    tenant_id: TENANT_ID,
    channel: canal,
    provider_account_id: providerAccountId,
    credentials: null,
    credentials_encrypted: cifrado.cifrado,
    credentials_iv: cifrado.iv,
    key_version: 1,
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
  };
}

class FakeD1Webhook {
  constructor(private canales: TenantChannelRow[]) {}

  prepare(sql: string) {
    const limpio = sql.replace(/\s+/g, ' ').trim();
    const responder = (args: unknown[]): unknown[] => {
      // getTenantById: SELECT * FROM tenants WHERE id = ?
      if (limpio.startsWith('SELECT * FROM tenants') && limpio.includes('WHERE id =')) {
        return [tenantRow];
      }
      // getTenantByProviderAccountId: SELECT t.* FROM tenants t JOIN tenant_channels c ...
      if (limpio.includes('FROM tenants t')) {
        const [canal, cuenta] = args as [string, string];
        const fila = this.canales.find(
          (c) => c.channel === canal && c.provider_account_id === cuenta && c.status === 'active'
        );
        const t = fila ? tenantRow : undefined;
        return t ? [t] : [];
      }
      // listTenantChannels / listAllTenantChannels
      if (limpio.includes('FROM tenant_channels')) {
        const [tenantId] = args as [string | undefined];
        if (tenantId === undefined) {
          return this.canales.filter((c) => c.status === 'active');
        }
        return this.canales.filter((c) => c.tenant_id === tenantId && c.status === 'active');
      }
      // contracts (cobre/conekta) - no rows
      if (limpio.includes('FROM contracts')) return [];
      // INSERT / UPDATE (events, messages, comm_envios ...)
      if (limpio.startsWith('INSERT INTO') || limpio.startsWith('UPDATE')) return [];
      return [];
    };
    return {
      all: async () => ({ results: responder([]) }),
      first: async () => responder([])[0] ?? null,
      run: async () => ({ success: true }),
      bind: (...bindArgs: unknown[]) => ({
        all: async () => ({ results: responder(bindArgs) }),
        first: async () => responder(bindArgs)[0] ?? null,
        run: async () => ({ success: true }),
      }),
    };
  }
}

async function keyPair() {
  return (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
}

async function pubKeyB64(kp: CryptoKeyPair) {
  const pub = (await crypto.subtle.exportKey('raw', kp.publicKey)) as ArrayBuffer;
  return btoa(String.fromCharCode(...new Uint8Array(pub)));
}

async function signTelnyx(kp: CryptoKeyPair, timestamp: string, rawBody: string) {
  const data = new TextEncoder().encode(`${timestamp}.${rawBody}`);
  const sig = await crypto.subtle.sign('Ed25519', kp.privateKey, data as BufferSource);
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

function telnyxEnv(canales: TenantChannelRow[]): Env {
  return envCon(new FakeD1Webhook(canales));
}

describe('webhooks: Telnyx voz y SMS por tenant (ruta /telnyx)', () => {
  beforeEach(() => {
    kvStore.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. call.answered outbound resuelto por connection_id: verifica y arranca el asistente con la clave y assistant_id del tenant', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      assistant_id: VOZ_ASSISTANT_ID,
      escalation_number: VOZ_ESCALATION,
      webhook_secret: pk,
    });
    const env = telnyxEnv([voz]);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      data: {
        event_type: 'call.answered',
        payload: {
          call_control_id: 'v3:call_ans_1',
          direction: 'outbound',
          from: { phone_number: VOZ_FROM },
          to: { phone_number: '+525522223333' },
          connection_id: CONNECTION_ID,
          client_state: JSON.stringify({ caseId: 'cas_1' }),
          custom_headers: [
            { name: 'X-Tenant-ID', value: TENANT_ID },
            { name: 'X-Mode', value: 'ai_assistant' },
          ],
        },
      },
    });
    const sig = await signTelnyx(kp, timestamp, rawBody);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ data: {} }),
      json: async () => ({ data: {} }),
    } as unknown as Response);

    const res = await webhooks.request('/telnyx', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawBody,
    }, env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, type: 'voice' });

    const assistantCall = fetchSpy.mock.calls.find((c) =>
      String(c[0]).includes('/actions/ai_assistant_start')
    );
    expect(assistantCall).toBeDefined();
    const init = assistantCall![1] as RequestInit;
    const headers = init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${VOZ_API_KEY}`);
    expect(headers['Authorization']).not.toBe(`Bearer ${(env as unknown as { TELNYX_API_KEY: string }).TELNYX_API_KEY}`);
    const body = JSON.parse(String(init.body));
    expect(body.assistant.id).toBe(VOZ_ASSISTANT_ID);
  });

  it('2. call.human_escalation puentea al escalation_number del tenant, nunca a event.to', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      assistant_id: VOZ_ASSISTANT_ID,
      escalation_number: VOZ_ESCALATION,
      webhook_secret: pk,
    });
    const env = telnyxEnv([voz]);
    const timestamp = String(Math.floor(Date.now() / 1000));
    // Sin `to` en el evento: si se usara event.to se puentearía al deudor.
    const rawBody = JSON.stringify({
      data: {
        event_type: 'call.human_escalation',
        payload: {
          call_control_id: 'v3:call_hum_1',
          connection_id: CONNECTION_ID,
          custom_headers: [{ name: 'X-Tenant-ID', value: TENANT_ID }],
        },
      },
    });
    const sig = await signTelnyx(kp, timestamp, rawBody);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ data: {} }),
      json: async () => ({ data: {} }),
    } as unknown as Response);

    const res = await webhooks.request('/telnyx', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawBody,
    }, env);

    expect(res.status).toBe(200);

    const transferCall = fetchSpy.mock.calls.find((c) =>
      String(c[0]).includes('/actions/transfer')
    );
    expect(transferCall).toBeDefined();
    const init = transferCall![1] as RequestInit;
    const headers = init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${VOZ_API_KEY}`);
    const body = JSON.parse(String(init.body));
    expect(body.to).toBe(VOZ_ESCALATION);
    expect(body.to).not.toBeUndefined();
  });

  it('3. SMS message.finalized (outbound) resuelve por messaging_profile_id', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const sms = await cifradaCanal('sms', SMS_PROFILE, { webhook_secret: pk });
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      webhook_secret: pk,
    });
    const env = telnyxEnv([sms, voz]);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      data: {
        event_type: 'message.finalized',
        payload: {
          id: 'msg_sms_out_1',
          status: 'delivered',
          direction: 'outbound',
          messaging_profile_id: SMS_PROFILE,
          from: { phone_number: '+15550001111' },
          to: [{ phone_number: '+525522223333' }],
        },
      },
    });
    const sig = await signTelnyx(kp, timestamp, rawBody);

    const res = await webhooks.request('/telnyx', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawBody,
    }, env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, type: 'messaging' });
  });

  it('4. SMS message.received (inbound) resuelve por messaging_profile_id', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const sms = await cifradaCanal('sms', SMS_PROFILE, { webhook_secret: pk });
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      webhook_secret: pk,
    });
    const env = telnyxEnv([sms, voz]);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          id: 'msg_sms_in_1',
          direction: 'inbound',
          messaging_profile_id: SMS_PROFILE,
          from: { phone_number: '+525522223333' },
          to: [{ phone_number: '+15550001111' }],
          text: 'Hola, quiero pagar mi deuda.',
        },
      },
    });
    const sig = await signTelnyx(kp, timestamp, rawBody);

    const res = await webhooks.request('/telnyx', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawBody,
    }, env);

    expect(res.status).toBe(200);
  });

  it('5. WhatsApp saliente (Telnyx) resuelve por from, no por to', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const whatsapp = await cifradaCanal('whatsapp', WHATSAPP_NUMBER, { webhook_secret: pk });
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      webhook_secret: pk,
    });
    const env = telnyxEnv([whatsapp, voz]);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      data: {
        event_type: 'message.updated',
        payload: {
          type: 'WHATSAPP',
          id: 'msg_wa_out_1',
          status: 'delivered',
          direction: 'outbound',
          from: { phone_number: WHATSAPP_NUMBER },
          to: [{ phone_number: '+525522223333' }],
        },
      },
    });
    const sig = await signTelnyx(kp, timestamp, rawBody);

    const res = await webhooks.request('/whatsapp', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawBody,
    }, env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  function envConActualizaciones(
    canales: TenantChannelRow[]
  ): { env: Env; updates: string[] } {
    const updates: string[] = [];
    const d1 = {
      prepare: (sql: string) => {
        const s = sql.trim();
        const responder = (args: unknown[]) => {
          if (s.startsWith('SELECT * FROM tenants') && s.includes('WHERE id =')) return [tenantRow];
          if (s.includes('FROM tenants t')) {
            const [canal, cuenta] = args as [string, string];
            const fila = canales.find(
              (c) => c.channel === canal && c.provider_account_id === cuenta && c.status === 'active'
            );
            return fila ? [tenantRow] : [];
          }
          if (s.includes('FROM tenant_channels')) {
            const [tenantId] = args as [string | undefined];
            if (tenantId === undefined) {
              return canales.filter((c) => c.status === 'active');
            }
            return canales.filter((c) => c.tenant_id === tenantId && c.status === 'active');
          }
          return [];
        };
        return {
          all: async () => ({ results: responder([]) }),
          first: async () => responder([])[0] ?? null,
          run: async () => ({ success: true }),
          bind: (...bindArgs: unknown[]) => ({
            all: async () => ({ results: responder(bindArgs) }),
            first: async () => responder(bindArgs)[0] ?? null,
            run: async () => {
              if (s.startsWith('UPDATE cases')) updates.push(String(bindArgs[0]));
              return { success: true };
            },
          }),
        };
      },
    } as unknown as D1Database;
    return { env: envCon(d1), updates };
  }

  async function conversationEnded(
    env: Env,
    kp: CryptoKeyPair,
    pk: string,
    body: { summary?: string; transcript?: string; caseId?: string; callControlId?: string }
  ) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      data: {
        event_type: 'call.conversation.ended',
        payload: {
          call_control_id: body.callControlId ?? 'v3:call_ended_1',
          connection_id: CONNECTION_ID,
          conversation_id: 'conv_ended_1',
          duration_seconds: 120,
          ...(body.summary ? { summary: body.summary } : {}),
          ...(body.transcript ? { transcript: body.transcript } : {}),
          custom_headers: [
            { name: 'X-Tenant-ID', value: TENANT_ID },
            { name: 'X-Case-ID', value: body.caseId ?? 'cas_voz_1' },
          ],
        },
      },
    });
    const sig = await signTelnyx(kp, timestamp, rawBody);
    const res = await webhooks.request('/telnyx', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawBody,
    }, env);
    return res;
  }

  it('6. call.conversation.ended con resumen normal no escala a humano', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      assistant_id: VOZ_ASSISTANT_ID,
      escalation_number: VOZ_ESCALATION,
      webhook_secret: pk,
    });
    const { env, updates } = envConActualizaciones([voz]);
    const res = await conversationEnded(env, kp, pk, {
      summary: 'Se confirmó el saldo y el cliente pagará el viernes.',
    });
    expect(res.status).toBe(200);
    // Resumen sin amenazas: no se pasa a humano (a lo sumo registra una promesa de pago).
    expect(updates.some((u) => u.includes('human'))).toBe(false);
  });

  it('7. call.conversation.ended con resumen de amenaza escala a humano', async () => {
    const kp = await keyPair();
    const pk = await pubKeyB64(kp);
    const voz = await cifradaVoice({
      api_key: VOZ_API_KEY,
      from_number: VOZ_FROM,
      connection_id: CONNECTION_ID,
      assistant_id: VOZ_ASSISTANT_ID,
      escalation_number: VOZ_ESCALATION,
      webhook_secret: pk,
    });
    const { env, updates } = envConActualizaciones([voz]);
    const res = await conversationEnded(env, kp, pk, {
      summary: 'El agente le dijo que embargarían su casa si no paga hoy.',
    });
    expect(res.status).toBe(200);
    expect(updates.length).toBeGreaterThan(0);
  });

  it('8. call.conversation.ended con transcript por rol: solo se evalúa lo del asistente', async () => {
    // El deudor amenaza, el asistente no: no debe escalar.
    {
      const kp = await keyPair();
      const pk = await pubKeyB64(kp);
      const voz = await cifradaVoice({
        api_key: VOZ_API_KEY,
        from_number: VOZ_FROM,
        connection_id: CONNECTION_ID,
        assistant_id: VOZ_ASSISTANT_ID,
        escalation_number: VOZ_ESCALATION,
        webhook_secret: pk,
      });
      const { env, updates } = envConActualizaciones([voz]);
      await conversationEnded(env, kp, pk, {
        transcript: JSON.stringify([
          { role: 'user', text: 'Usted es un ladrón, le voy a demandar y embargar todo.' },
          { role: 'assistant', text: 'Se confirmó el saldo y el cliente pagará el viernes.' },
        ]),
      });
      // Solo se evalúa al asistente: la amenaza del deudor no escala (a lo sumo promesa).
      expect(updates.some((u) => u.includes('human'))).toBe(false);
    }

    // El asistente amenaza: sí escala aunque el deudor sea educado.
    {
      const kp = await keyPair();
      const pk = await pubKeyB64(kp);
      const voz = await cifradaVoice({
        api_key: VOZ_API_KEY,
        from_number: VOZ_FROM,
        connection_id: CONNECTION_ID,
        assistant_id: VOZ_ASSISTANT_ID,
        escalation_number: VOZ_ESCALATION,
        webhook_secret: pk,
      });
      const { env, updates } = envConActualizaciones([voz]);
      await conversationEnded(env, kp, pk, {
        transcript: JSON.stringify([
          { role: 'user', text: 'Hola, buenos días.' },
          { role: 'assistant', text: 'Vamos a embargar su casa si no paga hoy.' },
        ]),
      });
      expect(updates.length).toBeGreaterThan(0);
    }
  });
});
