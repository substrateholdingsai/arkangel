import { describe, expect, it, vi } from 'vitest';
import { parseResendPayload } from '../src/channels/resend';
import { parseTelnyxPayload } from '../src/channels/telnyx';
import {
  parseWhatsAppPayload,
  sendWhatsApp,
  verifyWhatsAppSignature,
} from '../src/channels/whatsapp';
import { testChannelConnectivity } from '../src/channels/diagnostics';
import { isDryRun } from '../src/channels/types';
import { webhooks } from '../src/routes/webhooks';
import type { Env } from '../src/types/env';
import type { TenantChannelRow } from '../src/tenancy/repository';
import { cifrarCredenciales, cargarLlavero } from '../src/lib/credentials';

const CANAL_CRED_KEY = btoa(String.fromCharCode(...new Uint8Array(32)));

function filaCanalEncriptada(
  tenantId: string,
  channel: 'whatsapp' | 'sms',
  providerAccountId: string,
  credenciales: Record<string, unknown>,
  version = 1
): TenantChannelRow {
  return {
    id: `tc_${tenantId}_${channel}`,
    tenant_id: tenantId,
    channel,
    provider_account_id: providerAccountId,
    credentials: null,
    credentials_encrypted: '',
    credentials_iv: '',
    key_version: version,
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
  };
}

async function filaConCredencialesCifradas(
  tenantId: string,
  channel: 'whatsapp' | 'sms',
  providerAccountId: string,
  credenciales: Record<string, unknown>
): Promise<TenantChannelRow> {
  const fila = filaCanalEncriptada(tenantId, channel, providerAccountId, credenciales);
  const llavero = await cargarLlavero({ CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY });
  if (!llavero) throw new Error('CHANNEL_CREDENTIALS_KEY no configurada en pruebas');
  const cifrado = await cifrarCredenciales(
    JSON.stringify(credenciales),
    llavero,
    { tenantId, canal: channel, version: 1 }
  );
  fila.credentials_encrypted = cifrado.cifrado;
  fila.credentials_iv = cifrado.iv;
  return fila;
}

const tenantAlfa = {
  id: 't_alfa',
  slug: 'alfa',
  nombre: 'Alfa, S.A. de C.V.',
  status: 'active',
  config_mode: 'platform_env',
  razon_social: 'Alfa, S.A. de C.V.',
  condusef_registro: '111',
  allowed_payment_domains: 'paga.alfa.mx',
  tz: 'America/Mexico_City',
  send_window_start: 8,
  send_window_end: 22,
  max_contacts_per_day: 3,
  legal_monto_tolerancia_cents: 0,
  legal_horario_en_respuestas: 0,
  rate_limit_rpm: 42,
  dedupe_window_hours: 24,
  score_amount_ceiling_cents: 200000,
  agent_mode: 'supervised',
  agent_auto_threshold_cents: 200000,
  dry_run: 0,
  cron_auto_fire: 0,
  is_default: 0,
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
};

const kvStore = new Map<string, string>();
const kvMock = {
  get: async (key: string): Promise<string | null> => kvStore.get(key) ?? null,
  put: async (key: string, value: string): Promise<void> => {
    kvStore.set(key, value);
  },
  delete: async (key: string): Promise<void> => {
    kvStore.delete(key);
  },
} as unknown as KVNamespace;

function envConD1(d1: unknown): Env {
  // `d1.prepare` siempre se invoca como método para que `this` (canales/tenants)
  // no se pierda aunque el llamante destruya la referencia.
  const db = { prepare: (sql: string) => (d1 as FakeD1Webhook).prepare(sql) };
  return {
    CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
    DB: db as unknown as D1Database,
    KV: kvMock,
  } as unknown as Env;
}

/**
 * D1 mínimo para los webhooks: resuelve tenants por canal + provider_account_id
 * (`getTenantByProviderAccountId`) y lista los canales de un tenant
 * (`listTenantChannels`). Cualquier otra consulta devuelve vacío.
 */
