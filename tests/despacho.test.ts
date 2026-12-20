import { describe, expect, it, vi, type Mock } from 'vitest';
import { enviarConCumplimiento } from '../src/legal/despacho';
import { adapters } from '../src/channels';
import { recordMessage } from '../src/services/mensajes';
import type { Env } from '../src/types/env';
import type { TenantContext } from '../src/tenancy/types';
import type { ChannelName } from '../src/channels/types';

vi.mock('../src/channels', () => ({
  adapters: {
    whatsapp: { send: vi.fn(async () => ({ ok: true, providerId: 'prov_1', error: null })) },
    sms: { send: vi.fn(async () => ({ ok: true, providerId: 'prov_1', error: null })) },
    email: { send: vi.fn(async () => ({ ok: true, providerId: 'prov_1', error: null })) },
  },
  testChannelConnectivity: vi.fn(),
}));

vi.mock('../src/services/mensajes', () => ({
  countContactos24h: vi.fn(async () => 0),
  countSentForCase: vi.fn(async () => 0),
  recordMessage: vi.fn(async () => ({ id: 'msg_1', case_id: 'cas_1' } as any)),
}));

const sendSpy = adapters.whatsapp.send as unknown as Mock;
const emailSpy = adapters.email.send as unknown as Mock;
const recordMessageSpy = recordMessage as unknown as Mock;

function ctxEnv(contactoSuprimido?: string): Env {
  return {
    DB: {
      prepare: (sql: string) => {
        const s = sql.trim();
        const bindMock = (..._params: any[]) => {
          const primero = async () => {
            if (s.includes('FROM comm_suppressions') && contactoSuprimido && _params[1] === contactoSuprimido) {
              return { id: `supp_t_1_${contactoSuprimido}_blocked` };
            }
            return null;
          };
          return {
            run: async () => ({ success: true }),
            first: primero,
            all: async () => ({ results: [] }),
          };
        };
        return { ...bindMock(), bind: bindMock };
      },
    },
    KV: { delete: async () => undefined },
  } as unknown as Env;
}

function tenantContext(contactoSuprimido?: string): TenantContext {
  return {
    env: ctxEnv(contactoSuprimido),
    tenantId: 't_1',
    tenant: { id: 't_1', config_mode: 'db', razon_social: 'Arkangel S.A. de C.V.', condusef_registro: 'REDECO-001' },
    config: {
      razonSocial: 'Arkangel S.A. de C.V.',
      condusef: 'REDECO-001',
      dominiosPermitidos: [],
      horaInicio: 8,
      horaFin: 22,
      maxContactos24h: 3,
      montoToleranciaCents: 0,
      horarioEnRespuestas: true,
      tz: 'America/Mexico_City',
      dryRun: false,
    },
    channels: [],
    principal: { kind: 'platform', actorId: 'a', role: 'super_admin', tenantId: 't_1', scopes: new Set<string>() },
  } as unknown as TenantContext;
}

function intento(overrides: Partial<Parameters<typeof enviarConCumplimiento>[1]> = {}) {
  return {
    canal: 'whatsapp' as ChannelName,
    mensaje: 'Hola, le escribe Arkangel.',
    destinatario: '+525511110001',
    clienteId: 'cli_1',
    clienteNombre: 'Juan Perez',
    telefono: '+525511110001',
    email: null,
    montoCents: 1000,
    ...overrides,
  };
}

