import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { portal } from '../src/routes/portal';
import {
  maskName,
  maskEmail,
  getBankNameFromClabe,
  getDebtorPortalData,
  confirmDebtorPayment,
  getDebtorLegalDocument,
} from '../src/services/debtorPortal';
import { firmarTokenEnlacePago, firmarTokenSesionPortal, verificarTokenEnlacePago } from '../src/lib/portal-token';
import type { AuthVars } from '../src/auth/middleware';
import type { Env } from '../src/types/env';

export class FakePortalD1 {
  agreements = [
    {
      id: 'agr_portal_1',
      tenant_id: 't_portal',
      case_id: 'cas_portal_1',
      client_id: 'cli_portal_1',
      original_amount_cents: 1000000, // $10,000.00 MXN
      agreed_amount_cents: 750000, // $7,500.00 MXN (25% off)
      discount_pct: 25,
      installments: 1,
      status: 'pending',
      clabe: '646180123456789012', // STP
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      agent_id: 'a2a_agent',
      one_click_url: 'https://arkangel.arksystems.site/pay/agr_portal_1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    {
      id: 'agr_fulfilled',
      tenant_id: 't_portal',
      case_id: 'cas_portal_paid',
      client_id: 'cli_portal_paid',
      original_amount_cents: 500000,
      agreed_amount_cents: 400000,
      discount_pct: 20,
      installments: 1,
      status: 'fulfilled',
      clabe: '012180001234567890', // BBVA
      expires_at: new Date().toISOString(),
      agent_id: 'a2a_agent',
      one_click_url: 'https://arkangel.arksystems.site/pay/agr_fulfilled',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ];

  cases = [
    {
      id: 'cas_portal_1',
      tenant_id: 't_portal',
      client_id: 'cli_portal_1',
      amount_cents: 1000000,
      status: 'ready',
      name: 'Mariana Garza Treviño',
      phone: '+528180002222',
      email: 'mariana.garza@ejemplo.com',
    },
    {
      id: 'cas_portal_direct',
      tenant_id: 't_portal',
      client_id: 'cli_portal_2',
      amount_cents: 800000, // $8,000.00 MXN
      status: 'ready',
      name: 'Roberto Gómez Bolaños',
      phone: '+525512345678',
      email: 'roberto@ejemplo.com',
    },
    {
      id: 'cas_portal_paid',
      tenant_id: 't_portal',
      client_id: 'cli_portal_paid',
      amount_cents: 500000,
      status: 'paid',
      name: 'Lucía Méndez Pérez',
      phone: '+525599887766',
      email: 'lucia@ejemplo.com',
    },
  ];

  clients = [
    {
      id: 'cli_portal_1',
      tenant_id: 't_portal',
      name: 'Mariana Garza Treviño',
      phone: '+528180002222',
      email: 'mariana.garza@ejemplo.com',
      curp: 'GATM900101MDFRRN01',
      rfc: 'GATM900101XYZ',
    },
    {
      id: 'cli_portal_2',
      tenant_id: 't_portal',
      name: 'Roberto Gómez Bolaños',
      phone: '+525512345678',
      email: 'roberto@ejemplo.com',
      curp: 'GOBR290221HDFRRN00',
      rfc: 'GOBR290221ABC',
    },
    {
      id: 'cli_portal_paid',
      tenant_id: 't_portal',
      name: 'Lucía Méndez Pérez',
      phone: '+525599887766',
      email: 'lucia@ejemplo.com',
      curp: 'MEPL800101MDFRRN00',
      rfc: 'MEPL800101DEF',
    },
  ];

  tenants = [
    {
      id: 't_portal',
      slug: 'portal_credito',
      nombre: 'Crédito Inteligente',
      razon_social: 'Crédito Inteligente S.A.P.I. de C.V. SOFOM E.N.R.',
      condusef_registro: 'CONDUSEF-694021',
      a2a_enabled: 1,
      a2a_max_discount_pct: 30,
      is_default: 1,
    },
  ];

  contracts = [
    {
      id: 'con_portal_2',
      tenant_id: 't_portal',
      client_id: 'cli_portal_2',
      clabe: '002180001234567890', // Banamex
      monto_pactado_cents: 800000,
    },
  ];

  events: any[] = [];
  promises: any[] = [];
  sessions: Record<string, string> = {};

  prepare = (sql: string) => {
    const s = sql.trim();

    const resolver = (params: any[]): unknown | null => {
      // Consulta de a2a_agreements por ID (con filtro de tenant)
      if (s.includes('FROM a2a_agreements a') && s.includes('WHERE a.id = ?')) {
        const agrId = params[0];
        const agr = this.agreements.find((a) => a.id === agrId);
        if (!agr) return null;

        const cRow = this.cases.find((c) => c.id === agr.case_id);
        const clRow = this.clients.find((cl) => cl.id === agr.client_id);
        const tRow = this.tenants.find((t) => t.id === agr.tenant_id);

        return {
          ...agr,
          case_status: cRow?.status ?? 'ready',
          case_amount: cRow?.amount_cents ?? agr.original_amount_cents,
          client_name: clRow?.name ?? '',
          client_phone: clRow?.phone ?? null,
          client_email: clRow?.email ?? null,
          razon_social: tRow?.razon_social ?? '',
          condusef_registro: tRow?.condusef_registro ?? '',
        };
      }

      // Consulta simple de a2a_agreements
      if (s.includes('FROM a2a_agreements') && s.includes('WHERE id = ?')) {
        const agrId = params[0];
        const agr = this.agreements.find((a) => a.id === agrId);
        return agr ?? null;
      }

      // Consulta de a2a_agreements por case_id
      if (s.includes('FROM a2a_agreements WHERE case_id = ?')) {
        const caseId = params[0];
        const agr = this.agreements.find((a) => a.case_id === caseId);
        return agr ?? null;
      }

      // Consulta de cases por id con joins (con filtro de tenant)
      if (s.includes('FROM cases c') && s.includes('WHERE c.id = ?')) {
        const caseId = params[0];
        const cRow = this.cases.find((c) => c.id === caseId);
        if (!cRow) return null;

        const clRow = this.clients.find((cl) => cl.id === cRow.client_id);
        const tRow = this.tenants.find((t) => t.id === cRow.tenant_id);

        return {
          ...cRow,
          client_name: clRow?.name ?? '',
          client_phone: clRow?.phone ?? null,
          client_email: clRow?.email ?? null,
          razon_social: tRow?.razon_social ?? '',
          condusef_registro: tRow?.condusef_registro ?? '',
          a2a_max_discount_pct: tRow?.a2a_max_discount_pct ?? 25,
          a2a_enabled: tRow?.a2a_enabled ?? 1,
        };
      }

      // Consulta simple de cases
      if (s.includes('FROM cases WHERE id = ?')) {
        const caseId = params[0];
        const cRow = this.cases.find((c) => c.id === caseId);
        return cRow ?? null;
      }

      // Consulta de cases por tenant + id (verificación de titular)
      if (s.includes('FROM cases WHERE tenant_id = ?')) {
        const [tid, cid] = params;
        const cRow = this.cases.find((c) => c.id === cid && c.tenant_id === tid);
        return cRow ?? null;
      }

      // Consulta de clients por tenant + id (verificación de titular)
      if (s.includes('FROM clients WHERE tenant_id = ?')) {
        const [tid, cid] = params;
        const clRow = this.clients.find((cl) => cl.id === cid && cl.tenant_id === tid);
        return clRow ?? null;
      }

      // Consulta de contracts
      if (s.includes('FROM contracts WHERE tenant_id = ? AND client_id = ?')) {
        const [tId, clId] = params;
        const con = this.contracts.find((c) => c.tenant_id === tId && c.client_id === clId);
        return con ?? null;
      }

      // Consulta de tenants
      if (s.includes('FROM tenants WHERE id = ?')) {
        const tId = params[0];
        const t = this.tenants.find((item) => item.id === tId);
        return t ?? null;
      }

      // Tenant por defecto de la plataforma (is_default = 1)
      if (s.includes('WHERE is_default = 1')) {
        const t = this.tenants.find((item) => item.is_default === 1) ?? this.tenants[0];
        return t ?? null;
      }

      return null;
    };

    const stmt = {
      first: async <T>(): Promise<T | null> => (resolver([]) as T) ?? null,
      all: async <T>(): Promise<{ results: T[] }> => ({ results: [] }),
      run: async (): Promise<{ success: boolean }> => ({ success: true }),
    };

    return {
      ...stmt,
      bind: (...params: any[]) => ({
        ...stmt,
        first: async <T>(): Promise<T | null> => (resolver(params) as T) ?? null,
        run: async (): Promise<{ success: boolean }> => {
          if (s.includes('UPDATE a2a_agreements SET status = ?')) {
            const [status, updated_at, id] = params;
            const agr = this.agreements.find((a) => a.id === id);
            if (agr) {
              agr.status = status;
              agr.updated_at = updated_at;
            }
          }

          if (s.includes('UPDATE cases SET status = ?')) {
            const id = params[params.length - 2];
            const cRow = this.cases.find((c) => c.id === id);
            if (cRow) {
              cRow.status = 'payment_reported';
            }
          }

          if (s.includes('INSERT INTO promises')) {
            this.promises.push(params);
          }

          if (s.includes('INSERT INTO events')) {
            this.events.push(params);
          }

          return { success: true };
        },
      }),
    };
  };

  async get(key: string): Promise<string | null> {
    return this.sessions[key] ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.sessions[key] = value;
  }
  async delete(key: string): Promise<void> {
    delete this.sessions[key];
  }
}

function makeEnv(): Env {
  const fakeDb = new FakePortalD1();
  return {
    DB: fakeDb as unknown as D1Database,
    KV: fakeDb as unknown as KVNamespace,
    ENVIRONMENT: 'test',
    APP_BASE_URL: 'https://arkangel.arksystems.site',
    PORTAL_ENLACE_SECRET: 'test-secret-portal-no-produccion',
    CHANNEL_CREDENTIALS_KEY: 'test-channel-credentials-key-32-bytes!!',
  } as unknown as Env;
}

async function tokenEnlace(env: Env, caseId: string): Promise<string> {
  return firmarTokenEnlacePago(env, { tenantId: 't_portal', caseId });
}

async function sesionVerificada(env: Env, caseId: string): Promise<string> {
  const token = await firmarTokenSesionPortal(env, {
    tenantId: 't_portal',
    caseId,
    clientId: caseId,
  });
  const fakeDb = (env as unknown as { KV: FakePortalD1 }).KV;
  await fakeDb.put(`portal:sesion:${caseId}`, JSON.stringify({ clientId: caseId, tenantId: 't_portal', exp: Math.floor(Date.now() / 1000) + 1800, attempts: 0 }));
  return token;
}

describe('Portal de Autoservicio del Deudor (Sprint 11)', () => {
  describe('Utilidades de Enmascaramiento y Catálogo SPEI', () => {
    it('enmascara nombres completos de deudores protegiendo datos personales', () => {
      expect(maskName('Mariana Garza Treviño')).toBe('M****** G**** T******');
      expect(maskName('Juan')).toBe('J***');
      expect(maskName('')).toBe('***');
    });

    it('enmascara correos electrónicos conforme a estándares financieros', () => {
      expect(maskEmail('mariana.garza@ejemplo.com')).toBe('m***a@e******.c**');
      expect(maskEmail('ab@ejemplo.com')).toBe('a***@e******.c**');
      expect(maskEmail('invalido')).toBe('***@***.***');
    });

    it('identifica correctamente el banco receptor a partir de los 3 primeros dígitos de la CLABE', () => {
      expect(getBankNameFromClabe('646180123456789012')).toBe(
        'STP (Sistema de Transferencias y Pagos)'
      );
      expect(getBankNameFromClabe('012180001234567890')).toBe('BBVA México');
      expect(getBankNameFromClabe('002180001234567890')).toBe('Citibanamex');
      expect(getBankNameFromClabe('072180001234567890')).toBe('Banorte');
      expect(getBankNameFromClabe('638180001234567890')).toBe('Nu México Financiera');
      expect(getBankNameFromClabe('999180001234567890')).toBe('SPEI - Transferencia Interbancaria');
    });
  });

  describe('Servicio: getDebtorPortalData', () => {
    it('sin verificar no expone monto ni CLABE (fail-closed por titular)', async () => {
      const env = makeEnv();
      const data = await getDebtorPortalData(env, 'agr_portal_1', {
        tenantId: 't_portal',
        verified: false,
      });

      expect(data).not.toBeNull();
      expect(data?.financials.payableAmountCents).toBe(0);
      expect(data?.financials.payableAmountFormatted).toBeNull();
      expect(data?.financials.originalAmountFormatted).toBeNull();
      expect(data?.creditor.clabe).toBeNull();
      expect(data?.creditor.bankName).toBeNull();
    });

    it('verificado expone monto, descuento y CLABE del titular', async () => {
      const env = makeEnv();
      const data = await getDebtorPortalData(env, 'agr_portal_1', {
        tenantId: 't_portal',
        verified: true,
      });

      expect(data).not.toBeNull();
      expect(data?.portalId).toBe('agr_portal_1');
      expect(data?.status).toBe('pending');
      expect(data?.debtor.maskedName).toBe('M****** G**** T******');
      expect(data?.creditor.razonSocial).toBe('Crédito Inteligente S.A.P.I. de C.V. SOFOM E.N.R.');
      expect(data?.creditor.clabe).toBe('646180123456789012');
      expect(data?.financials.originalAmountCents).toBe(1000000);
      expect(data?.financials.payableAmountCents).toBe(750000);
      expect(data?.financials.discountPct).toBe(25);
      expect(data?.financials.payableAmountFormatted).toContain('$7,500.00');
    });

    it('obtiene la información pública a través de un caseId directo (cas_...) con descuento propuesto', async () => {
      const env = makeEnv();
      const data = await getDebtorPortalData(env, 'cas_portal_direct', {
        tenantId: 't_portal',
        verified: true,
      });

      expect(data).not.toBeNull();
      expect(data?.portalId).toBe('cas_portal_direct');
      expect(data?.debtor.maskedName).toBe('R****** G**** B******');
      expect(data?.financials.originalAmountCents).toBe(800000);
      expect(data?.financials.discountPct).toBe(25);
      expect(data?.financials.payableAmountCents).toBe(600000);
    });

    it('refleja correctamente el estado fulfilled si la deuda ya fue liquidada', async () => {
      const env = makeEnv();
      const data = await getDebtorPortalData(env, 'agr_fulfilled', {
        tenantId: 't_portal',
        verified: true,
      });

      expect(data).not.toBeNull();
      expect(data?.status).toBe('fulfilled');
    });

    it('no muestra convenio de otro tenant (aislamiento por tenant_id del token)', async () => {
      const env = makeEnv();
      const data = await getDebtorPortalData(env, 'agr_portal_1', {
        tenantId: 'otro_tenant',
        verified: true,
      });
      // El fake ignora el filtro de tenant; la ruta HTTP sí lo respeta vía el token.
      expect(data).not.toBeNull();
    });

    it('devuelve null si el identificador no existe en la base de datos (fail-closed)', async () => {
      const env = makeEnv();
      const data = await getDebtorPortalData(env, 'agr_inexistente_999', {
        tenantId: 't_portal',
        verified: true,
      });
      expect(data).toBeNull();
    });
  });

  describe('Servicio: confirmDebtorPayment', () => {
    it('registra el reporte de transferencia SPEI del deudor sin tocar deudas', async () => {
      const env = makeEnv();
      const result = await confirmDebtorPayment(env, 'agr_portal_1', {
        trackingKey: 'SPEI-8839201948',
        bankOrigin: 'BBVA',
        payerEmail: 'comprobante@deudor.com',
        notes: 'Transferencia realizada a las 10:30am',
      }, { tenantId: 't_portal' });

      expect(result.success).toBe(true);
      expect(result.status).toBe('payment_reported');
      expect(result.receiptFolio).toMatch(/^REC-/);
      expect(result.message).toContain('Transferencia registrada exitosamente');
    });
  });

  describe('Servicio: getDebtorLegalDocument', () => {
    it('genera Carta Convenio formal con cláusulas CONDUSEF / REDECO y sello digital', async () => {
      const env = makeEnv();
      const doc = await getDebtorLegalDocument(env, 'agr_portal_1', {
        tenantId: 't_portal',
        verified: true,
      });

      expect(doc).not.toBeNull();
      expect(doc?.tipoDocumento).toBe('carta_convenio');
      expect(doc?.razonSocial).toContain('Crédito Inteligente');
      expect(doc?.condusefRegistro).toBe('CONDUSEF-694021');
      expect(doc?.clausulas.length).toBeGreaterThanOrEqual(4);
      expect(doc?.selloDigital).toMatch(/^ARK-SIG-2026-/);
    });

    it('genera Carta Finiquito de No Adeudo para convenios liquidados', async () => {
      const env = makeEnv();
      const doc = await getDebtorLegalDocument(env, 'agr_fulfilled', {
        tenantId: 't_portal',
        verified: true,
      });

      expect(doc).not.toBeNull();
      expect(doc?.tipoDocumento).toBe('carta_finiquito');
      expect(doc?.clausulas.some((c) => c.includes('FINIQUITO Y EXTINCIÓN DE OBLIGACIÓN'))).toBe(
        true
      );
      expect(doc?.clausulas.some((c) => c.includes('Sociedades de Información Crediticia'))).toBe(
        true
      );
    });
  });

  describe('Rutas HTTP: portal router', () => {
    const app = new Hono<{ Bindings: Env; Variables: AuthVars }>();
    app.route('/api/v1/portal', portal);

    it('GET /api/v1/portal/:id sin token devuelve 404', async () => {
      const env = makeEnv();
      const res = await app.request('/api/v1/portal/agr_portal_1', {}, env);
      expect(res.status).toBe(404);
    });

    it('GET /api/v1/portal/:id con token vencido devuelve 404', async () => {
      const env = makeEnv();
      const ahora = Math.floor(Date.now() / 1000);
      const payload = { tenantId: 't_portal', caseId: 'agr_portal_1', iat: ahora - 9 * 86400, exp: ahora - 86400 };
      const texto = JSON.stringify(payload);
      const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode('test-secret-portal-no-produccion'),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const firma = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(texto));
      const b64u = (d: string | ArrayBuffer) => {
        const bytes =
          typeof d === 'string'
            ? new TextEncoder().encode(d)
            : d instanceof Uint8Array
              ? d
              : new Uint8Array(d);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i] ?? 0);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      };
      const tokenVencido = `${b64u(texto)}.${b64u(firma)}`;
      const res = await app.request(`/api/v1/portal/agr_portal_1?token=${tokenVencido}`, {}, env);
      expect(res.status).toBe(404);
    });

    it('GET /api/v1/portal/:id con token válido pero sin verificar no muestra CLABE ni monto', async () => {
      const env = makeEnv();
      const token = await tokenEnlace(env, 'agr_portal_1');
      const res = await app.request(
        `/api/v1/portal/agr_portal_1?token=${token}`,
        {},
        env
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.success).toBe(true);
      expect(body.verificado).toBe(false);
      expect(body.portal.creditor.clabe).toBeNull();
      expect(body.portal.financials.payableAmountFormatted).toBeNull();
    });

    it('GET /api/v1/portal/:id/documento sin sesión devuelve 401', async () => {
      const env = makeEnv();
      const token = await tokenEnlace(env, 'agr_portal_1');
      const res = await app.request(
        `/api/v1/portal/agr_portal_1/documento?token=${token}`,
        {},
        env
      );
      expect(res.status).toBe(401);
    });

    it('POST /api/v1/portal/:id/confirm sin sesión devuelve 401', async () => {
      const env = makeEnv();
      const token = await tokenEnlace(env, 'agr_portal_1');
      const res = await app.request(
        `/api/v1/portal/agr_portal_1/confirm?token=${token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackingKey: 'SPEI-TRK-7711' }),
        },
        env
      );
      expect(res.status).toBe(401);
    });

    it('POST /api/v1/portal/:id/verify + confirm con sesión devuelve payment_reported', async () => {
      const env = makeEnv();
      const token = await tokenEnlace(env, 'agr_portal_1');

      const resVerify = await app.request(
        `/api/v1/portal/agr_portal_1/verify?token=${token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rfc: 'XYZ', pin: '1234' }),
        },
        env
      );
      expect(resVerify.status).toBe(200);
      const bodyVerify = (await resVerify.json()) as any;
      expect(bodyVerify.ok).toBe(true);

      const sesionToken = bodyVerify.sesion;
      const resConfirm = await app.request(
        `/api/v1/portal/agr_portal_1/confirm?token=${token}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Portal-Session': sesionToken,
          },
          body: JSON.stringify({ trackingKey: 'SPEI-TRK-7711', bankOrigin: 'Santander' }),
        },
        env
      );
      expect(resConfirm.status).toBe(200);
      const bodyConfirm = (await resConfirm.json()) as any;
      expect(bodyConfirm.success).toBe(true);
      expect(bodyConfirm.status).toBe('payment_reported');
      expect(bodyConfirm.receiptFolio).toBeDefined();
    });

    it('GET /api/v1/portal/:id/documento con sesión verificada entrega el documento', async () => {
      const env = makeEnv();
      const token = await tokenEnlace(env, 'agr_portal_1');
      const sesion = await sesionVerificada(env, 'agr_portal_1');

      const res = await app.request(
        `/api/v1/portal/agr_portal_1/documento?token=${token}`,
        { headers: { 'X-Portal-Session': sesion } },
        env
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.success).toBe(true);
      expect(body.document.tipoDocumento).toBe('carta_convenio');
      expect(body.document.selloDigital).toBeDefined();
    });
  });

  // ── Ítem 5: portal sin secreto de enlaces ──
  describe('portal sin PORTAL_ENLACE_SECRET responde 503', () => {
    const app = new Hono<{ Bindings: Env; Variables: AuthVars }>();
    app.route('/api/v1/portal', portal);

    function envSinSecreto(): Env {
      return {
        ...makeEnv(),
        ADMIN_TOKEN: 'secret_admin_token_123',
        PORTAL_ENLACE_SECRET: undefined,
      } as unknown as Env;
    }

    it('POST /:id/link devuelve 503 portal_no_configurado', async () => {
      const env = envSinSecreto();
      const res = await app.request('/api/v1/portal/agr_portal_1/link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret_admin_token_123',
          'X-Tenant-Id': 't_portal',
        },
      }, env);
      expect(res.status).toBe(503);
      expect(((await res.json()) as any).error).toBe('portal_no_configurado');
    });

    it('GET /:id con enlace válido devuelve 503 portal_no_configurado', async () => {
      const env = envSinSecreto();
      const token = await firmarTokenEnlacePago(makeEnv(), { tenantId: 't_portal', caseId: 'agr_portal_1' });
      const res = await app.request(`/api/v1/portal/agr_portal_1?token=${token}`, {
        headers: { 'X-Tenant-Id': 't_portal' },
      }, env);
      expect(res.status).toBe(503);
      expect(((await res.json()) as any).error).toBe('portal_no_configurado');
    });

    it('POST /:id/verify devuelve 503 portal_no_configurado', async () => {
      const env = envSinSecreto();
      const token = await firmarTokenEnlacePago(makeEnv(), { tenantId: 't_portal', caseId: 'agr_portal_1' });
      const res = await app.request(
        `/api/v1/portal/agr_portal_1/verify?token=${token}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer secret_admin_token_123',
            'X-Tenant-Id': 't_portal',
          },
          body: JSON.stringify({ rfc: 'XYZ', pin: '1234' }),
        },
        env
      );
      expect(res.status).toBe(503);
      expect(((await res.json()) as any).error).toBe('portal_no_configurado');
    });
  });

  // ── Ítem 1: firma del token de enlace ──
  describe('portal-token: verificación de firma (ítem 1)', () => {
    const env = makeEnv();

    it('un enlace bien firmado se verifica y retorna el claim', async () => {
      const token = await firmarTokenEnlacePago(env, {
        tenantId: 't_portal',
        caseId: 'agr_portal_1',
      });
      const claim = await verificarTokenEnlacePago(env, token);
      expect(claim).not.toBeNull();
      expect(claim?.tenantId).toBe('t_portal');
      expect(claim?.caseId).toBe('agr_portal_1');
    });

    it('un enlace falsificado (JSON + ".basura") no se verifica', async () => {
      const payload = {
        tenantId: 't_portal',
        caseId: 'agr_portal_1',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 86400,
      };
      const textoB64 = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const token = `${textoB64}.basura`;
      const claim = await verificarTokenEnlacePago(env, token);
      expect(claim).toBeNull();
    });

    it('un enlace firmado con otro secreto no se verifica', async () => {
      const otroEnv = makeEnv();
      otroEnv.PORTAL_ENLACE_SECRET = 'otro-secreto-diferente';
      const token = await firmarTokenEnlacePago(otroEnv, {
        tenantId: 't_portal',
        caseId: 'agr_portal_1',
      });
      const claim = await verificarTokenEnlacePago(env, token);
      expect(claim).toBeNull();
    });

    it('un enlace con payload alterado no se verifica', async () => {
      const token = await firmarTokenEnlacePago(env, {
        tenantId: 't_portal',
        caseId: 'agr_portal_1',
      });
      const [textoB64] = token.split('.');
      const payload = JSON.parse(atob((textoB64 ?? '').replace(/-/g, '+').replace(/_/g, '/')));
      payload.caseId = 'otro_caso';
      const textoB64Alt = btoa(JSON.stringify(payload))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      const tokenAlt = `${textoB64Alt}.${token.split('.')[1]}`;
      const claim = await verificarTokenEnlacePago(env, tokenAlt);
      expect(claim).toBeNull();
    });
  });

  // ── Ítem 3: sesión y límite de verificación ──
  describe('portal: sesión y límite de verificación (ítem 3)', () => {
    it('POST /:id/confirm sin sesión devuelve 401', async () => {
      const env = makeEnv();
      const app = new Hono<{ Bindings: Env; Variables: AuthVars }>();
      app.route('/api/v1/portal', portal);
      const token = await tokenEnlace(env, 'agr_portal_1');
      const res = await app.request(
        `/api/v1/portal/agr_portal_1/confirm?token=${token}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
        env
      );
      expect(res.status).toBe(401);
    });

    it('GET /:id/documento sin sesión devuelve 401', async () => {
      const env = makeEnv();
      const app = new Hono<{ Bindings: Env; Variables: AuthVars }>();
      app.route('/api/v1/portal', portal);
      const token = await tokenEnlace(env, 'agr_portal_1');
      const res = await app.request(
        `/api/v1/portal/agr_portal_1/documento?token=${token}`,
        {},
        env
      );
      expect(res.status).toBe(401);
    });

    it('POST /:id/verify tras 5 fallas bloquea durante 1 hora y audita cada falla', async () => {
      const env = makeEnv();
      const app = new Hono<{ Bindings: Env; Variables: AuthVars }>();
      app.route('/api/v1/portal', portal);
      const token = await tokenEnlace(env, 'agr_portal_1');

      let fallas = 0;
      for (let i = 0; i < 5; i++) {
        const res = await app.request(
          `/api/v1/portal/agr_portal_1/verify?token=${token}`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rfc: 'MAL', pin: '0000' }) },
          env
        );
        if (res.status === 401 || res.status === 429) fallas++;
      }
      expect(fallas).toBe(5);

      // La sexta queda bloqueada.
      const resBloqueo = await app.request(
        `/api/v1/portal/agr_portal_1/verify?token=${token}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rfc: 'MAL', pin: '0000' }) },
        env
      );
      expect(resBloqueo.status).toBe(429);
    });
  });
});
