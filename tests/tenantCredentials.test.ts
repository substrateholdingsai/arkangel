import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  cifrarCredenciales,
  descifrarCredenciales,
  leerSecretoCredenciales,
} from '../src/lib/credentials';
import {
  listTenantChannels,
  saveTenantChannels,
  UpsertTenantChannelInput,
  type TenantChannelRow,
} from '../src/tenancy/repository';
import { sendTelnyxSms } from '../src/channels/telnyx';
import { sendWhatsApp } from '../src/channels/whatsapp';
import { sendResendEmail } from '../src/channels/resend';
import { webhooks } from '../src/routes/webhooks';
import { reEncryptCredentials } from '../scripts/re-encrypt-credentials';
import type { TenantChannelCredentials } from '../src/tenancy/types';
import type { Env } from '../src/types/env';

const CRED_KEY = 'clave_de_prueba_cifrado_canales_0123456789abcdef';

const tenantAlfa: Record<string, unknown> = {
  id: 't_alfa',
  slug: 'alfa',
  nombre: 'Alfa, S.A. de C.V.',
  status: 'active',
  config_mode: 'platform_env',
  razon_social: 'Alfa, S.A. de C.V.',
  condusef_registro: '111',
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
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
};

const kvStore = new Map<string, string>();
const kvMock = {
  get: async (key: string): Promise<string | null> => kvStore.get(key) ?? null,
  put: async (_key: string, _value: string): Promise<void> => {},
  delete: async (_key: string): Promise<void> => {},
} as unknown as KVNamespace;

function envCon(d1: unknown, extra: Record<string, unknown> = {}): Env {
  return {
    CHANNEL_CREDENTIALS_KEY: CRED_KEY,
    DB: d1 as unknown as D1Database,
    KV: kvMock,
    ...extra,
  } as unknown as Env;
}

/** D1 mínimo para tenant_channels (sin depender de esta). */
class FakeD1Cred {
  private filas: TenantChannelRow[] = [];
  private _ultimoInsert: unknown[] | null = null;

  constructor(filas: TenantChannelRow[] = []) {
    this.filas = filas;
  }

  prepare(sql: string) {
    const limpio = sql.replace(/\s+/g, ' ').trim();
    const filas = this.filas;
    const capturar = (sqlLocal: string, args: unknown[]) => {
      if (sqlLocal.includes('INSERT INTO tenant_channels')) {
        this._ultimoInsert = args;
      }
    };
    const responder = (args: unknown[]): unknown[] => {
      if (limpio.includes('FROM tenant_channels')) {
        const [tenantId] = args as [string | undefined];
        if (tenantId === undefined) {
          return filas.filter((f) => f.status === 'active');
        }
        return filas.filter((f) => f.tenant_id === tenantId && f.status === 'active');
      }
      return [];
    };
    const escribir = (bindArgs: unknown[]) => {
      capturar(limpio, bindArgs);
      if (limpio.startsWith('DELETE FROM tenant_channels WHERE tenant_id = ? AND channel = ?')) {
        const [tenantId, channel] = bindArgs as [string, string];
        this.filas = this.filas.filter((f) => !(f.tenant_id === tenantId && f.channel === channel));
      }
      if (limpio.startsWith('INSERT INTO tenant_channels')) {
        const [
          id, tenantId, channel, providerAccountId, credentials, cifrado, iv, keyVersion, status, createdAt, updatedAt,
        ] = bindArgs;
        filas.push({
          id, tenant_id: tenantId, channel, provider_account_id: providerAccountId,
          credentials, credentials_encrypted: cifrado, credentials_iv: iv, key_version: keyVersion,
          status, created_at: createdAt, updated_at: updatedAt,
        } as TenantChannelRow);
      }
    };
    return {
      all: async () => ({ results: responder([]) }),
      first: async () => responder([])[0] ?? null,
      run: async () => ({ success: true }),
      bind: (...bindArgs: unknown[]) => ({
        all: async () => ({ results: responder(bindArgs) }),
        first: async () => responder(bindArgs)[0] ?? null,
        run: async () => {
          escribir(bindArgs);
          return { success: true };
        },
      }),
    };
  }

  get ultimoInsert(): unknown[] | null {
    return this._ultimoInsert;
  }
}

