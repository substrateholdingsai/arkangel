# Reporte Orden 4c — últimos pendientes de la Orden 4

Rama `feat/order4-agent-access`. No hubo deploy, no se tocaron migraciones y no se imprimieron secretos. `wrangler deploy --dry-run` se usó solo para empaquetar localmente.

## Verificación

```
$ npm run lint
> eslint src tests frontend/src design-system --max-warnings 0
(sin salida: 0 errores, 0 warnings)

$ npm run typecheck
> tsc -p tsconfig.json --noEmit && tsc -p tsconfig.frontend.json --noEmit
(sin salida: 0 errores)

$ npx vitest run
 Test Files  45 passed (45)
      Tests  576 passed (576)
   Start at  16:23:25 (hora local, 22:23 UTC)
```

La suite pasa de 522 a 576 tests (+54).

---

## 1. OpenAPI completo y un test que sí lo prueba

- `src/routes/openapi.ts:58`: `CATALOGO` tiene una entrada por ruta, 109 operaciones en total (84 de ellas bajo `/api/v1`). Cada entrada lleva su tipo de autenticación, su `x-required-scope` (tomado de la guardia real de cada handler), sus parámetros de ruta y sus respuestas.
- `src/routes/openapi.ts:337`: `construirOpenApi()` genera el documento a partir del catálogo. `src/routes/openapi.ts:363` lo sirve en `/api/v1/openapi.json`.
- `src/routes/montajes.ts:36`: `MONTAJES` es ahora la lista única de routers del Worker. `src/index.ts:116` monta exactamente esa lista, y el test la recorre. Para que todas las rutas queden en la lista:
  - `llms.txt` y los avisos (`/privacidad`, `/terminos`, `/seguridad`) pasaron a `src/routes/publico.ts`.
  - El router de OpenAPI, que antes se pasaba a `app.use(...)` como middleware, ahora se monta con `app.route`.
- El OpenAPI anterior documentaba rutas que no existen. El test nuevo las detectó y se corrigieron:
  - `/health` y `/.well-known/oauth-protected-resource/metadata` no existen.
  - `/api/v1/webhooks/endpoints/{evento}` es en realidad `/eventos/{evento}`.
  - `llms.txt` apuntaba a la ruta `/metadata`, que tampoco existe.
- Test, en `tests/order4.test.ts:499-600`:
  - `:499` define `EXCLUIDAS_DE_OPENAPI`, la lista explícita de rutas excluidas con su motivo: la ruta admin `re-encriptar`, las 4 rutas `/spike/*` y el propio `openapi.json`.
  - `:509` define `rutasMontadas()`, que lee `router.routes` de cada montaje e ignora los middlewares.
  - El test importa el documento real (ya no el falso con `paths: {}`) y comprueba cuatro cosas: que toda ruta montada esté documentada o excluida, que toda ruta documentada exista en los routers, que cada exclusión exista y no esté documentada, y que el documento servido sea igual a `construirOpenApi()`.
  - Prueba de mutación: si se borra `POST /api/v1/classify` del catálogo o se renombra `/llms.txt`, el test falla y nombra exactamente esas rutas.

## 2. CSRF del consentimiento OAuth con HMAC

- `src/auth/csrfConsentimiento.ts:60` (firma) y `:75` (verificación). El token tiene la forma `exp.HMAC-SHA256(llave, "arkangel.oauth-consent.v1|idSesion|client_id|exp")`.
  - `idSesion` es el SHA-256 de la cookie `ark_session`, el mismo valor que `auth_sessions.token_hash`.
  - El token dura 10 minutos. Se rechaza una `exp` ya pasada y también una más lejana que el TTL.
  - La comparación se hace en tiempo constante.
- La llave es `OAUTH_CSRF_SECRET` (`src/types/env.ts:49`, opcional). Si no está configurado, la llave se deriva de `CHANNEL_CREDENTIALS_KEY` con una etiqueta de dominio, así que no hace falta dar de alta un secreto nuevo para desplegar. Si no existe ninguno de los dos, la emisión responde 500 y la verificación rechaza (falla cerrada).
- `src/routes/oauth.ts:183`: el GET emite el token para la sesión y el cliente. `src/routes/oauth.ts:256`: el POST lo verifica antes de cualquier otra cosa y responde 400 con el motivo.
- Test `tests/oauthCsrf.test.ts`, contra la ruta real; solo se simulan la sesión y el acceso a D1 del cliente:
  - El token bueno lleva a 302 con código.
  - Responden 400: token ausente, vacío o arbitrario, firma alterada, `exp` alterada, token de otra sesión, token de otro `client_id`, token vencido (con reloj simulado) y token firmado con otro secreto.
  - Con el `oauth.ts` anterior fallan 7 de estos casos.

## 3. Sandbox sin red

