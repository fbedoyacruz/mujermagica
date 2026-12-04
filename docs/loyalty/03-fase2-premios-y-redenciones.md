# Puntos Mágicos – Fase 2: premios y redenciones

## Reglas implementadas
- Un **premio** es un producto existente del inventario con un costo en puntos (un premio por producto). Se parametriza en la pestaña **Productos redimibles**.
- Canje en la venta: el premio entra a la factura como una línea con 100 % de descuento, descuenta stock y **no genera puntos** (el total pagado no lo incluye).
- No se paga una parte de la cuenta con puntos. 1 punto = $1.000 de venta; sin mínimos ni límites.
- Los puntos se consumen por **FEFO** (primero los lotes que vencen antes); cada lote usado genera un movimiento `REDEMPTION`.
- Si se revierte un canje, los puntos vuelven al lote de origen con su vencimiento original. Si ese lote ya venció, esos puntos se pierden (`pointsLost`).
- Los puntos solo se suman por compras (automático). No hay endpoint para agregar puntos manualmente.
- La acumulación se dispara desde el front tras guardar la venta (`SALE`) o el abono (`CREDIT_PAYMENT`); es no bloqueante.

## Migración
`backend-node/loyalty/sql/002_loyalty_rewards.sql`: tablas `loyalty_rewards` y `loyalty_redemptions`, y amplía el CHECK de `loyalty_movements` con `REDEMPTION` (puntos < 0) y `REDEMPTION_REVERSAL` (puntos > 0). Se aplica una sola vez al iniciar el backend.

## API (`/api/loyalty`)
| Método y ruta | Descripción |
|---|---|
| `GET /rewards?active=true` | Lista premios (con nombre, stock y precio del producto). |
| `PUT /rewards` | Crea o actualiza el premio de un producto: `{productId, pointsCost, active?}`. 201 al crear, 200 al actualizar. |
| `POST /redemptions` | Canjea: `{customerId, rewardId, idempotencyKey, saleId?}`. 201 `CREATED`, 200 `REPLAYED`. Errores: 422 `INSUFFICIENT_POINTS`, `OUT_OF_STOCK`, `REWARD_INACTIVE`; 409 `IDEMPOTENCY_CONFLICT`. |
| `POST /redemptions/reversals` | Revierte un canje: `{redemptionId, reason}`. Devuelve `pointsRestored` y `pointsLost`. |
| `GET /accounts/:customerId/redemptions` | Historial de canjes. |
| `GET /sales/:saleId/summary` | `{pointsEarned, redemptions[]}` de una venta, para la factura. |
| `POST /accounts/:customerId/reconcile` | "Actualizar información del cliente": acumula las compras y abonos del cliente desde el **2026-07-01** que aún no tengan puntos. Idempotente. Devuelve `salesReviewed`, `paymentsReviewed`, `created`, `alreadyAccrued`, `skipped`, `pointsAwarded`, `availablePoints`. Botón 🔄 en la tabla de clientes. |

## Front
- `Fuentes/puntos-magicos.js` (`PuntosMagicos`): cliente de la API, pestaña de parametrización de premios, pestaña **Canjear puntos** en el POS (catálogo visual de premios con saldo del cliente y envío al carrito), redención con reversión automática y bloque de factura.
- `Fuentes/sistema-completo.html`: ganchos mínimos (script, ruta del menú, pestaña `canje_puntos` en el POS, líneas de premio en carrito con validación de stock compartida, cierre limpio en `$0` con método `Puntos Mágicos` o combinado con otros ítems, acumulación tras guardar, bloque en factura y recibo térmico). Los ganchos usan `globalThis.PuntosMagicos`, por lo que el POS funciona igual si el archivo no carga.

## Textos de factura (PROVISIONALES)
Definidos en `TEXTS` de `puntos-magicos.js`; pendientes de aprobación del negocio.

## Pruebas
`npm test` (105 pruebas). Fase 2: `loyalty/tests/rewards.integration.test.js` (FEFO, saldo insuficiente, stock, inactivo, idempotencia y paralelismo, reversión, lote vencido, inmutabilidad, auditoría) y pruebas de flujo POS en `services.test.js` (pestaña **Canjear puntos**, stock compartido, canje puro en `$0` y reversión ante fallo de guardado).

## Riesgos conocidos
- La API de puntos no tiene autenticación (igual que el resto del backend).
- Eliminar una venta no revierte sus puntos ni sus canjes.
- Un premio exige un cliente registrado (puede canjearse solo en `$0` o combinado con otros productos/servicios).
- Si el canje se hace y el guardado de la venta falla, se intenta revertir; si también falla, se avisa en pantalla.
- Ventas a crédito acumulan por abono; la venta en sí no genera puntos.
