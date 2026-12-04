-- Puntos Mágicos - Fase 1: núcleo de fidelización.
-- Las sentencias se separan con la línea "-- @@" (no con ";") para permitir triggers.
-- Sin claves foráneas hacia customers/sales/products: esas tablas se truncan en cada guardado (state.js).
-- Todas las sentencias son re-ejecutables (IF NOT EXISTS / DROP TRIGGER IF EXISTS).

CREATE TABLE IF NOT EXISTS loyalty_accounts (
  id VARCHAR(50) PRIMARY KEY,
  customer_id VARCHAR(50) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_loyalty_accounts_customer (customer_id)
) ENGINE=InnoDB
-- @@
CREATE TABLE IF NOT EXISTS loyalty_point_lots (
  id VARCHAR(50) PRIMARY KEY,
  account_id VARCHAR(50) NOT NULL,
  source_type VARCHAR(30) NOT NULL,
  source_id VARCHAR(50) NOT NULL,
  eligible_amount DECIMAL(12,2) NOT NULL,
  excluded_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  points_earned INT NOT NULL,
  points_remaining INT NOT NULL,
  earned_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_loyalty_lots_source (source_type, source_id),
  INDEX idx_loyalty_lots_account_status_expiry (account_id, status, expires_at),
  INDEX idx_loyalty_lots_expiry (status, expires_at),
  CONSTRAINT fk_loyalty_lots_account FOREIGN KEY (account_id) REFERENCES loyalty_accounts(id),
  CONSTRAINT chk_loyalty_lots_points CHECK (points_earned > 0 AND points_remaining >= 0 AND points_remaining <= points_earned),
  CONSTRAINT chk_loyalty_lots_amounts CHECK (eligible_amount >= 0 AND excluded_amount >= 0),
  CONSTRAINT chk_loyalty_lots_status CHECK (status IN ('ACTIVE', 'EXPIRED', 'REVERSED'))
) ENGINE=InnoDB
-- @@
CREATE TABLE IF NOT EXISTS loyalty_movements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  account_id VARCHAR(50) NOT NULL,
  lot_id VARCHAR(50) NOT NULL,
  type VARCHAR(20) NOT NULL,
  points INT NOT NULL,
  source_type VARCHAR(30) NOT NULL,
  source_id VARCHAR(50) NOT NULL,
  reverses_movement_id BIGINT NULL,
  idempotency_key VARCHAR(150) NOT NULL,
  reason VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_loyalty_movements_key (idempotency_key),
  UNIQUE KEY uq_loyalty_movements_reverses (reverses_movement_id),
  INDEX idx_loyalty_movements_account (account_id, id),
  INDEX idx_loyalty_movements_lot (lot_id),
  CONSTRAINT fk_loyalty_movements_account FOREIGN KEY (account_id) REFERENCES loyalty_accounts(id),
  CONSTRAINT fk_loyalty_movements_lot FOREIGN KEY (lot_id) REFERENCES loyalty_point_lots(id),
  CONSTRAINT chk_loyalty_movements_type CHECK (
    (type = 'ACCRUAL' AND points > 0) OR (type = 'REVERSAL' AND points <= 0) OR (type = 'EXPIRATION' AND points < 0)
  )
) ENGINE=InnoDB
-- @@
CREATE TABLE IF NOT EXISTS loyalty_audit_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_type VARCHAR(40) NOT NULL,
  entity_type VARCHAR(30) NOT NULL,
  entity_id VARCHAR(50) NOT NULL,
  actor VARCHAR(60) NOT NULL,
  details TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_loyalty_audit_entity (entity_type, entity_id)
) ENGINE=InnoDB
-- @@
DROP TRIGGER IF EXISTS trg_loyalty_movements_no_update
-- @@
CREATE TRIGGER trg_loyalty_movements_no_update BEFORE UPDATE ON loyalty_movements
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'loyalty_movements es inmutable'
-- @@
DROP TRIGGER IF EXISTS trg_loyalty_movements_no_delete
-- @@
CREATE TRIGGER trg_loyalty_movements_no_delete BEFORE DELETE ON loyalty_movements
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'loyalty_movements es inmutable'
-- @@
DROP TRIGGER IF EXISTS trg_loyalty_audit_no_update
-- @@
CREATE TRIGGER trg_loyalty_audit_no_update BEFORE UPDATE ON loyalty_audit_log
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'loyalty_audit_log es inmutable'
-- @@
DROP TRIGGER IF EXISTS trg_loyalty_audit_no_delete
-- @@
CREATE TRIGGER trg_loyalty_audit_no_delete BEFORE DELETE ON loyalty_audit_log
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'loyalty_audit_log es inmutable'
-- @@
DROP TRIGGER IF EXISTS trg_loyalty_lots_guard_update
-- @@
CREATE TRIGGER trg_loyalty_lots_guard_update BEFORE UPDATE ON loyalty_point_lots
FOR EACH ROW
IF NEW.account_id <> OLD.account_id OR NEW.source_type <> OLD.source_type OR NEW.source_id <> OLD.source_id
  OR NEW.points_earned <> OLD.points_earned OR NEW.earned_at <> OLD.earned_at OR NEW.expires_at <> OLD.expires_at
  OR NEW.eligible_amount <> OLD.eligible_amount OR NEW.excluded_amount <> OLD.excluded_amount THEN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Solo points_remaining y status de un lote pueden cambiar';
END IF
-- @@
DROP TRIGGER IF EXISTS trg_loyalty_lots_no_delete
-- @@
CREATE TRIGGER trg_loyalty_lots_no_delete BEFORE DELETE ON loyalty_point_lots
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'loyalty_point_lots no admite borrado'
