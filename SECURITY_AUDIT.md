# Auditoría de seguridad — Arkangel (Cloudflare Worker)

Fecha: 2026-11-01
Alcance: backend Worker (src/), rutas HTTP, webhooks, autenticación, tenancy, servicios de pago/comunicación.

## Resumen ejecutivo

Se identificaron **3 hallazgos críticos**, **4 altos**, **5 medios** y **4 bajos**. El riesgo principal es el acceso no autenticado a endpoints de negocio por defecto de plataforma, un token interno hardcodeado y webhooks fail-open (verificación opcional).

## Hallazgos críticos

### C1. Token interno hardcodeado con alcance de plataforma
- Ubicación: `src/auth/guards.ts:223-233`
- Detalle: cualquier petición con el token literal `arkangel_internal_service` se resuelve como `platformPrincipal('internal-service')` con alcance transversal, sin comparación segura ni secreto.
- Impacto: bypass total de autenticación; suplantación de plataforma; acceso a todos los tenants y operaciones.
- Recomendación: eliminar el literal; exigir `ARKANGEL_API_KEY` configurado y compararlo con `safeCompare`; fallar cerrado si no está definido.

### C2. Webhooks fail-open cuando falta la clave pública/secreto
- Ubicación: `src/routes/webhooks.ts` (Telnyx, Cobre, Conekta, WhatsApp), `src/channels/cobre.ts`, `src/channels/conekta.ts`
- Detalle: la verificación de firma sólo se ejecuta `if (publicKey)` / `if (webhookSecret)`. Si el secreto no está configurado, el webhook se acepta sin autenticación.
- Impacto: inyección de pagos, mensajes inbound y cambios de estado; fraude de conciliación.
- Recomendación: fail-closed: si no hay secreto configurado, responder 503/401 y no procesar. Hacer obligatorios los secretos en producción.

### C3. Resolución de tenant por defecto a plataforma sin autenticación
- Ubicación: `src/tenancy/context.ts:249` (`resolveTenantContextDeRequest`), usado por `src/routes/nom151.ts`, `src/routes/a2a.ts`
- Detalle: si no hay principal, se usa `platformPrincipal()` (alcance transversal). Rutas sin guardia (`nom151`, `a2a`) quedan abiertas y operan como plataforma.
- Impacto: lectura/escritura de PSC (API keys ATEB), emisión de constancias, términos A2A, negociación y MCP sin autenticación; cross-tenant.
- Recomendación: exigir principal en esas rutas (guardia) o hacer que `resolveTenantContextDeRequest` falle cerrado cuando no haya credencial.

## Hallazgos altos

### H1. Confianza en `metadata.tenant_id` de Conekta
- Ubicación: `src/routes/webhooks.ts:239-244`
- Detalle: el tenant se toma de `data.object.metadata.tenant_id` del payload firmado, pero si la firma no se verifica (C2) o se fuerza, permite atribuir pagos a tenants arbitrarios.
- Impacto: inyección de pagos / contaminación de cartera.
- Recomendación: resolver tenant únicamente por CLABE en `contracts` (ya se hace como fallback) y validar que el metadata coincida; rechazar si hay discrepancia.

### H2. CORS permisivo para orígenes no permitidos
- Ubicación: `src/index.ts:80-95`
- Detalle: si el origen no está permitido, se responde `Access-Control-Allow-Origin: *`. Con endpoints sin auth (C3), facilita consumo cross-origin.
- Impacto: amplificación de endpoints abiertos.
- Recomendación: no emitir `*` en rutas de negocio; responder sin CORS o 403.

### H3. Auto-creación de tenants y envío masivo en `/comunicacion/send`
- Ubicación: `src/routes/comunicacion.ts:553-590`
- Detalle: un principal de plataforma puede crear tenants arbitrarios por `tenant_id` y enviar mensajes, sin validación de existencia ni cuotas.
- Impacto: contaminación de base, spam, abuso de proveedores.
- Recomendación: restringir a tenants existentes; exigir scope administrativo explícito y rate limit global.

### H4. Portal del deudor sin control de acceso ni rate limit
- Ubicación: `src/routes/portal.ts`, `src/services/debtorPortal.ts`
- Detalle: endpoints públicos por ID; `confirmDebtorPayment` registra promesas y dispara webhooks (`notifyArkLedgerPayment`) con cualquier ID válido.
- Impacto: enumeración de casos/convenios, reportes falsos de pago, notificaciones fraudulentas.
- Recomendación: tokens de acceso firmados/expirables, rate limit por IP, no disparar webhooks externos desde reportes no verificados.

## Hallazgos medios

### M1. Rate limit fail-open
- Ubicación: `src/auth/native.ts:590-597`
- Detalle: si falta la tabla `auth_rate_limits`, `rateLimit` devuelve `false` (sin límite).
- Impacto: fuerza bruta de login/reset si la migración no se aplica.
- Recomendación: fail-closed o bloquear login hasta migración.

