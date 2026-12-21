-- Migration: archive (soft delete) restaurants instead of deleting them
-- Run this BEFORE deploying either project: deleting a restaurant now sets these columns.
-- Orders, payments and invoices of an archived restaurant are kept.
ALTER TABLE `restaurants`
    ADD COLUMN `is_deleted` boolean NOT NULL DEFAULT false,
    ADD COLUMN `deleted_at` timestamp NULL DEFAULT NULL;

CREATE INDEX `idx_restaurants_is_deleted` ON `restaurants` (`is_deleted`);
