-- 0023: Order 5 verdad y memoria
ALTER TABLE tenants ADD COLUMN clabe_cobro TEXT;
ALTER TABLE contracts ADD COLUMN clabe TEXT;
ALTER TABLE debts ADD COLUMN folio TEXT;
CREATE INDEX IF NOT EXISTS idx_debts_tenant_client_folio ON debts(tenant_id, client_id, folio) WHERE folio IS NOT NULL;
ALTER TABLE tenants ADD COLUMN promesa_gracia_dias INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  client_id TEXT,
  case_id TEXT,
  amount_cents INTEGER NOT NULL,
  source TEXT,
  tracking_key TEXT,
  paid_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_tenant_tracking ON payments(tenant_id, tracking_key) WHERE tracking_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS debtor_files (
  tenant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  canal_preferido TEXT,
  horario_preferido TEXT,
  motivo_atraso TEXT,
  resumen TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, client_id)
);
CREATE TABLE IF NOT EXISTS debtor_facts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tipo TEXT NOT NULL,
  contenido TEXT NOT NULL,
  autor_tipo TEXT NOT NULL,
  autor_id TEXT,
  fuente_tipo TEXT,
  fuente_id TEXT,
  created_at TEXT NOT NULL,
  reemplaza_a TEXT,
  retirado_at TEXT,
  retirado_por TEXT
);
CREATE INDEX IF NOT EXISTS idx_debtor_facts_tenant_client ON debtor_facts(tenant_id, client_id);