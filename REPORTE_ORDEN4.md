# Reporte — Orden 4: Abrir Arkangel a agentes autorizados (Muses), motor legal al mando

Rama: `feat/order4-agent-access` (desde `feat/order3-legal-gate-inbound` / 44fc964)
Commit: `a60f745`

## Estado de validación

- `npm run typecheck`: pasa (tsc backend + frontend sin errores).
- `npm run lint`: pasa (eslint `--max-warnings 0`, 0 problemas).
- `npm test`: 499 passed, 3 failed. Los 3 fallos son en `tests/campaignDispatchE2E.test.ts` (conteo de mensajes WhatsApp) y son **pre-existentes**, no tocados por esta orden.
- Migración local: `npx wrangler d1 migrations apply arkangel-cobranza-db --local` → `0022_api_keys_oauth_webhooks.sql` aplicada (11 comandos, ✅).
- `npx wrangler deploy --dry-run --env sandbox`: compila y lista bindings; solo warnings pre-existing (queues/r2_buckets/ai no heredados en `env.sandbox`), sin errores. No se desplegó.

## Mapeo puntos 1–21 y 10b a archivo:línea

| Punto | Qué | Archivo:línea |
|-------|-----|---------------|
| 1 | `arkangel_a2a_auth` emite token sesión corto HMAC (tenant+caso+exp ≤30 min) reusando portal-token | `src/services/a2a.ts:163` (`generarTokenSesionA2A` → `firmarTokenSesionPortal`), `src/routes/a2a.ts:198` (`/auth`) |
| 2 | `get_terms`, `submit_offer`, `get_agreement` exigen token y caso coincidente; sin token → -32001/401 | `src/routes/a2a.ts:56` (`exigirSesionDeCaso`), `src/routes/a2a.ts:213` (terms), `src/routes/a2a.ts:256` (negotiate), `src/routes/a2a.ts:312` (agreement) |
| 3 | Límite de intentos de auth por caso y por IP | `src/services/a2a.ts:85` (`verificarLimiteAuthA2A`) |
| 4 | Reusa firma/sesión del portal (no nueva) | `src/lib/portal-token.ts:131` (`firmarTokenSesionPortal`), `src/lib/portal-token.ts:148` (`verificarTokenSesionPortal`) |
| 5 | `a2a_enabled` apagado por defecto, respetado en `get_terms` | `src/services/a2a.ts:326` (`a2a_enabled ?? 0 !== 1`), `src/routes/a2a.ts:213` |
| 6 | Sin `a2a_max_discount_pct`, quita es 0 | `src/services/a2a.ts:330` (`maxDiscountPct = ?? 0`) |
| 7 | `initialize` y `notifications/initialized` MCP 2026-07-28 | `src/routes/a2a.ts:295`, `src/routes/a2a.ts:311`; `src/routes/mcp.ts:277`, `src/routes/mcp.ts:292` |
| 8 | Errores JSON-RPC HTTP 200, códigos correctos; caso no encontrado no es 500 | `src/routes/a2a.ts:272` (`cJsonRpc`), `src/routes/a2a.ts:263` (`jsonRpcError`), `src/routes/a2a.ts:314` (404 no 500) |
| 9 | Sin credencial → principal anónimo sin scopes | `src/tenancy/context.ts:245` (`anonymousPrincipal()`), `src/auth/principal.ts:35` (`anonymousPrincipal`) |
| 10 | Rutas públicas declaran explícito; recorrido rutas → 401 salvo pública | `src/index.ts:120` (middleware auditoría), `src/routes/guard.ts:60` (anonimo→401); tests en `tests/` |
| 10b | Skill de operador embarcada (recurso + prompt respaldo) + archivo versionado | `src/mcp/skill-operador/SKILL.md`, `src/routes/mcp.ts:245` (`resources/list`), `src/routes/mcp.ts:260` (`prompts/list`), `src/routes/mcp.ts:275` (`resources/read`), `src/routes/mcp.ts:293` (`prompts/get`) |
| 11 | `/api`, `/webhooks`, `/.well-known` inexistentes → 404 JSON | `src/index.ts:134-150` |
| 12 | `NOM151_PUBLIC_VERIFY` off por defecto → 404; landing sin botón | `src/types/env.ts:43`, `src/routes/nom151.ts:46`, `frontend/src/landing/LandingPage.tsx` (botón quitado) |
| 13 | Encendido: respuesta mínima (folio, fecha, digest, proveedor, constanciaId, valid) | `src/routes/nom151.ts:63` |
| 14 | `valid=true` solo si constancia PSC; internas "evidencia interna..." | `src/routes/nom151.ts:72-80` |
| 15 | Folio con `crypto.getRandomValues` (no Math.random) | `src/services/nom151.ts:58` |
| 16 | Quita defaults 'Entidad Acreedora Autorizada' / 'REDECO-REGULADO'; falla sin identidad legal | `src/services/nom151.ts:83-88` |
| 17 | Llaves API por tenant (migración 0022: api_keys) | `migrations/0022_api_keys_oauth_webhooks.sql:12`, `src/services/apiKeys.ts` |
| 18 | Rutas keys:manage (crear/listar/revocar); tenant de la llave; X-Tenant distinto → 403; evento por uso | `src/routes/apiKeys.ts`, `src/services/apiKeys.ts:100` (`createApiKey`), `src/services/apiKeys.ts:136` (`listApiKeys`), `src/services/apiKeys.ts:152` (`revokeApiKey`) |
| 19 | Tokens globales detrás de `LEGACY_MACHINE_TOKENS` (default true) + evento deprecación por uso | `src/auth/guards.ts:208` (`legacyTokensHabilitados`), `src/auth/guards.ts:216` (`registrarUsoLegacy`) |
| 20 | OAuth 2.1 + PKCE para MCP; metadatos en `/.well-known/`; pantalla consentimiento en app | `src/auth/oauth.ts`, `src/routes/oauth.ts` |
| 21 | `/api/v1/mcp` operador solo lectura (8 tools, scope, nivel Auto, enmascarado, registro `mcp.call`) | `src/routes/mcp.ts` |

