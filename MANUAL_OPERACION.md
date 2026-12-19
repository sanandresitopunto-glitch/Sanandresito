# Manual de Operación — Sistema POS, Inventario y Finanzas para Joyería

Guía rápida, directa y opción por opción para operar el sistema desde el primer día.

---

## 0. Primeros pasos al entrar por primera vez
1. **Inicia sesión** con el usuario `Super Admin` inicial.
2. **Cambia tu contraseña:** haz clic en tu nombre abajo a la izquierda → *Cambiar Mi Contraseña*.
3. **Configura tu joyería:** ve a **Sistema → Configurar**, coloca nombre comercial, razón social, NIT, teléfono, dirección, tasa de IVA (si aplica) y sube tu **logo**.
4. **Configura tus cuentas bancarias:** ve a **Gestión → Formas de Pago** y crea/ajusta tus cuentas (ej. Bancolombia, Nequi, Daviplata, Datáfono).
5. **Abre el turno de caja:** arriba en el encabezado haz clic en el indicador de caja (*Caja Cerrada*) → ingresa la base inicial en efectivo (y banco si aplica) para poder facturar en POS.

---

## 1. Barra Superior (Encabezado)
- **Estado de Caja (Turno):** muestra si la caja está *Abierta* o *Cerrada*. Haz clic para abrir o cerrar turno.
- **+ Nueva Venta POS:** acceso directo inmediato al Punto de Venta.
- **Campana (Notificaciones y Aprobaciones):**
  - **Super Administradores:** muestra el contador rojo de solicitudes pendientes cuando otro usuario intenta editar/eliminar productos, proveedores, gastos o reversar movimientos. Permite **Aprobar y ejecutar** o **Rechazar** en 1 clic.
  - **Otros usuarios:** muestra el estado de sus propias solicitudes (*Pendiente*, *Aprobada*, *Rechazada*).
  - **Avisos push en este dispositivo:** botón al pie del modal para activar alertas en el celular o navegador.

---

## 2. Principal
- **Dashboard:** resumen diario en tiempo real (ventas de hoy, efectivo en caja, valor del inventario, cartera pendiente, últimas ventas y gráficas).
- **Nexus AI Copilot:** asistente inteligente lateral para consultar resúmenes de ventas, inventario, cartera o márgenes en lenguaje natural.
- **Punto de Venta (POS):**
  - Busca por nombre o **SKU / Código** (o filtra por categoría).
  - Para joyas por **pesaje** (gramos) o **lotes**, ingresa exactamente los gramos o unidades vendidas.
  - Selecciona el **cliente** y el **método de pago** (*Efectivo*, *Tarjeta*, *Transferencia* indicando la cuenta destino, *Crédito*, *Plan Separe* o *Pago Mixto*).
  - Al finalizar, genera el **ticket térmico** listo para imprimir o compartir.
- **CRM & WhatsApp IA:** bandeja de chats conectados a WhatsApp Business. El bot responde consultas de catálogo según tu inventario real (sin dar precios exactos salvo estimado si el cliente lo pide) y puedes tomar el chat manualmente o generar borradores con IA en cualquier momento.

---

## 3. Gestión & Personal
- **Usuarios:** crea cuentas para administradores, gerentes, cajeros o contadores, asígnales un perfil y activa/desactiva accesos. *(Solo Super Admin gestiona contraseñas y usuarios).*
- **Clientes:** directorio de clientes con documento, teléfono, dirección, cupo de crédito y métodos de pago permitidos.
- **Proveedores:** directorio de proveedores con NIT, datos bancarios y saldo pendiente por pagar.
- **Perfiles & Permisos:** define qué módulos puede ver u operar cada rol.
- **Gastos:** registra gastos operativos (arriendo, domicilios, servicios, etc.) indicando si salen de *Efectivo en caja* (requiere turno abierto) o de una *Cuenta bancaria*. Permite exportar a Excel.
- **Formas de Pago:** administra los métodos de cobro y **cuentas bancarias** de la joyería. Muestra tarjetas con el saldo disponible de cada cuenta, botón **Ver Extracto** (todos los ingresos/salidas) y **Ajustar Saldo** (ingresos, retiros o transferencias entre cuentas con trazabilidad).

---

## 4. Finanzas
- **Ventas:** historial completo de facturas y tickets POS. Permite reimprimir comprobantes, filtrar por fechas/método, exportar a Excel y **Reversar Venta** (devuelve stock al inventario y registra el reintegro de dinero; si no eres Super Admin, envía solicitud de aprobación).
- **Comprar:** módulo de ingreso de mercancía. Soporta:
  - **Pesaje (gramos)** y **Unidades** (extras con/sin gramaje).
  - **Lotes de inventario** (control conjunto por unidades + gramos).
  - **Chatarra** (oro nacional/italiano por gramos con hasta 6 decimales).
  - Define si la compra se paga de contado (*Efectivo* o *Banco*) o queda a **crédito con el proveedor** (total o parcial).
  - Desde aquí también puedes **Editar compra** (nombre, SKU, proveedor, costos, abonos) o **Reversar compra** (sujeto a aprobación si no eres Super Admin).
