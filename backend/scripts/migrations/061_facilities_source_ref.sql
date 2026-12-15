-- 061: link FM facilities to the Embassy location they were synced from.
--
-- The bridge's `locations` stage turns Embassy locations (0_org_pc_locations,
-- is_pntry = 0, trash = 0) into FM facilities, keyed like every other synced
-- row: (tenant_id, source_system = 'embassy', source_ref = 0_org_pc_locations.id).
--
-- booking_owner: who takes bookings for the room.
--   'fms'     Embassy flagged the room for FMS -> active, bookable here.
--   'embassy' room stays with Embassy -> row exists (masters, pantry link) but
--             is inactive and never bookable in FMS.
--   NULL      hand-made FMS facility (unchanged behaviour).
--
-- Ownership after the first insert:
--   sync-owned : site_id, floor_id, trash, source_name, booking_owner
--   admin-owned: type, capacity, image_url, layout_json, description, rules,
--                approver, hours, public_listed
--   name       : follows Embassy only while facilities.name still equals
--                source_name (an admin rename wins and is never overwritten)
--   status     : admin-owned, except at an ownership flip (embassy->fms sets
--                1 once, fms->embassy sets 0 once)
--
-- Purely additive: NULLable columns + a unique key that only applies to rows
-- that carry a source. Hand-made facilities keep NULL and are never touched by
-- the sync. Guarded with information_schema so a re-run is harmless.

-- facilities.source_system / source_ref -------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facilities' AND COLUMN_NAME = 'source_system');
SET @sql := IF(@c = 0,
  'ALTER TABLE `facilities` ADD COLUMN `source_system` VARCHAR(20) NULL AFTER `public_listed`, ADD COLUMN `source_ref` BIGINT UNSIGNED NULL AFTER `source_system`',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- facilities.source_name ------------------------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facilities' AND COLUMN_NAME = 'source_name');
SET @sql := IF(@c = 0,
  'ALTER TABLE `facilities` ADD COLUMN `source_name` VARCHAR(180) NULL AFTER `source_ref`',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- facilities.booking_owner ----------------------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facilities' AND COLUMN_NAME = 'booking_owner');
SET @sql := IF(@c = 0,
  "ALTER TABLE `facilities` ADD COLUMN `booking_owner` ENUM('embassy','fms') NULL AFTER `source_name`",
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- one facility per Embassy location per tenant ------------------------------
SET @k := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facilities' AND INDEX_NAME = 'uk_facilities_source');
SET @sql := IF(@k = 0,
  'ALTER TABLE `facilities` ADD UNIQUE KEY `uk_facilities_source` (`tenant_id`, `source_system`, `source_ref`)',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
