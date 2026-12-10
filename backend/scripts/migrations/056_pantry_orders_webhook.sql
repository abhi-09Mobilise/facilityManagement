-- 056: FM-originated pantry orders + Embassy status webhook.
--
-- Target flow (see docs/embassy-pantry-webhook.md):
--   1. An Embassy user, landed in FM via SSO, orders from the pantry that
--      serves their location (pantries / pantry_locations, migration 055).
--   2. FM records the order here and forwards it to Embassy, which fulfils
--      it and hands back its own order id (`external_ref`).
--   3. Embassy POSTs every status change to FM's webhook; FM updates the
--      row. Only orders that were placed FROM FM exist here — Embassy's own
--      in-app orders never do (the webhook ignores unknown order ids).
--
-- Tables
--   pantry_orders        one row per order; `status` is the single source of
--                        truth for what the user sees
--   pantry_order_items   line items (item name denormalised so an order
--                        survives its item dropping off the roster)
--   pantry_order_events  every webhook message as received, with what we did
--                        with it (dedupe on event_id + audit/debug trail)
--
-- booking_pantry_orders (FM's own booking flow) is untouched.

CREATE TABLE IF NOT EXISTS `pantry_orders` (
  `id`                   BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  `tenant_id`            BIGINT UNSIGNED NOT NULL,
  `user_id`              BIGINT UNSIGNED NULL COMMENT 'FM user who placed the order',
  `pantry_id`            BIGINT UNSIGNED NULL,
  `site_id`              BIGINT UNSIGNED NULL,
  `floor_id`             BIGINT UNSIGNED NULL,
  `location_name`        VARCHAR(160) NULL COMMENT 'room the order is delivered to',
  `location_source_ref`  BIGINT UNSIGNED NULL COMMENT 'Embassy room id of that location',
  `status`               ENUM('pending_sync','confirmed','accepted','reached','delivered','cancelled','failed')
                         NOT NULL DEFAULT 'pending_sync',
  `source_system`        VARCHAR(20) NULL COMMENT 'fulfilling system, e.g. embassy',
  `external_ref`         BIGINT UNSIGNED NULL COMMENT 'order id in the fulfilling system',
  `ordered_at`           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `confirmed_at`         DATETIME NULL,
  `accepted_at`          DATETIME NULL,
  `reached_at`           DATETIME NULL,
  `delivered_at`         DATETIME NULL,
  `cancelled_at`         DATETIME NULL,
  `last_event_at`        DATETIME NULL COMMENT 'time of the latest status event applied',
  `rating`               TINYINT UNSIGNED NULL,
  `sync_error`           VARCHAR(255) NULL COMMENT 'why forwarding to the fulfilling system failed',
  `notes`                VARCHAR(255) NULL,
  `created_at`           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_po_external`   (`source_system`, `external_ref`),
  KEY `idx_po_tenant_time`      (`tenant_id`, `ordered_at`),
  KEY `idx_po_user_time`        (`user_id`, `ordered_at`),
  KEY `idx_po_status`           (`status`),
  KEY `idx_po_pantry`           (`pantry_id`),
  KEY `idx_po_site_time`        (`site_id`, `ordered_at`),
  CONSTRAINT `fk_po_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`)  ON DELETE CASCADE,
  CONSTRAINT `fk_po_user`   FOREIGN KEY (`user_id`)   REFERENCES `users`(`id`)    ON DELETE SET NULL,
  CONSTRAINT `fk_po_pantry` FOREIGN KEY (`pantry_id`) REFERENCES `pantries`(`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_po_site`   FOREIGN KEY (`site_id`)   REFERENCES `sites`(`id`)    ON DELETE SET NULL,
  CONSTRAINT `fk_po_floor`  FOREIGN KEY (`floor_id`)  REFERENCES `floors`(`id`)   ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `pantry_order_items` (
  `id`            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  `order_id`      BIGINT UNSIGNED NOT NULL,
  `menu_item_id`  BIGINT UNSIGNED NULL,
  `item_name`     VARCHAR(128) NOT NULL,
  `quantity`      INT UNSIGNED NOT NULL DEFAULT 1,
  `unit_price`    DECIMAL(10,2) NOT NULL DEFAULT 0,
  `source_ref`    BIGINT UNSIGNED NULL COMMENT 'item id in the fulfilling system',
  KEY `idx_poi_order` (`order_id`),
  CONSTRAINT `fk_poi_order`     FOREIGN KEY (`order_id`)     REFERENCES `pantry_orders`(`id`)     ON DELETE CASCADE,
  CONSTRAINT `fk_poi_menu_item` FOREIGN KEY (`menu_item_id`) REFERENCES `pantry_menu_items`(`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per webhook message. (source_system, event_id) is unique so a
-- retried delivery is recognised and answered 200 without re-applying.
-- `outcome` records what FM did with it:
--   received  - stored, not yet processed (transient)
--   applied   - status updated on the order
--   noop      - same status again, nothing to change
--   stale     - older than the order's current status, ignored
--   ignored   - order not found (not placed from FM)
--   duplicate - same event_id seen before
--   invalid   - payload could not be understood
CREATE TABLE IF NOT EXISTS `pantry_order_events` (
  `id`            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  `source_system` VARCHAR(20) NOT NULL,
  `event_id`      VARCHAR(120) NOT NULL,
  `external_ref`  BIGINT UNSIGNED NULL,
  `order_id`      BIGINT UNSIGNED NULL,
  `status_in`     VARCHAR(40) NULL COMMENT 'status exactly as sent',
  `status`        VARCHAR(20) NULL COMMENT 'status after mapping to FM vocabulary',
  `event_at`      DATETIME NULL,
  `outcome`       ENUM('received','applied','noop','stale','ignored','duplicate','invalid') NOT NULL DEFAULT 'received',
  `payload`       JSON NULL,
  `received_at`   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_poe_event` (`source_system`, `event_id`),
  KEY `idx_poe_order`    (`order_id`),
  KEY `idx_poe_external` (`source_system`, `external_ref`),
  CONSTRAINT `fk_poe_order` FOREIGN KEY (`order_id`) REFERENCES `pantry_orders`(`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
