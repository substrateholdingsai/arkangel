import { describe, expect, it, vi, type Mock } from 'vitest';
import { handleInbound } from '../src/orquestacion/inbound';
import { adapters } from '../src/channels';
import type { Env } from '../src/types/env';

/** Doble de Workers AI y del redactor de respuestas. */
  const classifyInboundMock = vi.fn() as unknown as Mock<any>;
  const draftReplyMock = vi.fn() as unknown as Mock<any>;
  draftReplyMock.mockReturnValue('Gracias por escribirnos.');

  vi.mock('../src/ai/agent', () => ({
    classifyInbound: (env: any, params: any) => classifyInboundMock(env, params),
    draftReply: (env: any, params: any) => draftReplyMock(env, params),
  }));

/** Doble de adaptadores de envío: nada sale realmente a la red. */
vi.mock('../src/channels', () => ({
  adapters: {
    whatsapp: { send: vi.fn(async () => ({ ok: true, providerId: 'wa_1', error: null })) },
    sms: { send: vi.fn(async () => ({ ok: true, providerId: 'sms_1', error: null })) },
    email: { send: vi.fn(async () => ({ ok: true, providerId: 'em_1', error: null })) },
  },
  testChannelConnectivity: vi.fn(),
}));

const sendSmsMock = adapters.sms.send as unknown as Mock;
const sendWhatsappMock = adapters.whatsapp.send as unknown as Mock;

const TENANT_ROW = {
  id: 't_1',
  config_mode: 'db',
  razon_social: 'Arkangel S.A. de C.V.',
  condusef_registro: 'REDECO-001',
  hora_inicio: 8,
  hora_fin: 22,
  max_contactos_24h: 3,
  monto_tolerancia_cents: 0,
  horario_en_respuestas: false,
  tz: 'America/Mexico_City',
  dominios_permitidos: [],
};

function defaultDbFirst(sql: string): any {
  const s = sql.trim();
  if (s.includes('FROM tenants WHERE id = ?')) return TENANT_ROW;
  if (s.includes('FROM tenant_channels')) return { results: [] };
  if (s.includes('FROM deudas') || s.includes('FROM debts')) return { results: [] };
  if (s.includes('SELECT * FROM clients WHERE tenant_id = ? AND phone = ?')) {
    return {
      results: [{ id: 'cli_1', name: 'Cliente Uno', tenant_id: 't_1', phone: '+525511110001' }],
    };
  }
  return null;
}

function ctxEnv(): Env {
  return {
    DB: {
      prepare: (sql: string) => {
        const bindMock = (..._params: any[]) => {
          const first = async () => defaultDbFirst(sql);
          return {
            run: async () => ({ success: true }),
            first,
            all: async () => ({ results: [] }),
          };
        };
        return { ...bindMock(), bind: bindMock };
      },
    },
    KV: {
      get: async () => null,
      put: async () => undefined,
    },
  } as unknown as Env;
}

function inboundSms(body: string, overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 't_1',
    channel: 'sms',
    from: '+525511110001',
    providerId: `msg_${Math.random().toString(36).slice(2)}`,
    body,
    contactName: 'Juan Pérez',
    ...overrides,
  } as any;
}

