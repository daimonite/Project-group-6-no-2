/*
================================================================
 routes/auth.js — /auth/register, /auth/login, /auth/logout, /auth/me
================================================================
 This file exports a FUNCTION that takes the MySQL pool, not the
 router directly — that's so it can run queries without needing
 its own separate database connection. server_mqtt.js calls this
 function once and mounts the router it returns.
================================================================
*/

const express = require('express');
const router = express.Router();
const { hashPassword, verifyPassword } = require('../auth');

module.exports = function (pool) {
  // ── POST /auth/register ──
  router.post('/register', async (req, res) => {
    const { full_name, email, password, role, household_name, node_id } = req.body;

    if (!full_name || !email || !password || !role) {
      return res.status(400).json({ status: 'error', message: 'full_name, email, password, and role are all required.' });
    }
    if (!['admin', 'household', 'research'].includes(role)) {
      return res.status(400).json({ status: 'error', message: 'role must be admin, household, or research.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ status: 'error', message: 'Password must be at least 8 characters.' });
    }

    try {
      const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
      if (existing.length) {
        return res.status(409).json({ status: 'error', message: 'An account with that email already exists.' });
      }

      let householdId = null;

      if (role === 'household') {
        if (!household_name || !node_id) {
          return res.status(400).json({
            status: 'error',
            message: 'household_name and node_id are required for a household account.',
          });
        }
        // Reuse the household row if this node_id was already registered
        // by the admin, otherwise create it as "pending" until an admin
        // approves the connection.
        const [existingHousehold] = await pool.query('SELECT id FROM households WHERE node_id = ?', [node_id]);
        if (existingHousehold.length) {
          householdId = existingHousehold[0].id;
        } else {
          const [result] = await pool.query(
            'INSERT INTO households (household_name, node_id, connection_status) VALUES (?, ?, ?)',
            [household_name, node_id, 'pending']
          );
          householdId = result.insertId;
        }
      }

      const passwordHash = await hashPassword(password);
      await pool.query(
        'INSERT INTO users (full_name, email, password_hash, role, household_id) VALUES (?, ?, ?, ?, ?)',
        [full_name, email, passwordHash, role, householdId]
      );

      res.json({ status: 'ok', message: 'Account created. You can now log in.' });
    } catch (err) {
      console.error('[AUTH] Register failed:', err.message);
      res.status(500).json({ status: 'error', message: 'Registration failed.' });
    }
  });

  // ── POST /auth/login ──
  router.post('/login', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ status: 'error', message: 'Email and password are required.' });
    }

    try {
      const [rows] = await pool.query(
        `SELECT u.*, h.household_name, h.node_id, h.connection_status
         FROM users u
         LEFT JOIN households h ON u.household_id = h.id
         WHERE u.email = ?`,
        [email]
      );
      const user = rows[0];
      // Same error message for "no such user" and "wrong password" —
      // this stops anyone probing your login form to find out which
      // emails are registered.
      if (!user || !(await verifyPassword(password, user.password_hash))) {
        return res.status(401).json({ status: 'error', message: 'Invalid email or password.' });
      }

      req.session.userId = user.id;
      req.session.role = user.role;
      req.session.householdId = user.household_id;

      res.json({
        status: 'ok',
        user: {
          id: user.id,
          full_name: user.full_name,
          email: user.email,
          role: user.role,
          household_name: user.household_name || null,
          node_id: user.node_id || null,
          connection_status: user.connection_status || null,
        },
      });
    } catch (err) {
      console.error('[AUTH] Login failed:', err.message);
      res.status(500).json({ status: 'error', message: 'Login failed.' });
    }
  });

  // ── POST /auth/logout ──
  router.post('/logout', (req, res) => {
    req.session.destroy(() => {
      res.clearCookie('connect.sid');
      res.json({ status: 'ok', message: 'Logged out.' });
    });
  });

  // ── GET /auth/me — used by every page on load to check "who am I?" ──
  router.get('/me', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ status: 'error', message: 'Not logged in.' });
    }
    try {
      const [rows] = await pool.query(
        `SELECT u.id, u.full_name, u.email, u.role, h.household_name, h.node_id
         FROM users u
         LEFT JOIN households h ON u.household_id = h.id
         WHERE u.id = ?`,
        [req.session.userId]
      );
      res.json({ status: 'ok', user: rows[0] || null });
    } catch (err) {
      res.status(500).json({ status: 'error', message: err.message });
    }
  });

  return router;
};
