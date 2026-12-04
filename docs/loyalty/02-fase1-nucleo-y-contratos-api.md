# Puntos Mágicos – Fase 1: núcleo de puntos y contratos API

Código: `backend-node/loyalty/` (montado en `server.js` con una sola línea; el resto del sistema no se modificó).

## 1. Reglas implementadas

| Regla | Implementación |
|---|---|
| 1 punto por cada $1.000 COP | `floor(montoElegible / 1000)`; fracciones descartadas (`rules.js`) |
| Sobre dinero efectivamente pagado | El monto se **lee de la BD**, no lo envía el cliente HTTP |
| Premios gratuitos / pagos con puntos | `excludedAmount` (+ `excludedReason` obligatorio) se resta del monto pagado. Aún no existen en Fase 1 |
| Vigencia 12 meses por lote | `expires_at = earned_at + 12 meses` (ajuste de fin de mes) |
| Todas las ventas cuentan | Cualquier método de pago; a crédito acumula por abono |
| Puntos solo automáticos | No existe endpoint ni tipo de movimiento de ajuste manual |

Origen del monto:

- `SALE` contado: `sales.total`.
- `CREDIT_PAYMENT`: `customer_payments.monto_cobrado` (o `monto` si es nulo). Cada abono, incluido el inicial, acumula.
- Venta a crédito: responde `SKIPPED / CREDIT_SALE_ACCRUES_ON_PAYMENTS` (los puntos llegan con los abonos).

## 2. Modelo de datos (`sql/001_loyalty_core.sql`)

- `loyalty_accounts` (una por cliente), `loyalty_point_lots` (un lote por origen), `loyalty_movements` (libro inmutable), `loyalty_audit_log` (inmutable), `loyalty_schema_migrations`.
- Sin FK hacia `customers`/`sales`, porque `state.js` los trunca al guardar.
- Triggers: movimientos y auditoría no admiten UPDATE/DELETE; lotes no admiten DELETE y solo permiten cambiar `points_remaining` y `status`.
- CHECK: tipo de movimiento coherente con el signo; `0 < points_remaining <= points_earned` según estado.

## 3. Convenciones de la API

- Base: `/api/loyalty`. JSON. Cabecera opcional `X-Loyalty-Actor` (se registra en auditoría; por defecto `pos-local`; no es autenticación).
- Error: `{ "error": "texto", "code": "CODIGO", "details": {} }`.

| HTTP | code | Cuándo |
|---|---|---|
| 404 | `ACCOUNT_NOT_FOUND` | El cliente no tiene cuenta |
| 404 | `SOURCE_NOT_FOUND` | Venta o abono inexistente |
| 404 | `ACCRUAL_NOT_FOUND` | No hay acumulación que revertir |
| 409 | `IDEMPOTENCY_CONFLICT` | Mismo origen con `excludedAmount` distinto |
| 422 | `VALIDATION_ERROR` | Entrada inválida (`details.field`) |
| 422 | `CUSTOMER_REQUIRED` / `CUSTOMER_NOT_FOUND` | Venta sin cliente o cliente inexistente |
| 422 | `EXCLUDED_AMOUNT_EXCEEDS_PAID` | Excluido mayor que lo pagado |
| 500 | `INTERNAL_ERROR` | Fallo inesperado (transacción revertida) |

## 4. Endpoints

### POST `/accounts`
Crea la cuenta (idempotente). Body: `{ "customerId": "cus_1" }`. `201` si se creó, `200` si ya existía.
```json
{ "account": { "id": 1, "customerId": "cus_1", "status": "ACTIVE" }, "created": true }
```

### GET `/accounts/:customerId`
Datos de la cuenta. `404 ACCOUNT_NOT_FOUND` si no existe.

