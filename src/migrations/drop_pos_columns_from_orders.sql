-- Migration: POS order details in their own table (step 2 of 2)
-- Run AFTER add_pos_order_details.sql, once the new code is live and the POS works well.
-- !! This deletes the 12 old columns from `orders` and can't be undone. Back up the database first.
-- The previous version of the code needs these columns, so you can't go back to it afterwards.

-- Stops here with "Duplicate entry '1'" if a POS order was not copied. Then run step 1 again.
CREATE TEMPORARY TABLE `pos_copy_check` (`one` int NOT NULL PRIMARY KEY);
INSERT INTO `pos_copy_check` VALUES (1);
INSERT INTO `pos_copy_check`
SELECT 1 FROM `orders` o
LEFT JOIN `pos_order_details` d ON d.`order_id` = o.`id`
WHERE o.`pos_status` IS NOT NULL AND d.`order_id` IS NULL
LIMIT 1;
DROP TEMPORARY TABLE `pos_copy_check`;

ALTER TABLE `orders`
  DROP FOREIGN KEY `fk_orders_group_module`,
  DROP FOREIGN KEY `fk_orders_pos_session`,
  DROP FOREIGN KEY `fk_orders_cashier_man`,
  DROP FOREIGN KEY `fk_orders_hall_table`,
  DROP FOREIGN KEY `fk_orders_captain`,
  DROP FOREIGN KEY `fk_orders_merged_into`;

ALTER TABLE `orders`
  DROP INDEX `idx_orders_group_module`,
  DROP INDEX `idx_orders_pos_session`,
  DROP INDEX `idx_orders_table_status`;

ALTER TABLE `orders`
  DROP COLUMN `pos_status`,
  DROP COLUMN `pos_payment_status`,
  DROP COLUMN `pos_session_id`,
  DROP COLUMN `cashier_man_id`,
  DROP COLUMN `group_module_id`,
  DROP COLUMN `is_platform_due`,
  DROP COLUMN `table_id`,
  DROP COLUMN `captain_id`,
  DROP COLUMN `guests`,
  DROP COLUMN `merged_into_id`,
  DROP COLUMN `pos_discount_ids`,
  DROP COLUMN `pos_request_hash`;