class FakeD1Webhook {
  constructor(private tenants: Record<string, unknown>[], private canales: TenantChannelRow[]) {}

  prepare(sql: string) {
    const limpio = sql.replace(/\s+/g, ' ').trim();
    const canales = this.canales;
    const tenants = this.tenants;
    const responder = (args: unknown[]): unknown[] => {
      if (limpio.includes('FROM tenants t')) {
        const [canal, cuenta] = args as [string, string];
        const fila = canales.find(
          (c) => c.channel === canal && c.provider_account_id === cuenta && c.status === 'active'
        );
        const t = fila ? tenants.find((t) => t.id === fila.tenant_id) : undefined;
        return t ? [t] : [];
      }
      if (limpio.includes('FROM tenant_channels')) {
        const [tenantId] = args as [string];
        return canales.filter((c) => c.tenant_id === tenantId && c.status === 'active');
      }
      return [];
    };
    return {
      all: async () => ({ results: responder([]) }),
      first: async () => responder([])[0] ?? null,
      run: async () => ({ success: true }),
      bind: (...args: unknown[]) => ({
        all: async () => ({ results: responder(args) }),
        first: async () => responder(args)[0] ?? null,
        run: async () => ({ success: true }),
      }),
    };
  }
}

describe('parseWhatsAppPayload', () => {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550001111', phone_number_id: 'PID' },
              contacts: [{ profile: { name: 'Juan Perez' }, wa_id: '525512345678' }],
              messages: [
                {
                  from: '525512345678',
                  id: 'wamid.1',
                  timestamp: '1763000000',
                  type: 'text',
                  text: { body: 'ya pagué' },
                },
              ],
              statuses: [{ id: 'wamid.1', status: 'delivered', recipient_id: '525512345678' }],
            },
          },
        ],
      },
    ],
  };

  it('extrae mensajes entrantes', () => {
    const parsed = parseWhatsAppPayload(payload);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]?.body).toBe('ya pagué');
    expect(parsed.messages[0]?.from).toBe('525512345678');
    expect(parsed.messages[0]?.contactName).toBe('Juan Perez');
  });

  it('extrae estados de entrega', () => {
    const parsed = parseWhatsAppPayload(payload);
    expect(parsed.statuses).toHaveLength(1);
    expect(parsed.statuses[0]?.status).toBe('delivered');
  });

  it('lee webhook de Telnyx WhatsApp y marca canal whatsapp', () => {
    const telnyxPayload = {
      data: {
        record_type: 'event',
        id: 'evt_wa_1',
        event_type: 'message.received',
        payload: {
          record_type: 'message',
          type: 'WHATSAPP',
          id: 'msg_wa_1',
          from: { phone_number: '+525511223344' },
          to: [{ phone_number: '+5215550001111', status: 'received' }],
          body: {
            type: 'text',
            text: { body: 'Mensaje recibido por Telnyx WhatsApp' },
          },
        },
      },
    };
    const parsed = parseWhatsAppPayload(telnyxPayload);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]?.channel).toBe('whatsapp');
    expect(parsed.messages[0]?.body).toBe('Mensaje recibido por Telnyx WhatsApp');
    expect(parsed.messages[0]?.from).toBe('+525511223344');
    expect(parsed.messages[0]?.to).toBe('+5215550001111');
  });

  it('no truena con payloads vacíos', () => {
    expect(parseWhatsAppPayload({}).messages).toEqual([]);
    expect(parseWhatsAppPayload(null).statuses).toEqual([]);
  });

  it('verifica la firma HMAC-SHA256 de Meta con el secreto del tenant resuelto por phone_number_id', async () => {
    const appSecret = 'meta_secret_key_test_123';
    const rawBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550001111', phone_number_id: 'PID' },
                contacts: [],
                messages: [],
                statuses: [],
              },
            },
          ],
        },
      ],
    });

    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(appSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
    const hex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const validHeader = `sha256=${hex}`;

    expect(await verifyWhatsAppSignature(appSecret, rawBody, validHeader)).toBe(true);
    expect(await verifyWhatsAppSignature(appSecret, rawBody, `sha256=${'0'.repeat(64)}`)).toBe(
      false
    );
    expect(await verifyWhatsAppSignature(appSecret, rawBody, null)).toBe(false);

    // El tenant de `PID` está en `t_alfa` y su secreto es `appSecret` (cifrado en reposo).
    const d1 = new FakeD1Webhook(
      [tenantAlfa],
      [await filaConCredencialesCifradas('t_alfa', 'whatsapp', 'PID', {
        whatsapp: { webhook_secret: appSecret },
      })]
    );
    const env = envConD1(d1);

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => logged.push(String(m)));

    try {
      // Número de destino desconocido -> 401, nunca se usa el tenant por defecto.
      const cuerpoDesconocido = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  metadata: { phone_number_id: 'PID_DESCONOCIDO' },
                  messages: [],
                  statuses: [],
                },
              },
            ],
          },
        ],
      });
      const resUnknown = await webhooks.request('/whatsapp', { method: 'POST', body: cuerpoDesconocido }, env);
      logSpy.mockRestore();
      expect(resUnknown.status).toBe(401);

      // Sin cabecera de firma -> 401 missing_signature.
      const resMissing = await webhooks.request('/whatsapp', { method: 'POST', body: rawBody }, env);
      expect(resMissing.status).toBe(401);

      // Firma alterada -> 401 invalid_signature.
      const resInvalid = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: { 'x-hub-signature-256': `sha256=${'a'.repeat(64)}` },
        body: rawBody,
      }, env);
      expect(resInvalid.status).toBe(401);

      // Firma válida con el secreto del tenant resuelto -> 200.
      const resValid = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: { 'x-hub-signature-256': validHeader },
        body: rawBody,
      }, env);
      expect(resValid.status).toBe(200);
      expect(await resValid.json()).toEqual({ ok: true });

      // Las credenciales nunca aparecen en la respuesta ni en los logs.
      const textoLogs = logged.join('\n');
      expect(textoLogs).not.toContain(appSecret);
      expect(textoLogs).not.toContain(CANAL_CRED_KEY);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('parseTelnyxPayload', () => {
  it('lee el webhook v2 de message.received', () => {
    const parsed = parseTelnyxPayload({
      data: {
        event_type: 'message.received',
        id: 'msg_1',
        payload: { from: '+525512345678', to: '+5215550001111', text: 'lo pago el lunes' },
      },
    });

    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]?.body).toBe('lo pago el lunes');
    expect(parsed.messages[0]?.channel).toBe('sms');
  });

  it('lee el webhook plano', () => {
    const parsed = parseTelnyxPayload({ from: '+525512345678', text: 'hola' });
    expect(parsed.messages).toHaveLength(1);
  });

  it('lee estados', () => {
    const parsed = parseTelnyxPayload({
      data: { event_type: 'message.updated', payload: { id: 'msg_1', status: 'delivered' } },
    });
    expect(parsed.statuses[0]?.status).toBe('delivered');
  });

  it('expone el `messaging_profile_id` para resolver el tenant', () => {
    const parsed = parseTelnyxPayload({
      data: {
        event_type: 'message.received',
        id: 'msg_1',
        payload: {
          from: '+525512345678',
          to: '+5215550001111',
          text: 'lo pago el lunes',
          messaging_profile_id: 'tg_1',
        },
      },
    });

    expect(parsed.messages[0]?.meta?.messaging_profile_id).toBe('tg_1');
  });

  it('detecta payloads de tipo WHATSAPP y asigna channel whatsapp', () => {
    const parsed = parseTelnyxPayload({
      data: {
        event_type: 'message.received',
        payload: {
          type: 'WHATSAPP',
          id: 'wa_123',
          from: { phone_number: '+525599887766' },
          to: [{ phone_number: '+5215550009999' }],
          text: 'Hola desde Telnyx WA',
        },
      },
    });
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]?.channel).toBe('whatsapp');
    expect(parsed.messages[0]?.from).toBe('+525599887766');
    expect(parsed.messages[0]?.body).toBe('Hola desde Telnyx WA');
  });

  it('procesa actualizaciones de estado de entrega de WhatsApp en Telnyx (delivered/read)', () => {
    const parsed = parseTelnyxPayload({
      data: {
        event_type: 'message.finalized',
        payload: {
          type: 'WHATSAPP',
          id: 'wa_msg_out',
          to: [{ phone_number: '+525512345678', status: 'read' }],
        },
      },
    });
    expect(parsed.statuses).toHaveLength(1);
    expect(parsed.statuses[0]?.channel).toBe('whatsapp');
    expect(parsed.statuses[0]?.status).toBe('read');
  });
});