describe('cifrado de credenciales en reposo (AES-GCM vía WebCrypto)', () => {
  it('cifra y descifra un payload de credenciales', async () => {
    const credenciales = {
      whatsapp: { api_key: 'KEY_TENANT_1', from_number: '+525511112222', webhook_secret: 'secreto_meta' },
    };
    const texto = JSON.stringify(credenciales);
    const { cifrado, iv, version } = await cifrarCredenciales(texto, CRED_KEY);
    expect(version).toBe(1);
    expect(cifrado).not.toBe(texto);
    expect(iv.length).toBeGreaterThan(0);

    const descifrado = await descifrarCredenciales(cifrado, iv, CRED_KEY);
    expect(JSON.parse(descifrado)).toEqual(credenciales);
  });

  it('dos cifrados del mismo texto difieren (IV aleatorio)', async () => {
    const a = await cifrarCredenciales('{"k":"v"}', CRED_KEY);
    const b = await cifrarCredenciales('{"k":"v"}', CRED_KEY);
    expect(a.cifrado).not.toBe(b.cifrado);
    expect(a.iv).not.toBe(b.iv);
  });

  it('rejects ciphertext alterado (autenticación GCM)', async () => {
    const { cifrado, iv } = await cifrarCredenciales('{"k":"v"}', CRED_KEY);
    const dañado = cifrado.slice(0, -1) + (cifrado.slice(-1) === 'A' ? 'B' : 'A');
    await expect(descifrarCredenciales(dañado, iv, CRED_KEY)).rejects.toThrow();
  });

  it('rejects secreto equivocado', async () => {
    const { cifrado, iv } = await cifrarCredenciales('{"k":"v"}', CRED_KEY);
    await expect(descifrarCredenciales(cifrado, iv, 'otra_clave_equivocada')).rejects.toThrow();
  });

  it('leerSecretoCredenciales lanza si falta la variable de entorno', () => {
    expect(() => leerSecretoCredenciales({})).toThrow(/CHANNEL_CREDENTIALS_KEY/);
  });
});

describe('tenant_channels: cifrado en guarda y lectura', () => {
  beforeEach(() => {
    kvStore.clear();
  });

  it('saveTenantChannels nunca guarda texto plano y cifra las credenciales', async () => {
    const d1 = new FakeD1Cred();
    const env = envCon(d1);

    const input: UpsertTenantChannelInput = {
      channel: 'whatsapp',
      status: 'active',
      providerAccountId: 'PID_1',
      credentials: {
        whatsapp: { api_key: 'KEY_TENANT_WA', from_number: '+525511112222', webhook_secret: 'shh' },
      } as TenantChannelCredentials,
    };

    const saved = await saveTenantChannels(env, 't_alfa', [input]);
    expect(saved).toHaveLength(1);
    // La fila devuelta por el API está descifrada; la fila almacenada nunca tiene texto plano.
    expect(saved[0]!.credentials).toEqual({
      whatsapp: { api_key: 'KEY_TENANT_WA', from_number: '+525511112222', webhook_secret: 'shh' },
    });

    // El D1 falso capturó el INSERT: columna credentials en NULL y cifrado presente.
    const insert = (d1 as FakeD1Cred).ultimoInsert;
    expect(insert).not.toBeNull();
    const [, , , , i4, i5, i6, i7] = insert ?? [];
    expect(i4).toBeNull(); // credentials (texto plano) = NULL
    expect(typeof i5).toBe('string'); // credentials_encrypted
    expect((i5 as string).length).toBeGreaterThan(0);
    expect(typeof i6).toBe('string'); // credentials_iv
    expect((i6 as string).length).toBeGreaterThan(0);
    expect(i7).toBe(1); // key_version

    // Al leer, las credenciales vuelven descifradas.
    const canales = await listTenantChannels(env, 't_alfa');
    expect(canales[0]!.credentials).toEqual({
      whatsapp: { api_key: 'KEY_TENANT_WA', from_number: '+525511112222', webhook_secret: 'shh' },
    });
  });

  it('fila legada (credentials en texto plano) se lee sin clave de cifrado', async () => {
    const d1 = new FakeD1Cred([
      {
        id: 'tc_legacy',
        tenant_id: 't_alfa',
        channel: 'sms',
        provider_account_id: '+525511112222',
        credentials: JSON.stringify({ sms: { api_key: 'KEY_LEGACY' } }),
        credentials_encrypted: null,
        credentials_iv: null,
        key_version: 1,
        status: 'active',
        created_at: '2026-10-01T00:00:00Z',
      },
    ]);
    const env = envCon(d1);
    const canales = await listTenantChannels(env, 't_alfa');
    expect(canales[0]!.credentials).toEqual({ sms: { api_key: 'KEY_LEGACY' } });
  });

  it('ciphertext corrupto devuelve credenciales nulas (fail-closed, no lanza)', async () => {
    const d1 = new FakeD1Cred([
      {
        id: 'tc_corrupto',
        tenant_id: 't_alfa',
        channel: 'whatsapp',
        provider_account_id: 'PID',
        credentials: null,
        credentials_encrypted: 'aaaa',
        credentials_iv: 'bbbb',
        key_version: 1,
        status: 'active',
        created_at: '2026-10-01T00:00:00Z',
      },
    ]);
    const env = envCon(d1);
    const canales = await listTenantChannels(env, 't_alfa');
    expect(canales[0]!.credentials).toBeNull();
  });
});

