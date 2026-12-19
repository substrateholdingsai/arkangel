-- Arkangel · Credenciales de canal cifradas en reposo y rotación de clave
-- Migración 0020 (D1 · SQLite)
--
-- Por qué esta migración:
--   · Las credenciales de canal de `tenant_channels` se escribían en texto plano
--     en la columna `credentials`. Ahora se cifran en reposo con AES-GCM
--     (WebCrypto) bajo el secreto del Worker `CHANNEL_CREDENTIALS_KEY`.
--   · Se añaden `credentials_encrypted` (ciphertext base64), `credentials_iv`
--     (IV base64) y `key_version` (versión de la clave usada para cifrar la
--     fila; permite rotación de `CHANNEL_CREDENTIALS_KEY`).
--   · El CHECK de `tenant_channels.channel` se extiende a los canales de voz
--     y pagos/contabilidad (`voice`, `cobre`, `conekta`, `alegra`) a nivel de
--     esquema: aún no hay adaptadores de envío para ellos, pero el enrutado de
--     webhooks y el almacenamiento de sus credenciales ya están soportados.
--   · SQLite no soporta ALTER TABLE ... ALTER CHECK: se reconstruye la tabla.
--
-- Reglas:
--   · Las filas existentes se copian con `credentials_encrypted = NULL`: el
--     script `scripts/re-encrypt-credentials.ts` las cifra de una sola vez
--     (backfill). Mientras tanto, la lectura conserva compatibilidad con
--     `credentials` en texto plano.
--   · Nunca se escribe texto plano en `credentials` tras esta migración:
--     `saveTenantChannels` cifra y guarda solo en `credentials_*`.

PRAGMA foreign_keys = ON;

-- ── Nueva versión de la tabla ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tenant_channels_v2 (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  channel             TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'email', 'voice', 'cobre', 'conekta', 'alegra')),
  provider_account_id TEXT,
  credentials         TEXT,
  credentials_encrypted TEXT,
  credentials_iv      TEXT,
  key_version         INTEGER NOT NULL DEFAULT 1,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'inactive')),
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- ── Backfill de filas existentes (texto plano hasta que ejecute el re-cifrado) ─
INSERT INTO tenant_channels_v2 (
  id, tenant_id, channel, provider_account_id, credentials,
  credentials_encrypted, credentials_iv, key_version, status, created_at, updated_at
)
SELECT
  id, tenant_id, channel, provider_account_id, credentials,
  NULL, NULL, 1, status, created_at, updated_at
FROM tenant_channels;

DROP TABLE tenant_channels;

ALTER TABLE tenant_channels_v2 RENAME TO tenant_channels;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_channels_routing
  ON tenant_channels(channel, provider_account_id) WHERE provider_account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tenant_channels_tenant
  ON tenant_channels(tenant_id, channel);