- **Créditos Clientes:** cartera pendiente por cobrar (ventas a crédito y Plan Separe). Registra **abonos** parciales o totales eligiendo la cuenta donde entra el dinero.
- **Créditos Proveedores:** obligaciones pendientes por pagar a proveedores. Registra **abonos** desde caja o banco, revisa las órdenes vinculadas o ajusta saldos (sujeto a aprobación si no eres Super Admin).

---

## 5. Inventario
- **Productos:** catálogo completo con SKU único, categoría, costo por gramo/unidad, precio de venta y stock actual. Permite buscar, filtrar por categoría/estado, exportar CSV/Excel, editar o eliminar *(ediciones y eliminaciones de usuarios no-Super Admin requieren aprobación)*.
- **Servicios:** catálogo de servicios de taller (soldaduras, engastes, pulido, baños, etc.) con precio fijo para facturar en POS.
- **Categorías:** organiza metales y líneas de producto (*NACIONAL*, *Oro 18K*, *Oro 14K*, *Plata 925*, *Piedras*, *Relojes*, etc.) y define si pertenecen al inventario principal o extras.
- **Activos Fijos:** registro de vitrinas, básculas, cajas fuertes, equipos y mobiliario con su valor.

---

## 6. Reportes (Operativos y Auditoría)
- **Finanzas:** resumen de ingresos, egresos, utilidad neta y flujo por método de pago en un rango de fechas.
- **Compras:** histórico de órdenes de compra por proveedor, categoría, estado y valor.
- **Reporte General:** consolidado operativo completo del período seleccionado, exportable a Excel y CSV.
- **Cuadre de Caja:** historial de turnos abiertos y cerrados con arqueo físico, esperado en gaveta, movimientos de bancos del turno y diferencias.
- **Abonos Ventas:** listado detallado de todos los abonos recibidos de clientes (con cuenta destino y fecha).
- **Abonos Compras:** listado detallado de todos los pagos realizados a proveedores (permite anular abonos erróneos con aprobación).

---

## 7. Informes (Ejecutivos)
- **Balance:** estado financiero consolidado (activos, inventario a costo, cartera por cobrar, efectivo/bancos vs. pasivos/deudas a proveedores y patrimonio neto), exportable a Excel.
- **Ventas por Producto:** ranking de los artículos y categorías más vendidos por cantidad/gramos e ingresos.
- **Tendencia:** busca cualquier producto o categoría para ver su comportamiento histórico de ventas y rotación.
- **Listado Periodos:** comparativa lado a lado de ventas, costos, gastos y utilidad entre distintos períodos (días, semanas o meses), exportable a Excel/CSV.
- **Radar Stock:** proyección de agotamiento a 30 días (detecta productos con stock bajo, sin rotación o próximos a agotarse).
- **Cartera Clientes:** análisis de morosidad y antigüedad de saldos por cliente, exportable a Excel/CSV.
- **Margen Real:** muestra el costo real vs. precio de venta y margen de ganancia de cada producto; permite fijar o actualizar rápidamente el precio de venta desde ahí.

---

## 8. Sistema
- **Configurar:**
  - **Información General & Fiscal:** nombre, razón social, NIT, teléfono, dirección e IVA.
  - **Marca y Apariencia:** logotipo, colores, tipografía y tema claro/oscuro.
  - **Cotizaciones del Día:** precios de referencia por gramo (Oro 18k, Oro 14k, Plata 925) visibles en el POS.
  - **Seguridad:** cambio de contraseña del usuario actual.

---

## Regla de Oro de Seguridad (Control Super Admin)
Para proteger el inventario y el dinero del negocio, **solo el Super Administrador** ejecuta de forma inmediata acciones críticas. Si otro usuario (Administrador, Gerente, Cajero, etc.) intenta:
- Editar o eliminar un **producto** (en Productos o desde una Orden de Compra)
- Editar o eliminar un **proveedor** o ajustar su deuda
- Reversar una **venta**, una **compra** o un **movimiento bancario**
- Anular o editar un **gasto** o anular un **abono a proveedor**

El sistema **no aplica el cambio al instante**: envía una **notificación automática a la campana** del Super Administrador con el detalle exacto (*antes → después* y motivo) para que lo **apruebe o rechace en 1 clic**.
