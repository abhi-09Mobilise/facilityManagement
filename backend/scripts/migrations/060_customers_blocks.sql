-- 060: two new hierarchy levels — Customer (between organisation and site)
--      and Block (between site and building) — plus the customer_admin role.
--
-- Target hierarchy:
--   tenant > organisation > customer > site > block > building > floor > facility
--
-- Embassy mapping (bridge): 0_org -> organisations, 0_org_pl -> customers
-- ("Customer master" in Embassy), 0_org_pc -> sites ("Site" / profit center),
-- 0_org_pc_block -> blocks, 0_org_pc_building -> buildings, 0_org_pc_floor -> floors.
--
-- Purely additive: new tables + NULLABLE columns on existing tables. Nothing
-- existing is renamed, dropped or made mandatory, so every current flow
-- (bookings, facilities, pantries, dashboards, Sodexo sync) keeps working with
-- the new columns simply left NULL.
--
-- Guarded with information_schema checks so a re-run is harmless.

-- customers ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `customers` (
  `id`              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id`       BIGINT UNSIGNED NOT NULL,
  `organisation_id` BIGINT UNSIGNED NOT NULL,
  `name`            VARCHAR(180) NOT NULL,
  `code`            VARCHAR(60) NULL,
  `logo_url`        VARCHAR(500) NULL,
  `status`          TINYINT(1) NOT NULL DEFAULT 1,
  `trash`           TINYINT(1) NOT NULL DEFAULT 0,
  `source_system`   VARCHAR(20) NULL,
  `source_ref`      BIGINT UNSIGNED NULL,
  `created_at`      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_customers_source` (`tenant_id`, `source_system`, `source_ref`),
  KEY `idx_customers_tenant` (`tenant_id`),
  KEY `idx_customers_org` (`organisation_id`),
  CONSTRAINT `fk_customers_tenant` FOREIGN KEY (`tenant_id`)       REFERENCES `tenants`(`id`)       ON DELETE CASCADE,
  CONSTRAINT `fk_customers_org`    FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- blocks ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `blocks` (
  `id`            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id`     BIGINT UNSIGNED NOT NULL,
  `site_id`       BIGINT UNSIGNED NOT NULL,
  `name`          VARCHAR(180) NOT NULL,
  `code`          VARCHAR(60) NULL,
  `status`        TINYINT(1) NOT NULL DEFAULT 1,
  `trash`         TINYINT(1) NOT NULL DEFAULT 0,
  `source_system` VARCHAR(20) NULL,
  `source_ref`    BIGINT UNSIGNED NULL,
  `created_at`    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_blocks_source` (`tenant_id`, `source_system`, `source_ref`),
  KEY `idx_blocks_tenant` (`tenant_id`),
  KEY `idx_blocks_site` (`site_id`),
  CONSTRAINT `fk_blocks_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_blocks_site`   FOREIGN KEY (`site_id`)   REFERENCES `sites`(`id`)   ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- sites.customer_id ----------------------------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sites' AND COLUMN_NAME = 'customer_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE `sites` ADD COLUMN `customer_id` BIGINT UNSIGNED NULL AFTER `organisation_id`, ADD INDEX `idx_sites_customer` (`customer_id`), ADD CONSTRAINT `fk_sites_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE SET NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- buildings.block_id ---------------------------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'buildings' AND COLUMN_NAME = 'block_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE `buildings` ADD COLUMN `block_id` BIGINT UNSIGNED NULL AFTER `site_id`, ADD INDEX `idx_buildings_block` (`block_id`), ADD CONSTRAINT `fk_buildings_block` FOREIGN KEY (`block_id`) REFERENCES `blocks`(`id`) ON DELETE SET NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- floors.block_id (denormalised from the building, kept in step by the API) --
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'floors' AND COLUMN_NAME = 'block_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE `floors` ADD COLUMN `block_id` BIGINT UNSIGNED NULL AFTER `site_id`, ADD INDEX `idx_floors_block` (`block_id`), ADD CONSTRAINT `fk_floors_block` FOREIGN KEY (`block_id`) REFERENCES `blocks`(`id`) ON DELETE SET NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- users.customer_id ----------------------------------------------------------
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'customer_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE `users` ADD COLUMN `customer_id` BIGINT UNSIGNED NULL AFTER `organisation_id`, ADD INDEX `idx_users_customer` (`customer_id`), ADD CONSTRAINT `fk_users_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE SET NULL',
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- customer_admin role --------------------------------------------------------
SET @e := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role');
SET @sql := IF(@e NOT LIKE '%customer_admin%',
  "ALTER TABLE `users` MODIFY `role` ENUM('super_admin','tenant_admin','org_admin','customer_admin','approver','employee') NOT NULL DEFAULT 'employee'",
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @e := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'role_permissions' AND COLUMN_NAME = 'role');
SET @sql := IF(@e IS NOT NULL AND @e NOT LIKE '%customer_admin%',
  "ALTER TABLE `role_permissions` MODIFY `role` ENUM('tenant_admin','org_admin','customer_admin','approver','employee') NOT NULL",
  'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
