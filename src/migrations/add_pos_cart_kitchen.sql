-- Migration: sending a POS cart to the kitchen before it is paid
-- Additive only. Run once, AFTER add_pos_carts_orders.sql and BEFORE deploying the code that uses it.
-- Without it, every POS cart and checkout fails. Online orders are not affected.

ALTER TABLE `pos_carts`
  -- NULL = nothing was sent yet
  ADD COLUMN `order_status` ENUM('preparing','ready') NULL,
  -- Given on the first send, and kept by the order, so the kitchen ticket and the receipt have one number
  ADD COLUMN `daily_order_number` int NULL;

ALTER TABLE `pos_cart_items`
  ADD COLUMN `round` int NULL,
  ADD COLUMN `sent_at` timestamp NULL,
  -- Names and prices when it was sent. A later menu change doesn't touch food that is already cooking
  ADD COLUMN `sent_line` json NULL,
  ADD COLUMN `voided_quantity` int NOT NULL DEFAULT 0,
  ADD COLUMN `void_reason` varchar(500) NULL;