describe('despacho: punto único de salida legal', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sendSpy.mockResolvedValue({ ok: true, providerId: 'prov_1', error: null });
    recordMessageSpy.mockResolvedValue({ id: 'msg_1', case_id: 'cas_1' } as any);
  });

  it('envía y registra cuando el veredicto permite', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, intento());

    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.ok).toBe(true);
    expect(resultado.veredicto.permitido).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('sanea un mensaje con amenaza: el texto sucio no sale y se registra la violación', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      mensaje: 'Hola Juan, te vamos a embargar mañana si no pagas tu saldo.',
    });

    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const cuerpoEnviado = sendSpy.mock.calls[0]?.[1]?.body as string;
    expect(cuerpoEnviado.toLowerCase()).not.toContain('embargar');
    expect(resultado.veredicto.permitido).toBe(true);
    expect(resultado.veredicto.violaciones.map((v) => v.reglaId)).toContain('2.1');
  });

  it('sanea un mensaje con link acortado: el link no sale y se registra la violación', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      mensaje: 'Paga aquí https://bit.ly/3xyz tu saldo pendiente.',
    });

    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const cuerpoEnviado = sendSpy.mock.calls[0]?.[1]?.body as string;
    expect(cuerpoEnviado).not.toContain('bit.ly');
    expect(resultado.veredicto.permitido).toBe(true);
    expect(resultado.veredicto.violaciones.map((v) => v.reglaId)).toContain('3.1');
  });

  it('bloquea cobro con monto superior al contrato (4.2) sin enviar', async () => {
    const contrato = { monto_pactado_cents: 10000, clabe: '012000000000000001' };
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      mensaje: 'Su saldo es de $15,000.00.',
      montoCents: 150000,
      contrato: contrato as any,
      fechaVencimiento: '2026-12-01',
    });

    expect(resultado.enviado).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(resultado.veredicto.permitido).toBe(false);
    expect(resultado.veredicto.violaciones.map((v) => v.reglaId)).toContain('4.2');
  });

  it('perfil comunicacion: bloquea contenido de cobranza (6.1) sin enviar', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'comunicacion',
      mensaje: 'Hola, le recordamos que tiene un saldo pendiente de $8,450.00.',
    });

    expect(resultado.enviado).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(resultado.veredicto.permitido).toBe(false);
    expect(resultado.veredicto.bloqueadoPor).toBe('6.1');
    expect(resultado.veredicto.violaciones.map((v) => v.reglaId)).toContain('6.1');
  });

  it('perfil comunicacion: permite aviso sin contenido de cobranza', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'comunicacion',
      mensaje: '¡Hola! Tu pedido #ORD-8812 ha sido confirmado. ¡Gracias por tu compra!',
    });

    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.ok).toBe(true);
    expect(resultado.message).toBeNull();
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  // Ítem 5: recordMessage solo se escribe cuando hay caseId; el perfil
  // 'comunicacion' no escribe en messages (ya queda en comm_envios).
  it('perfil cobranza con caseId escribe en messages', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'cobranza',
      caseId: 'cas_1',
    });

    expect(resultado.enviado).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(resultado.message).not.toBeNull();
  });

  // Ítem 7: dryRun ─ si ctx.config.dryRun o intento.dryRun es true, no se envía.
  it('dryRun del ctx.config impide el envío al proveedor', async () => {
    const ctx = tenantContext();
    ctx.config.dryRun = true;
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'cobranza',
      caseId: 'cas_1',
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.providerId).toBe('dry_run');
  });

  it('dryRun del intento gana sobre el ctx y no envía', async () => {
    const ctx = tenantContext();
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'cobranza',
      caseId: 'cas_1',
      dryRun: true,
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.providerId).toBe('dry_run');
  });

  // Ítem 6: plantilla de WhatsApp se pasa al adaptador.
  it('perfil cobranza con template WhatsApp la envía al adaptador', async () => {
    const ctx = tenantContext();
    await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'cobranza',
      caseId: 'cas_1',
      canal: 'whatsapp',
      template: { name: 'order_confirmation_v1', lang: 'es_MX', components: [] },
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const args = sendSpy.mock.calls[0]?.[1] as any;
    expect(args.template).toEqual({
      name: 'order_confirmation_v1',
      lang: 'es_MX',
      components: [],
    });
  });

  // Ítem 1 (regresión): `dryRun: false` explícito (campaign runner / /comunicacion/send
  // cuando el payload no trae dry_run) no anula ctx.config.dryRun = true.
  it('tenant con dry_run = 1 no envía aunque el intento diga dryRun: false', async () => {
    const ctx = tenantContext();
    ctx.config.dryRun = true;
    const resultado = await enviarConCumplimiento(ctx, {
      ...intento(),
      perfil: 'cobranza',
      caseId: 'cas_1',
      dryRun: false,
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(resultado.enviado).toBe(true);
    expect(resultado.sendResult?.providerId).toBe('dry_run');
  });

  // Ítem 2: contacto suprimido ("número equivocado") — no se envía por ese número
  // en ningún perfil; sí por otro canal/contacto no suprimido.
  it('contacto suprimido: bloquea SMS al número suprimido y permite email', async () => {
    const ctx = tenantContext('+525511110001');

    const resSms = await enviarConCumplimiento(ctx, {
      ...intento(),
      canal: 'sms',
      destinatario: '+525511110001',
      telefono: '+525511110001',
    });

    expect(resSms.enviado).toBe(false);
    expect(resSms.veredicto.permitido).toBe(false);
    expect(resSms.veredicto.bloqueadoPor).toBe('suprimido');
    expect(sendSpy).not.toHaveBeenCalled();

    vi.resetAllMocks();
    emailSpy.mockResolvedValue({ ok: true, providerId: 'prov_1', error: null });

    const resEmail = await enviarConCumplimiento(ctx, {
      ...intento(),
      canal: 'email',
      destinatario: 'juan.perez@ejemplo.com',
      telefono: null,
      email: 'juan.perez@ejemplo.com',
    });

    expect(resEmail.enviado).toBe(true);
    expect(resEmail.veredicto.permitido).toBe(true);
    expect(emailSpy).toHaveBeenCalledTimes(1);
  });
});
