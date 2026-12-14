-- Embassy pantry — daily aggregates synced into FM (Option B).
--
-- The embassy-pantry-bridge worker pulls Embassy's pantry numbers once a night
-- and UPSERTs them here, so the dashboard "Pantry orders" widget reads FM's own
-- DB instead of calling Embassy live on every request.
--
-- Granularity is PER DAY (+ per item per day) so the dashboard can reconstruct
-- any [from,to] window:
--   created      - orders created that day            (by created_at)
--   delivered    - orders delivered that day          (by dlvrd_on)
--   in_progress  - orders created that day, still open (snapshot at sync time)
--   delivery_sum_sec / delivered_timed - raw components so a window-level
--                  avg delivery = SUM(delivery_sum_sec)/SUM(delivered_timed).
--
-- Idempotent: CREATE TABLE IF NOT EXISTS, and the worker DELETEs+re-INSERTs the
-- synced window each run, so re-running never duplicates.

CREATE TABLE IF NOT EXISTS `embassy_pantry_daily` (
  `id`               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id`        INT    NOT NULL,          -- FM tenant
  `pc_id`            INT    NOT NULL,          -- Embassy pantry scope (pc_id)
  `day`              DATE   NOT NULL,
  `created`          INT    NOT NULL DEFAULT 0,
  `delivered`        INT    NOT NULL DEFAULT 0,
  `in_progress`      INT    NOT NULL DEFAULT 0,
  `delivery_sum_sec` BIGINT NOT NULL DEFAULT 0, -- sum of (dlvrd_on - created_at) seconds
  `delivered_timed`  INT    NOT NULL DEFAULT 0, -- count behind delivery_sum_sec
  `synced_at`        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_pantry_daily` (`tenant_id`, `pc_id`, `day`),
  KEY `ix_pantry_daily_window` (`tenant_id`, `day`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `embassy_pantry_item_daily` (
  `id`         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id`  INT          NOT NULL,
  `pc_id`      INT          NOT NULL,
  `day`        DATE         NOT NULL,
  `item_name`  VARCHAR(190) NOT NULL,
  `orders`     INT          NOT NULL DEFAULT 0,  -- total qty that day
  `synced_at`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_pantry_item_daily` (`tenant_id`, `pc_id`, `day`, `item_name`),
  KEY `ix_pantry_item_window` (`tenant_id`, `day`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
