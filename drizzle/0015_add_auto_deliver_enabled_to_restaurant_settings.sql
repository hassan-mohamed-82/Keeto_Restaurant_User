-- Migration: Add auto_deliver_enabled to restaurant_settings
-- true (default) = auto-deliver cron marks overdue orders as delivered for this restaurant (current behavior).
-- false = the cron skips this restaurant's orders.
ALTER TABLE `restaurant_settings`
  ADD COLUMN `auto_deliver_enabled` boolean NOT NULL DEFAULT true AFTER `cash_enabled`;
