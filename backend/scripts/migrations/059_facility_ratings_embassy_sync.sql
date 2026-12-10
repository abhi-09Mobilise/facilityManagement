-- 059: delivery state for the FM -> Embassy feedback webhook.
--
-- Every facility rating (stars + comment + tags) is pushed to Embassy's
-- Feedback Management as-is (docs/fms-feedback-webhook.md); Embassy maps it
-- into its own questions. FM stays the source of truth and its dashboard
-- reads facility_ratings directly, so a failed push never hides feedback.
--
--   embassy_synced_at    when the current version of the row was accepted by
--                        Embassy (NULL = never; older than updated_at = stale,
--                        i.e. the user changed their rating -> resend)
--   embassy_sync_error   last failure reason (NULL after a success)
--   embassy_sync_attempts failed attempts since the last success; the sweeper
--                        gives up after a cap so a rejected row doesn't retry
--                        forever (reset to 0 when the row changes)
--
-- Guarded so a re-run is harmless.

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facility_ratings' AND COLUMN_NAME = 'embassy_synced_at');
SET @sql := IF(@c = 0, CONCAT(
  'ALTER TABLE `facility_ratings` ',
  'ADD COLUMN `embassy_synced_at` DATETIME NULL AFTER `tags`, ',
  'ADD COLUMN `embassy_sync_error` VARCHAR(255) NULL AFTER `embassy_synced_at`, ',
  'ADD COLUMN `embassy_sync_attempts` TINYINT UNSIGNED NOT NULL DEFAULT 0 AFTER `embassy_sync_error`'), 'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @i := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facility_ratings' AND INDEX_NAME = 'idx_fr_embassy_sync');
SET @sql := IF(@i = 0, 'ALTER TABLE `facility_ratings` ADD INDEX `idx_fr_embassy_sync` (`embassy_synced_at`, `updated_at`)', 'DO 0');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
