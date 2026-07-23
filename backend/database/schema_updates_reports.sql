-- ================================================================
--  SCHEMA ADDITION — monthly report snapshots
--  Run this AFTER schema_updates.sql (needs the households table
--  to already exist for the foreign key).
-- ================================================================

USE biogas_db;

-- One row per household per month, PLUS one plant-wide summary row
-- per month where household_id IS NULL (all households combined).
-- These are snapshots — once generated, they stay even if the raw
-- sensor_readings/billing_cycles/alert_log rows they were built from
-- are later archived or deleted. That's the whole point of a
-- "monthly report": a permanent record research/ministry partners
-- can trust even as live data rolls forward.
CREATE TABLE IF NOT EXISTS monthly_reports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  household_id INT NULL,               -- NULL = plant-wide summary row for that month
  node_id VARCHAR(50) NULL,            -- NULL for the plant-wide row
  year_month CHAR(7) NOT NULL,         -- 'YYYY-MM', e.g. '2026-07'

  -- Equipment / device data
  readings_count INT NOT NULL DEFAULT 0,
  days_with_data INT NOT NULL DEFAULT 0,
  days_in_month INT NOT NULL DEFAULT 0,
  uptime_pct DECIMAL(5,2) NOT NULL DEFAULT 0,   -- % of days in the month with >=1 reading
  alert_count INT NOT NULL DEFAULT 0,

  -- Usage data
  avg_temperature DECIMAL(6,2) NULL,
  avg_pressure DECIMAL(8,4) NULL,
  min_pressure DECIMAL(8,4) NULL,
  max_pressure DECIMAL(8,4) NULL,

  -- Price / billing data
  billing_cycles_count INT NOT NULL DEFAULT 0,
  total_billed DECIMAL(12,2) NOT NULL DEFAULT 0,

  generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE,
  UNIQUE KEY uniq_household_month (household_id, year_month)
);

-- Note on the UNIQUE KEY: MySQL treats multiple NULLs in a unique
-- index as distinct (not duplicates of each other), so it will NOT
-- stop two plant-wide rows for the same month on its own — the
-- report-generation code handles that instead by checking for an
-- existing plant-wide row before inserting one.
