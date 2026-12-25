import { TraceContext, createTracer } from '../lib/logger';
import type { Env } from '../types/env';
import { dailyMetrics } from '../services/metricas';
import { logEvent } from '../services/eventos';
import { todayIso } from '../services/db';
import { dispararHoy } from '../orquestacion/disparador';
import { resolveTenantContext } from '../tenancy/context';
import { listTenants } from '../tenancy/repository';
import { reviewPromises } from '../services/promesas';

/**
 * Cron de las 6:00 AM. Es la red de seguridad del flujo neandertal:
 * el CSV llega por webhook del CRM, el botón verde dispara, y este cron
 * dispara lo que haya quedado listo (si CRON_AUTO_FIRE está activo).
 */
export async function handleScheduled(
  env: Env,
  scheduledTime: Date,
  parentTraceCtx?: TraceContext
): Promise<void> {
  const tracer = createTracer('manana');
  const traceCtx = parentTraceCtx ?? { traceId: '', spanId: '', sampled: true };
  const { log } = tracer.startSpan(traceCtx, 'handleScheduled');

  const tenants = await listTenants(env);
  for (const tenant of tenants) {
    try {
      const ctx = await resolveTenantContext(env, { tenantId: tenant.id });
      const date = todayIso(ctx.config.tz);

      // Pausa por pago reportado: vencida, pasa a human
      const pausaHoras = Number(
        (env as unknown as Record<string, string | undefined>).PAUSA_PAGO_REPORTADO_H ?? 72
      );
      const reported = await ctx.env.DB.prepare(
        `SELECT id, pago_reportado_at FROM cases WHERE tenant_id = ? AND status = 'payment_reported' AND pago_reportado_at IS NOT NULL`
      )
        .bind(ctx.tenantId)
        .all<{ id: string; pago_reportado_at: string }>();
      for (const c of reported.results ?? []) {
        const desde = new Date(c.pago_reportado_at).getTime();
        if (!desde || Date.now() - desde < pausaHoras * 3600 * 1000) continue;
        const { updateCase } = await import('../services/casos');
        await updateCase(ctx, c.id, { status: 'human' });
        await logEvent(ctx, 'pago.pausa_terminada', {
          caseId: c.id,
          clientId: null,
          payload: { desde: c.pago_reportado_at },
        });
      }

      await reviewPromises(ctx, scheduledTime);

      log.info('Cron 6AM ejecutado', {
        date,
        scheduledTime: scheduledTime.toISOString(),
        tenantId: ctx.tenantId,
        traceId: traceCtx.traceId,
      });

      const metrics = await dailyMetrics(ctx, date);

      if (!metrics.csv_received_at) {
        await logEvent(ctx, 'cron.csv_ausente', { payload: { date } });
        log.warn('No hay CSV recibido para hoy', { date });
        continue;
      }

      if (!ctx.config.cronAutoFire) {
        await logEvent(ctx, 'cron.requiere_disparo_manual', {
          payload: { date, casos: metrics.total },
        });
        continue;
      }

      const result = await dispararHoy(ctx, date);
      await logEvent(ctx, 'cron.disparo_automatico', { payload: { date, ...result } });
    } catch (error) {
      log.error('Fallo procesando tenant en cron', {
        tenantId: tenant.id,
        motivo: error instanceof Error ? error.message : String(error),
      });
      try {
        const ctx = await resolveTenantContext(env, { tenantId: tenant.id });
        await logEvent(ctx, 'cron.error_tenant', {
          payload: { motivo: error instanceof Error ? error.message : String(error) },
        });
      } catch {
        /* ignore */
      }
    }
  }

  tracer.endSpan(log, { ok: true });
}
