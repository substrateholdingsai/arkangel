# Reporte — Orden 4b: Arreglos de la Orden 4 (revisión de dea5229)

Rama: `feat/order4-agent-access`
Commit: `ff6968f` (push confirmado a origin: `ff6968f89e3d0004832f93424deab80cd070b18b`)

## Estado de validación (todos pasan)

- `npm run typecheck`: pasa (tsc backend + frontend, 0 errores).
- `npm run lint`: pasa (eslint `--max-warnings 0`, 0 problemas).
- `npm test`: **522 passed, 0 failed** (43 test files). Incluidos los 3 de `campaignDispatchE2E` que antes fallaban por la regresión de `phone.esNumeroDeDemo`.
- Migración local: `npx wrangler d1 migrations apply arkangel-cobranza-db --local` → `0022_api_keys_oauth_webhooks.sql` aplicada desde cero (11 comandos, ✅).
- `npm run build:frontend`: compila (solo warning de chunk size > 700 kB, sin errores).
- `npx wrangler deploy --dry-run --env sandbox --outdir /tmp/sbx`: compila y lista bindings, **sin avisos de bindings faltantes** (sólo placeholders para KV/R2/queues que Pavel debe reemplazar). No se desplegó.
- `git push origin feat/order4-agent-access` + `git ls-remote origin feat/order4-agent-access`: confirmado en `ff6968f`.

---

## Bloqueantes de seguridad resueltos

### 1. Lectura entre tenants en el MCP de operador

`tenantDelPrincipal` (context.ts:264-304) ahora distingue por tipo de principal:

- **platform**: la cabecera acota; sin cabecera, tenant por defecto.
- **anonymous**: la cabecera solo acota el contexto (no tiene scopes, no puede leer datos).
- **apikey / oauth**: el tenant SIEMPRE es `principal.tenantId`. Si la cabecera `X-Tenant-Id`/`X-Tenant-Slug` apunta a otro tenant → `TenantMismatchError` → 403. `acotarPrincipal` (context.ts:338-352) nunca reescribe el tenant de apikey/oauth.

`routes/mcp.ts:34-56` captura `TenantMismatchError` y responde 403 `tenant_forbidden`.

Archivo:línea: `src/tenancy/context.ts:264-304`, `src/tenancy/context.ts:338-352`, `src/routes/mcp.ts:34-56`, `src/routes/mcp.ts:122-130`.

### 2. PKCE roto

`validarAuthorizationCode` (oauth.ts:194-248) ahora implementa S256 real (RFC 7636 §4.6):
- `code_challenge = base64url(SHA256(code_verifier))` sin padding.
- Comparación en tiempo constante (`timingSafeEqual`).
- Rechaza `code_challenge_method !== 'S256'` tanto en `/oauth/authorize` (oauth.ts:88-90, oauth routes:168-171) como en validación de código.
- Quita el respaldo `verifier == challenge` (modo 'plain').

Archivo:línea: `src/auth/oauth.ts:194-248`, `src/routes/oauth.ts:88-91`, `src/routes/oauth.ts:166-171`, `src/routes/oauth.ts:309-314`.

### 3. Sandbox apuntaba a la base de producción

`wrangler.jsonc` env.sandbox:
- `database_id` vacío (no apunta a producción).
- `database_name` = `arkangel-cobranza-db-sandbox`.
- KV/R2/queues con placeholders (Pavel debe reemplazar antes de deploy remoto).
- `durable_objects` y `ai` añadidos a sandbox.

`scripts/reset-sandbox.sh` y `scripts/seed-sandbox.ts`: rechazan `--remote`.

Archivo:línea: `wrangler.jsonc:32-94`, `scripts/reset-sandbox.sh`, `scripts/seed-sandbox.ts`.

---

## Mapeo puntos 1–13 a archivo:línea

