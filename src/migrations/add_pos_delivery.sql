-- Migration: POS delivery (customers, delivery carts, cash collected from drivers)
-- Additive only. Run once, AFTER add_pos_carts_orders.sql and BEFORE deploying the code that uses it.

-- Customers and addresses a restaurant added from the POS. NULL = made by the customer online.
ALTER TABLE `users`
  ADD COLUMN `pos_restaurant_id` char(36) NULL,
  ADD KEY `idx_users_phone` (`phone`);

ALTER TABLE `addresses`
  ADD COLUMN `pos_restaurant_id` char(36) NULL;

ALTER TABLE `pos_carts`
  ADD COLUMN `user_id` char(36) NULL,
  ADD COLUMN `address_id` char(36) NULL,
  ADD CONSTRAINT `fk_pos_carts_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  ADD CONSTRAINT `fk_pos_carts_address` FOREIGN KEY (`address_id`) REFERENCES `addresses` (`id`) ON DELETE SET NULL;

-- Set only when a driver's cash is collected: the same request twice adds the money once.
ALTER TABLE `order_payments`
  ADD COLUMN `note` varchar(500) NULL,
  ADD COLUMN `idempotency_key` varchar(100) NULL,
  ADD COLUMN `request_hash` char(64) NULL,
  ADD UNIQUE KEY `uk_order_payments_key` (`idempotency_key`);
