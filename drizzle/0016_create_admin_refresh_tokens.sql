-- Migration: refresh tokens for the restaurant admin panel
-- Run this BEFORE deploying the code: admin login inserts into this table.
CREATE TABLE IF NOT EXISTS `admin_refresh_tokens` (
    `id` char(36) NOT NULL DEFAULT (UUID()),
    `admin_id` char(36) NOT NULL,
    `family_id` char(36) NOT NULL,
    `token_hash` char(64) NOT NULL,
    `password_fingerprint` char(64) NOT NULL,
    `device_type` enum('web','android','ios') NOT NULL,
    `expires_at` datetime NOT NULL,
    `rotated_at` datetime DEFAULT NULL,
    `revoked_at` datetime DEFAULT NULL,
    CONSTRAINT `admin_refresh_tokens_id` PRIMARY KEY (`id`),
    CONSTRAINT `unique_admin_refresh_token_hash` UNIQUE (`token_hash`),
    INDEX `idx_admin_refresh_tokens_admin` (`admin_id`),
    INDEX `idx_admin_refresh_tokens_family` (`family_id`),
    CONSTRAINT `admin_refresh_tokens_admin_id_fk` FOREIGN KEY (`admin_id`)
        REFERENCES `restrauntadmins` (`id`) ON DELETE CASCADE
);
