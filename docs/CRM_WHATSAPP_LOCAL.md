# CRM & WhatsApp IA — Entorno Aislado y Producción

Este módulo agrega una pestaña nativa **CRM & WhatsApp IA** al sistema sin alterar `db.json`, el documento `main_store` de MongoDB ni las validaciones financieras del POS.

## 1. Probar localmente en entorno aislado

Desde la raíz del proyecto:

```powershell
node scripts/crm-local.js
```

O mediante npm:

```powershell
npm run demo:crm
```

Abrir <http://127.0.0.1:43140> (escucha únicamente en `127.0.0.1`).

- **Super Admin:** `local@example.test` / `CrmLocal2026!`
- **Gerente (acceso CRM permitido):** `gerente@example.test` / `CrmLocal2026!`
- **Cajera (bloqueada por defecto en CRM):** `cajera@example.test` / `CrmLocal2026!`

Los datos ficticios se guardan por separado en `scratch/crm-local/demo-db.json` y `scratch/crm-local/demo-crm.json` (ignorados por Git). Nunca lee ni modifica `db.json` ni MongoDB.

### Qué probar en el sandbox
1. Entrar a **CRM & WhatsApp IA** en el menú lateral.
2. Usar **📲 Simular WhatsApp** para enviar un mensaje entrante (por ejemplo: *"¿Tienen cadena oro 18k y a cómo el gramo?"*).
3. Verificar que el Bot IA responde consultando el inventario ficticio real, sin exponer costos internos.
4. En **💎 Cotizar del inventario**, agregar una joya a la cotización y pulsar **🛒 Cargar al POS** para transferirla al carrito.
5. Abrir una conversación como `Camila Restrepo` y ver el cruce automático con su saldo de Plan Separe en la ficha derecha.
6. Responder manualmente como asesor para comprobar que el Bot se pausa automáticamente en esa conversación.

## 2. Almacenamiento separado en producción

- **MongoDB (producción):** usa colecciones independientes (`crm_conversations`, `crm_messages`, `crm_settings`), evitando conflictos `HTTP 409` con las ventas simultáneas de `main_store`.
- **Local JSON:** usa un archivo separado (`NEXUS_CRM_FILE` o `<DB_FILE>.crm.json`).

## 3. Conectar Meta WhatsApp Cloud API en producción

En **CRM & WhatsApp IA → ⚙️ WhatsApp & Bot** (o mediante variables de entorno en Vercel):
- `WHATSAPP_PHONE_NUMBER_ID`
- `WHATSAPP_ACCESS_TOKEN`
- `WHATSAPP_VERIFY_TOKEN`
- `WHATSAPP_APP_SECRET` (valida la firma `x-hub-signature-256` en cada webhook)
- `DEEPSEEK_API_KEY` (opcional; si no se configura, opera el asistente determinístico de catálogo)

URL de Webhook para Meta Developers:
`https://<tu-dominio>/api/crm/whatsapp-webhook`
