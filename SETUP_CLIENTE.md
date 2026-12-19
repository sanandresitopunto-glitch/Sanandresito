# Guía rápida para desplegar este proyecto a un cliente nuevo

Esta copia es **100% independiente y marca blanca** (no contiene credenciales, datos, respaldos ni historial git de ningún otro negocio).

## 1. Crear repositorio Git propio del cliente
Esta carpeta ya viene con un repositorio Git limpio (`git init` sin remoto). Solo conéctalo al repositorio nuevo de GitHub del cliente:
```bash
git add .
git commit -m "Initial commit - cliente"
git remote add origin https://github.com/USUARIO/REPO-CLIENTE.git
git push -u origin main
```

## 2. Configurar variables de entorno (`.env` local y en Vercel)
Copia `.env.example` a `.env` (para correr local o inicializar la base de datos) y configura las mismas variables en **Vercel → Settings → Environment Variables**:

- `MONGO_URI`: cadena de conexión de la base de datos MongoDB Atlas exclusiva de este cliente (por ejemplo: `.../joyeria_cliente_1`).
- `AUTH_SECRET`: secreto aleatorio de al menos 32 caracteres (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`).
- `NEXUS_ENABLE_CHAIN_LOTS`: `1` (habilita lotes de inventario) o `0`.
- *(Opcional IA / WhatsApp CRM)*: `DEEPSEEK_API_KEY`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`.
- *(Opcional Web Push)*: `NEXUS_ENABLE_WEB_PUSH=1`, `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, `WEB_PUSH_SUBJECT=https://dominio-del-cliente.vercel.app`.

## 3. Inicializar la base de datos nueva del cliente (una sola vez)
Con `MONGO_URI` configurada en `.env`, ejecuta:
```bash
npm run init-db
```
*(Puedes personalizar antes con `STORE_NAME`, `ADMIN_NAME`, `ADMIN_EMAIL` y `ADMIN_PASSWORD` en `.env`.)*

Credenciales iniciales por defecto si no las cambias en `.env`:
- **Usuario:** `admin@mijoyeria.com`
- **Contraseña:** `Admin1234!` *(cámbiala apenas inicies sesión en Configuración → Usuarios)*.

## 4. Configurar la marca desde el sistema
Una vez dentro como Super Administrador:
1. Ve a **Configuración → Información de la Tienda**: cambia el nombre comercial, NIT, teléfono, dirección y sube el logo del cliente.
2. Ve a **Formas de Pago / Cuentas**: agrega o edita las cuentas bancarias propias del cliente.