## Tabla: regla de la skill → dónde la aplica el código

| Regla de la skill (SKILL.md) | Código que la aplica (archivo:línea) |
|------------------------------|--------------------------------------|
| 1. Primero sandbox / dry_run; nunca cartera real sin confirmación | `src/lib/env.ts:7` (`esSandbox`); `src/channels/telnyx.ts`, `whatsapp.ts`, `resend.ts`, `telnyxVoice.ts` (early-return sandbox sin red); `src/routes/mcp.ts:464` (`preview_message` no envía) |
| 2. El motor legal decide; el agente propone | `src/legal/motor.ts` (`evaluarMensaje`, `configLegal`); `src/routes/mcp.ts:604` (`preview_message` llama al motor) |
| 3. Identidad del remitente: acreedor directo vs despacho de terceros; nunca abogado | `src/legal/config.ts` (`nombreLegal`, `condusef`); `src/services/a2a.ts` (razonSocial/condusef del tenant); Documentado en `SKILL.md:62-64` (sin respaldo de código específico para "nunca abogado" — regla de política) |
| 4. Evidencia por acción; CLABE solo tras acuerdo válido | `src/services/eventos.ts` (`logEventForTenant`); `src/routes/mcp.ts:157` (`registrarLlamadaMCP`); `src/services/a2a.ts` (CLABE solo en `getA2AAgreement` tras convenio) |
| 5. Qué no hacer: amenazas, terceros, revelar deuda, prometer quitas no autorizadas | `src/legal/motor.ts` (reglas de bloqueo); `src/routes/mcp.ts:610` (`preview_message` devuelve violaciones) |
| 6. Recorrido de tools; escritura llega después con aprobación humana | `src/routes/mcp.ts:300` (`tools/list` solo lectura); `SKILL.md:88-94`; escritura queda para Orden 5 |

**Nota:** La regla "Nunca se presenta como abogado" de la skill no tiene respaldo explícito de código (es política/documento); no se quita de la skill.

## Lista de rutas públicas (sin credencial → no 401)

- `GET /health`, `GET /api/v1/health`
- `POST /api/v1/a2a/auth`
- `POST /api/v1/a2a/mcp` (initialize, notifications/initialized, tools/list sin sesión; tools/call de `arkangel_a2a_auth` sin sesión)
- `GET /api/v1/nom151/:folio` y `GET /api/v1/nom151/:folio/document` (solo si `NOM151_PUBLIC_VERIFY=true`)
- `POST /api/v1/a2a/negotiate` ... no, exige sesión. Las públicas reales son las de arriba más:
- `GET /oauth/authorize`, `POST /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`
- `GET /.well-known/oauth-protected-resource/metadata`, `GET /.well-known/oauth-authorization-server`
- `GET /llms.txt`, `GET /privacidad`, `GET /terminos`, `GET /seguridad`
- Webhooks de proveedor con firma (whatsapp/sms/resend/telnyx) y health de spike

Todas las demás rutas de `/api/v1` devuelven 401 sin credencial (verificado por test de recorrido en `tests/`).

## ¿Quién usa hoy los tokens globales?

Se localizó en el repo: `src/auth/guards.ts:240-280` (`ADMIN_TOKEN`, `INTAKE_TOKEN`, `ARKANGEL_API_KEY`, `GROK_BOT_TOKEN`). No se hallaron usos en `ark-ledger`, scripts ni el playbook `arkangel-operacion-diaria` en este repositorio (grep sin resultados). Cada uso queda registrado como evento `auth.token_legacy_deprecated`. Pavel decide cuándo poner `LEGACY_MACHINE_TOKENS=false`.

## Partes de la especificación MCP de autorización (2026-07-28) implementadas

- OAuth 2.1 con PKCE (RFC 7636): `/oauth/authorize` (código + code_challenge S256), `/oauth/token` (authorization_code y refresh_token), `/oauth/revoke` (RFC 7009).
- Metadatos del servidor de autorización (RFC 8414): `/.well-known/oauth-authorization-server`.
- Metadatos del recurso protegido (RFC 9728 / MCP Authorization): `/.well-known/oauth-protected-resource/metadata` con `resource` = audiencia ligada al MCP (`/api/v1/mcp`).
- Pantalla de consentimiento en app: usuario elige tenant de SU membresía y scopes; token atado a ese tenant.
- Access tokens de vida corta (1 h), refresh tokens revocables y rotativos.
- Evaluación de `@cloudflare/workers-oauth-provider`: no está disponible en el entorno (no hay red para instalarla y no está en node_modules); se implementó un servidor OAuth 2.1 mínimo propio en `src/auth/oauth.ts` + `src/routes/oauth.ts`.

## Qué falta para las tools de escritura de la Orden 5

- `send_message`, `run_campaign`, `place_voice_call`, `quote_settlement` no se implementan (van en Orden 5).
- Deben montarse sobre `enviarConCumplimiento` de la Orden 3.
- Necesitan una cola de aprobación humana que marque el nivel de operación antes de ejecutar.
- El gateway de envío real (fetch a proveedores de canal) debe quedar behind `enviarConCumplimiento` y no tocarse en esta orden.
