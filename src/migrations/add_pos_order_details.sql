-- Migration: POS order details in their own table (step 1 of 2)
-- Run AFTER add_pos_dine_in.sql. Back up the database first.
--
--   1. Stop the server, so no POS order is saved or changed while the data is copied.
--   2. Run this file. It copies the data and changes nothing in `orders`.
--   3. Start the new code.
--   4. When the POS works well, run drop_pos_columns_from_orders.sql (step 2).
--
-- Safe to run again: it adds only orders that are missing and never overwrites a row.

CREATE TABLE IF NOT EXISTS `pos_order_details` (
  `order_id` char(36) NOT NULL,
  `pos_status` ENUM('open','billing','accepted','preparing','ready','out_for_delivery','delivered','completed','cancelled','refunded','merged') NOT NULL,
  `pos_payment_status` ENUM('unpaid','partial','paid','due','partially_refunded','refunded') NOT NULL,
  `pos_session_id` char(36) NULL,
  `cashier_man_id` char(36) NULL,
  `group_module_id` char(36) NULL,
  `is_platform_due` boolean NOT NULL DEFAULT false,
  `table_id` char(36) NULL,
  `captain_id` char(36) NULL,
  `guests` int NULL,
  `merged_into_id` char(36) NULL,
  `pos_discount_ids` json NULL,
  `pos_request_hash` char(64) NULL,
  PRIMARY KEY (`order_id`),
  KEY `idx_pos_order_details_table` (`table_id`, `pos_status`),
  KEY `idx_pos_order_details_session` (`pos_session_id`),
  KEY `idx_pos_order_details_group` (`group_module_id`),
  CONSTRAINT `fk_pos_order_details_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pos_order_details_session` FOREIGN KEY (`pos_session_id`) REFERENCES `pos_sessions` (`id`),
  CONSTRAINT `fk_pos_order_details_cashier_man` FOREIGN KEY (`cashier_man_id`) REFERENCES `cashier_men` (`id`),
  CONSTRAINT `fk_pos_order_details_group` FOREIGN KEY (`group_module_id`) REFERENCES `group_modules` (`id`),
  CONSTRAINT `fk_pos_order_details_table` FOREIGN KEY (`table_id`) REFERENCES `hall_tables` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_pos_order_details_captain` FOREIGN KEY (`captain_id`) REFERENCES `captain_orders` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_pos_order_details_merged` FOREIGN KEY (`merged_into_id`) REFERENCES `orders` (`id`) ON DELETE SET NULL
);

INSERT INTO `pos_order_details` (
  `order_id`, `pos_status`, `pos_payment_status`, `pos_session_id`, `cashier_man_id`, `group_module_id`, `is_platform_due`,
  `table_id`, `captain_id`, `guests`, `merged_into_id`, `pos_discount_ids`, `pos_request_hash`
)
SELECT
  o.`id`, o.`pos_status`, COALESCE(o.`pos_payment_status`, 'unpaid'), o.`pos_session_id`, o.`cashier_man_id`, o.`group_module_id`, o.`is_platform_due`,
  o.`table_id`, o.`captain_id`, o.`guests`, o.`merged_into_id`, o.`pos_discount_ids`, o.`pos_request_hash`
FROM `orders` o
LEFT JOIN `pos_order_details` d ON d.`order_id` = o.`id`
WHERE o.`pos_status` IS NOT NULL AND d.`order_id` IS NULL;

-- Both numbers must be the same
SELECT
  (SELECT COUNT(*) FROM `orders` WHERE `pos_status` IS NOT NULL) AS `pos_orders`,
  (SELECT COUNT(*) FROM `pos_order_details`) AS `copied`;
