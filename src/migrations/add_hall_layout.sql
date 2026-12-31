-- The drawing of each hall: where every table stands, its shape, and the fixed things around it (walls, doors, ...).
-- Existing halls and tables stay without a drawing (NULL), and the POS shows them as a list until the admin draws the hall.
-- Run once, before starting the new code.
ALTER TABLE `halls`
  -- Size of the floor in its own units, not screen pixels. NULL = not drawn yet
  ADD COLUMN `floor_width` int NULL,
  ADD COLUMN `floor_height` int NULL,
  ADD COLUMN `floor_elements` json NULL;

ALTER TABLE `hall_tables`
  ADD COLUMN `shape` ENUM('round','square','rectangle') NOT NULL DEFAULT 'square',
  -- Top left corner before the rotation. NULL = not placed yet
  ADD COLUMN `pos_x` int NULL,
  ADD COLUMN `pos_y` int NULL,
  ADD COLUMN `width` int NULL,
  ADD COLUMN `height` int NULL,
  -- Degrees clockwise, around the center of the table
  ADD COLUMN `rotation` int NOT NULL DEFAULT 0;