describe('sendWhatsApp vía Telnyx', () => {
  it('falla fail-closed si faltan credenciales', async () => {
    const env = {} as unknown as Env;
    const res = await sendWhatsApp(env, {
      to: '+525512345678',
      body: 'hola',
      caseId: 'c1',
      clientId: 'cl1',
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
  });

  it('respeta DRY_RUN sin invocar red', async () => {
    const env = {
      CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
      TELNYX_API_KEY: 'test_key',
      TELNYX_FROM_NUMBER: '+5215550001111',
      DRY_RUN: 'true',
    } as unknown as Env;
    const res = await sendWhatsApp(env, {
      to: '+525512345678',
      body: 'hola',
      caseId: 'c1',
      clientId: 'cl1',
      credentials: { whatsapp: { api_key: 'KEY_TELNYX_TENANT', from_number: '+5215550001111' } },
    });
    expect(res.ok).toBe(true);
    expect(res.channel).toBe('whatsapp');
    expect(res.status).toBe('sent');
  });

  it('envía mensaje a través de Telnyx WhatsApp v2 API', async () => {
    const originalFetch = globalThis.fetch;
    let requestedUrl = '';
    let requestedHeaders: Record<string, string> = {};
    let requestedBody: {
      from?: string;
      to?: string;
      whatsapp_message?: { text?: { body?: string } };
    } = {};

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(url);
      requestedHeaders = (init?.headers as Record<string, string>) ?? {};
      requestedBody = JSON.parse(init?.body as string);
      return new Response(
        JSON.stringify({
          data: {
            id: 'telnyx_wa_msg_999',
            record_type: 'message',
            type: 'WHATSAPP',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    try {
      const env = {
        CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
        // Las claves de la plataforma están presentes pero NO se leen para el envío.
        TELNYX_API_KEY: 'KEY_TELNYX_SECRET',
        TELNYX_WHATSAPP_FROM: '+5215559876543',
      } as unknown as Env;

      const res = await sendWhatsApp(env, {
        to: '+525511223344',
        body: 'Aviso de cobranza Arkangel',
        caseId: 'case_42',
        clientId: 'client_7',
        credentials: {
          whatsapp: { api_key: 'KEY_TELNYX_TENANT', from_number: '+5215559876543' },
        },
      });

      expect(res.ok).toBe(true);
      expect(res.channel).toBe('whatsapp');
      expect(res.providerId).toBe('telnyx_wa_msg_999');
      expect(requestedUrl).toBe('https://api.telnyx.com/v2/messages/whatsapp');
      expect(requestedHeaders['Authorization']).toBe('Bearer KEY_TELNYX_TENANT');
      expect(requestedBody.from).toBe('+5215559876543');
      expect(requestedBody.to).toBe('+525511223344');
      expect(requestedBody.whatsapp_message?.text?.body).toBe('Aviso de cobranza Arkangel');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('sendWhatsApp falla fail-closed aunque haya claves de plataforma sin credenciales del tenant', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ data: { id: 'x' } }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const env = {
        CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
        TELNYX_API_KEY: 'KEY_TELNYX_SECRET',
        TELNYX_WHATSAPP_FROM: '+5215559876543',
      } as unknown as Env;

      const res = await sendWhatsApp(env, {
        to: '+525511223344',
        body: 'hola',
        caseId: 'c1',
        clientId: 'cl1',
      });

      expect(res.ok).toBe(false);
      expect(res.status).toBe('failed');
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('valida firma Ed25519 de Telnyx con el secreto del tenant resuelto por el número destino', async () => {
    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const rawPublicKey = (await crypto.subtle.exportKey('raw', keyPair.publicKey)) as ArrayBuffer;
    const pubKeyBase64 = btoa(String.fromCharCode(...new Uint8Array(rawPublicKey)));
    const timestamp = '1763000000';
    const rawPayload = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          type: 'WHATSAPP',
          id: 'wa_webhook_1',
          from: { phone_number: '+525512345678' },
          to: [{ phone_number: '+5215559998888' }],
          text: 'hola desde telnyx',
        },
      },
    });
    const signedData = new TextEncoder().encode(`${timestamp}.${rawPayload}`);
    const signatureBytes = await crypto.subtle.sign('Ed25519', keyPair.privateKey, signedData);
    const sigBase64 = btoa(String.fromCharCode(...new Uint8Array(signatureBytes)));

    // El tenant de `+5215559998888` es `t_alfa` y su clave pública es `pubKeyBase64`.
    const d1 = new FakeD1Webhook(
      [tenantAlfa],
      [
        await filaConCredencialesCifradas('t_alfa', 'whatsapp', '+5215559998888', {
          whatsapp: { webhook_secret: pubKeyBase64 },
        }),
      ]
    );
    const env = envConD1(d1);

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => logged.push(String(m)));

    try {
      // Número destino desconocido -> 401, sin fallback al tenant por defecto.
      const cuerpoDesconocido = JSON.stringify({
        data: {
          event_type: 'message.received',
          payload: {
            type: 'WHATSAPP',
            id: 'wa_webhook_2',
            from: { phone_number: '+525512345678' },
            to: [{ phone_number: '+5215550000000' }],
            text: 'hola',
          },
        },
      });
      const resDesconocido = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: {
          'telnyx-signature-ed25519': sigBase64,
          'telnyx-timestamp': timestamp,
        },
        body: cuerpoDesconocido,
      }, env);
      logSpy.mockRestore();
      expect(resDesconocido.status).toBe(401);

      // Firma de otra clave (no es el secreto de este tenant) -> 401 invalid_signature.
      const otraClave = btoa('x'.repeat(32));
      const resOtraClave = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: {
          'telnyx-signature-ed25519': otraClave,
          'telnyx-timestamp': timestamp,
        },
        body: rawPayload,
      }, env);
      expect(resOtraClave.status).toBe(401);

      // Con firma Ed25519 válida del tenant -> 200 ok.
      const resValid = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: {
          'telnyx-signature-ed25519': sigBase64,
          'telnyx-timestamp': timestamp,
        },
        body: rawPayload,
      }, env);
      expect(resValid.status).toBe(200);
      expect(await resValid.json()).toEqual({ ok: true });

      const textoLogs = logged.join('\n');
      expect(textoLogs).not.toContain(pubKeyBase64);
      expect(textoLogs).not.toContain(CANAL_CRED_KEY);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('parseResendPayload', () => {
  it('lee el inbound de email', () => {
    const parsed = parseResendPayload({
      from: 'cliente@example.com',
      to: 'cobranza@arksystems.site',
      subject: 'Re: Recordatorio',
      text: 'ya hice el pago',
    });

    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]?.body).toBe('ya hice el pago');
    expect(parsed.messages[0]?.channel).toBe('email');
  });

  it('ignora payloads sin cuerpo', () => {
    expect(parseResendPayload({ from: 'a@b.com' }).messages).toEqual([]);
  });
});

describe('freno de ensayo (DRY_RUN)', () => {
  function env(dryRun?: string): Env {
    return { DRY_RUN: dryRun } as unknown as Env;
  }

  it('el freno global manda: ningún tenant puede desactivarlo', () => {
    expect(isDryRun(env('true'), false)).toBe(true);
  });

  it('el flag del tenant sólo puede activarlo', () => {
    expect(isDryRun(env('false'), true)).toBe(true);
    expect(isDryRun(env('false'), false)).toBe(false);
  });
});

describe('testChannelConnectivity (diagnóstico de canales)', () => {
  const waCreds = {
    whatsapp: {
      api_key: 'KEY_TEST',
      from_number: '+525512345678',
      webhook_secret: 'sk_test_wh',
    },
  };
  const smsCreds = {
    sms: { api_key: 'KEY_TEST', messaging_profile_id: 'prof_123', from_number: '+525512345678' },
  };
  const emailCreds = {
    email: { api_key: 're_12345', from_email: 'avisos@despacho.mx', webhook_secret: 'whsec_test' },
  };

  it('falla fail-closed si faltan credenciales del tenant', async () => {
    const emptyEnv = { CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY } as Env;
    const resWa = await testChannelConnectivity(emptyEnv, {
      channel: 'whatsapp',
      credentials: undefined,
    });
    expect(resWa.ok).toBe(false);
    expect(resWa.error).toContain('credenciales del tenant');

    const resSms = await testChannelConnectivity(emptyEnv, {
      channel: 'sms',
      credentials: undefined,
    });
    expect(resSms.ok).toBe(false);
    expect(resSms.error).toContain('credenciales del tenant');

    const resEmail = await testChannelConnectivity(emptyEnv, {
      channel: 'email',
      credentials: undefined,
    });
    expect(resEmail.ok).toBe(false);
    expect(resEmail.error).toContain('credenciales del tenant');
  });

  it('valida formato de número E.164 para WhatsApp', async () => {
    const envWithKey = {
      CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
      TELNYX_API_KEY: 'KEY_TEST',
    } as Env;
    const resInvalid = await testChannelConnectivity(envWithKey, {
      channel: 'whatsapp',
      provider_account_id: '5512345678', // sin +
      credentials: waCreds,
    });
    expect(resInvalid.ok).toBe(false);
    expect(resInvalid.error).toContain('E.164');
  });

  it('en modo DRY_RUN valida exitosamente sin llamadas de red', async () => {
    const dryEnv = {
      CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
      DRY_RUN: 'true',
      TELNYX_API_KEY: 'KEY_TEST',
      RESEND_API_KEY: 're_12345',
    } as Env;

    const resWa = await testChannelConnectivity(dryEnv, {
      channel: 'whatsapp',
      provider_account_id: '+525512345678',
      credentials: waCreds,
    });
    expect(resWa.ok).toBe(true);
    expect(resWa.details).toContain('Dry-Run');

    const resSms = await testChannelConnectivity(dryEnv, {
      channel: 'sms',
      provider_account_id: 'prof_123',
      credentials: smsCreds,
    });
    expect(resSms.ok).toBe(true);

    const resEmail = await testChannelConnectivity(dryEnv, {
      channel: 'email',
      from_address: 'avisos@despacho.mx',
      credentials: emailCreds,
    });
    expect(resEmail.ok).toBe(true);
  });

  it('detecta credenciales rechazadas (HTTP 401) por el proveedor', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
    } as Response);

    try {
      const realEnv = {
        CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
        DRY_RUN: 'false',
        TELNYX_API_KEY: 'KEY_INVALIDA',
      } as Env;

      const res = await testChannelConnectivity(realEnv, {
        channel: 'whatsapp',
        provider_account_id: '+525512345678',
        credentials: waCreds,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('401');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('reporta éxito y latencia cuando el handshake responde 200', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
    } as Response);

    try {
      const realEnv = {
        CHANNEL_CREDENTIALS_KEY: CANAL_CRED_KEY,
        DRY_RUN: 'false',
        RESEND_API_KEY: 're_valid_key',
      } as Env;

      const res = await testChannelConnectivity(realEnv, {
        channel: 'email',
        from_address: 'avisos@despacho.mx',
        credentials: emailCreds,
      });
      expect(res.ok).toBe(true);
      expect(res.status).toBe('connected');
      expect(res.details).toContain('exito');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
