-- 058: link a pantry order to the booking it was placed during.
--
-- Feedback in FM is given per booking (facility_ratings.booking_id). A user
-- who orders from the pantry while using a booked facility and then writes
-- "room was fine, the food was not" in that booking's feedback needs a hard
-- link from the booking to the pantry orders made during it, so the pantry,
-- room and items can be traced (and later reported to Embassy).
--
-- pantryOrders.controller sets booking_id automatically at order time: the
-- caller's approved booking that is running right now (preferring one on the
-- same floor / site as the delivery room). NULL when there is none — ordering
-- without a booking stays allowed.
--
-- Guarded so a re-run is harmless.

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_orders' AND COLUMN_NAME = 'booking_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE `pantry_orders` ADD COLUMN `booking_id` BIGINT UNSIGNED NULL COMMENT ''booking in progress when the order was placed'' AFTER `user_id`',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @i := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_orders' AND INDEX_NAME = 'idx_po_booking');
SET @sql := IF(@i = 0, 'ALTER TABLE `pantry_orders` ADD INDEX `idx_po_booking` (`booking_id`)', 'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @f := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_orders' AND CONSTRAINT_NAME = 'fk_po_booking');
SET @sql := IF(@f = 0,
  'ALTER TABLE `pantry_orders` ADD CONSTRAINT `fk_po_booking` FOREIGN KEY (`booking_id`) REFERENCES `bookings`(`id`) ON DELETE SET NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
