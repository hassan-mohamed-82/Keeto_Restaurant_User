-- Migration: cash account per POS + financial ledger
-- Additive only. Run once, BEFORE deploying the code that uses it.

ALTER TABLE `FinancialAccounts`
  ADD COLUMN `type` ENUM('cash','card','wallet','bank') NULL AFTER `in_pos`;

CREATE TABLE `financial_transactions` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `branch_id` char(36) NOT NULL,
  `cashier_id` char(36) NULL,
  `financial_account_id` char(36) NOT NULL,
  `session_id` char(36) NULL,
  `type` ENUM('opening_balance','sale','refund','delivery_cash','cash_in','cash_out','expense','expense_reversal','transfer_in','transfer_out','adjustment') NOT NULL,
  `direction` ENUM('in','out') NOT NULL,
  `amount` decimal(10,2) NOT NULL,
  `balance_after` decimal(10,2) NOT NULL,
  `reference_type` varchar(30) NULL,
  `reference_id` char(36) NULL,
  `note` varchar(500) NULL,
  `created_by` char(36) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_fin_tx_restaurant_created` (`restaurant_id`, `created_at`),
  KEY `idx_fin_tx_account_created` (`financial_account_id`, `created_at`),
  KEY `idx_fin_tx_cashier` (`cashier_id`),
  KEY `idx_fin_tx_reference` (`reference_type`, `reference_id`),
  CONSTRAINT `fk_fin_tx_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`),
  CONSTRAINT `fk_fin_tx_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_fin_tx_cashier` FOREIGN KEY (`cashier_id`) REFERENCES `cashiers` (`id`),
  CONSTRAINT `fk_fin_tx_account` FOREIGN KEY (`financial_account_id`) REFERENCES `FinancialAccounts` (`id`)
);

-- Existing balances become the first ledger row of each account, so that
-- SUM(ledger) = balance from day one. Old expenses never changed balances and stay out.
-- UTC: the app stores and reads timestamps as UTC.
INSERT INTO `financial_transactions`
  (`id`, `restaurant_id`, `branch_id`, `financial_account_id`, `type`, `direction`, `amount`, `balance_after`, `note`, `created_at`)
SELECT UUID(), `restaurant_id`, `branch_id`, `id`, 'opening_balance',
       IF(`balance` > 0, 'in', 'out'), ABS(`balance`), `balance`, 'Balance before ledger', UTC_TIMESTAMP()
FROM `FinancialAccounts`
WHERE `balance` IS NOT NULL AND `balance` <> 0;