describe('envíos: solo credenciales del tenant, fail-closed', () => {
  beforeEach(() => {
    kvStore.clear();
  });

  it('sendTelnyxSms falla cerrado sin credenciales del tenant (sin red)', async () => {
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const env = envCon(
        {},
        { TELNYX_API_KEY: 'CLAVE_DE_PLATAFORMA', TELNYX_FROM_NUMBER: '+15550001111' }
      );
      const res = await sendTelnyxSms(env, { to: '+525511112222', body: 'hola', caseId: 'c1' });
      expect(res.ok).toBe(false);
      expect(res.status).toBe('failed');
      expect(res.error).toContain('no configurado para el tenant');
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('sendTelnyxSms usa solo la clave del tenant y nunca la de entorno', async () => {
    let authorization = '';
    let bodyTo = '';
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as unknown as Record<string, string>;
      authorization = String(headers['Authorization'] ?? '');
      if (typeof init?.body === 'string') bodyTo = init.body;
      return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const env = envCon(
        {},
        { TELNYX_API_KEY: 'CLAVE_DE_PLATAFORMA_NO_USAR' }
      );
      const res = await sendTelnyxSms(env, {
        to: '+525511112222',
        body: 'hola',
        caseId: 'c1',
        clientId: 'cl1',
        credentials: {
          sms: { api_key: 'CLAVE_TENANT_SMS', messaging_profile_id: 'prof_1', from_number: '+15550001111' },
        },
      });
      expect(res.ok).toBe(true);
      expect(authorization).toBe('Bearer CLAVE_TENANT_SMS');
      expect(authorization).not.toBe('Bearer CLAVE_DE_PLATAFORMA_NO_USAR');
      expect(bodyTo).toContain('+525511112222');
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('sendWhatsApp falla cerrado sin credenciales del tenant aunque existan claves de entorno', async () => {
    const env = envCon(
      {},
      { TELNYX_API_KEY: 'CLAVE_PLATAFORMA', WHATSAPP_TOKEN: 'EAA_TOKEN_PLATAFORMA' }
    );
    const res = await sendWhatsApp(env, { to: '+525511112222', body: 'hola', caseId: 'c1' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toContain('no configurado para el tenant');
  });

  it('sendResendEmail falla cerrado sin credenciales del tenant', async () => {
    const env = envCon({}, { RESEND_API_KEY: 're_plataforma' });
    const res = await sendResendEmail(env, { to: 'cliente@example.com', body: 'hola', caseId: 'c1' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toContain('no configurado para el tenant');
  });
});

/** D1 mínimo para webhooks: tenant + canales. */
class FakeD1Webhook {
  constructor(
    private tenants: Record<string, unknown>[],
    private canales: TenantChannelRow[]
  ) {}

  prepare(sql: string) {
    const limpio = sql.replace(/\s+/g, ' ').trim();
    const responder = (args: unknown[]): unknown[] => {
      if (limpio.includes('FROM tenants t')) {
        const [canal, cuenta] = args as [string, string];
        const fila = this.canales.find(
          (c) => c.channel === canal && c.provider_account_id === cuenta && c.status === 'active'
        );
        const t = fila ? this.tenants.find((t) => t.id === fila.tenant_id) : undefined;
        return t ? [t] : [];
      }
      if (limpio.includes('FROM tenant_channels')) {
        const [tenantId] = args as [string];
        return this.canales.filter((c) => c.tenant_id === tenantId && c.status === 'active');
      }
      if (limpio.includes('FROM contracts')) {
        const [clabe] = args as [string];
        return clabe === 'CLABE_123' ? [{ tenant_id: 't_alfa' }] : [];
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

async function filaCifrada(
  tenantId: string,
  channel: 'whatsapp' | 'sms' | 'cobre' | 'conekta',
  providerAccountId: string,
  credenciales: Record<string, unknown>
): Promise<TenantChannelRow> {
  const fila: TenantChannelRow = {
    id: `tc_${tenantId}_${channel}`,
    tenant_id: tenantId,
    channel: channel as TenantChannelRow['channel'],
    provider_account_id: providerAccountId,
    credentials: null,
    credentials_encrypted: '',
    credentials_iv: '',
    key_version: 1,
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
  };
  const cifrado = await cifrarCredenciales(JSON.stringify(credenciales), CRED_KEY);
  fila.credentials_encrypted = cifrado.cifrado;
  fila.credentials_iv = cifrado.iv;
  return fila;
}

function webhookEnv(d1: FakeD1Webhook): Env {
  return envCon(d1);
}

describe('webhooks: verificación con el secreto del tenant (nunca global)', () => {
  beforeEach(() => {
    kvStore.clear();
  });

  it('Meta HMAC: número destino desconocido se rechaza, nunca hay fallback al tenant por defecto', async () => {
    const d1 = new FakeD1Webhook([tenantAlfa], []);
    const res = await webhooks.request(
      '/whatsapp',
      {
        method: 'POST',
        body: JSON.stringify({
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
        }),
      },
      webhookEnv(d1)
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'tenant_desconocido' });
  });

  it('Meta HMAC: firma de otro tenant se rechaza con 401', async () => {
    const appSecretAlfa = 'secreto_meta_alfa';
    const appSecretOtro = 'secreto_meta_otro_tenant';
    const d1 = new FakeD1Webhook(
      [tenantAlfa],
      [await filaCifrada('t_alfa', 'whatsapp', 'PID', { whatsapp: { webhook_secret: appSecretAlfa } })]
    );
    const env = webhookEnv(d1);

    const rawBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: 'PID' },
                messages: [],
                statuses: [],
              },
            },
          ],
        },
      ],
    });

    // Firma calculada con el secreto de OTRO tenant -> 401 invalid_signature.
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(appSecretOtro),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
    const hex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => logged.push(String(m)));
    try {
      const res = await webhooks.request(
        '/whatsapp',
        { method: 'POST', headers: { 'x-hub-signature-256': `sha256=${hex}` }, body: rawBody },
        env
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_signature' });
      const textoLogs = logged.join('\n');
      expect(textoLogs).not.toContain(appSecretAlfa);
      expect(textoLogs).not.toContain(appSecretOtro);
      expect(textoLogs).not.toContain(CRED_KEY);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('Meta HMAC: firma válida con el secreto del tenant resuelto -> 200, sin credenciales en respuesta ni logs', async () => {
    const appSecretAlfa = 'secreto_meta_alfa';
    const d1 = new FakeD1Webhook(
      [tenantAlfa],
      [await filaCifrada('t_alfa', 'whatsapp', 'PID', { whatsapp: { webhook_secret: appSecretAlfa } })]
    );
    const env = webhookEnv(d1);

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
      enc.encode(appSecretAlfa),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
    const hex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => logged.push(String(m)));
    try {
      const res = await webhooks.request(
        '/whatsapp',
        { method: 'POST', headers: { 'x-hub-signature-256': `sha256=${hex}` }, body: rawBody },
        env
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean };
      expect(body.ok).toBe(true);
      expect(JSON.stringify(body)).not.toContain(appSecretAlfa);
      expect(JSON.stringify(body)).not.toContain(CRED_KEY);

      const textoLogs = logged.join('\n');
      expect(textoLogs).not.toContain(appSecretAlfa);
      expect(textoLogs).not.toContain(CRED_KEY);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('Telnyx Ed25519: perfil de mensajería desconocido se rechaza', async () => {
    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const timestamp = '1763000000';
    const rawPayload = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          type: 'WHATSAPP',
          id: 'wa_1',
          from: { phone_number: '+525512345678' },
          to: [{ phone_number: '+5215550000000' }],
          text: 'hola',
        },
      },
    });
    const signed = new TextEncoder().encode(`${timestamp}.${rawPayload}`);
    const sig = btoa(
      String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, signed)))
    );

    const d1 = new FakeD1Webhook([tenantAlfa], []);
    const res = await webhooks.request('/whatsapp', {
      method: 'POST',
      headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
      body: rawPayload,
    }, webhookEnv(d1));
    expect(res.status).toBe(401);
  });

  it('Telnyx Ed25519: firma con clave ajena se rechaza; firma del tenant pasa', async () => {
    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const pub = (await crypto.subtle.exportKey('raw', keyPair.publicKey)) as ArrayBuffer;
    const pubKeyBase64 = btoa(String.fromCharCode(...new Uint8Array(pub)));
    const timestamp = '1763000000';
    const rawPayload = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          type: 'WHATSAPP',
          id: 'wa_2',
          from: { phone_number: '+525512345678' },
          to: [{ phone_number: '+5215559998888' }],
          text: 'hola',
        },
      },
    });
    const signed = new TextEncoder().encode(`${timestamp}.${rawPayload}`);
    const sig = btoa(
      String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, signed)))
    );

    const d1 = new FakeD1Webhook(
      [tenantAlfa],
      [await filaCifrada('t_alfa', 'whatsapp', '+5215559998888', { whatsapp: { webhook_secret: pubKeyBase64 } })]
    );
    const env = webhookEnv(d1);

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => logged.push(String(m)));
    try {
      // Firma de una clave que no es la del tenant -> 401.
      const resAjena = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: { 'telnyx-signature-ed25519': btoa('x'.repeat(86)), 'telnyx-timestamp': timestamp },
        body: rawPayload,
      }, env);
      expect(resAjena.status).toBe(401);
      expect(await resAjena.json()).toEqual({ error: 'invalid_signature' });

      // Firma válida con la clave pública del tenant -> 200.
      const resValida = await webhooks.request('/whatsapp', {
        method: 'POST',
        headers: { 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': timestamp },
        body: rawPayload,
      }, env);
      expect(resValida.status).toBe(200);
      expect(await resValida.json()).toEqual({ ok: true });

      const textoLogs = logged.join('\n');
      expect(textoLogs).not.toContain(pubKeyBase64);
      expect(textoLogs).not.toContain(CRED_KEY);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('Cobre: CLABE sin tenant se rechaza y firma inválida del tenant se rechaza', async () => {
    const d1 = new FakeD1Webhook(
      [tenantAlfa],
      [await filaCifrada('t_alfa', 'cobre', 'CLABE_123', { cobre: { webhook_secret: 'secreto_cobre' } })]
    );
    const env = webhookEnv(d1);

    const raw = JSON.stringify({ clabe: 'CLABE_DESCONOCIDA', amount_cents: 1000 });
    const resDesconocida = await webhooks.request(
      '/cobre',
      { method: 'POST', body: raw, headers: { 'x-cobre-signature': 'sig' } },
      env
    );
    expect(resDesconocida.status).toBe(401);
    expect(await resDesconocida.json()).toEqual({ error: 'tenant_desconocido' });

    // Firma inválida para el tenant de la CLABE -> 401 invalid_signature.
    const resInvalida = await webhooks.request(
      '/cobre',
      {
        method: 'POST',
        body: JSON.stringify({ clabe: 'CLABE_123', amount_cents: 1000 }),
        headers: { 'x-cobre-signature': 'firma_invalida' },
      },
      env
    );
    expect(resInvalida.status).toBe(401);
    expect(await resInvalida.json()).toEqual({ error: 'invalid_signature' });
  });

  it('scripts: re-encryptCredentials cifra filas en texto plano y las deja listas', async () => {
    const d1 = new FakeD1Cred([
      {
        id: 'tc_texto_plano',
        tenant_id: 't_alfa',
        channel: 'sms',
        provider_account_id: '+525511112222',
        credentials: JSON.stringify({ sms: { api_key: 'KEY_LEGACY' } }),
        credentials_encrypted: null,
        credentials_iv: null,
        key_version: 1,
        status: 'active',
        created_at: '2026-10-01T00:00:00Z',
      },
    ]);
    const env = envCon(d1);

    const resultado = await reEncryptCredentials(env);
    expect(resultado.procesadas).toBe(1);
    expect(resultado.cifradas).toBe(1);
    expect(resultado.omitidas).toBe(0);
    expect(resultado.errores).toBe(0);

    const canales = await listTenantChannels(env, 't_alfa');
    expect(canales[0]!.credentials).toEqual({ sms: { api_key: 'KEY_LEGACY' } });
  });
});
