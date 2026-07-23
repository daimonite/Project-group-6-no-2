-- ================================================================
--  SCHEMA ADDITIONS — multi-household billing + login/register
--  Run this AFTER your existing setup_database.sql, on the same
--  biogas_db database. Nothing here touches or drops your
--  existing sensor_readings / billing_cycles / alert_log tables.
-- ================================================================

USE biogas_db;

-- One row per physically connected household.
-- node_id is the key that ties a household to its data: it must
-- match the "node" value that household's ESP32 publishes in its
-- MQTT JSON payload (e.g. 'node1', 'node2', 'household_kimara').
-- IMPORTANT: right now your ESP32 sketch hardcodes node = 'node1'
-- for every board. For true multi-household billing, EVERY
-- household's ESP32 firmware needs its own unique node value —
-- that's a firmware change, not just a backend/DB change.
CREATE TABLE IF NOT EXISTS households (
  id INT AUTO_INCREMENT PRIMARY KEY,
  household_name VARCHAR(100) NOT NULL,
  node_id VARCHAR(50) NOT NULL UNIQUE,
  connection_status ENUM('active','suspended','pending') NOT NULL DEFAULT 'pending',
  rate_per_kpa DECIMAL(10,2) NOT NULL DEFAULT 500.00,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Login accounts.
-- role = 'admin'    -> CooperativeOperator (sees everything)
-- role = 'household' -> Household (sees only their own node's data)
-- role = 'research'  -> ResearchPartner / MinistryOfficial (read-only, all data)
-- household_id is required for role='household' and NULL otherwise.
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('admin','household','research') NOT NULL DEFAULT 'household',
  household_id INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE SET NULL
);

-- express-mysql-session uses this exact structure to persist login
-- sessions across server restarts. Predefining it avoids a race
-- condition on first boot (the library can also create it itself,
-- but explicit is safer for a graded submission).
CREATE TABLE IF NOT EXISTS sessions (
  session_id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  expires INT(11) UNSIGNED NOT NULL,
  data MEDIUMTEXT COLLATE utf8mb4_bin,
  KEY expires_idx (expires)
);

-- Seed a household row matching your existing pilot node, so your
-- current sensor_readings/billing_cycles/alert_log rows (all under
-- node = 'node1') resolve to a household immediately instead of
-- becoming orphaned data with no owner.
INSERT INTO households (household_name, node_id, connection_status)
VALUES ('Pilot Household (node1)', 'node1', 'active')
ON DUPLICATE KEY UPDATE household_name = household_name;

-- Note on why sensor_readings/billing_cycles/alert_log are NOT
-- altered: they already have a `node` column. A household's data
-- is found with a JOIN/WHERE on node = households.node_id, e.g.:
--   SELECT * FROM sensor_readings WHERE node = 'node1';
-- This keeps the migration additive only — no risk to your
-- existing pilot data.
