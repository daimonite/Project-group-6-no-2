/*
================================================================
 routes/notifications.js
================================================================
*/

const express = require('express');
const router = express.Router();
const { requireRole } = require('../auth');

module.exports = function (pool) {
  // ── GET /notifications — returns the right feed based on the caller's role ──
  router.get('/', requireRole('admin', 'household'), async (req, res) => {
    try {
      let rows;
      if (req.session.role === 'admin') {
        [rows] = await pool.query(
          "SELECT * FROM notifications WHERE audience = 'admin' ORDER BY created_at DESC LIMIT 50"
        );
      } else {
        [rows] = await pool.query(
          "SELECT * FROM notifications WHERE household_id = ? AND audience = 'household' ORDER BY created_at DESC LIMIT 50",
          [req.session.householdId]
        );
      }
      res.json({ status: 'ok', data: rows });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── PATCH /notifications/:id/read — mark one notification as read ──
  router.patch('/:id/read', requireRole('admin', 'household'), async (req, res) => {
    try {
      await pool.query('UPDATE notifications SET is_read = 1 WHERE id = ?', [req.params.id]);
      res.json({ status: 'ok' });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── POST /notifications/read-all ──
  router.post('/read-all', requireRole('admin', 'household'), async (req, res) => {
    try {
      if (req.session.role === 'admin') {
        await pool.query("UPDATE notifications SET is_read = 1 WHERE audience = 'admin'");
      } else {
        await pool.query('UPDATE notifications SET is_read = 1 WHERE household_id = ?', [req.session.householdId]);
      }
      res.json({ status: 'ok' });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  // ── DELETE /notifications/clear — delete every notification for the caller's audience ──
  router.delete('/clear', requireRole('admin', 'household'), async (req, res) => {
    try {
      if (req.session.role === 'admin') {
        await pool.query("DELETE FROM notifications WHERE audience = 'admin'");
      } else {
        await pool.query('DELETE FROM notifications WHERE household_id = ?', [req.session.householdId]);
      }
      res.json({ status: 'ok' });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  return router;
};
