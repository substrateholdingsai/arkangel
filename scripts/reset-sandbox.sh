#!/bin/sh
# Reset del sandbox local: vacía y re-siembra con datos sintéticos.
# Solo funciona en modo --local y contra la base de sandbox. Nunca contra
# producción.
set -e

for arg in "$@"; do
  case "$arg" in
    --remote)
      echo "ERROR: reset-sandbox no puede ejecutarse con --remote (riesgo de producción)." >&2
      exit 1
      ;;
  esac
done

npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/reset-sandbox.sql
npx wrangler d1 execute arkangel-cobranza-db --env sandbox --local --file=scripts/seed-demo-data.sql
echo "Sandbox reseteado y sembrado con datos sintéticos (demo)."
