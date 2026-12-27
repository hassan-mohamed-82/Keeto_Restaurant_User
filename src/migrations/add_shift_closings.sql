-- Migration: closing a whole shift of a branch (admin), after every cashier has closed theirs
-- Additive only. Run once, AFTER add_pos_shifts_sessions.sql and BEFORE deploying the code that uses it.
-- Without it, cashiers can't load the POS or start a shift.

-- One row per closed run of a shift (Morning of 27 Dec). end_at tells the runs apart.
CREATE TABLE `shift_closings` (
  `id` char(36) NOT NULL DEFAULT (UUID()),
  `restaurant_id` char(36) NOT NULL,
  `branch_id` char(36) NOT NULL,
  `shift_id` char(36) NULL,
  `shift_name` varchar(255) NOT NULL,
  `end_at` timestamp NOT NULL,
  `closed_by` char(36) NULL,
  `closed_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_shift_closings_run` (`shift_id`, `end_at`),
  CONSTRAINT `fk_shift_closings_restaurant` FOREIGN KEY (`restaurant_id`) REFERENCES `restaurants` (`id`),
  CONSTRAINT `fk_shift_closings_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_shift_closings_shift` FOREIGN KEY (`shift_id`) REFERENCES `shifts` (`id`) ON DELETE SET NULL
);
