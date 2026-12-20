-- Migración 0021: estado payment_reported para reportes de "ya pagué" y
-- flag telnyx_ai por tenant (modo asistente de voz, apagado por defecto).

PRAGMA foreign_keys = ON;

ALTER TABLE cases ADD COLUMN pago_reportado_at TEXT;
ALTER TABLE tenants ADD COLUMN telnyx_ai_enabled INTEGER NOT NULL DEFAULT 0;
