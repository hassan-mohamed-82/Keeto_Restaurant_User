-- Migration: POS admin setup (cashier login name, shift limit, many accounts per POS, platforms)
-- Additive only. Run once, AFTER add_pos_cash_accounts.sql and BEFORE deploying the code that uses it.

ALTER TABLE `cashier_men`
  ADD COLUMN `email` varchar(255) NULL AFTER `phone`,
  ADD UNIQUE KEY `uk_cashier_men_restaurant_email` (`restaurant_id`, `email`);

-- How long before the start time a cashier may start the shift (00:30:00 = 30 minutes)
ALTER TABLE `shifts`
  ADD COLUMN `max_start_time` time NULL AFTER `to`;

ALTER TABLE `financial_transactions`
  MODIFY COLUMN `type` ENUM('opening_balance','sale','refund','delivery_cash','cash_in','cash_out','expense','expense_reversal','transfer_in','transfer_out','adjustment','platform_payment') NOT NULL;

CREATE TABLE `cashier_financial_accounts` (
  `cashier_id` char(36) NOT NULL,
  `financial_account_id` char(36) NOT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `pk_cashier_fin_accounts` PRIMARY KEY (`cashier_id`, `financial_account_id`),
  KEY `idx_cashier_fin_accounts_account` (`financial_account_id`),
  CONSTRAINT `fk_cashier_fin_accounts_cashier` FOREIGN KEY (`cashier_id`) REFERENCES `cashiers` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_cashier_fin_accounts_account` FOREIGN KEY (`financial_account_id`) REFERENCES `FinancialAccounts` (`id`)
);

CREATE TABLE `group_modules` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `group_name` varchar(255) NOT NULL,
  `percentage_type` ENUM('increase','decrease') NOT NULL DEFAULT 'increase',
  `percentage` decimal(5,2) NOT NULL DEFAULT '0.00',
  `icon` varchar(500) NULL,
  `due` boolean NOT NULL DEFAULT false,
  `status` ENUM('active','inactive') NOT NULL DEFAULT 'active',
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_group_modules_restaurant_name` (`restaurant_id`, `group_name`),
  CONSTRAINT `fk_group_modules_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`)
);

CREATE TABLE `group_module_payments` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `group_module_id` char(36) NOT NULL,
  `financial_account_id` char(36) NOT NULL,
  `amount` decimal(10,2) NOT NULL,
  `reference` varchar(150) NULL,
  `note` varchar(500) NULL,
  `created_by` char(36) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_group_module_payments_group` (`group_module_id`, `created_at`),
  CONSTRAINT `fk_group_payments_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`),
  CONSTRAINT `fk_group_payments_group` FOREIGN KEY (`group_module_id`) REFERENCES `group_modules` (`id`),
  CONSTRAINT `fk_group_payments_account` FOREIGN KEY (`financial_account_id`) REFERENCES `FinancialAccounts` (`id`)
);

-- Existing orders get NULL / false, so online orders are not affected.
ALTER TABLE `orders`
  ADD COLUMN `group_module_id` char(36) NULL,
  ADD COLUMN `is_platform_due` boolean NOT NULL DEFAULT false,
  ADD KEY `idx_orders_group_module` (`group_module_id`, `created_at`),
  ADD CONSTRAINT `fk_orders_group_module` FOREIGN KEY (`group_module_id`) REFERENCES `group_modules` (`id`);

-- LAST STEP. POS login has no restaurant field, so a user name must be unique across all restaurants.
-- It fails if two restaurants already use the same name. Everything above is applied by then; find them with:
--   SELECT user_name, COUNT(*) FROM cashier_men GROUP BY user_name HAVING COUNT(*) > 1;
-- rename one of each pair, then run only this statement again.
ALTER TABLE `cashier_men`
  ADD UNIQUE KEY `uk_cashier_men_user_name` (`user_name`);
