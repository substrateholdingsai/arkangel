-- 0023: Order 5 verdad y memoria
ALTER TABLE tenants ADD COLUMN clabe_cobro TEXT;
ALTER TABLE debts ADD COLUMN folio TEXT;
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

-- Backfill de datos (Order 5)
-- contracts con CLABE de relleno: CLABE a null y tasa_pct a null solo si valía 24
UPDATE contracts
SET clabe = NULL,
    tasa_pct = CASE WHEN tasa_pct = 24 THEN NULL ELSE tasa_pct END
WHERE clabe = '646180157000000004';

-- a2a_agreements con CLABE de relleno: CLABE a null y, si pending, cancelled
UPDATE a2a_agreements
SET clabe = NULL,
    status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END,
    updated_at = datetime('now')
WHERE clabe IN ('646180157000000004', '646180123456789012');

-- debts.folio desde description 'Ref …'
UPDATE debts
SET folio = TRIM(SUBSTR(description, 5))
WHERE description LIKE 'Ref %'
  AND LENGTH(TRIM(SUBSTR(description, 5))) > 0;

-- Si dos deudas del mismo cliente comparten folio, déjalas sin folio
UPDATE debts
SET folio = NULL
WHERE id IN (
  SELECT d.id
  FROM debts d
  JOIN (
    SELECT tenant_id, client_id, folio
    FROM debts
    WHERE folio IS NOT NULL
    GROUP BY tenant_id, client_id, folio
    HAVING COUNT(*) > 1
  ) dup
    ON d.tenant_id = dup.tenant_id
   AND d.client_id = dup.client_id
   AND d.folio = dup.folio
);

-- Índice único después de llenar folio
CREATE UNIQUE INDEX IF NOT EXISTS idx_debts_tenant_client_folio ON debts(tenant_id, client_id, folio) WHERE folio IS NOT NULL;
-- Convertir promesas fulfilled (legacy) a kept
UPDATE promises SET status = 'kept' WHERE status = 'fulfilled';