| Punto | Qué | Archivo:línea |
|-------|-----|---------------|
| 1 | `arkangel_a2a_auth` emite sesión HMAC (≤30 min) vía portal-token | `src/services/a2a.ts:163`, `src/routes/a2a.ts:64` |
| 2 | `get_terms`, `submit_offer`, `get_agreement` exigen sesión y caso + tenant coincidente | `src/routes/a2a.ts:40-58`, `src/routes/a2a.ts:213`, `src/routes/a2a.ts:256`, `src/routes/a2a.ts:312` |
| 3 | Límite de intentos de auth por caso y por IP | `src/services/a2a.ts:85` |
| 4 | Reusa firma/sesión del portal | `src/lib/portal-token.ts:131`, `src/lib/portal-token.ts:148` |
| 5 | `a2a_enabled` off por defecto, respetado en `get_terms` | `src/services/a2a.ts:326`, `src/routes/a2a.ts:213` |
| 6 | Sin `a2a_max_discount_pct`, quita es 0 | `src/services/a2a.ts:330` |
| 7 | `initialize` / `notifications/initialized` MCP 2026-07-28 | `src/routes/mcp.ts:277`, `src/routes/mcp.ts:292` |
| 8 | Errores JSON-RPC HTTP 200; caso no encontrado no es 500 | `src/routes/a2a.ts:272`, `src/routes/a2a.ts:263`, `src/routes/mcp.ts:308` |
| 9 | Principal anónimo sin scopes sin credencial | `src/tenancy/context.ts:249`, `src/auth/principal.ts:35` |
| 10 | Rutas públicas declaran explícito; recorrido → 401 salvo pública | `src/index.ts:108-129`, `src/routes/guard.ts:60` |
| 10b | Skill de operador (recurso + prompt respaldo) + archivo versionado | `src/mcp/skill-operador/SKILL.md`, `src/routes/mcp.ts:245-293` |
| 11 | `/api`, `/webhooks`, `/.well-known` inexistentes → 404 JSON | `src/index.ts:185-193` |
| 12 | `NOM151_PUBLIC_VERIFY` off por defecto → 404; respuesta mínima | `src/types/env.ts:43`, `src/routes/nom151.ts:46-80` |
| 13 | `valid=true` solo si constancia PSC; folio `crypto.getRandomValues`; sin defaults de identidad | `src/routes/nom151.ts:72-80`, `src/services/nom151.ts:58`, `src/services/nom151.ts:83-88` |
| — | Llaves API por tenant (migración 0022) | `migrations/0022_api_keys_oauth_webhooks.sql:12`, `src/services/apiKeys.ts` |
| — | Rutas keys:manage; X-Tenant distinto → 403; evento por uso | `src/routes/apiKeys.ts`, `src/services/apiKeys.ts:100-152` |
| — | Tokens globales detrás de `LEGACY_MACHINE_TOKENS` + evento deprecación | `src/auth/guards.ts:208-230`, `src/auth/guards.ts:240-280` |
| — | OAuth 2.1 + PKCE; metadatos en `/.well-known/`; pantalla consentimiento | `src/auth/oauth.ts`, `src/routes/oauth.ts` |
| — | `/api/v1/mcp` operador solo lectura (8 tools, scope, nivel Auto, enmascarado) | `src/routes/mcp.ts` |
| — | API keys principal en toda la API via `resolverPrincipal` | `src/auth/guards.ts:102-116`, `src/auth/guards.ts:297-321` |

---

## OAuth y MCP — que un cliente real (Claude) pueda conectarse

| Requisito | Implementación | Archivo:línea |
|-----------|---------------|---------------|
| RFC 9728 metadatos del recurso (sin `/metadata`) | `/.well-known/oauth-protected-resource` y `/api/v1/mcp` | `src/routes/oauth.ts:50-62`, `src/routes/oauth.ts:65-73` |
| `WWW-Authenticate: Bearer` en 401 de `/api/v1/mcp` | Cabecera con `resource_metadata` | `src/routes/mcp.ts:100-114` |
| Registro dinámico de clientes (RFC 7591) | `POST /oauth/register` | `src/routes/oauth.ts:76-100`, `src/auth/oauth.ts:282-322` |
| Errores RFC 6749 §5.2 | `{"error","error_description"}` | `src/auth/oauth.ts:30-36`, `src/routes/oauth.ts:200-265` |
| Intersección de scopes (rol ∩ cliente) | `interseccionScopes` | `src/auth/oauth.ts:428-442`, `src/routes/oauth.ts:270-272` |
| Token anti-CSRF en consentimiento | `csrf_token` oculto en formulario | `src/routes/oauth.ts:118-120`, `src/routes/oauth.ts:160-164` |

Partes de la especificación MCP 2026-07-28 (sección Authorization) implementadas:
- **OAuth 2.1 con PKCE (RFC 7636)**: `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`.
- **Metadatos del servidor de autorización (RFC 8414)**: `/.well-known/oauth-authorization-server`.
- **Metadatos del recurso protegido (RFC 9728)**: `/.well-known/oauth-protected-resource`.
- Audiencia ligada al recurso: `resource` = `https://.../api/v1/mcp`.
- Access tokens de vida corta (1 h), refresh tokens revocables y rotativos.
- `@cloudflare/workers-oauth-provider`: **no disponible** en este entorno (sin red, no está en node_modules). Se implementó un servidor OAuth 2.1 mínimo propio.

