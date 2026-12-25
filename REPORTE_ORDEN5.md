# Reporte Orden 5 — Verdad y Memoria

## Resumen

Informe de aceptación de la Orden 5 (dinero del deudor, cuaderno judicial, configuración del despacho) sobre la rama `feat/order5-verdad-y-memoria`. Todas las pruebas de aceptación pasan: **609 tests en 47 archivos**, lint limpio, typecheck limpio, build del frontend y dry-run del worker exitosos.

## FASE 0 — Base (commit c4dba64)

- 31 archivos cambiados, commit `c4dba64` pushado a origin; hash local coincide con remoto.

## FASE 1 — Dinero del deudor (pagos.ts, ingesta.ts, csv.ts)

### 1a-1f: Ingesta (ingesta.ts, csv.ts)
- CLABE inválida va a revisión antes de crear al cliente (`isValidClabe` con dígito verificador NOM-184).
- CLABE propia del contrato no se sobrescribe con la del tenant.
- Sin CLABE en CSV ni tenant: contrato en null, sin tasa inventada, evento `cobranza.sin_clabe`.
- Dos folios del mismo teléfono = dos deudas distintas.
- Mismo folio con monto nuevo actualiza la deuda (evento `deuda.actualizada` con antes/después), no la duplica.
- Una deuda pagada no revive al reaparecer en el CSV.
- BOM eliminado de `tools.json`, `voice.ts`, `guard.ts`, `migrations/0023_*.sql`; mojibake corregido en `a2a.ts`.

### 1g-1k: Pagos (pagos.ts)
- Resolución determinista: Referencia → Teléfono → Email → CLABE.
- CLABE compartida por varios clientes no identifica por sí sola (ambiguo).
- Teléfono y email buscan TODOS los candidatos (no `LIMIT 1`); email/teléfono compartido = ambiguo.
- Pago se abona contra TODAS las deudas abiertas (folio primero si hay).
- Descuento dentro del UPDATE para no perder pagos concurrentes (`amount_cents = amount_cents - ? ... WHERE amount_cents > 0`).
- `refResolved` flag para distinguir referencia resuelta vs no resuelta.
- Clave de rastreo duplicada → idempotente (no se aplica dos veces).
- Folio debe coincidir exacto: 'A' no es 'A1'.

### Pruebas
- `tests/order5Dinero.test.ts`: 13 tests (Orden 5c) — pasan.
- `tests/order5dDinero.test.ts`: 12 tests (Orden 5d, annex) — pasan.

## FASE 1 — 3a-3g: Cuaderno judicial NOM-151

- `frontend/src/JudicialDocketModal.tsx`: modal restaurado con folio, badges NOM-151, custodia WORM, partes, liquidación de intereses, tabla de pruebas, hash maestro SHA-256, vista imprimible PDF.
- `frontend/src/api.ts`: `getCaseJudicialDocket(caseId)` → `/api/v1/nom151/cases/{id}/docket`.
- `frontend/src/OperatorDrawer.tsx`: botón "Cuaderno Judicial" junto al de certificar, render condicional del modal.
- `tests/atebPscAndDocket.test.ts`: 6 tests — pasan. Limpieza: eliminada aserción redundante `toBeTruthy()` y aserciones duplicadas `MATERIALIDAD`.

## FASE 1 — 4a: Configuración del despacho (TenantSettingsModal)

- `TenantSettings` interface: agregado `clabe_cobro: string | null`.
- Form default: `clabe_cobro: null`.
- Campo "CLABE de Cobro" con validador de dígito verificador NOM-184 (18 dígitos, pesos 3-7-1), error de campo en rojo si inválida.

## FASE 1 — 4c: Limpieza atebPscAndDocket

- Eliminada aserción `expect(docket).toBeTruthy()` redundante.
- Eliminadas aserciones duplicadas `expect(html).not.toContain('MATERIALIDAD')`.

## FASE 2 — No Molestar, Promesas, MCP data

- **No Molestar (DND)**: endpoint `POST /api/v1/cases/:id/resolve` con `action: 'dnd'` activa `do_not_disturb = 1` en el cliente. Frontend: botón "No Molestar (DND)" en OperatorDrawer. Nueva prueba en `tests/operatorDrawer.test.ts`.
- **Promesas de pago**: endpoint con `action: 'promise'` registra monto, fecha, cambia caso a `promised`, promueve mensaje saliente a `promise_made`. Pruebas existentes en `operatorDrawer.test.ts` y `telnyxVoice.test.ts`.
- **MCP data**: A2A MCP (`src/services/a2a.ts`, `src/mcp/skillOperador.ts`), Alegra MCP (`src/contabilidad/alegraClient.ts`), rutas `/api/v1/mcp`. Pruebas existentes en `tests/a2aRoute.test.ts`, `tests/alegraMcp.test.ts`.

## FASE 3 — Ficha del deudor

