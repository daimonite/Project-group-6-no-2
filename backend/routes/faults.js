/*
================================================================
 routes/faults.js
================================================================
 A "fault" is not a separate thing you enter — it's just an
 alert_log row (alert_type != 'OK') that hasn't been marked
 resolved yet. This avoids keeping two copies of the same event
 in two tables that could drift out of sync.
================================================================
*/

const express = require('express');
const router = express.Router();
const { requireRole } = require('../auth');

module.exports = function (pool) {
  // ── GET /faults — admin + research (read-only): every unresolved alert, newest first ──
  router.get('/', requireRole('admin', 'research'), async (req, res) => {
    try {
      const [rows] = await pool.query(`
        SELECT a.*, h.household_name
        FROM alert_log a
        LEFT JOIN households h ON h.node_id = a.node
        WHERE a.resolved = 0
        ORDER BY a.triggered_at DESC
      `);
      res.json({ status: 'ok', data: rows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── PATCH /faults/resolve-all — admin only: clear the entire open-fault backlog ──
  // Registered BEFORE /:id — otherwise Express would match "resolve-all" as
  // if it were an :id value on the route below, since both are PATCH requests.
  router.patch('/resolve-all', requireRole('admin'), async (req, res) => {
    try {
      const [result] = await pool.query(
        'UPDATE alert_log SET resolved = 1, resolved_at = NOW() WHERE resolved = 0'
      );
      res.json({ status: 'ok', cleared: result.affectedRows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── PATCH /faults/:id — admin only: mark a single fault resolved ──
  router.patch('/:id', requireRole('admin'), async (req, res) => {
    try {
      await pool.query(
        'UPDATE alert_log SET resolved = 1, resolved_at = NOW() WHERE id = ?',
        [req.params.id]
      );
      res.json({ status: 'ok' });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  return router;
};
