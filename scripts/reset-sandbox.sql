-- ============================================================================
-- ARKANGEL · Reset del entorno sandbox (Orden 4, Parte D)
-- Vacía los datos de negocio y vuelve a sembrar con datos sintéticos.
-- Ejecutar contra el D1 local del env sandbox:
--   npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/reset-sandbox.sql
-- ============================================================================

PRAGMA foreign_keys = ON;

-- Vaciar tablas de negocio (no se tocan tenants ni auth: se reusa la identidad).
DELETE FROM messages;
DELETE FROM promises;
DELETE FROM cases;
DELETE FROM debts;
DELETE FROM clients;
DELETE FROM intakes;
DELETE FROM api_keys;
DELETE FROM webhook_endpoints;
DELETE FROM webhook_deliveries;

-- Reseed con datos sintéticos (ver scripts/seed-demo-data.sql).
