/*
================================================================
 routes/households.js
================================================================
 Two audiences share this file:
   - admin  -> list every household, approve/suspend connections
   - household -> fetch ONLY their own node's readings/billing/alerts

 The key design point: a household user's node is never taken from
 anything the browser sends. It's looked up from req.session.householdId,
 which was set server-side at login. That's what stops Household A
 from ever being able to view Household B's data by guessing an ID.
================================================================
*/

const express = require('express');
const router = express.Router();
const { requireRole } = require('../auth');

module.exports = function (pool) {
  // ── GET /households — admin + research (read-only): every household + latest status ──
  router.get('/', requireRole('admin', 'research'), async (req, res) => {
    try {
      const [rows] = await pool.query(`
        SELECT h.*,
          (SELECT alert FROM sensor_readings sr WHERE sr.node = h.node_id ORDER BY sr.recorded_at DESC LIMIT 1) AS latest_alert,
          (SELECT recorded_at FROM sensor_readings sr WHERE sr.node = h.node_id ORDER BY sr.recorded_at DESC LIMIT 1) AS last_seen,
          (SELECT temperature FROM sensor_readings sr WHERE sr.node = h.node_id ORDER BY sr.recorded_at DESC LIMIT 1) AS latest_temperature,
          (SELECT pressure FROM sensor_readings sr WHERE sr.node = h.node_id ORDER BY sr.recorded_at DESC LIMIT 1) AS latest_pressure,
          (SELECT humidity FROM sensor_readings sr WHERE sr.node = h.node_id ORDER BY sr.recorded_at DESC LIMIT 1) AS latest_humidity,
          (SELECT total_bill FROM billing_cycles bc WHERE bc.node = h.node_id ORDER BY bc.id DESC LIMIT 1) AS total_bill
        FROM households h
        ORDER BY h.household_name
      `);
      res.json({ status: 'ok', data: rows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── POST /households — admin only: register a new household node ──
  router.post('/', requireRole('admin'), async (req, res) => {
    const { household_name, node_id, rate_per_kpa } = req.body;
    if (!household_name || !node_id) {
      return res.status(400).json({ status: 'error', message: 'household_name and node_id are required.' });
    }
    try {
      await pool.query(
        'INSERT INTO households (household_name, node_id, connection_status, rate_per_kpa) VALUES (?, ?, ?, ?)',
        [household_name, node_id, 'pending', rate_per_kpa || 500.0]
      );
      res.json({ status: 'ok' });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ status: 'error', message: 'That node_id is already registered.' });
      }
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── PATCH /households/:id — admin only: approve/suspend a connection, and/or update the rate ──
  router.patch('/:id', requireRole('admin'), async (req, res) => {
    const { connection_status, rate_per_kpa } = req.body;

    if (connection_status !== undefined && !['active', 'suspended', 'pending'].includes(connection_status)) {
      return res.status(400).json({ status: 'error', message: 'connection_status must be active, suspended, or pending.' });
    }
    if (rate_per_kpa !== undefined && (isNaN(rate_per_kpa) || parseFloat(rate_per_kpa) < 0)) {
      return res.status(400).json({ status: 'error', message: 'rate_per_kpa must be a non-negative number.' });
    }
    if (connection_status === undefined && rate_per_kpa === undefined) {
      return res.status(400).json({ status: 'error', message: 'Provide connection_status and/or rate_per_kpa to update.' });
    }

    try {
      // Build the SET clause dynamically so this one endpoint can update
      // either field alone or both together in a single request.
      const fields = [];
      const values = [];
      if (connection_status !== undefined) { fields.push('connection_status = ?'); values.push(connection_status); }
      if (rate_per_kpa !== undefined) { fields.push('rate_per_kpa = ?'); values.push(parseFloat(rate_per_kpa)); }
      values.push(req.params.id);

      await pool.query(`UPDATE households SET ${fields.join(', ')} WHERE id = ?`, values);
      res.json({ status: 'ok' });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── GET /households/me/data — household only: own data, scoped server-side ──
  router.get('/me/data', requireRole('household'), async (req, res) => {
    try {
      const [householdRows] = await pool.query('SELECT * FROM households WHERE id = ?', [req.session.householdId]);
      const household = householdRows[0];
      if (!household) {
        return res.status(404).json({ status: 'error', message: 'No household is linked to this account yet.' });
      }
      const node = household.node_id;

      const [latestRows] = await pool.query(
        'SELECT * FROM sensor_readings WHERE node = ? ORDER BY recorded_at DESC LIMIT 1',
        [node]
      );
      const [historyRows] = await pool.query(
        'SELECT temperature, humidity, pressure, alert, recorded_at FROM sensor_readings WHERE node = ? ORDER BY recorded_at DESC LIMIT 30',
        [node]
      );
      const [billingRows] = await pool.query(
        'SELECT * FROM billing_cycles WHERE node = ? ORDER BY id DESC LIMIT 20',
        [node]
      );
      const [alertRows] = await pool.query(
        'SELECT * FROM alert_log WHERE node = ? ORDER BY triggered_at DESC LIMIT 20',
        [node]
      );

      res.json({
        status: 'ok',
        household,
        latest: latestRows[0] || null,
        history: historyRows.reverse(),
        billing: billingRows.reverse(),
        alerts: alertRows,
      });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  return router;
};
