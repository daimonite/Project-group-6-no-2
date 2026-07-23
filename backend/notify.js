/*
================================================================
 notify.js — shared helper for creating in-app notifications
================================================================
 Called from server_mqtt.js (new alert), routes/maintenance.js
 (request submitted / status changed). Keeping this in one small
 file means every part of the backend creates notifications the
 same way instead of each route writing its own INSERT.
================================================================
*/

async function notifyHousehold(pool, householdId, type, message) {
  await pool.query(
    'INSERT INTO notifications (household_id, audience, type, message) VALUES (?, ?, ?, ?)',
    [householdId, 'household', type, message]
  );
}

async function notifyAdmins(pool, type, message) {
  // household_id is NULL here — audience='admin' rows are shared by
  // every admin account, they aren't tied to one household.
  await pool.query(
    'INSERT INTO notifications (household_id, audience, type, message) VALUES (NULL, ?, ?, ?)',
    ['admin', type, message]
  );
}

module.exports = { notifyHousehold, notifyAdmins };