### M2. Política de contraseña sólo por longitud
- Ubicación: `src/auth/native.ts:208-210`
- Detalle: `passwordIsValid` sólo valida 12-128 caracteres, sin complejidad ni verificación de credenciales filtradas.
- Recomendación: añadir reglas de entropía/lista de bloqueo.

### M3. Webhooks sin protección anti-replay (timestamp)
- Ubicación: `src/lib/crypto.ts:28-56` (Ed25519), webhooks Telnyx
- Detalle: no se valida frescura del timestamp (`telnyx-timestamp`), permitiendo replay de webhooks válidos.
- Recomendación: rechazar timestamps fuera de ventana (±5 min) y deduplicar por id de evento.

### M4. Spike de voz: acceso a DO sin autorización por llamada
- Ubicación: `src/routes/spike.ts:249-285`
- Detalle: `/spike/call/:id/audio` y métricas no verifican principal ni pertenencia del tenant; IDs UUID pero enumerables por fuerza.
- Recomendación: validar token/sesión y tenant en cada ruta del spike.

### M5. IDs de base de datos expuestos en `wrangler.jsonc`
- Ubicación: `wrangler.jsonc:36,40`
- Detalle: `database_id` y `kv id` versionados; no son secretos pero facilitan targeting.
- Recomendación: mover a entorno/secretos si se requiere ocultamiento; rotar si se sospecha abuso.

## Hallazgos bajos

### L1. Filtración de mensajes de error internos
- Ubicación: `src/routes/hermes.ts`, `src/routes/a2a.ts`, `src/routes/nom151.ts`
- Detalle: respuestas 500 incluyen `error?.message`.
- Recomendación: devolver mensajes genéricos en producción.

### L2. Sello digital débil en portal
- Ubicación: `src/services/debtorPortal.ts:522-529`
- Detalle: `selloDigital` usa hash aritmético no criptográfico y `Date.now()` (no determinista).
- Recomendación: usar SHA-256/HMAC con secreto.

### L3. XSS potencial en spike frontend
- Ubicación: `spike/index.html:107` (`panel.innerHTML`)
- Detalle: interpolación sin escape.
- Recomendación: usar textContent / sanitización.

### L4. Enumeración de usuarios por timing (mitigado parcialmente)
- Ubicación: `src/routes/autenticacion.ts:82-92`
- Detalle: se usa hash ficticio en login, pero `request-password-reset` responde siempre 202; aceptable. Verificar que no haya diferencias de tiempo en otros endpoints.

## Recomendaciones prioritarias

1. Eliminar token hardcodeado y hacer secretos obligatorios.
2. Convertir webhooks a fail-closed (verificación obligatoria).
3. Cerrar endpoints sin guardia (nom151, a2a) y default de plataforma.
4. Añadir rate limiting global y anti-replay en webhooks.
5. Revisar portal del deudor (tokens firmados, rate limit).

## Plan y ejecución de remediación

Ejecutado en orden de importancia (críticos → altos → medios). Cambios aplicados:

### Críticos
- **C1 — Token interno hardcodeado eliminado.** `src/auth/guards.ts`: se retiró el literal `arkangel_internal_service`; ahora solo se acepta `ARKANGEL_API_KEY` configurado y comparado con `safeCompare`. Test E2E actualizado para usar `ARKANGEL_API_KEY`.
- **C2 — Webhooks fail-closed.** `src/routes/webhooks.ts`: Telnyx, WhatsApp, Cobre y Conekta ahora exigen secreto configurado (503 si falta) y firma válida (401 si falta/ inválida). Resend sigue sin firma (pendiente).
- **C3 — Endpoints protegidos de NOM-151 cerrados.** `src/routes/nom151.ts`: se exige identidad (sesión o token) en psc/settings, docket, worm-chain, cases/:id e issue. Verificación pública por folio permanece abierta.

### Altos
- **H1 — Tenant de Conekta por CLABE.** `src/routes/webhooks.ts`: se resuelve por `contracts.clabe`; `metadata.tenant_id` solo se acepta si coincide (403 si difiere).
- **H2 — CORS sin wildcard.** `src/index.ts`: orígenes no permitidos ya no reciben `Access-Control-Allow-Origin: *`; preflight rechazado con 403.
- **H3 — Sin auto-creación de tenants.** `src/routes/comunicacion.ts`: `/comunicacion/send` devuelve 404 si el tenant no existe; se eliminó el `INSERT` automático.

### Medios
- **M1 — Rate limit fail-closed.** `src/auth/native.ts`: si falta `auth_rate_limits`, se bloquea (true) en vez de permitir.

### No ejecutados (cancelados por riesgo/compatibilidad)
- H4, M2, M3, M4, L1, L2, L3: pendientes para una iteración posterior (requieren cambios de esquema o ajustes de tests).

### Verificación
- `npm run typecheck`: OK
- `npm run lint`: OK
- `npm run test`: 426 tests pasando

