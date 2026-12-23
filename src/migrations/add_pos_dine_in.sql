-- Migration: POS dine-in (tables, kitchen rounds, voids, split bills)
-- Additive only. Run once, AFTER add_pos_delivery.sql and BEFORE deploying the code that uses it.

ALTER TABLE `orders`
  MODIFY COLUMN `pos_status` ENUM('open','billing','accepted','preparing','ready','out_for_delivery','delivered','completed','cancelled','refunded','merged') NULL,
  ADD COLUMN `table_id` char(36) NULL,
  ADD COLUMN `captain_id` char(36) NULL,
  ADD COLUMN `guests` int NULL,
  ADD COLUMN `merged_into_id` char(36) NULL,
  ADD COLUMN `pos_discount_ids` json NULL,
  ADD KEY `idx_orders_table_status` (`table_id`, `pos_status`),
  ADD CONSTRAINT `fk_orders_hall_table` FOREIGN KEY (`table_id`) REFERENCES `hall_tables` (`id`) ON DELETE SET NULL,
  ADD CONSTRAINT `fk_orders_captain` FOREIGN KEY (`captain_id`) REFERENCES `captain_orders` (`id`) ON DELETE SET NULL,
  ADD CONSTRAINT `fk_orders_merged_into` FOREIGN KEY (`merged_into_id`) REFERENCES `orders` (`id`) ON DELETE SET NULL;

-- round and sent_at stay NULL until the item is sent to the kitchen
ALTER TABLE `order_items`
  ADD COLUMN `round` int NULL,
  ADD COLUMN `sent_at` timestamp NULL,
  ADD COLUMN `voided_quantity` int NOT NULL DEFAULT 0;

-- Parts of a split bill. A check is paid in full, so it is either unpaid or paid.
CREATE TABLE `order_checks` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `order_id` char(36) NOT NULL,
  `number` int NOT NULL,
  `amount` decimal(10,2) NOT NULL,
  `items` json NULL,
  `paid_at` timestamp NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_order_checks_number` (`order_id`, `number`),
  CONSTRAINT `fk_order_checks_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
);

ALTER TABLE `order_payments`
  ADD COLUMN `check_id` char(36) NULL,
  ADD CONSTRAINT `fk_order_payments_check` FOREIGN KEY (`check_id`) REFERENCES `order_checks` (`id`) ON DELETE SET NULL;

-- Who voided, moved, merged, split or cancelled
CREATE TABLE `order_events` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `order_id` char(36) NOT NULL,
  `type` varchar(30) NOT NULL,
  `data` json NOT NULL,
  `created_by` char(36) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_order_events_order` (`order_id`, `created_at`),
  CONSTRAINT `fk_order_events_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
);
