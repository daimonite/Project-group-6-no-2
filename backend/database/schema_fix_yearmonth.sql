-- ================================================================
--  FIX — column name mismatch
--  The monthly_reports table was created with a column named
--  `yearmonth` (no underscore), but every query in routes/reports.js
--  and reports.html expects `year_month` (with underscore). This
--  renames the column to match the code, rather than editing every
--  file that references it.
-- ================================================================

USE biogas_db;

ALTER TABLE `monthly_reports`
  CHANGE COLUMN `yearmonth` `year_month` CHAR(7) NOT NULL;

-- Sanity check after running this — should show `year_month`, not `yearmonth`:
-- DESCRIBE monthly_reports;