### GET `/accounts/:customerId/balance`
```json
{ "customerId": "cus_1", "accountId": 1, "availablePoints": 75,
  "nextExpiration": { "expiresAt": "2027-01-15T15:00:00.000Z", "points": 25 }, "asOf": "2026-06-01T17:00:00.000Z" }
```
El saldo suma lotes `ACTIVE` con `expires_at > ahora`; un lote vencido no cuenta aunque el job no haya corrido.

### GET `/accounts/:customerId/lots`
`{ "items": [ { lote… } ] }`

### GET `/accounts/:customerId/movements?type=&limit=&offset=`
`type`: `ACCRUAL | REVERSAL | EXPIRATION`; `limit` 1–200 (50 por defecto); `offset` ≥ 0.
`{ "items": [...], "total": 3, "limit": 50, "offset": 0 }`

### POST `/accruals`
Body:
```json
{ "sourceType": "SALE", "sourceId": "sale_cash", "excludedAmount": 0, "excludedReason": null }
```
`sourceType`: `SALE | CREDIT_PAYMENT`. Respuestas:

| status | HTTP | Significado |
|---|---|---|
| `CREATED` | 201 | Se creó lote + movimiento + auditoría (`pointsAwarded`, `lot`, `movement`, `availablePoints`) |
| `REPLAYED` | 200 | Ya estaba acumulada; `pointsAwarded: 0` |
| `SKIPPED` | 200 | `reason`: `BELOW_MINIMUM` o `CREDIT_SALE_ACCRUES_ON_PAYMENTS`; no se crea registro |

La cuenta se crea automáticamente si no existe.

### POST `/reversals`
Body: `{ "sourceType": "SALE", "sourceId": "sale_rev", "reason": "Venta anulada" }` (`reason` obligatorio).
`REVERSED` (201): movimiento `REVERSAL` con `-points_remaining` que apunta a la acumulación; lote en `REVERSED`. `REPLAYED` (200) si ya estaba revertida. El movimiento original **no se edita**.

### POST `/expirations/process`
Vence los lotes cumplidos (un movimiento `EXPIRATION` por lote). `{ "processedLots": 4, "expiredPoints": 120, "processedAt": "…" }`. También corre cada 6 h en el servidor.

## 5. Idempotencia y concurrencia

- Lote único por (`source_type`, `source_id`); `idempotency_key` único por movimiento (`ACCRUAL:<tipo>:<id>`, `REVERSAL:<lote>`, `EXPIRATION:<lote>`).
- Cada operación es una transacción; la cuenta se bloquea con `FOR UPDATE`; reintento (3) ante deadlock o duplicado concurrente.

## 6. Migraciones y pruebas

- Las migraciones se aplican al arrancar (`loyalty.migrate()`), son idempotentes y se registran en `loyalty_schema_migrations`. No toca tablas existentes.
- `npm run test:loyalty` (6 unitarias + 12 integración sobre la base temporal `mujermagicabd_loyalty_test`, que se crea y borra sola). `npm test` ejecuta además `services.test.js`.

## 7. Riesgos conocidos

- API abierta sin autenticación; el actor no es verificable.
- Eliminar una venta aún no dispara la reversión (hook pendiente). Revertir una venta a crédito exige revertir cada abono.
- Carrera entre el guardado de `/api/state` y la acumulación: puede dar `SOURCE_NOT_FOUND`; reintentar.
- **Resuelto:** el guardado normal ya no usa `TRUNCATE` ni borrados masivos. `saveDB()` envía solo los cambios a `PATCH /api/state` (`backend-node/changes.js`), con upsert/delete por fila en una transacción. `PUT /api/state` y `/api/migrate` (importación de respaldos) usan `DELETE FROM` en lugar de `TRUNCATE`, por lo que el `ROLLBACK` sí los revierte.
- Fechas de vigencia en hora local del servidor.
- La reversión no cubre puntos ya canjeados (redención llega en Fase 2).
- Un lote de venta antigua puede nacer ya vencido y se vence en el siguiente proceso.
- `schema.js` ejecuta `USE mujermagicabd` (no se filtra por comentarios previos); no se usa en las pruebas para no tocar la base real.
