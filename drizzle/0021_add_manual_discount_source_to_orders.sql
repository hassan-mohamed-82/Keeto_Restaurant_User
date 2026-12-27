-- Migration: discount_source = 'manual', the discount an admin gives while editing a customer's order
-- Run this BEFORE deploying Keeto_Restaurant_User. Existing orders don't change.
ALTER TABLE `orders`
    MODIFY COLUMN `discount_source` enum('food_level','restaurant_discount','global_discount','coupon','first_order_discount','manual') DEFAULT NULL;
