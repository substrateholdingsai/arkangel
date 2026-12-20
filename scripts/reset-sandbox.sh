#!/bin/sh
# Reset del sandbox local: vacía y re-siembra con datos sintéticos.
set -e
npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/reset-sandbox.sql
npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/seed-demo-data.sql
echo "Sandbox reseteado y sembrado con datos sintéticos (demo)."
