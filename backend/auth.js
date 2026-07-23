/*
================================================================
 auth.js — password hashing + session-based access control
================================================================
 Two jobs live here:
   1. hashPassword / verifyPassword — wraps bcrypt so nobody's
      real password ever touches the database, only a one-way hash.
   2. requireAuth / requireRole — middleware that protects routes.
      A "middleware" just means: a function that runs BEFORE your
      route handler, and either calls next() to let the request
      continue, or stops it with an error response.
================================================================
*/

const bcrypt = require('bcrypt');

const SALT_ROUNDS = 10; // higher = slower/more secure; 10 is a solid default

async function hashPassword(plainTextPassword) {
  return bcrypt.hash(plainTextPassword, SALT_ROUNDS);
}

async function verifyPassword(plainTextPassword, storedHash) {
  return bcrypt.compare(plainTextPassword, storedHash);
}

// Blocks the request unless SOMEONE is logged in (any role).
function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ status: 'error', message: 'You must be logged in.' });
  }
  next();
}

// Blocks the request unless the logged-in user has one of the
// allowed roles. Usage: requireRole('admin') or requireRole('admin','research')
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ status: 'error', message: 'You must be logged in.' });
    }
    if (!allowedRoles.includes(req.session.role)) {
      return res.status(403).json({ status: 'error', message: 'Your account role cannot access this.' });
    }
    next();
  };
}

module.exports = { hashPassword, verifyPassword, requireAuth, requireRole };
