/**
 * Ítem 10: un caso en estado 'human' no recibe mensajes automáticos.
 * processCase debe retornar temprano sin llamar al punto de salida legal.
 */

import { describe, expect, it, vi } from 'vitest';
import { processCase } from '../src/orquestacion/consumidor';
import { enviarConCumplimiento } from '../src/legal/despacho';
import type { TenantContext } from '../src/tenancy/types';
import type { Env } from '../src/types/env';

vi.mock('../src/legal/despacho', () => ({
  enviarConCumplimiento: vi.fn(async () => ({
    enviado: true,
    sendResult: { ok: true, providerId: 'p', error: null },
    message: null,
  })),
}));

const enviarSpy = enviarConCumplimiento as ReturnType<typeof vi.fn>;

function ctxEnv(): Env {
  return {
    DB: {
      prepare: () => ({
        bind: () => ({
          run: async () => ({ success: true }),
          first: async () => null,
          all: async () => ({ results: [] }),
        }),
      }),
    },
    KV: { delete: async () => undefined, put: async () => undefined, get: async () => null },
  } as unknown as Env;
}

function tenantContext(): TenantContext {
  return {
    env: ctxEnv(),
    tenantId: 't_1',
    tenant: {
      id: 't_1',
      config_mode: 'db',
      razon_social: 'Tenant de prueba',
      condusef_registro: 'REDECO-001',
    },
    config: {
      razonSocial: 'Tenant de prueba',
      condusef: 'REDECO-001',
      dominiosPermitidos: [],
      horaInicio: 8,
      horaFin: 22,
      maxContactos24h: 3,
      montoToleranciaCents: 0,
      horarioEnRespuestas: false,
      tz: 'America/Mexico_City',
      dryRun: false,
    },
    channels: [],
    principal: { kind: 'platform', actorId: 'a', role: 'super_admin', tenantId: 't_1', scopes: new Set<string>() },
  } as unknown as TenantContext;
}

describe('consumidor: caso en humano no se envía (ítem 10)', () => {
  it('processCase de un caso en status human no llama a enviarConCumplimiento', async () => {
    enviarSpy.mockClear();

    const db = (tenantContext().env as any).DB;
    const origPrepare = db.prepare;
    db.prepare = (sql: string) => {
      const s = sql.trim();
      const bindMock = (..._params: any[]) => {
        if (s.includes('FROM cases WHERE')) {
          return {
            run: async () => ({ success: true }),
            first: async () => ({
              id: 'cas_human',
              client_id: 'cli_1',
              status: 'human',
              amount_cents: 1000,
              tenant_id: 't_1',
              score_band: 'medio',
            }),
            all: async () => ({ results: [] }),
          };
        }
        return origPrepare(s);
      };
      return { ...bindMock(), bind: bindMock };
    };

    const ctx = tenantContext();
    await processCase(ctx, { caseId: 'cas_human', client_id: 'cli_1' } as any, {} as any);

    expect(enviarSpy).not.toHaveBeenCalled();
  });
});
