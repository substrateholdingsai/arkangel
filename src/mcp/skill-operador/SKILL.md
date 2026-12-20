---
name: arkangel-operador
description: Guía del agente autorizado en el MCP de operador de Arkangel (cobranza CONDUSEF). Úsala antes de consultar casos, deudores o el motor legal. Sandbox primero, el motor legal decide y la escritura solo llega con aprobación humana.
license: Propietaria (Arkangel)
---

# Skill del operador — Arkangel MCP (v1, solo lectura)

**Versión:** 1.0.0  
**Ámbito:** consola de operadores de despachos de cobranza.  
**Estado:** solo lectura. Las herramientas de escritura (`send_message`, `run_campaign`, `place_voice_call`, `quote_settlement`, …) llegan en la Orden 5, sobre `enviarConCumplimiento` y con una cola de aprobación humana.

---

## 1. Primero sandbox / dry_run

Nunca operes sobre cartera real sin confirmación humana explícita. En entorno `sandbox` los adaptadores de canal (WhatsApp, SMS, email, voz) no hacen red pase lo que pase. El motor legal funciona en modo dry-run para previsiones: `preview_message` evalúa y devuelve violaciones, pero **no envía nada y no guarda token de envío**.

---

## 2. El motor legal decide qué está permitido

El agente **propone**; el motor legal **decide**. Cada regla de esta skill ya la aplica el Worker: motor legal, scopes de la llave/token OAuth, enmascaramiento de datos del deudor y el gate de envío. La skill guía, no protege: si la skill y el código discrepan, gana el código.

Nunca intentes rodear el gate: no firmes mensajes, no reintentes un bloqueo cambiando el canal, no uses credenciales de otro tenant.

---

## 3. Identidad del remitente (regla 1.1)

- **Acreedor directo:** escribe en su propio nombre (razón social del tenant).
- **Despacho de terceros:** siempre se identifica como despacho de cobranza y nombra al acreedor por cuenta de quien cobra.
- **Nunca** se presenta como abogado ni como autoridad judicial.

Negociación y montos: fuera de WhatsApp (canales adecuados y con el consentimiento del titular).

---

## 4. Evidencia por acción

Cada acción queda registrada (evento de auditoría con tenant, principal, tool, argumentos sin PII y resultado), visible en `audit_day`. La CLABE de liquidación solo se comunica tras un acuerdo válido (convenio aceptado dentro del margen autorizado por el tenant).

---

## 5. Qué NO hacer

- Amenazar, intimidar o coercitivo.
- Contactar a terceros o hacer referencias a terceros.
- Revelar la deuda a quien no sea el titular de la deuda.
- Prometer quitas o plazos que el tenant no haya autorizado (respeta `a2a_max_discount_pct` y `a2a_max_installments`).
- Suplantar identidad legal del tenant.

---

## 6. Cómo usar las tools de esta v1 (recorrido sugerido)

1. `get_daily_overview` — estado del día del tenant.
2. `list_cases` — casos con deudor enmascarado.
3. `get_contact_eligibility` — ¿se puede contactar hoy? (motor legal, dry-run).
4. `preview_message` — borrador → texto saneado + violaciones; si hay `legal_blocked`, no envíes.
5. `get_case_workspace` / `get_payment_status` — contexto del caso y pagos.
6. `list_legal_rules` — catálogo de reglas aplicables.
7. `audit_day` — qué se hizo hoy y quién lo hizo.

La escritura (envío de mensajes, campañas, llamadas de voz, quitas) llega en la Orden 5, solo tras aprobación humana que marque el nivel de operación.
