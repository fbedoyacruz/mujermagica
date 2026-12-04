# Diagnóstico de arquitectura para Puntos Mágicos

**Proyecto:** ANDRE CG Mujer Mágica
**Alcance:** diagnóstico estático del repositorio para integrar el módulo Puntos Mágicos al POS existente.
**Estado:** propuesta para revisión; no se modificaron código, esquemas ni configuraciones.

## Resumen ejecutivo

El POS que actualmente se inicia para la operación está en `Fuentes/sistema-completo.html`, con una API Express en `backend-node/` y persistencia MySQL en la base `mujermagicabd`. El frontend consulta y guarda el estado mediante esa API. El directorio `prototipo_ia_back_front/` contiene otra implementación —Angular y Spring Boot— que su README describe como prototipo separado y cuya configuración usa otra base, `inventario`.

Por lo tanto, Puntos Mágicos debe integrarse primero al POS Node/MySQL existente: reutilizar `customers`, `sales` y el flujo del punto de venta; no crear clientes, ventas ni productos alternos. El principal impedimento técnico es el guardado actual: cada `PUT /api/state` reemplaza el contenido de numerosas tablas. Antes de guardar movimientos de puntos, debe definirse una operación de persistencia transaccional que conserve el historial y coordine los puntos con la venta.

Este diagnóstico se basa en los archivos del repositorio, no en una conexión a una instancia MySQL ni en una ejecución del sistema.

## Restricciones y requisitos definidos por el negocio

Estas consideraciones son vinculantes para el diseño y se reflejan en las secciones siguientes. Son requisitos de la fase de diseño; **no se ha implementado nada**.

