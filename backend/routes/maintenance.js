/*
================================================================
 routes/maintenance.js
================================================================
 Household  -> submit a request, view their own request history
 Admin      -> view every request, update its status
================================================================
*/

const express = require('express');
const router = express.Router();
const { requireRole } = require('../auth');
const { notifyHousehold, notifyAdmins } = require('../notify');

module.exports = function (pool) {
  // ── POST /maintenance — household only: submit a new request ──
  router.post('/', requireRole('household'), async (req, res) => {
    const { problem_type, description, priority } = req.body;
    if (!problem_type || !description) {
      return res.status(400).json({ status: 'error', message: 'problem_type and description are required.' });
    }
    try {
      const [result] = await pool.query(
        'INSERT INTO maintenance_requests (household_id, problem_type, description, priority) VALUES (?, ?, ?, ?)',
        [req.session.householdId, problem_type, description, priority || 'medium']
      );

      const [[household]] = await pool.query('SELECT household_name FROM households WHERE id = ?', [req.session.householdId]);
      await notifyAdmins(pool, 'maintenance', `New maintenance request from ${household.household_name}: ${problem_type}`);

      res.json({ status: 'ok', id: result.insertId });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── GET /maintenance/mine — household only: their own requests ──
  router.get('/mine', requireRole('household'), async (req, res) => {
    try {
      const [rows] = await pool.query(
        'SELECT * FROM maintenance_requests WHERE household_id = ? ORDER BY created_at DESC',
        [req.session.householdId]
      );
      res.json({ status: 'ok', data: rows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── GET /maintenance — admin only: every request, newest first ──
  router.get('/', requireRole('admin'), async (req, res) => {
    try {
      const [rows] = await pool.query(`
        SELECT m.*, h.household_name, h.node_id
        FROM maintenance_requests m JOIN households h ON m.household_id = h.id
        ORDER BY FIELD(m.status, 'pending', 'in_progress', 'resolved'), m.created_at DESC
      `);
      res.json({ status: 'ok', data: rows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── PATCH /maintenance/:id — admin only: update status ──
  router.patch('/:id', requireRole('admin'), async (req, res) => {
    const { status } = req.body;
    if (!['pending', 'in_progress', 'resolved'].includes(status)) {
      return res.status(400).json({ status: 'error', message: 'status must be pending, in_progress, or resolved.' });
    }
    try {
      const [[reqRow]] = await pool.query('SELECT household_id, problem_type FROM maintenance_requests WHERE id = ?', [req.params.id]);
      if (!reqRow) return res.status(404).json({ status: 'error', message: 'Request not found.' });

      await pool.query('UPDATE maintenance_requests SET status = ? WHERE id = ?', [status, req.params.id]);

      const statusText = { pending: 'received', in_progress: 'is being worked on', resolved: 'has been resolved' };
      await notifyHousehold(pool, reqRow.household_id, 'maintenance', `Your ${reqRow.problem_type} request ${statusText[status]}.`);

      res.json({ status: 'ok' });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  return router;
};
