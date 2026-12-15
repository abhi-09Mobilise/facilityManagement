-- 055: Embassy pantry sync (embassy-pantry-bridge/src/importPantry.js).
--
-- FM's pantry module (024) models a pantry as a site-level thing. Embassy's
-- pantry is a ROOM on a floor, its menu is a dated roster, and a mapping says
-- which rooms each pantry serves. To mirror that into FM we add:
--
--   pantries           + floor_id (optional), source_system / source_ref
--   pantry_menu_items  + source_system / source_ref
--   pantry_locations   NEW: the rooms (Embassy locations) a pantry serves, so
--                      "user is in room X -> show pantry Y" can be answered
--                      from FM's own DB.
--
-- source_ref values (source_system = 'embassy'):
--   pantries           <- 0_org_pc_locations.id   (room with is_pntry = 1)
--   pantry_menu_items  <- 60_food_item_master.item_id
--   pantry_locations   <- 0_org_pc_locations.id   (served room; 0 = every room,
--                         flagged is_wildcard = 1)
--
-- Unique keys allow NULLs, so hand-created rows (NULL refs) never collide.
-- Same information_schema guard pattern as 051 so re-runs are harmless.
-- Orders are NOT part of this migration: FM-originated orders + webhook
-- status come in a later step.

-- pantries.floor_id ----------------------------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantries' AND COLUMN_NAME = 'floor_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE `pantries` ADD COLUMN `floor_id` BIGINT UNSIGNED NULL AFTER `site_id`',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @k := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantries' AND CONSTRAINT_NAME = 'fk_pantry_floor');
SET @sql := IF(@k = 0,
  'ALTER TABLE `pantries` ADD CONSTRAINT `fk_pantry_floor` FOREIGN KEY (`floor_id`) REFERENCES `floors`(`id`) ON DELETE SET NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- pantries.source_system / source_ref ---------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantries' AND COLUMN_NAME = 'source_system');
SET @sql := IF(@c = 0,
  'ALTER TABLE `pantries` ADD COLUMN `source_system` VARCHAR(20) NULL, ADD COLUMN `source_ref` BIGINT UNSIGNED NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @i := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantries' AND INDEX_NAME = 'uk_pantries_source');
SET @sql := IF(@i = 0,
  'ALTER TABLE `pantries` ADD UNIQUE KEY `uk_pantries_source` (`tenant_id`,`source_system`,`source_ref`)',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- pantry_menu_items.source_system / source_ref ------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_menu_items' AND COLUMN_NAME = 'source_system');
SET @sql := IF(@c = 0,
  'ALTER TABLE `pantry_menu_items` ADD COLUMN `source_system` VARCHAR(20) NULL, ADD COLUMN `source_ref` BIGINT UNSIGNED NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @i := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pantry_menu_items' AND INDEX_NAME = 'uk_pmi_source');
SET @sql := IF(@i = 0,
  'ALTER TABLE `pantry_menu_items` ADD UNIQUE KEY `uk_pmi_source` (`pantry_id`,`source_system`,`source_ref`)',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- pantry_locations -----------------------------------------------------------
-- Rooms served by a pantry (Embassy 60_pntry_loc_map joined to the room's
-- master row). site_id / floor_id are the FM parents of the SERVED room when
-- the hierarchy import has them; the pantry's own site is the fallback.
-- Lookup for the SSO flow: WHERE tenant_id = ? AND source_system = 'embassy'
-- AND source_ref = <Embassy room id> AND status = 1  (or by floor_id).
CREATE TABLE IF NOT EXISTS `pantry_locations` (
  `id`            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  `tenant_id`     BIGINT UNSIGNED NOT NULL,
  `pantry_id`     BIGINT UNSIGNED NOT NULL,
  `site_id`       BIGINT UNSIGNED NULL,
  `floor_id`      BIGINT UNSIGNED NULL,
  `name`          VARCHAR(160) NOT NULL COMMENT 'room / location name as the source calls it',
  `is_wildcard`   TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = pantry serves every room (source loc_id 0)',
  `status`        TINYINT(1) NOT NULL DEFAULT 1,
  `source_system` VARCHAR(20) NULL,
  `source_ref`    BIGINT UNSIGNED NULL,
  `created_at`    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_ploc_source`     (`pantry_id`, `source_system`, `source_ref`),
  KEY `idx_ploc_tenant_ref`       (`tenant_id`, `source_system`, `source_ref`, `status`),
  KEY `idx_ploc_floor`            (`floor_id`, `status`),
  KEY `idx_ploc_pantry`           (`pantry_id`, `status`),
  CONSTRAINT `fk_ploc_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`)  ON DELETE CASCADE,
  CONSTRAINT `fk_ploc_pantry` FOREIGN KEY (`pantry_id`) REFERENCES `pantries`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_ploc_site`   FOREIGN KEY (`site_id`)   REFERENCES `sites`(`id`)    ON DELETE SET NULL,
  CONSTRAINT `fk_ploc_floor`  FOREIGN KEY (`floor_id`)  REFERENCES `floors`(`id`)   ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
