/**
 * Orden 4c, punto 3 — Sandbox sin red.
 *
 * Con ENVIRONMENT=sandbox, sendWhatsApp, sendTelnyxSms, sendResendEmail y
 * todas las funciones de voz de telnyxVoice.ts que hablan con Telnyx no
 * llaman a fetch, aunque el tenant tenga dry_run = 0 (dryRun: false) y
 * credenciales completas. Un control con ENVIRONMENT=production demuestra que
 * el espía sí ve la red cuando debe haberla.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Env } from '../src/types/env';
import type { SendParams } from '../src/channels/types';
import { sendWhatsApp } from '../src/channels/whatsapp';
import { sendTelnyxSms } from '../src/channels/telnyx';
import { sendResendEmail } from '../src/channels/resend';
import {
  dialCall,
  answerCall,
  hangupCall,
  transferCall,
  bridgeCall,
  speakCall,
  startRecording,
  startRecordingGoverned,
  startStreamingAudio,
  generateWebRTCCredentials,
  startAIAssistant,
  createOrUpdateTelnyxAssistant,
  createCanacoMeridaAssistant,
  type TelnyxCallConfig,
} from '../src/channels/telnyxVoice';

const CREDENCIALES: SendParams['credentials'] = {
  whatsapp: { api_key: 'wa_key', from_number: '+529991000000', phone_number_id: 'pn_1' },
  sms: { api_key: 'sms_key', messaging_profile_id: 'mp_1', from_number: '+529991000001' },
  email: { api_key: 're_key', from_email: 'cobranza@despacho.mx' },
} as SendParams['credentials'];

const VOZ: TelnyxCallConfig = {
  apiKey: 'tx_key',
  fromNumber: '+529991000002',
  connectionId: 'conn_1',
  assistantId: 'asst_1',
};

const POLITICA = {
  enabled: true,
  announcement: 'Esta llamada se graba.',
  retentionDays: 30,
  consentRequired: false,
  privacyNoticeUrl: 'https://despacho.mx/privacidad',
};

function env(ENVIRONMENT: string): Env {
  // Sin DRY_RUN global: el único freno debe ser el sandbox.
  return { ENVIRONMENT, DRY_RUN: 'false' } as unknown as Env;
}

function params(extra: Partial<SendParams> = {}): SendParams {
  return {
    to: '+529991234567',
    body: 'Recordatorio de pago',
    subject: 'Recordatorio',
    caseId: 'case_1',
    credentials: CREDENCIALES,
    dryRun: false, // tenant con dry_run = 0
    ...extra,
  };
}

/** Todas las operaciones de canal/voz que, fuera de sandbox, harían red. */
const OPERACIONES: Array<[string, (e: Env) => Promise<{ ok: boolean }>]> = [
  ['sendWhatsApp', (e) => sendWhatsApp(e, params())],
  ['sendTelnyxSms', (e) => sendTelnyxSms(e, params())],
  ['sendResendEmail', (e) => sendResendEmail(e, params())],
  ['dialCall', (e) => dialCall(e, { to: '+529991234567' }, VOZ)],
  ['answerCall', (e) => answerCall(e, 'cc_1', undefined, VOZ)],
  ['hangupCall', (e) => hangupCall(e, 'cc_1', VOZ)],
  ['transferCall', (e) => transferCall(e, 'cc_1', '+529991234568', VOZ)],
  ['bridgeCall', (e) => bridgeCall(e, 'cc_1', '+529991234569', VOZ)],
  ['speakCall', (e) => speakCall(e, 'cc_1', { payload: 'Hola' }, VOZ)],
  ['startRecording', (e) => startRecording(e, 'cc_1', VOZ)],
  ['startRecordingGoverned', (e) => startRecordingGoverned(e, 'cc_1', POLITICA, VOZ)],
  ['startStreamingAudio', (e) => startStreamingAudio(e, 'cc_1', 'wss://stream.example/a', VOZ)],
  ['generateWebRTCCredentials', (e) => generateWebRTCCredentials(e, 'operador1', VOZ)],
  ['startAIAssistant', (e) => startAIAssistant(e, 'cc_1', undefined, VOZ)],
  ['createOrUpdateTelnyxAssistant', (e) => createOrUpdateTelnyxAssistant(e, { razonSocial: 'Despacho SA de CV', condusef: 'REDECO-123' }, VOZ)],
  ['createCanacoMeridaAssistant', (e) => createCanacoMeridaAssistant(e, VOZ)],
];

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify({ data: { id: 'prov_1', call_control_id: 'cc_1' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  );
});

afterEach(() => {
  fetchSpy.mockRestore();
});

describe('Orden 4c — ENVIRONMENT=sandbox: ningún adapter de canal ni de voz hace red', () => {
  it.each(OPERACIONES)('%s no llama a fetch en sandbox (tenant dry_run = 0)', async (_nombre, op) => {
    const res = await op(env('sandbox'));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
  });
});

describe('Orden 4c — control: fuera de sandbox el espía sí ve la red', () => {
  it.each(OPERACIONES)('%s llama a fetch en production', async (_nombre, op) => {
    await op(env('production'));
    expect(fetchSpy).toHaveBeenCalled();
  });
});