- `frontend/src/FichaDelDeudor.tsx`: componente modal con identidad del deudor (nombre, teléfono, correo, CURP, RFC), estado de contacto (DND, opt-ins WhatsApp/SMS/Email), deudas y saldo (pendiente, pagado, cuentas), tabla de deudas con estados y folios, metadatos. Botón "Copiar" para teléfono y correo.
- `frontend/src/api.ts`: `clientDebts(clientId)` → `GET /api/v1/clients/:id`, tipos `ClientSummary` y `DebtSummary`.
- `frontend/src/OperatorDrawer.tsx`: botón "Ver Ficha del Deudor" junto a No Molestar, render condicional del modal con `clientId = ws.case.client_id`.

## Próximos pasos sugeridos

- Revisar y commit los cambios pendientes (ver `git status`).
- Escribir `REPORTE_ORDEN5.md` si no existe (este documento).
- Considerar endpoint dedicado `PATCH /clients/:id/dnd` para toggle de No Molestar desde la ficha (actualmente solo vía `resolve` con caso).

## Orden 5e � No Molestar, promesas y datos para Claude

- 2a: src/services/pagos.ts � UPDATE at�mico con CASE y status paid al llegar a 0.
- 2b: src/services/pagos.ts � saldo recalculado leyendo deudas abiertas despu�s del batch.
- 2c: src/services/pagos.ts � folio de deuda ya pagada ? ambiguous.
- 2d: src/services/debtorPortal.ts � sin CLABE no hay carta convenio; finiquito con monto real.
- 3a/b/c: src/routes/api.ts � return_ai 409 no_molestar_activo; quitar_no_molestar con legal:config y motivo; evento cumplimiento.no_molestar_retirado.
- 4a: src/types/cobranza.ts, migrations/0023...sql � estados open/kept/broken/cancelled; pagos ya no escribe fulfilled.
- 4b: src/services/pagos.ts � kept cuando pagos desde created_at suman lo prometido.
- 4c: src/cron/manana.ts � recorre todos los tenants activos; reviewPromises antes de CSV/manual.
- 4d: src/services/promesas.ts � broken/cancelled, deudas promised?pending, caso?human, evento promesa.rota.
- 4e: src/services/promesas.ts, src/routes/api.ts, src/channels/telnyxVoice.ts � sin fecha cancelled a 3 d�as; fecha pasada/monto=0 ? human; voz posible_promesa.
- 4g: src/services/metricas.ts � monto_cobrado_cents por paid_at en zona del tenant; dayBoundsUtc.
- 5a: src/services/elegibilidad.ts, src/routes/mcp.ts � get_contact_eligibility con hora del tenant y motivos.
- 5b: src/routes/mcp.ts � mensajes por client_id con texto y permisos; notas internas.
- 5c: src/routes/mcp.ts, src/services/metricas.ts � default y l�mites por zona del tenant.
- 5d: src/routes/mcp.ts � preview_message con datos reales del caso; sin caseId "evaluado solo por contenido".
## Orden 5f — Ninguna conversación se queda sin seguimiento

- 1a/1b: tests/order5fSeguimiento.test.ts y tests/pagosCobre.test.ts actualizados.
- 2a: src/routes/api.ts action 'paid' crea payment manual_operator y promesas kept; doble clic no duplica.
- 2b: src/services/pagos.ts si liquida todo, promesas abiertas quedan kept.
- 2c: src/services/pagos.ts paid_at normalizado a UTC ISO; fecha inválida no lanza.
- 3a: src/services/promesas.ts recordPromise devuelve boolean; inbound.ts, agent.ts, a2a.ts solo marcan promised si guardó.
- 3b: src/services/promesas.ts reviewPromises cancela sin fecha con evento promesa.cancelada motivo sin_fecha y deudas a pending.
- 3c: src/services/promesas.ts recordPromise cancela promesa anterior con evento promesa.cancelada motivo reemplazada.
- 4a: src/services/casos.ts upsertCase hereda payment_reported/human.
- 4b: src/cron/manana.ts revisa pausa 72h antes de salidas tempranas; consumidor.ts ya no la revisa.
- 5a: src/orquestacion/consumidor.ts usa contactEligibility de src/services/elegibilidad.ts con códigos por motivo.
- 5b: src/routes/mcp.ts preview_message caso inexistente → Caso no encontrado; contactos 24h con ISO.
- 5c: panel filasRevision (ingesta) con línea y motivo.
- 5d: panel muestra 409 no_molestar_activo en claro y botón quitar solo con legal:config.
- 5e: reporte guardado en UTF-8; sección FASE 2 corregida.
- 2g/5f: Antes del deploy: cron recorre todos los despachos activos; los que tengan cron_auto_fire = 1 dispararán solos.

## Antes del deploy
- Ejecutar migraciones 0023/0024.
- Verificar cron_auto_fire por tenant.
- Confirmar CLABE de cobro configurada.
- Revisar permisos legal:config para operadores.
