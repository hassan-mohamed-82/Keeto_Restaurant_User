-- What each printer prints: receipt (receipts, checks and reports), kitchen, or all.
-- Existing printers become 'all', so nothing changes until the admin chooses.
-- Run once, before starting the new code.
ALTER TABLE `printers`
  ADD COLUMN `role` ENUM('all','receipt','kitchen') NOT NULL DEFAULT 'all' AFTER `type`;
