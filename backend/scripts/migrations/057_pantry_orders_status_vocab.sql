-- 057: align pantry_orders status vocabulary with Embassy's real lifecycle.
--
-- Embassy (PantryMgmtController::OrderStatusUpdate, getOrderStatusMaster):
--   2 Order Confirm -> 4 Order Preparation -> 6 Order Dispatch (dlvrd_on set)
--   -> 9 Reached on site.  3 = Order Cancel.
-- 056 had 6 as "delivered" (final) and 9 as "reached" before it, which is
-- backwards. Correct FM words: 4 accepted, 6 dispatched, 9 delivered (final).
-- Guarded so a re-run is harmless.

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_orders' AND COLUMN_NAME = 'reached_at');
SET @sql := IF(@c = 1,
  'ALTER TABLE `pantry_orders` CHANGE `reached_at` `dispatched_at` DATETIME NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- Any row still on the old 'reached' value maps to 'dispatched' (it was the
-- pre-final step), then the enum is rewritten.
SET @e := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_orders' AND COLUMN_NAME = 'status');
SET @sql := IF(@e LIKE '%reached%',
  "ALTER TABLE `pantry_orders` MODIFY `status` ENUM('pending_sync','confirmed','accepted','reached','dispatched','delivered','cancelled','failed') NOT NULL DEFAULT 'pending_sync'",
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
UPDATE `pantry_orders` SET `status` = 'dispatched' WHERE `status` = 'reached';
ALTER TABLE `pantry_orders`
  MODIFY `status` ENUM('pending_sync','confirmed','accepted','dispatched','delivered','cancelled','failed') NOT NULL DEFAULT 'pending_sync';
