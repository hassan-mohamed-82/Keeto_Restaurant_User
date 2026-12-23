-- Migration: sliders can link to a promo code (coupons table)
-- Run this BEFORE deploying either project: both read sliders.promocode_id.
ALTER TABLE `sliders`
    MODIFY COLUMN `link_type` enum('link','subcategory','product','discount','promocode') DEFAULT 'link',
    ADD COLUMN `promocode_id` char(36) DEFAULT NULL,
    ADD CONSTRAINT `sliders_promocode_id_coupons_id_fk`
        FOREIGN KEY (`promocode_id`) REFERENCES `coupons` (`id`) ON DELETE SET NULL;
