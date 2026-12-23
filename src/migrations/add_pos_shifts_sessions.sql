-- Migration: POS cashier shifts, drawer sessions, and a daily order number for POS
-- Additive only. Run once, AFTER add_cashier_login.sql and BEFORE deploying the code that uses it.

-- One row per cashier per worked shift. Many cashiers can work the same shift.
CREATE TABLE `cashier_shifts` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `branch_id` char(36) NOT NULL,
  `shift_id` char(36) NULL,
  `shift_name` varchar(255) NOT NULL,
  `cashier_man_id` char(36) NOT NULL,
  `status` ENUM('open','closed') NOT NULL DEFAULT 'open',
  `open_cashier_man_id` char(36) NULL,
  `started_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expected_end_at` timestamp NULL,
  `end_notified_at` timestamp NULL,
  `continued_at` timestamp NULL,
  `ended_at` timestamp NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cashier_shifts_open` (`open_cashier_man_id`),
  KEY `idx_cashier_shifts_end` (`status`, `expected_end_at`),
  KEY `idx_cashier_shifts_branch` (`branch_id`, `started_at`),
  CONSTRAINT `fk_cashier_shifts_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`),
  CONSTRAINT `fk_cashier_shifts_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_cashier_shifts_shift` FOREIGN KEY (`shift_id`) REFERENCES `shifts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_cashier_shifts_cashier_man` FOREIGN KEY (`cashier_man_id`) REFERENCES `cashier_men` (`id`)
);

-- One cashier on one POS drawer, with its own cash count.
CREATE TABLE `pos_sessions` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `branch_id` char(36) NOT NULL,
  `number` int NOT NULL,
  `cashier_shift_id` char(36) NOT NULL,
  `cashier_man_id` char(36) NOT NULL,
  `cashier_id` char(36) NOT NULL,
  `financial_account_id` char(36) NOT NULL,
  `status` ENUM('open','closed') NOT NULL DEFAULT 'open',
  `open_cashier_id` char(36) NULL,
  `opening_cash` decimal(10,2) NOT NULL,
  `opening_difference` decimal(10,2) NOT NULL DEFAULT '0.00',
  `expected_cash` decimal(10,2) NULL,
  `counted_cash` decimal(10,2) NULL,
  `difference` decimal(10,2) NULL,
  `note` varchar(500) NULL,
  `opened_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `closed_at` timestamp NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_pos_sessions_open` (`open_cashier_id`),
  UNIQUE KEY `uk_pos_sessions_number` (`branch_id`, `number`),
  KEY `idx_pos_sessions_shift` (`cashier_shift_id`),
  CONSTRAINT `fk_pos_sessions_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`),
  CONSTRAINT `fk_pos_sessions_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_pos_sessions_shift` FOREIGN KEY (`cashier_shift_id`) REFERENCES `cashier_shifts` (`id`),
  CONSTRAINT `fk_pos_sessions_cashier_man` FOREIGN KEY (`cashier_man_id`) REFERENCES `cashier_men` (`id`),
  CONSTRAINT `fk_pos_sessions_pos` FOREIGN KEY (`cashier_id`) REFERENCES `cashiers` (`id`),
  CONSTRAINT `fk_pos_sessions_account` FOREIGN KEY (`financial_account_id`) REFERENCES `FinancialAccounts` (`id`)
);

ALTER TABLE `financial_transactions` ADD KEY `idx_fin_tx_session` (`session_id`);

-- POS orders count 1, 2, 3... on their own, next to the online numbers.
-- Every existing row stays 'online'. POS rows use shift_key 'pos:<date>', so the key of
-- the table does not change and the online code (both backends) keeps working as it is.
ALTER TABLE `daily_order_counters`
  MODIFY COLUMN `shift_key` varchar(40) NOT NULL,
  ADD COLUMN `type` ENUM('online','pos') NOT NULL DEFAULT 'online';
