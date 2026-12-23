-- Migration: POS cart, takeaway orders, payments and refunds
-- Additive only. Run once, AFTER add_pos_shifts_sessions.sql and BEFORE deploying the code that uses it.

-- A walk-in customer has no user. Online orders still always send one.
ALTER TABLE `orders`
  MODIFY COLUMN `user_id` char(36) NULL,
  ADD COLUMN `pos_status` ENUM('open','billing','accepted','preparing','ready','out_for_delivery','delivered','completed','cancelled','refunded') NULL,
  ADD COLUMN `pos_payment_status` ENUM('unpaid','partial','paid','due','partially_refunded','refunded') NULL,
  ADD COLUMN `pos_session_id` char(36) NULL,
  ADD COLUMN `cashier_man_id` char(36) NULL,
  ADD COLUMN `pos_request_hash` char(64) NULL,
  ADD KEY `idx_orders_pos_session` (`pos_session_id`),
  ADD KEY `idx_orders_branch_created` (`branch_id`, `created_at`),
  ADD CONSTRAINT `fk_orders_pos_session` FOREIGN KEY (`pos_session_id`) REFERENCES `pos_sessions` (`id`),
  ADD CONSTRAINT `fk_orders_cashier_man` FOREIGN KEY (`cashier_man_id`) REFERENCES `cashier_men` (`id`);

ALTER TABLE `order_items` ADD COLUMN `refunded_quantity` int NOT NULL DEFAULT 0;

CREATE TABLE `pos_carts` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `branch_id` char(36) NOT NULL,
  `cashier_man_id` char(36) NOT NULL,
  `order_type` ENUM('delivery','takeaway','dine_in') NOT NULL,
  `group_module_id` char(36) NULL,
  `coupon_code` varchar(50) NULL,
  `status` ENUM('active','held','converted','abandoned','expired') NOT NULL DEFAULT 'active',
  `version` int NOT NULL DEFAULT 1,
  `hold_number` int NULL,
  `hold_label` varchar(100) NULL,
  `held_at` timestamp NULL,
  `held_by` char(36) NULL,
  `expires_at` timestamp NULL,
  `items_count` int NOT NULL DEFAULT 0,
  `total_amount` decimal(10,2) NOT NULL DEFAULT '0.00',
  `order_id` char(36) NULL,
  `abandon_reason` varchar(500) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pos_carts_branch_status` (`branch_id`, `status`, `held_at`),
  CONSTRAINT `fk_pos_carts_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`),
  CONSTRAINT `fk_pos_carts_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_pos_carts_cashier_man` FOREIGN KEY (`cashier_man_id`) REFERENCES `cashier_men` (`id`),
  CONSTRAINT `fk_pos_carts_group` FOREIGN KEY (`group_module_id`) REFERENCES `group_modules` (`id`),
  CONSTRAINT `fk_pos_carts_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`)
);

CREATE TABLE `pos_cart_items` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `cart_id` char(36) NOT NULL,
  `food_id` char(36) NOT NULL,
  `quantity` int NOT NULL,
  `weight` decimal(10,3) NULL,
  `variations` json NOT NULL,
  `addons` json NOT NULL,
  `note_item_ids` json NOT NULL,
  `note` text NULL,
  `unit_price` decimal(10,2) NOT NULL,
  `sort` int NOT NULL DEFAULT 0,
  `removed_at` timestamp NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pos_cart_items_cart` (`cart_id`, `removed_at`),
  CONSTRAINT `fk_pos_cart_items_cart` FOREIGN KEY (`cart_id`) REFERENCES `pos_carts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pos_cart_items_food` FOREIGN KEY (`food_id`) REFERENCES `food` (`id`)
);

CREATE TABLE `order_payments` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `order_id` char(36) NOT NULL,
  `financial_account_id` char(36) NOT NULL,
  `session_id` char(36) NOT NULL,
  `amount` decimal(10,2) NOT NULL,
  `tendered` decimal(10,2) NULL,
  `change_amount` decimal(10,2) NOT NULL DEFAULT '0.00',
  `reference` varchar(150) NULL,
  `created_by` char(36) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_order_payments_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`),
  CONSTRAINT `fk_order_payments_account` FOREIGN KEY (`financial_account_id`) REFERENCES `FinancialAccounts` (`id`),
  CONSTRAINT `fk_order_payments_session` FOREIGN KEY (`session_id`) REFERENCES `pos_sessions` (`id`)
);

CREATE TABLE `order_refunds` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `order_id` char(36) NOT NULL,
  `financial_account_id` char(36) NOT NULL,
  `session_id` char(36) NOT NULL,
  `amount` decimal(10,2) NOT NULL,
  `items` json NOT NULL,
  `reason` varchar(500) NOT NULL,
  `idempotency_key` varchar(100) NOT NULL,
  `request_hash` char(64) NOT NULL,
  `created_by` char(36) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_order_refunds_key` (`idempotency_key`),
  CONSTRAINT `fk_order_refunds_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`),
  CONSTRAINT `fk_order_refunds_account` FOREIGN KEY (`financial_account_id`) REFERENCES `FinancialAccounts` (`id`),
  CONSTRAINT `fk_order_refunds_session` FOREIGN KEY (`session_id`) REFERENCES `pos_sessions` (`id`)
);
