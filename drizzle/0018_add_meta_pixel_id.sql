-- Migration: Meta (Facebook) Pixel ID per restaurant, loaded by the restaurant's website
-- Run this BEFORE deploying either project: both read restaurant_settings.meta_pixel_id.
ALTER TABLE `restaurant_settings`
    ADD COLUMN `meta_pixel_id` varchar(20) DEFAULT NULL;
