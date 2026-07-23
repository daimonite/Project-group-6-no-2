/*
================================================================
 routes/reports.js
================================================================
 Two things live here:

 1. generateReportForMonth(pool, yearMonth) — the actual snapshot
    logic. Called two ways:
      - automatically by a node-cron job in server_mqtt.js, once a
        month, for the month that just finished
      - on demand by an admin hitting POST /reports/generate — this
        exists mainly so you don't have to wait for a real month to
        pass to test/demo this feature.

 2. The Express routes themselves:
      GET  /reports                  -> list which months have a report
      GET  /reports/:yearMonth       -> full household-by-household breakdown
      GET  /reports/:yearMonth/export -> same data as a downloadable CSV
      POST /reports/generate         -> admin-only manual trigger

 KNOWN LIMITATION (worth stating explicitly in your report, same
 spirit as the billing-logic limitations already documented):
 "avg_pressure" here is a proxy for usage intensity, not a true
 gas-volume figure — your hardware never measured a separate,
 calibrated flow/volume reading, so a report field like
 "cubic meters consumed" is not something this system can honestly
 produce. total_billed is the only true consumption-derived figure,
 since it's what your existing billing logic already calculated.
================================================================
*/

const express = require('express');
const router = express.Router();
const { requireRole } = require('../auth');

function daysInMonth(yearMonth) {
  const [y, m] = yearMonth.split('-').map(Number);
  return new Date(y, m, 0).getDate(); // day 0 of next month = last day of this month
}

function currentYearMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function previousYearMonth() {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function generateReportForMonth(pool, yearMonth) {
  const totalDays = daysInMonth(yearMonth);

  const [households] = await pool.query('SELECT * FROM households');

  // Running totals for the plant-wide row
  let plantTotals = {
    readings_count: 0, days_with_data_union: new Set(), alert_count: 0,
    billing_cycles_count: 0, total_billed: 0,
    tempSum: 0, tempCount: 0, presSum: 0, presCount: 0, presMin: null, presMax: null,
  };

  for (const h of households) {
    const [[usage]] = await pool.query(
      `SELECT COUNT(*) AS readings_count,
              COUNT(DISTINCT DATE(recorded_at)) AS days_with_data,
              AVG(temperature) AS avg_temperature,
              AVG(pressure) AS avg_pressure,
              MIN(pressure) AS min_pressure,
              MAX(pressure) AS max_pressure
       FROM sensor_readings
       WHERE node = ? AND DATE_FORMAT(recorded_at, '%Y-%m') = ?`,
      [h.node_id, yearMonth]
    );
    const [[alerts]] = await pool.query(
      `SELECT COUNT(*) AS alert_count FROM alert_log
       WHERE node = ? AND DATE_FORMAT(triggered_at, '%Y-%m') = ?`,
      [h.node_id, yearMonth]
    );
    const [[billing]] = await pool.query(
      `SELECT COUNT(*) AS billing_cycles_count, COALESCE(SUM(period_bill), 0) AS total_billed
       FROM billing_cycles
       WHERE node = ? AND DATE_FORMAT(period_start, '%Y-%m') = ?`,
      [h.node_id, yearMonth]
    );

    const daysWithData = usage.days_with_data || 0;
    const uptimePct = Math.min(100, (daysWithData / totalDays) * 100);

    await pool.query(
      `INSERT INTO monthly_reports
         (household_id, node_id, \`year_month\`, readings_count, days_with_data, days_in_month,
          uptime_pct, alert_count, avg_temperature, avg_pressure, min_pressure, max_pressure,
          billing_cycles_count, total_billed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         readings_count = VALUES(readings_count), days_with_data = VALUES(days_with_data),
         days_in_month = VALUES(days_in_month), uptime_pct = VALUES(uptime_pct),
         alert_count = VALUES(alert_count), avg_temperature = VALUES(avg_temperature),
         avg_pressure = VALUES(avg_pressure), min_pressure = VALUES(min_pressure),
         max_pressure = VALUES(max_pressure), billing_cycles_count = VALUES(billing_cycles_count),
         total_billed = VALUES(total_billed), generated_at = CURRENT_TIMESTAMP`,
      [
        h.id, h.node_id, yearMonth, usage.readings_count, daysWithData, totalDays,
        uptimePct.toFixed(2), alerts.alert_count, usage.avg_temperature, usage.avg_pressure,
        usage.min_pressure, usage.max_pressure, billing.billing_cycles_count, billing.total_billed,
      ]
    );

    // Fold into plant-wide totals
    plantTotals.readings_count += usage.readings_count;
    plantTotals.alert_count += alerts.alert_count;
    plantTotals.billing_cycles_count += billing.billing_cycles_count;
    plantTotals.total_billed += parseFloat(billing.total_billed);
    if (usage.avg_temperature != null) { plantTotals.tempSum += parseFloat(usage.avg_temperature); plantTotals.tempCount++; }
    if (usage.avg_pressure != null) { plantTotals.presSum += parseFloat(usage.avg_pressure); plantTotals.presCount++; }
    if (usage.min_pressure != null) plantTotals.presMin = plantTotals.presMin === null ? parseFloat(usage.min_pressure) : Math.min(plantTotals.presMin, parseFloat(usage.min_pressure));
    if (usage.max_pressure != null) plantTotals.presMax = plantTotals.presMax === null ? parseFloat(usage.max_pressure) : Math.max(plantTotals.presMax, parseFloat(usage.max_pressure));
  }

  // Plant-wide "days with data" = union across all households, computed
  // directly rather than summed (summing would double-count shared days).
  const [[plantDays]] = await pool.query(
    `SELECT COUNT(DISTINCT DATE(recorded_at)) AS days_with_data
     FROM sensor_readings WHERE DATE_FORMAT(recorded_at, '%Y-%m') = ?`,
    [yearMonth]
  );
  const plantUptimePct = Math.min(100, ((plantDays.days_with_data || 0) / totalDays) * 100);

  const [existingPlantRow] = await pool.query(
    'SELECT id FROM monthly_reports WHERE household_id IS NULL AND `year_month` = ?',
    [yearMonth]
  );

  const plantValues = [
    yearMonth, plantTotals.readings_count, plantDays.days_with_data || 0, totalDays,
    plantUptimePct.toFixed(2), plantTotals.alert_count,
    plantTotals.tempCount ? (plantTotals.tempSum / plantTotals.tempCount).toFixed(2) : null,
    plantTotals.presCount ? (plantTotals.presSum / plantTotals.presCount).toFixed(4) : null,
    plantTotals.presMin, plantTotals.presMax,
    plantTotals.billing_cycles_count, plantTotals.total_billed.toFixed(2),
  ];

  if (existingPlantRow.length) {
    await pool.query(
      `UPDATE monthly_reports SET
         readings_count=?, days_with_data=?, days_in_month=?, uptime_pct=?, alert_count=?,
         avg_temperature=?, avg_pressure=?, min_pressure=?, max_pressure=?,
         billing_cycles_count=?, total_billed=?, generated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [...plantValues.slice(1), existingPlantRow[0].id]
    );
  } else {
    await pool.query(
      `INSERT INTO monthly_reports
         (household_id, node_id, \`year_month\`, readings_count, days_with_data, days_in_month,
          uptime_pct, alert_count, avg_temperature, avg_pressure, min_pressure, max_pressure,
          billing_cycles_count, total_billed)
       VALUES (NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      plantValues
    );
  }

  return { yearMonth, householdsProcessed: households.length };
}

module.exports = function (pool) {
  // ── GET /reports — which months have a generated report ──
  router.get('/', requireRole('admin', 'research'), async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT \`year_month\`, generated_at, total_billed, alert_count, uptime_pct
         FROM monthly_reports WHERE household_id IS NULL ORDER BY \`year_month\` DESC`
      );
      res.json({ status: 'ok', data: rows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── GET /reports/:yearMonth — full household-by-household breakdown ──
  router.get('/:yearMonth', requireRole('admin', 'research'), async (req, res) => {
    try {
      const [plant] = await pool.query(
        'SELECT * FROM monthly_reports WHERE household_id IS NULL AND `year_month` = ?',
        [req.params.yearMonth]
      );
      const [households] = await pool.query(
        `SELECT mr.*, h.household_name
         FROM monthly_reports mr JOIN households h ON mr.household_id = h.id
         WHERE mr.\`year_month\` = ? ORDER BY h.household_name`,
        [req.params.yearMonth]
      );
      if (!plant.length && !households.length) {
        return res.status(404).json({ status: 'error', message: 'No report exists for that month yet.' });
      }
      res.json({ status: 'ok', plant: plant[0] || null, households });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── GET /reports/:yearMonth/export — same data as CSV ──
  router.get('/:yearMonth/export', requireRole('admin', 'research'), async (req, res) => {
    try {
      const [households] = await pool.query(
        `SELECT mr.*, h.household_name
         FROM monthly_reports mr JOIN households h ON mr.household_id = h.id
         WHERE mr.\`year_month\` = ? ORDER BY h.household_name`,
        [req.params.yearMonth]
      );
      const [plant] = await pool.query(
        'SELECT * FROM monthly_reports WHERE household_id IS NULL AND `year_month` = ?',
        [req.params.yearMonth]
      );
      if (!households.length && !plant.length) {
        return res.status(404).json({ status: 'error', message: 'No report exists for that month yet.' });
      }

      const headers = ['household_name','node_id','readings_count','days_with_data','days_in_month','uptime_pct','alert_count','avg_temperature','avg_pressure','min_pressure','max_pressure','billing_cycles_count','total_billed'];
      const csvEscape = (v) => (v === null || v === undefined) ? '' : String(v).includes(',') ? `"${v}"` : String(v);
      const lines = [headers.join(',')];

      for (const h of households) {
        lines.push(headers.map(key => csvEscape(h[key])).join(','));
      }
      if (plant.length) {
        const row = { ...plant[0], household_name: 'ALL HOUSEHOLDS (plant-wide)', node_id: '—' };
        lines.push(headers.map(key => csvEscape(row[key])).join(','));
      }

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="biogas_report_${req.params.yearMonth}.csv"`);
      res.send(lines.join('\n'));
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── POST /reports/generate — admin-only manual trigger ──
  // Body: { year_month: "2026-07" } — defaults to the current month if omitted.
  router.post('/generate', requireRole('admin'), async (req, res) => {
    const yearMonth = req.body.year_month || currentYearMonth();
    if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
      return res.status(400).json({ status: 'error', message: 'year_month must be in YYYY-MM format.' });
    }
    try {
      const result = await generateReportForMonth(pool, yearMonth);
      res.json({ status: 'ok', ...result });
    } catch (err) {
      console.error('[REPORTS] Manual generation failed:', err.message);
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  return router;
};

module.exports.generateReportForMonth = generateReportForMonth;
module.exports.previousYearMonth = previousYearMonth;
