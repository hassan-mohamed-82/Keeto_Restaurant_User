-- The service fees the restaurant adds to a POS order (set in /restaurant/service-fees), already part of orders.total_amount.
-- Not orders.service_fee: that one is what the Keeto platform takes for an online order.
-- Old orders keep 0. Run once, before starting the new code.
ALTER TABLE `pos_order_details`
  ADD COLUMN `service_charge` decimal(10,2) NOT NULL DEFAULT 0.00;
