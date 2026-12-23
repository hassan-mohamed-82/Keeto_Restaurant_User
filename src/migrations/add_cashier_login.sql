-- Migration: cashier login by phone, user name or email
-- Run once, AFTER add_pos_admin_setup.sql and BEFORE deploying the code that uses it.

ALTER TABLE `cashier_men`
  ADD COLUMN `fcm_token` text NULL AFTER `email`;

-- Login has no restaurant field, so phone and email must be unique across all restaurants
-- (user_name already is, from add_pos_admin_setup.sql).
-- A statement fails if two cashiers share the value. Find them first:
--   SELECT phone, COUNT(*) FROM cashier_men GROUP BY phone HAVING COUNT(*) > 1;
--   SELECT email, COUNT(*) FROM cashier_men WHERE email IS NOT NULL GROUP BY email HAVING COUNT(*) > 1;
-- change one of each pair, then run only the failed statement again.
ALTER TABLE `cashier_men` ADD UNIQUE KEY `uk_cashier_men_phone` (`phone`);
ALTER TABLE `cashier_men` ADD UNIQUE KEY `uk_cashier_men_email` (`email`);
