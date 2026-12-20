-- Arkangel · Llaves de API por tenant, OAuth 2.1 para el MCP y webhooks salientes
-- Migración 0022 (D1 · SQLite) · Orden 4 — Abrir Arkangel a agentes autorizados (Muses)

PRAGMA foreign_keys = ON;

-- ── 1. Llaves de API por tenant ──────────────────────────────────────────────
-- La llave en texto plano se entrega UNA sola vez (en la respuesta de creación).
-- En BD solo se guarda su hash SHA-256; nunca se reconstruye el texto plano.
CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  nombre        TEXT NOT NULL,
  prefixo       TEXT NOT NULL,
  key_hash      TEXT NOT NULL,
  scopes        TEXT NOT NULL,   -- JSON array de scopes (subset de TENANT_SCOPES)
  creada_por    TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at  TEXT,
  expires_at    TEXT,
  revoked_at    TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefixo ON api_keys(prefixo);

-- ── 2. OAuth 2.1 para el MCP de operador ─────────────────────────────────────
-- Clientes de autorización (p. ej. Claude/Muse de un usuario del despacho).
CREATE TABLE IF NOT EXISTS oauth_clients (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  nombre          TEXT NOT NULL,
  client_secret   TEXT NOT NULL,
  redirect_uris   TEXT NOT NULL,  -- JSON array de URIs de redirección
  scopes          TEXT NOT NULL,  -- JSON array de scopes permitidos al cliente
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at      TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

-- Códigos de autorización (flujo de código con PKCE; vida corta, un solo uso).
CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  code                 TEXT PRIMARY KEY,
  client_id            TEXT NOT NULL,
  tenant_id            TEXT NOT NULL,
  user_id              TEXT NOT NULL,
  redirect_uri         TEXT NOT NULL,
  code_challenge       TEXT NOT NULL,
  code_challenge_method  TEXT NOT NULL DEFAULT 'S256',
  scopes               TEXT NOT NULL,   -- JSON array de scopes solicitados y concedidos
  audience             TEXT NOT NULL,
  expires_at           TEXT NOT NULL,
  used_at              TEXT,
  FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON DELETE CASCADE
);

-- Tokens de acceso (cortos) y refresh tokens (revocables).
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id                     TEXT PRIMARY KEY,
  client_id              TEXT NOT NULL,
  tenant_id              TEXT NOT NULL,
  user_id                TEXT NOT NULL,
  access_token           TEXT NOT NULL UNIQUE,
  refresh_token          TEXT UNIQUE,
  access_token_expires_at TEXT NOT NULL,
  refresh_token_expires_at TEXT,
  scopes                 TEXT NOT NULL,   -- JSON array
  audience               TEXT NOT NULL,
  revoked_at             TEXT,
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON DELETE CASCADE
);

-- ── 3. Webhooks salientes por tenant ─────────────────────────────────────────
-- Endpoints de notificación saliente: evento → URL HTTPS firmada con HMAC-SHA256.
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id        TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  url       TEXT NOT NULL CHECK (url LIKE 'https://%'),
  eventos   TEXT NOT NULL,        -- JSON array de eventos (case.status_changed, ...)
  secreto   TEXT NOT NULL,        -- hash SHA-256 del secreto compartido de firma
  activo    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id             TEXT PRIMARY KEY,
  endpoint_id    TEXT NOT NULL,
  evento         TEXT NOT NULL,
  payload_hash   TEXT NOT NULL,
  status_code    INTEGER,
  intento        INTEGER NOT NULL DEFAULT 1,
  entregado_at   TEXT,
  error          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (endpoint_id) REFERENCES webhook_endpoints(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at);