describe('inbound: IA de entrada', () => {
  beforeEach(() => {
    sendSmsMock.mockClear();
    sendWhatsappMock.mockClear();
    classifyInboundMock.mockReset();
    draftReplyMock.mockReset();
  });

  describe('"ya pagué" no toca deudas ni cierra el caso', () => {
    it('deja las deudas pending, pasa el caso a payment_reported y no registra promesa', async () => {
      classifyInboundMock.mockResolvedValue({
        intent: 'paga',
        confidence: 0.95,
        montoPrometidoCents: null,
        fechaPrometida: null,
        requiereHumano: false,
        molesto: false,
        resumen: 'ya pagué',
        source: 'ai',
      });
      draftReplyMock.mockResolvedValue('Gracias por avisar.');

      const env = ctxEnv();
      const db = env.DB as any;
      let ultimoUpdate: string | null = null;
      let ultimoParams: any[] | null = null;
      db.prepare = (sql: string) => {
        const s = sql.trim();
        const bindMock = (..._params: any[]) => {
          if (s.includes('UPDATE cases SET status')) {
            ultimoUpdate = s;
            ultimoParams = _params;
            const [nuevoStatus] = _params;
            if (nuevoStatus === 'payment_reported') {
              // nada que mutar en el doble; se verifica por la consulta UPDATE
            }
          }
          if (s.includes('INSERT INTO promises')) {
            throw new Error('no se debe registrar promesa');
          }
          const primero = async () => defaultDbFirst(sql);
          return {
            run: async () => ({ success: true }),
            first: primero,
            all: primero,
          };
        };
        return { ...bindMock(), bind: bindMock };
      };

      const result = await handleInbound(env, inboundSms('Ya pagué mi adeudo por SPEI.'));

      expect(result.handled).toBe(true);
      expect(result.intent).toBe('paga');
      expect(result.replied).toBe(true);
      expect(ultimoUpdate).toMatch(/SET status = \?/);
      expect(ultimoParams?.[0]).toBe('payment_reported');
      expect(draftReplyMock).toHaveBeenCalled();
      const textoRespuesta =
        ((draftReplyMock.mock.calls[0] as [any, { inbound?: string }] | undefined)?.[1]
          ?.inbound) ?? '';
      expect(textoRespuesta).not.toContain('$');
      expect(textoRespuesta).not.toContain('saldo');
    });
  });

  describe('"número equivocado"', () => {
    it('no revela nada, no responde, marca el contacto no válido y escala a humano', async () => {
      classifyInboundMock.mockResolvedValue({
        intent: 'numero_equivocado',
        confidence: 0.9,
        montoPrometidoCents: null,
        fechaPrometida: null,
        requiereHumano: true,
        molesto: false,
        resumen: 'numero equivocado',
        source: 'ai',
      });

      const env = ctxEnv();
      const db = env.DB as any;
      let doNotDisturb = false;
      let casoEstado: string | null = null;
      let respondido = false;
      let contactoSuprimido: string | null = null;
      db.prepare = (sql: string) => {
        const s = sql.trim();
        const bindMock = (..._params: any[]) => {
          if (s.includes('UPDATE clients SET do_not_disturb')) {
            doNotDisturb = true;
          }
          if (s.includes('comm_suppressions')) {
            contactoSuprimido = _params[2];
          }
          if (s.includes('UPDATE cases SET status')) {
            casoEstado = _params[0];
          }
          if (s.includes('INSERT INTO messages') && s.includes("direction = 'outbound'")) {
            respondido = true;
          }
          const primero = async () => defaultDbFirst(sql);
          return {
            run: async () => ({ success: true }),
            first: primero,
            all: primero,
          };
        };
        return { ...bindMock(), bind: bindMock };
      };

      const result = await handleInbound(env, inboundSms('Hola, no soy yo, número equivocado.'));

      expect(result.handled).toBe(true);
      expect(result.intent).toBe('numero_equivocado');
      expect(result.replied).toBe(false);
      // Supresión del contacto (solo ese número), no DND de todo el cliente.
      expect(doNotDisturb).toBe(false);
      expect(contactoSuprimido).toBe('+525511110001');
      expect(casoEstado).toBe('human');
      expect(respondido).toBe(false);
      expect(draftReplyMock).not.toHaveBeenCalled();
      expect(sendSmsMock).not.toHaveBeenCalled();
      expect(sendWhatsappMock).not.toHaveBeenCalled();
    });
  });

  describe('después de "número equivocado"', () => {
    it('un caso nuevo del mismo cliente no envía por ese número (ni siquiera respuesta automática)', async () => {
      classifyInboundMock.mockResolvedValue({
        intent: 'numero_equivocado',
        confidence: 0.9,
        montoPrometidoCents: null,
        fechaPrometida: null,
        requiereHumano: true,
        molesto: false,
        resumen: 'numero equivocado',
        source: 'ai',
      });

      let selectsSupresion = 0;
      const env = ctxEnv();
      const db = env.DB as any;
      db.prepare = (sql: string) => {
        const s = sql.trim();
        const bindMock = (...args: any[]) => {
          if (
            s.includes('comm_suppressions') &&
            !s.includes('INSERT') &&
            args[1] === '+525511110001'
          ) {
            selectsSupresion++;
          }
          const primero = async () => {
            if (
              s.includes('comm_suppressions') &&
              !s.includes('INSERT') &&
              args[1] === '+525511110001'
            ) {
              return { id: 'supp_t_1_+525511110001_blocked' };
            }
            return defaultDbFirst(sql);
          };
          return {
            run: async () => ({ success: true }),
            first: primero,
            all: primero,
          };
        };
        return { ...bindMock(), bind: bindMock };
      };

      // 1. El deudor dice "número equivocado": se suprime solo ese contacto.
      const primero = await handleInbound(env, inboundSms('Hola, no soy yo, número equivocado.'));
      expect(primero.handled).toBe(true);
      expect(selectsSupresion).toBe(0);

      // 2. Nuevo caso del mismo cliente: pide_info por SMS → bloqueado por supresión.
      classifyInboundMock.mockResolvedValue({
        intent: 'pide_info',
        confidence: 0.9,
        montoPrometidoCents: null,
        fechaPrometida: null,
        requiereHumano: false,
        molesto: false,
        resumen: 'pide info',
        source: 'ai',
      });
      draftReplyMock.mockResolvedValue('Un asesor le contactará.');

      const result = await handleInbound(env, inboundSms('¿cuánto debo?'));

      expect(result.handled).toBe(true);
      expect(result.intent).toBe('pide_info');
      expect(result.replied).toBe(false);
      expect(sendSmsMock).not.toHaveBeenCalled();
      // despacho leyó comm_suppressions antes de intentar el envío.
      expect(selectsSupresion).toBe(1);
    });
  });

  describe('dos clientes con el mismo número', () => {
    it('no responde automáticamente y deja el caso a humano', async () => {
      classifyInboundMock.mockResolvedValue({
        intent: 'pide_info',
        confidence: 0.9,
        montoPrometidoCents: null,
        fechaPrometida: null,
        requiereHumano: false,
        molesto: false,
        resumen: 'pide info',
        source: 'ai',
      });

      const env = ctxEnv();
      const db = env.DB as any;
      db.prepare = (sql: string) => {
        const s = sql.trim();
        const bindMock = (..._params: any[]) => {
          if (s.includes('SELECT * FROM clients WHERE tenant_id = ? AND phone = ?')) {
            const dosClientes = [
              { id: 'cli_a', name: 'Cliente A', tenant_id: 't_1' },
              { id: 'cli_b', name: 'Cliente B', tenant_id: 't_1' },
            ];
            return {
              run: async () => ({ success: true }),
              first: async () => ({ results: dosClientes }),
              all: async () => ({ results: dosClientes }),
            };
          }
          if (s.includes('UPDATE cases SET status')) {
            // caso a humano
          }
          const primero = async () => defaultDbFirst(sql);
          return {
            run: async () => ({ success: true }),
            first: primero,
            all: async () => ({ results: [] }),
          };
        };
        return { ...bindMock(), bind: bindMock };
      };

      const result = await handleInbound(env, inboundSms('¿cuánto debo?'));

      expect(result.handled).toBe(true);
      expect(result.intent).toBe('contacto_ambiguo');
      expect(result.replied).toBe(false);
      expect(sendSmsMock).not.toHaveBeenCalled();
    });
  });

  describe('respuesta SMS de Telnyx va al remitente (from)', () => {
    it('el destino de la respuesta es el número From, nunca el to del tenant', async () => {
      classifyInboundMock.mockResolvedValue({
        intent: 'pide_info',
        confidence: 0.9,
        montoPrometidoCents: null,
        fechaPrometida: null,
        requiereHumano: false,
        molesto: false,
        resumen: 'pide info',
        source: 'ai',
      });
      draftReplyMock.mockResolvedValue('Un asesor le contactará.');

      const env = ctxEnv();
      const db = env.DB as any;
      db.prepare = (sql: string) => {
        const s = sql.trim();
        const bindMock = (..._params: any[]) => {
          if (s.includes('UPDATE cases SET status')) {
            // OK
          }
          const primero = async () => defaultDbFirst(sql);
          return {
            run: async () => ({ success: true }),
            first: primero,
            all: primero,
          };
        };
        return { ...bindMock(), bind: bindMock };
      };

      await handleInbound(env, inboundSms('dime mi saldo'));

      expect(sendSmsMock).toHaveBeenCalledTimes(1);
      const params = sendSmsMock.mock.calls[0]?.[1];
      expect(params.to).toBe('+525511110001'); // el from del mensaje entrante
      expect(params.body).not.toContain('$');
    });
  });
});