| # | Requisito | Efecto en el diseño |
|---|---|---|
| R1 | El módulo debe vivir en archivos propios, separados de `Fuentes/sistema-completo.html` y de `backend-node/server.js`, pero integrarse con el front y el backend principales. | Ver [Organización en archivos separados](#organización-en-archivos-separados). Es viable con cambios mínimos en los archivos existentes. |
| R2 | Los datos actuales no se modifican. Los clientes ya existen. | El módulo solo agrega tablas nuevas. No se altera `customers`, `sales` ni sus datos. Ver [Clientes existentes y carga de puntos](#clientes-existentes-y-carga-de-puntos). |
| R3 | Botón "Actualizar información del cliente" que revise sus compras y asigne los puntos que le falten. | Proceso idempotente de reconciliación por cliente, basado en las ventas existentes. |
| R4 | Nueva pestaña o menú en el front principal: **Productos redimibles por puntos**, con parametrización. | Catálogo de redención propio que referencia `products` sin duplicarlo. |
| R5 | La factura muestra un campo de **puntos disponibles** y **total de puntos**, más un mensaje que incentive al cliente a no perder sus puntos. | Cambio en la plantilla de factura/recibo. Ver [Factura](#factura). |
| R6 | El prototipo Java/Angular (`prototipo_ia_back_front/`) **no se toca**. La migración a ese entorno será posterior. | Todo el trabajo es en HTML/JavaScript/Node/MySQL. Se mantiene un diseño de datos y de reglas portable. |
| R7 | Revisar el uso de `TRUNCATE TABLE` en el flujo de guardado, que en MySQL implica un commit. | Verificado en el código. Ver riesgo 2 y [Bloqueo técnico: guardado por reemplazo](#bloqueo-técnico-guardado-por-reemplazo). |
| R8 | Los puntos son **automáticos** y solo se suman por compra. No existe carga manual de puntos. | No habrá endpoint, pantalla ni rol para agregar o ajustar puntos manualmente. Ver [Regla de puntos automáticos](#regla-de-puntos-automáticos). |

### Organización en archivos separados

Sí es posible. El módulo no necesita agrandar los archivos principales:

- **Frontend.** `sistema-completo.html` usa un `<script>` clásico con funciones globales (`renderSidebar`, `renderView`, `verFactura`, `confirmarVenta`, `saveDB`, `loadDB`, `escapeHtml`, `formatCurrency` y el objeto `db`). Un archivo nuevo, por ejemplo `Fuentes/js/loyalty/loyalty.js`, puede cargarse con una etiqueta `<script src>` y usar esas mismas funciones globales. El módulo se integra mediante puntos de enganche pequeños en el HTML: una entrada de menú, un caso en `renderView()`, una llamada desde la factura y otra desde la confirmación de venta. Los módulos de `Fuentes/js/` actuales (`database.js`, `customers.js`, etc.) usan sintaxis `import/export` y no son el flujo activo del HTML integrado. El archivo nuevo debe escribirse como script clásico, para ser coherente con el HTML activo.
- **Backend.** `server.js` registra sus rutas directamente y solo expone `/api/state`, `/api/migrate`, `/api/upload-image` y `/api/health`. El módulo puede ser un router Express en un archivo propio, por ejemplo `backend-node/loyalty/routes.js`, con sus servicios y reglas en archivos hermanos. `server.js` solo necesitaría una línea para montarlo (por ejemplo, bajo `/api/loyalty`), igual que hoy se monta el middleware existente. Las tablas del módulo se crearían desde un archivo de esquema propio, que se invocaría junto a `ensureSchema()` en el arranque; `schema.js` y `sql/schema.sql` no se tocan.
- **Pruebas.** Las pruebas del módulo irían en un archivo propio, siguiendo el patrón de `node --test` ya usado. Actualmente `services.test.js` es un archivo único de más de 1.600 líneas.

Los cambios en archivos existentes se limitan a puntos de enganche; no se refactoriza lógica existente.

### Clientes existentes y carga de puntos

Los clientes ya están creados y sus datos no se modifican. El módulo guarda los puntos en tablas nuevas, vinculadas por `customers.id`. Esto se alinea con el requisito de no alterar datos actuales, y también cumple R2 al no agregar columnas a `customers`.

El botón **Actualizar información del cliente** (R3) ejecuta una reconciliación para un cliente:

1. Lee las ventas del cliente en `sales` y `sale_items`, y las líneas de servicios si las reglas aprobadas las incluyen.
2. Calcula, con la regla de puntos vigente, los puntos que corresponden a cada venta elegible.
3. Registra en el libro de puntos solo los movimientos que no existan para esa venta.
4. Muestra el resultado: ventas revisadas, ventas con puntos nuevos y saldo resultante.

Debe ser **idempotente**: ejecutarlo dos veces no duplica puntos. Para ello cada movimiento de acumulación lleva una restricción única por venta, de modo que la venta ya acreditada no se vuelva a procesar. Este proceso no crea puntos manuales, porque se deriva solo de ventas existentes. Debe quedar registrado como acumulación automática por compra.

Puntos a definir antes de implementar, porque el código actual no los resuelve:

- Desde qué fecha cuentan las compras históricas (todas o desde una fecha de inicio del programa).
- Si el cálculo usa `sales.total`, el subtotal u otro valor, y si se excluyen IVA, descuentos y comisiones.
- Si las ventas con servicios, crédito, abonos o cartera antigua generan puntos.
- Qué ocurre con ventas sin `cliente_id`: no se pueden asignar sin intervención y quedan fuera.
- Si la reconciliación debe respetar la fecha de vencimiento de puntos, cuando exista una política de vencimiento.

### Regla de puntos automáticos

Los puntos solo se generan por compra (R8). Consecuencias para el diseño:

- No se implementa ningún endpoint, pantalla ni permiso de **carga o ajuste manual**. El libro de puntos solo admite movimientos originados por el sistema: acumulación por venta, reversión por anulación de venta, consumo por redención y, si se aprueba, vencimiento.
- La carga masiva inicial se realiza únicamente mediante la reconciliación de R3, que deriva de las ventas existentes. No hay importación de saldos arbitrarios.
- La eliminación de una venta, que ya existe protegida por `SALE_DELETE_AUTH_CODE`, debe revertir automáticamente los puntos que esa venta otorgó. Es una reversión derivada, no un ajuste manual.
- Como no existen usuarios autenticados en el POS, la ausencia de carga manual elimina el riesgo de ajustes sin responsable, pero no el de una llamada directa a la API. La API de puntos no debe exponer operaciones de escritura de saldo; solo operaciones de dominio (confirmar venta, redimir, reconciliar).

### Productos redimibles por puntos

R4 agrega una pestaña **Productos redimibles por puntos**. Para no duplicar entidades:

- El catálogo de redención referencia `products.id`; no crea productos nuevos ni copia nombre, precio o stock.
- Parametriza por producto, como mínimo: puntos requeridos, estado activo/inactivo y, si se aprueba, límites o vigencia.
- La redención descuenta puntos del cliente y descuenta stock con el mecanismo de venta existente; cómo se registra la entrega (venta a precio cero, línea especial, etc.) debe decidirse al diseñar para no distorsionar reportes de ingresos, costos, inversión mensual y movimientos de inventario.
- `products` también se persiste por reemplazo (ver riesgos), por lo que la referencia debe tratarse como lógica y validarse al leer.

### Factura

R5 requiere modificar `verFactura()` y el recibo térmico de 58 mm (`imprimirFactura()`), ambos en `sistema-completo.html`. El diseño debe incluir, en la factura de una venta con cliente identificado:

- **Puntos disponibles** del cliente tras la compra.
- **Total de puntos**, que debe definirse con precisión antes de implementar. Las dos interpretaciones posibles son puntos ganados en esta compra o acumulado histórico. La redacción exacta de ambas etiquetas se confirmará con negocio.
- Un mensaje que invite al cliente a usar sus puntos antes de perderlos. El mensaje debe basarse en información real: solo se puede indicar riesgo de pérdida o una fecha límite si existe una política de vencimiento aprobada. Sin esa política, el texto no debe afirmar que los puntos vencen.

La factura de ventas sin cliente identificado no muestra el bloque de puntos. Las facturas históricas deben calcular el bloque con los movimientos asociados a la venta y no volver a calcular a posteriori si cambian las reglas.

### Bloqueo técnico: guardado por reemplazo

> **Actualización:** este bloqueo fue corregido. El guardado normal usa `PATCH /api/state` por cambios y la importación usa `DELETE FROM` transaccional (ver `02-fase1-nucleo-y-contratos-api.md`). Lo siguiente describe el estado original.

Se verificó en `backend-node/state.js` (`replaceState`, líneas 150–271) que el guardado ejecuta, dentro de `beginTransaction()`, `DELETE` sobre varias tablas y luego `TRUNCATE TABLE` sobre `sale_items`, `purchase_items`, `movements`, `sales`, `purchases`, `products`, `customers` y `providers`. En MySQL, `TRUNCATE TABLE` es DDL y provoca un commit implícito. Consecuencias:

- Los `DELETE` previos (inversión, servicios, créditos, pagos, cartera antigua) se confirman al llegar al primer `TRUNCATE`.
- Desde ahí, el `rollback()` del bloque `catch` ya no revierte nada de lo anterior. Un error de validación de base de datos o de inserción durante el reinsertado deja tablas vacías o parciales.
- `customers` y `sales` se vacían y reinsertan en **cada guardado**. Eso afecta directamente a los puntos: cualquier clave foránea física desde las tablas de puntos hacia estas tablas bloquearía el `TRUNCATE` o dependería de `FOREIGN_KEY_CHECKS = 0`, y cualquier tabla de puntos que forme parte de este flujo perdería historial.

Decisiones de diseño derivadas:

1. Las tablas de puntos **no forman parte** de `replaceState()` ni del snapshot de `/api/state`, y se escriben solo por su propio router.
2. Las tablas de puntos **no usan clave foránea física** a `customers` ni `sales`. Se vinculan por `customer_id` y `sale_id` como referencias lógicas, validadas por el servicio. Esto evita colisiones con el `TRUNCATE`.
3. La acumulación de puntos de una venta no debe depender de que el navegador haga una segunda llamada tras guardar. Debe ser atómica con la confirmación de la venta, o recuperable de forma idempotente (la reconciliación de R3 sirve como red de seguridad).
4. Corregir el patrón `TRUNCATE` dentro de la transacción es un cambio en código existente, que debe aprobarse por separado, con una copia de seguridad restaurada y probada. Reemplazarlo por `DELETE` transaccional es la opción menos invasiva, pero no se ha ejecutado ni se ejecutará sin aprobación.

## Arquitectura actual

### Sistema operativo: POS en producción local

```text
Navegador
  └─ Fuentes/sistema-completo.html
       ├─ interfaz y lógica del POS en un HTML extenso
       └─ HTTP a http://localhost:4000/api
            └─ backend-node/server.js (Express)
                 ├─ backend-node/state.js (mapeo y persistencia del estado)
                 ├─ backend-node/schema.js + backend-node/sql/schema.sql
                 └─ MySQL: mujermagicabd
```

El lanzador documentado sirve el frontend localmente y arranca el backend Node. `Fuentes/index.html` redirige a `sistema-completo.html`. La aplicación principal concentra lógica de interfaz en el HTML y usa la API para cargar/guardar el estado y subir imágenes. La carpeta `Fuentes/js/` contiene módulos JavaScript separados del HTML integrado; el flujo activo del HTML contiene funciones propias y no debe asumirse que esos módulos sean el punto de entrada operativo.

La API actual expone estado completo (`GET /api/state`, `PUT /api/state`), importación (`POST /api/migrate`), carga de imágenes y salud. La interfaz inicializa/carga sus datos desde el estado del backend y cada cambio guarda un snapshot.

### Prototipo separado

`prototipo_ia_back_front/` es una aplicación de referencia independiente, según su README. Contiene frontend Angular 18 y backend Spring Boot 3.3.5 / Java 21, autenticación JWT y una migración Flyway `V1__init.sql`. Su configuración apunta a MySQL `inventario`, no a `mujermagicabd`. Sus CRUD de clientes y productos no son la fuente de datos del POS operativo y no incluyen ventas.

Este prototipo no se modifica: la migración a Java/Angular es posterior. Puntos Mágicos se construye primero en el POS actual.

## Stack tecnológico

| Área | Sistema operativo | Prototipo separado |
|---|---|---|
| Lenguaje frontend | JavaScript | TypeScript |
| Interfaz | HTML/CSS/JavaScript; Tailwind CSS cargado desde CDN | Angular 18 |
| Backend | Node.js 18+ y Express 4 | Java 21 y Spring Boot 3.3.5 |
| Persistencia | MySQL, con `mysql2` | MySQL con JPA/Hibernate |
| Migraciones/esquema | SQL `CREATE TABLE IF NOT EXISTS` y cambios condicionales `ALTER TABLE` al arrancar | Flyway, con `db/migration/V1__init.sql` |
| Pruebas | Node `node:test` en `services.test.js` | JUnit / Spring Boot; prueba de contexto |

El backend Node también usa `cors`, `dotenv` y `multer`. El repositorio incluye un script de respaldo SQL con `mysqldump` y documentación para programar un respaldo diario local.

## Estructura relevante

```text
Fuentes/
  sistema-completo.html     POS operativo: UI y flujo principal
  index.html                redirección al POS integrado
  js/                       módulos JS separados
  css/                      estilos
  images/                   imágenes de productos
backend-node/
  server.js                 API Express y arranque
  state.js                  lectura y reemplazo de estado MySQL
  schema.js                 creación/ajustes de esquema al iniciar
  sql/schema.sql            esquema base del POS
  services.test.js          pruebas de servicios y persistencia simulada
prototipo_ia_back_front/
  frontend-angular/         prototipo Angular
  backend-springboot/       prototipo Spring Boot, seguridad y Flyway
docs/loyalty/               diagnóstico de esta fase
```

## Modelo de datos relevante y entidades reutilizables

La definición del POS está en [`backend-node/sql/schema.sql`](../../backend-node/sql/schema.sql); los mapeos entre columnas SQL y propiedades usadas por la interfaz están en [`backend-node/state.js`](../../backend-node/state.js).

| Necesidad de Puntos Mágicos | Entidad existente | Observaciones de integración |
|---|---|---|
| Identidad del miembro | `customers` | Reutilizar `customers.id`; ya contiene nombre, documento, teléfono, correo y fecha de nacimiento. No existe una entidad separada de fidelización. El esquema no impone unicidad sobre `documento`; no usarlo como clave de relación. |
| Venta que genera o usa puntos | `sales` | Reutilizar `sales.id` y `sales.cliente_id`. El cliente de una venta puede ser nulo (venta de contado sin cliente identificado). |
| Detalle vendido | `sale_items` | Relaciona líneas de producto con una venta y guarda precio/costo, descuentos y si se descontó stock. |
| Servicios vendidos | `sale_service_items` y `services` | El POS permite servicios en la venta, con nombre/precio/costo/observaciones históricos. La elegibilidad de servicios para puntos no está especificada en el código. |
| Pagos y créditos | `customer_credits`, `customer_payments`, `sale_legacy_payments`, `legacy_debts` | Hay crédito por factura, abonos y cartera antigua. Se debe decidir si esos pagos generan puntos y evitar duplicar puntos por recaudo y por venta original. |
| Artículos del catálogo | `products` | Reutilizar para consultar líneas y precios; no crear productos de puntos. El esquema incluye SKU/código de barras, precios, costo y stock. |
| Registro general de movimientos | `movements` | Guarda tipo, cantidad, usuario y referencias opcionales a producto/cliente/proveedor/documento. No es un libro mayor especializado de fidelización. |

**Decisión de modelado recomendada:** mantener el saldo/historial de puntos ligado al cliente existente y referenciar la venta existente cuando corresponda. No duplicar `customers`, `sales`, `products` ni el catálogo de servicios. El esquema actual no declara una clave foránea de `sales.cliente_id` a `customers.id`; las nuevas relaciones deben diseñarse sin suponer que esa integridad ya existe.

## Autenticación, autorización, roles y auditoría

### POS operativo (Node/MySQL)

- No se encontró autenticación de usuarios ni autorización por rol en `backend-node/server.js`.
- La excepción actual es la eliminación de ventas: se protege con `SALE_DELETE_AUTH_CODE`, enviado por `X-Sale-Delete-Code`. La documentación del backend indica explícitamente que esto no sustituye un sistema de usuarios.
- `movements` tiene un campo de usuario, pero no existe en el POS una tabla activa de usuarios que lo vincule a una identidad autenticada.
- `movements` se persiste junto con el snapshot completo; el guardado reemplaza sus registros. Por ello no debe tratarse como auditoría inmutable.

### Prototipo Angular/Spring Boot (no operativo para este flujo)

El prototipo sí incluye `app_users`, BCrypt, JWT y roles `ADMIN` / `VENDEDOR`. Su `SecurityConfig` exige autenticación para lectura y rol ADMIN para cambios de productos, proveedores y clientes. Estas reglas y credenciales son parte de la aplicación/prototipo separado; no protegen la API Node del POS actual ni deben considerarse disponibles para Puntos Mágicos sin una decisión explícita de migración.

## Convenciones y puntos de extensión

- El contrato entre HTML y backend usa propiedades `camelCase`; `state.js` las traduce a columnas SQL `snake_case`.
- Las entidades del estado se cargan y envían juntas como un snapshot JSON.
- El punto de venta y la asignación del cliente están en `Fuentes/sistema-completo.html`; el endpoint actual de guardado está en `backend-node/server.js`.
- Los servicios se mezclan en la venta con las líneas de producto, y se distinguen mediante `tipo` en el estado.
- El backend realiza validaciones de dominio antes de reemplazar datos; la persistencia se maneja dentro de una transacción SQL.
- Los ajustes al esquema Node son comprobaciones de existencia y `ALTER TABLE` ejecutados al iniciar; no hay historial de versiones/migraciones versionadas para este backend.

Extensiones naturales para la fase posterior:

1. En el POS, mostrar el saldo del cliente y aplicar la política de acumulación/redención al confirmar una venta identificada.
2. En la API Node, añadir un router propio con operaciones de dominio para acumulación automática, redención, consulta y reconciliación. No depender de una segunda escritura independiente y no idempotente desde el navegador.
3. En MySQL `mujermagicabd`, añadir un libro de movimientos de puntos relacionado lógicamente con `customers` y, cuando aplique, con `sales`. Registrar anulaciones/reversiones como movimientos compensatorios en vez de borrar el historial.
4. Añadir la pestaña de productos redimibles, el botón de actualización de cliente y el bloque de puntos de la factura.
5. Añadir reportes/consulta de movimientos de fidelización usando las entidades nuevas y las relaciones existentes.

## Integraciones existentes

- Frontend local con backend HTTP Node en el puerto 4000 y MySQL local `mujermagicabd`.
- Carga de imágenes de productos almacenadas en `Fuentes/images`.
- Importación de snapshots/backups previos mediante `POST /api/migrate`.
- Exportación de respaldo SQL con `mysqldump` según el README del backend.
- No se encontró una integración activa con proveedor externo de pagos o plataforma de fidelización. Los medios de pago se registran como datos de la venta.

## Riesgos técnicos para el módulo

1. **Reemplazo destructivo del estado:** `replaceState()` elimina y reinserta datos de numerosas tablas en cada guardado. Un libro de puntos agregado ingenuamente a este flujo puede perder historial o ser sobrescrito por un cliente con snapshot desactualizado.
2. **Rollback de SQL no garantiza recuperar el estado anterior (verificado):** `replaceState()` ejecuta `TRUNCATE TABLE` sobre ocho tablas dentro de una transacción, y en MySQL `TRUNCATE` provoca un commit implícito. Desde el primer `TRUNCATE` (`sale_items`), el `ROLLBACK` no revierte esos vaciados ni los `DELETE` anteriores. Un fallo posterior puede dejar datos de clientes, ventas o productos vacíos o incompletos. Se debe aislar el módulo de este flujo y evaluar su corrección por separado (ver [Bloqueo técnico](#bloqueo-técnico-guardado-por-reemplazo)).
3. **Escrituras concurrentes y snapshots:** dos sesiones pueden cargar el mismo estado y reemplazarse sucesivamente, perdiendo cambios de la otra sesión. Los puntos necesitan idempotencia para evitar doble acumulación por reintentos o concurrencia.
4. **Sin autenticación activa:** la API del POS no identifica de forma confiable al operador. No atribuir ajustes manuales de puntos a una persona hasta que exista una identidad autenticada; definir controles de acceso para redenciones y ajustes.
5. **Exposición de la API local:** el backend no restringe explícitamente el origen CORS y no configura autenticación general. Mantenerlo en el entorno local de confianza descrito en la documentación; no exponerlo a redes o Internet sin controles de acceso y transporte adecuados.
6. **Esquema evolucionado por cambios ad hoc:** los `ALTER TABLE` al inicio no tienen número de versión ni una bitácora central de migraciones en Node. La migración de fidelización debe ser rastreable, repetible y compatible con el esquema actual.
7. **Reglas comerciales aún no definidas:** el repositorio no establece conversión dinero/puntos, redención, redondeo, vencimiento, devoluciones, topes, elegibilidad de servicios, ventas a crédito ni acumulación por abonos. No implementarlas por inferencia.
8. **Datos históricos incompletos para reconstrucción:** las ventas sin cliente identificado no se pueden asignar a una cuenta y quedan fuera de la reconciliación. Para las ventas con cliente, el botón de actualización (R3) debe derivar los puntos solo de las ventas existentes, con la regla aprobada, y de forma idempotente. No se importan ni se escriben saldos manuales.
9. **Esquemas duplicados del prototipo:** la base `inventario` y sus entidades no son intercambiables con `mujermagicabd`; apuntar el módulo a ellas dividiría los datos comerciales.

## Recomendación de integración

Extender el POS Node/MySQL actual, usando la base `mujermagicabd`, con el código del módulo en **archivos propios** (frontend y backend) conectados a `Fuentes/sistema-completo.html` y `backend-node/server.js` solo mediante puntos de enganche mínimos. No se modifica `prototipo_ia_back_front/`. La cuenta de puntos debe ser una capacidad asociada al cliente existente, y cada evento de fidelización debe apuntar a su cliente y a la venta existente cuando aplique.

Se recomienda un **libro de movimientos de puntos**, no un saldo editable aislado: cada acumulación, redención, reversión o ajuste conserva su causa y referencia. El saldo se obtiene de ese historial o de un saldo materializado mantenido consistentemente. Debe definirse una clave de idempotencia/constraint que impida contabilizar dos veces el mismo evento. Las anulaciones deben dejar un movimiento compensatorio.

El libro solo admite movimientos automáticos (R8): acumulación por venta, reversión por anulación de venta, consumo por redención y, si se aprueba, vencimiento. No hay ajuste ni carga manual.

La acumulación y la redención deben quedar consistentes con la venta confirmada en MySQL. Como el guardado actual por snapshot trunca `sales` y `customers` (ver [Bloqueo técnico](#bloqueo-técnico-guardado-por-reemplazo)), las tablas de puntos se mantienen **fuera** de ese flujo, sin clave foránea física a esas tablas, y con una restricción única por venta que haga idempotente la acumulación. La reconciliación del botón de actualización sirve como red de seguridad ante una venta guardada cuyo registro de puntos no se completó. No se recomienda guardar puntos en `localStorage`, incorporarlos al snapshot, ni desplegar el módulo como una aplicación separada.

## Propuesta de migraciones (pendiente de aprobación)

La forma actual de Node no usa Flyway; agregar Flyway al POS solo porque el prototipo lo usa mezclaría estrategias. Para la aplicación operativa se propone adoptar migraciones SQL versionadas, aditivas y ordenadas para `mujermagicabd`, con registro de versión y ejecución controlada antes de iniciar la nueva versión. La herramienta concreta debe decidirse al aprobar el diseño; no se instaló ni configuró ninguna.

Secuencia propuesta:

1. Respaldar y validar una restauración en una base separada antes de alterar la base operativa.
2. Crear solo tablas nuevas, aditivas, sin alterar tablas existentes (R2):   - Libro de movimientos de puntos, con identificador, `customer_id`, tipo de evento automático (acumulación, reversión, redención y, si se aprueba, vencimiento), cantidad con signo, fecha, `sale_id` opcional y una restricción única que impida acreditar dos veces la misma venta. No hay tipo de movimiento manual.
   - Catálogo de productos redimibles, con `product_id` como referencia lógica, puntos requeridos y estado.
   - Registro de redenciones, si el libro no es suficiente.
   - Nombres, tipos, índices y reglas de integridad se confirman al aprobar el modelo. Sin claves foráneas físicas a `customers`, `sales` ni `products`, por el patrón de vaciado descrito arriba.
3. No modificar ni rellenar `customers` ni `sales`. Los puntos de clientes existentes se generan desde sus ventas existentes mediante el botón de actualización (R3), no durante la migración.
4. Asegurar que un fallo de la migración no deje datos parcialmente aplicados; probar migración y restauración en copia antes del despliegue.
5. Decidir por separado, y con aprobación, si se corrige el `TRUNCATE` dentro de la transacción en `replaceState()`, y cómo se registra una anulación de venta en el libro, antes de habilitar el módulo en producción.
6. Mantener el diseño de tablas y reglas portable para la migración posterior a Java/Angular, sin modificar ese prototipo ahora.

**No se ha creado ninguna tabla ni archivo de migración.** Esta es una propuesta para revisión, no una instrucción ejecutada.

## Arquitectura propuesta para aprobación

```text
POS existente (Fuentes/sistema-completo.html)  ── solo puntos de enganche
  ├─ menú + vista "Productos redimibles por puntos"
  ├─ botón "Actualizar información del cliente"
  ├─ bloque de puntos y mensaje en factura/recibo
  └─ carga <script src> del módulo
       └─ Fuentes/js/loyalty/…           (frontend del módulo, archivos propios)
            └─ HTTP /api/loyalty/…
                 └─ backend-node/server.js (una línea para montar el router)
                      └─ backend-node/loyalty/…   (router, servicios, esquema propios)
                           └─ MySQL existente: mujermagicabd
                                ├─ customers, sales, products (sin modificar ni duplicar)
                                └─ tablas nuevas de puntos (sin FK física, fuera de replaceState)
```

Fuera de alcance: `prototipo_ia_back_front/` (no se toca), carga o ajuste manual de puntos y cualquier cambio a datos existentes.

La implementación queda pendiente de aprobación de esta arquitectura y de las reglas de negocio (acumulación, redención, elegibilidad de ventas y servicios, vencimiento, reversos, textos de la factura y fecha de inicio de la reconciliación). Hasta entonces no se deben crear tablas, migraciones ni código del módulo.
