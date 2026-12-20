/**
 * Crea el tenant demo y una llave de API de solo lectura en el sandbox local.
 *
 * La llave en texto plano se imprime UNA sola vez en stdout y nunca se guarda
 * en texto plano (BD solo tiene su hash SHA-256). Pavel la entrega a quien
 * autorice; no se publica ni se commitea.
 *
 * Uso:
 *   npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/reset-sandbox.sql
 *   npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/seed-demo-data.sql
 *   npx tsx scripts/seed-sandbox.ts
 */

import { execSync } from 'child_process';
import { randomUUID, createHash } from 'crypto';

const DB = 'arkangel-cobranza-db';
const ENV = 'sandbox';

// Negativa explícita a --remote: nunca tocar producción.
const args = process.argv.slice(2);
if (args.includes('--remote')) {
  console.error('ERROR: seed-sandbox no puede ejecutarse con --remote (riesgo de producción).');
  process.exit(1);
}

function d1Execute(sql: string): void {
  execSync(
    `npx wrangler d1 execute ${DB} --env ${ENV} --local --sql "${sql.replace(/"/g, '\\"')}"`,
    { stdio: 'inherit' }
  );
}

const TENANT_ID = 'demo';
const plaintextKey = `ak_readonly_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
const keyHash = createHash('sha256').update(plaintextKey).digest('hex');
const now = new Date().toISOString();

const scopes = ['cases:read', 'clients:read', 'messages:read', 'metrics:read', 'legal:read'];

// 1. Tenant demo (solo lectura por defecto: dry_run, a2a apagado).
d1Execute(
  `INSERT OR REPLACE INTO tenants (id, slug, nombre, status, config_mode, razon_social, condusef_registro, allowed_payment_domains, tz, send_window_start, send_window_end, max_contacts_per_day, legal_monto_tolerancia_cents, legal_horario_en_respuestas, rate_limit_rpm, dedupe_window_hours, score_amount_ceiling_cents, agent_mode, agent_auto_threshold_cents, dry_run, cron_auto_fire, a2a_enabled, a2a_max_discount_pct, a2a_max_installments, a2a_min_down_payment_pct, is_default, created_at, updated_at) VALUES ('demo','demo','DEMO — Tenant Demo','active','db','DEMO — Tenant Demo','DEMO-0000','demo.arksystems.site','America/Mexico_City',8,22,3,0,0,42,24,500000,'supervised',200000,1,0,0,0,0,0,datetime('now'),datetime('now'))`
);

// 2. Llave de API de solo lectura (scopes de lectura únicamente).
d1Execute(
  `INSERT INTO api_keys (id, tenant_id, nombre, prefixo, key_hash, scopes, creada_por, created_at, expires_at) VALUES ('ak_demo_readonly','demo','Llave demo solo lectura','demo-readonly','${keyHash}','${JSON.stringify(scopes)}','script-seed-sandbox','${now}',NULL)`
);

console.log('==============================================================');
console.log('TENANT DEMO CREADO:', TENANT_ID);
console.log('LLAVE DE API (solo lectura, se muestra UNA sola vez):');
console.log(plaintextKey);
console.log('Scopes:', scopes.join(', '));
console.log('Guárdela en un gestor de secretos. Pavel la entrega a quien autorice.');
console.log('==============================================================');
