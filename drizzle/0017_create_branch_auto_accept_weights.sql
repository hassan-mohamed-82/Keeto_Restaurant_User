-- Migration: switch that accepts the weight of a food / subcategory automatically (ordered directly, no weight request) in a branch, per service module
-- Run this BEFORE deploying either project: the customer menu, cart and checkout read this table.
-- One row = on for ONE service module (all modules = three rows). Turning it off deletes the row. Exactly one of food_id / subcategory_id is set.
CREATE TABLE IF NOT EXISTS `branch_auto_accept_weights` (
    `id` char(36) NOT NULL DEFAULT (UUID()),
    `branch_id` char(36) NOT NULL,
    `food_id` char(36) DEFAULT NULL,
    `subcategory_id` char(36) DEFAULT NULL,
    `service_module` enum('takeaway','dine_in','delivery') NOT NULL,
    `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `branch_auto_accept_weights_id` PRIMARY KEY (`id`),
    CONSTRAINT `unique_baaw_branch_food` UNIQUE (`branch_id`, `food_id`, `service_module`),
    CONSTRAINT `unique_baaw_branch_subcategory` UNIQUE (`branch_id`, `subcategory_id`, `service_module`),
    INDEX `idx_baaw_food` (`food_id`),
    INDEX `idx_baaw_subcategory` (`subcategory_id`),
    CONSTRAINT `baaw_branch_id_fk` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE CASCADE,
    CONSTRAINT `baaw_food_id_fk` FOREIGN KEY (`food_id`) REFERENCES `food` (`id`) ON DELETE CASCADE,
    CONSTRAINT `baaw_subcategory_id_fk` FOREIGN KEY (`subcategory_id`) REFERENCES `subcategories` (`id`) ON DELETE CASCADE
);
