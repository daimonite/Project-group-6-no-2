-- ================================================================
--  SCHEMA ADDITION — faults, maintenance requests, notifications
--  Run this AFTER schema_updates.sql and schema_updates_reports.sql
-- ================================================================

USE biogas_db;

-- Faults reuse your existing alert_log rather than a new table —
-- an "open fault" is simply an alert_log row that hasn't been
-- marked resolved yet. This one ALTER adds that tracking:
ALTER TABLE alert_log
  ADD COLUMN IF NOT EXISTS resolved TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMP NULL DEFAULT NULL;

-- A household's request for a technician visit / repair.
CREATE TABLE IF NOT EXISTS maintenance_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  household_id INT NOT NULL,
  problem_type VARCHAR(50) NOT NULL,       -- e.g. 'Low Pressure', 'Leak', 'No Gas', 'Other'
  description TEXT NOT NULL,
  priority ENUM('low','medium','high') NOT NULL DEFAULT 'medium',
  status ENUM('pending','in_progress','resolved') NOT NULL DEFAULT 'pending',
  photo_path VARCHAR(255) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE
);

-- Notifications shown in-app. household_id NULL = broadcast to every
-- admin (used for new-fault and new-maintenance-request pings);
-- a non-NULL household_id targets just that household's account.
CREATE TABLE IF NOT EXISTS notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  household_id INT NULL,
  audience ENUM('household','admin') NOT NULL DEFAULT 'household',
  type ENUM('alert','billing','maintenance','system') NOT NULL DEFAULT 'system',
  message VARCHAR(255) NOT NULL,
  is_read TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE
);
