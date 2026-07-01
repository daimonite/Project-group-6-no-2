-- ================================================================
--  BIOGAS MONITOR — MySQL Database Setup
--  Group 6 | CSN Project
--  Run this in MySQL Workbench
-- ================================================================
--
--  HOW TO RUN THIS IN WORKBENCH:
--  1. Open MySQL Workbench
--  2. Connect to your local instance (the one you created when
--     you installed MySQL Server — usually "Local instance 3306")
--  3. File → Open SQL Script → select this file
--     (or just paste everything below into a new query tab)
--  4. Click the lightning bolt icon (Execute) — or press Ctrl+Shift+Enter
--     to run the WHOLE script, not just one statement
--  5. In the left sidebar under "Schemas", right-click → Refresh
--     You should now see "biogas_db" with 3 tables inside
-- ================================================================

CREATE DATABASE IF NOT EXISTS biogas_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE biogas_db;

-- ================================================================
--  TABLE: sensor_readings
--  One row inserted every 5 seconds by the PHP backend
--  whenever it receives data from the ESP32.
-- ================================================================
CREATE TABLE IF NOT EXISTS sensor_readings (
  id           INT UNSIGNED     AUTO_INCREMENT PRIMARY KEY,
  node         VARCHAR(30)      NOT NULL DEFAULT 'node1',
  temperature  DECIMAL(6,2)     NULL     COMMENT 'Degrees Celsius',
  humidity     DECIMAL(5,1)     NULL     COMMENT 'Relative humidity %',
  pressure     DECIMAL(7,3)     NULL     COMMENT 'Pressure in kPa',
  alert        VARCHAR(30)      NOT NULL DEFAULT 'OK',
  uptime_s     INT UNSIGNED     NULL     COMMENT 'ESP32 uptime in seconds',
  recorded_at  TIMESTAMP        DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_node        (node),
  INDEX idx_alert       (alert),
  INDEX idx_recorded_at (recorded_at)
) ENGINE=InnoDB;

-- ================================================================
--  TABLE: billing_cycles
--  One row inserted every time a billing period ends
--  (default: every hour). Stores avg pressure and amount charged.
-- ================================================================
CREATE TABLE IF NOT EXISTS billing_cycles (
  id           INT UNSIGNED     AUTO_INCREMENT PRIMARY KEY,
  node         VARCHAR(30)      NOT NULL DEFAULT 'node1',
  cycle_number INT UNSIGNED     NOT NULL DEFAULT 1,
  avg_pressure DECIMAL(7,3)     NOT NULL COMMENT 'Average kPa for this period',
  period_bill  DECIMAL(12,2)    NOT NULL COMMENT 'TZS charged this period',
  total_bill   DECIMAL(12,2)    NOT NULL COMMENT 'Running total TZS',
  period_start TIMESTAMP        NOT NULL,
  period_end   TIMESTAMP        DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_node  (node),
  INDEX idx_cycle (cycle_number)
) ENGINE=InnoDB;

-- ================================================================
--  TABLE: alert_log
--  One row every time an alert fires (HIGH_TEMP, LOW_PRESSURE etc.)
-- ================================================================
CREATE TABLE IF NOT EXISTS alert_log (
  id           INT UNSIGNED     AUTO_INCREMENT PRIMARY KEY,
  node         VARCHAR(30)      NOT NULL,
  alert_type   VARCHAR(30)      NOT NULL,
  temperature  DECIMAL(6,2)     NULL,
  pressure     DECIMAL(7,3)     NULL,
  email_sent   TINYINT(1)       DEFAULT 0,
  triggered_at TIMESTAMP        DEFAULT CURRENT_TIMESTAMP,

  INDEX idx_node       (node),
  INDEX idx_alert_type (alert_type)
) ENGINE=InnoDB;

-- ================================================================
--  USEFUL VIEWS
-- ================================================================

-- Latest reading per node
CREATE OR REPLACE VIEW v_latest AS
  SELECT s.* FROM sensor_readings s
  INNER JOIN (
    SELECT node, MAX(recorded_at) AS t FROM sensor_readings GROUP BY node
  ) latest ON s.node = latest.node AND s.recorded_at = latest.t;

-- Hourly averages (good for long-term charts)
CREATE OR REPLACE VIEW v_hourly AS
  SELECT
    node,
    DATE_FORMAT(recorded_at, '%Y-%m-%d %H:00') AS hour,
    ROUND(AVG(temperature), 2)  AS avg_temp,
    ROUND(AVG(humidity),    1)  AS avg_hum,
    ROUND(AVG(pressure),    3)  AS avg_pres,
    COUNT(*)                    AS reading_count
  FROM sensor_readings
  GROUP BY node, DATE_FORMAT(recorded_at, '%Y-%m-%d %H:00')
  ORDER BY hour DESC;

-- ================================================================
--  IMPORTANT: Create a dedicated MySQL user for the PHP backend
--  ────────────────────────────────────────────────────────────
--  Using "root" with no password from PHP works but is bad
--  practice. This creates a limited user just for this app.
--  Change 'ChangeThisPassword123!' to your own password below
--  AND in backend/db_config.php to match.
-- ================================================================

CREATE USER IF NOT EXISTS 'root'@'localhost' IDENTIFIED BY 'Kelvin2908';
GRANT SELECT, INSERT, UPDATE, DELETE ON biogas_db.* TO 'root'@'localhost';
FLUSH PRIVILEGES;

-- ================================================================
--  SAMPLE DATA (optional — for testing dashboard without ESP32)
--  Select these lines and run them separately if you want test rows.
-- ================================================================
/*
INSERT INTO sensor_readings (node, temperature, humidity, pressure, alert, uptime_s)
VALUES
  ('node1', 31.5, 65.0, 1.20, 'OK',           30),
  ('node1', 32.1, 63.5, 1.35, 'OK',           35),
  ('node1', 33.8, 61.0, 1.42, 'OK',           40),
  ('node1', 46.2, 60.0, 1.38, 'HIGH_TEMP',    45),
  ('node1', 34.0, 62.0, 2.15, 'HIGH_PRESSURE',50),
  ('node1', 32.5, 64.0, 1.18, 'OK',           55);
*/