- `tests/sandboxSinRed.test.ts:73`: la lista `OPERACIONES` incluye `sendWhatsApp`, `sendTelnyxSms`, `sendResendEmail` y las 13 funciones de voz de `telnyxVoice.ts` que llaman a Telnyx. Todas se prueban con credenciales completas, `dryRun: false` (tenant con `dry_run = 0`) y `DRY_RUN=false`.
  - `:107`: con `ENVIRONMENT=sandbox`, el espía `vi.spyOn(globalThis, 'fetch')` no registra ninguna llamada.
  - `:115`: control con `ENVIRONMENT=production`, donde el espía sí registra la red.
- **Bug encontrado por el test:** solo `dialCall` revisaba el sandbox. Con el código anterior, 12 funciones de voz sí llamaban a fetch en sandbox: `answerCall`, `hangupCall`, `transferCall`, `bridgeCall`, `speakCall`, `startRecording`, `startRecordingGoverned`, `startStreamingAudio`, `generateWebRTCCredentials`, `startAIAssistant`, `createOrUpdateTelnyxAssistant` y `createCanacoMeridaAssistant`.
- Arreglo en `src/channels/telnyxVoice.ts:111`: `redVoz()` es el único punto de salida a la red de voz. Las 11 llamadas a `fetchJson` del archivo pasan por ahí, y en sandbox no hace red.

## 4. Skill por el mecanismo de Claude (Skills sobre MCP)

Revisé el changelog (https://claude.com/changelog/mcp-servers-now-deliver-skills) y la especificación normativa (`modelcontextprotocol/ext-skills`, `specification/beta/skills.mdx`, SEP-2640).

El mecanismo usa métodos MCP normales y no depende del transporte. Ya funciona con conectores remotos en Claude (Shopify, HubSpot, Atlassian), así que **sí aplica a nuestro MCP remoto y quedó implementado**:

- `src/routes/mcp.ts:247` (`server/discover`) e `initialize` declaran `capabilities.extensions["io.modelcontextprotocol/skills"] = {}` junto con `resources`.
- `src/routes/mcp.ts:345` implementa `skills/list` y `:354` implementa `skills/get`. Los dos devuelven `resultType: "complete"`, `ttlMs` y `cacheScope: "public"`.
  - La entrada tiene `uri` (`skill://arkangel-operador/SKILL.md`), `frontmatter` (el YAML del archivo convertido en objeto) y `resources` con `digest` en formato `sha256:<hex>` y `size` en bytes.
  - Una URI desconocida devuelve el error `-32602`.
- `src/mcp/skillOperador.ts`: construye la entrada y valida que el `name` coincida con el segmento de la URI.
- `src/mcp/skill-operador/SKILL.md`: se le agregó el frontmatter `name`/`description`/`license` que exige el formato Agent Skills.
- **Bug encontrado de paso:** la skill se leía con `readFile(process.cwd()/src/...)`. En el Worker no existe el sistema de archivos del repo, así que en producción se servía el texto de respaldo "Archivo de skill no disponible".
  - Ahora SKILL.md se empaqueta como texto: regla `Text` en `wrangler.jsonc:8`, y un plugin equivalente en `vitest.config.ts` para los tests.
  - Se verificó con `wrangler deploy --dry-run`: el bundle incluye `…-SKILL.md` como módulo y ya no aparece `readFile`.
- El recurso `skill://arkangel/operador` y el prompt `operador-skill` se mantienen como respaldo, con el mismo texto.
- Test en `tests/order4.test.ts:602`:
  - La declaración aparece en `server/discover` y en `initialize`.
  - El `digest` y el `size` se recalculan sobre lo que devuelve `resources/read`, igual que haría el host.
  - El `frontmatter` es idéntico al YAML del archivo del repo, y el texto servido es el archivo.
  - Una skill desconocida devuelve `-32602`.
  - El respaldo devuelve el mismo texto.
  - Sin credencial, la respuesta es 401.

Límites conocidos (no dependen de nosotros):

- Según el changelog, la función está en beta. Funciona en Claude y en Claude Code ≥ v2.1.331. Claude Desktop todavía no carga skills de conectores. En Team y Enterprise, un Owner tiene que activar "Skills over MCP".
- La forma del resultado de `server/discover` en la revisión base 2026-07-28 no está en la especificación de skills. Solo implementé lo que esa especificación exige: `capabilities` con `resources` y la extensión.

---

## Observación fuera de alcance (no se tocó)

`GET` y `POST /api/v1/nom151/psc/settings` y las demás rutas de `nom151` solo exigen un principal válido, no un scope. Por ejemplo, una llave de API con `cases:read` podría sobrescribir las credenciales de ATEB PSC. Queda documentado en el OpenAPI sin `x-required-scope`. Propongo corregirlo en la Orden 5: `legal:config` para escribir y `legal:read` para leer.

**Resuelto en la Orden 4d:** las 7 rutas exigen scope (`legal:config`, `legal:read`, `legal:evidence`). Ver `src/routes/nom151.ts` y `tests/scopesRutas.test.ts`.
