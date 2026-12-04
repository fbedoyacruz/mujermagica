-- Puntos Mágicos - Fase 2: catálogo de premios y redenciones.
-- Sin clave foránea hacia products/sales (se vinculan por id lógico, igual que en la Fase 1).

CREATE TABLE IF NOT EXISTS loyalty_rewards (
  id VARCHAR(50) PRIMARY KEY,
  product_id VARCHAR(50) NOT NULL,
  points_cost INT NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_loyalty_rewards_product (product_id),
  CONSTRAINT chk_loyalty_rewards_cost CHECK (points_cost > 0)
) ENGINE=InnoDB
-- @@
CREATE TABLE IF NOT EXISTS loyalty_redemptions (
  id VARCHAR(50) PRIMARY KEY,
  account_id VARCHAR(50) NOT NULL,
  customer_id VARCHAR(50) NOT NULL,
  reward_id VARCHAR(50) NOT NULL,
  product_id VARCHAR(50) NOT NULL,
  product_name VARCHAR(150) NOT NULL,
  points_cost INT NOT NULL,
  sale_id VARCHAR(50) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'COMPLETED',
  idempotency_key VARCHAR(150) NOT NULL,
  reversal_reason VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  reversed_at DATETIME(3) NULL,
  UNIQUE KEY uq_loyalty_redemptions_key (idempotency_key),
  INDEX idx_loyalty_redemptions_account (account_id, created_at),
  INDEX idx_loyalty_redemptions_sale (sale_id),
  CONSTRAINT fk_loyalty_redemptions_account FOREIGN KEY (account_id) REFERENCES loyalty_accounts(id),
  CONSTRAINT fk_loyalty_redemptions_reward FOREIGN KEY (reward_id) REFERENCES loyalty_rewards(id),
  CONSTRAINT chk_loyalty_redemptions_status CHECK (status IN ('COMPLETED', 'REVERSED'))
) ENGINE=InnoDB
-- @@
ALTER TABLE loyalty_movements DROP CHECK chk_loyalty_movements_type
-- @@
ALTER TABLE loyalty_movements ADD CONSTRAINT chk_loyalty_movements_type CHECK (
  (type = 'ACCRUAL' AND points > 0) OR (type = 'REVERSAL' AND points <= 0) OR (type = 'EXPIRATION' AND points < 0)
  OR (type = 'REDEMPTION' AND points < 0) OR (type = 'REDEMPTION_REVERSAL' AND points > 0)
)