---

## Tabla: regla de la skill → código que la aplica

| Regla de la skill (SKILL.md) | Código (archivo:línea) |
|------------------------------|------------------------|
| 1. Primero sandbox / dry_run | `src/lib/env.ts:7` (`esSandbox`); `src/channels/telnyx.ts`, `whatsapp.ts`, `resend.ts`, `telnyxVoice.ts` (early-return sandbox) |
| 2. El motor legal decide; el agente propone | `src/legal/motor.ts` (`evaluarMensaje`); `src/routes/mcp.ts:560-604` (`preview_message`) |
| 3. Identidad del remitente: acreedor directo / despacho de terceros; nunca abogado | `src/legal/config.ts` (`nombreLegal`, `condusef`); `src/services/a2a.ts` (razonSocial/condusef del tenant). Regla "nunca abogado": política de documento, sin respaldo de código específico. |
| 4. Evidencia por acción; CLABE tras acuerdo válido | `src/services/eventos.ts` (`logEventForTenant`); `src/routes/mcp.ts:157` (`registrarLlamadaMCP`); `src/services/a2a.ts` (CLABE solo en `getA2AAgreement`) |
| 5. Qué no hacer: amenazas, terceros, revelar deuda, prometer quitas no autorizadas | `src/legal/motor.ts` (reglas de bloqueo); `src/routes/mcp.ts:570-590` (`preview_message` devuelve violaciones) |
| 6. Recorrido de tools; escritura llega con aprobación humana (Orden 5) | `src/routes/mcp.ts:300` (`tools/list` solo lectura); `SKILL.md:88-94` |

---

## Qué falta para las tools de escritura de la Orden 5

- `send_message`, `run_campaign`, `place_voice_call`, `quote_settlement` no se implementan (van en Orden 5).
- Deben montarse sobre `enviarConCumplimiento` de la Orden 3.
- Necesitan cola de aprobación humana que marque el nivel de operación antes de ejecutar.
- El gateway de envío real (fetch a proveedores) queda detrás de `enviarConCumplimiento`.

---

## Menores resueltos

| Qué | Cambio | Archivo:línea |
|-----|--------|---------------|
| Escudo fiscal 30% en ROI | Quitado (valor 0) | `frontend/src/landing/RoiCalculator.tsx:25` |
| "Prueba Plena Judicial" / obligación del juez | Texto técnico sin afirmación judicial | `frontend/src/landing/ComplianceMatrix.tsx:27`, `SplineShieldHero.tsx:264`, `TechnicalWhitepaperModal.tsx:166`, `LandingPage.tsx:345` |
| `.txt` de privacidad/terminos/seguridad | Borrados; rutas responden "En preparación"; pie no muestra enlaces | `src/index.ts:165-181` (rutas mantenedas), archivos `.txt` eliminados |
| ATEB en panel | Texto neutro "Proveedor PSC" | `frontend/src/JudicialDocketModal.tsx:295-297`, `frontend/src/OperatorDrawer.tsx:1281` |

---

## Tests nuevos (tests/order4.test.ts, 20 tests, todos pasan)

1. Recorrido de `/api/v1` sin credencial → 401 salvo lista pública.
2. `/api/v1/loquesea` inexistente → 404 JSON.
3. Llave del tenant A + cabecera de tenant B → 403.
4. Llave del tenant A sin cabecera → solo datos de A (200).
5. Llave revocada → 401.
6. PKCE S256 válido pasa; `verifier == challenge` (plain) falla; `code_challenge_method ≠ S256` falla.
7. MCP `tools/list` solo lectura.
8. MCP `initialize` con objeto `result` y capacidades de la especificación.
9. `preview_message` con amenaza → violaciones, `enviado: false`, sin llamada al proveedor.
10. En sandbox, ningún adapter llama a fetch (voz incluida).
11. Teléfono con parte nacional que empieza con 0 → rechazado fuera de sandbox; `999 100 0000` (Mérida) → aceptado.
12. Firma del webhook saliente verificable; timestamp viejo (>5 min) rechazado.
13. Cobertura del OpenAPI: `/api/v1/openapi.json` servido (formato 3.1.0).
