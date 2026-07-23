/*
================================================================
 BIOGAS MONITOR — Node.js Backend (MQTT + AUTH VERSION)
 File: backend/server.js
 Group 6 | CSN Project
================================================================

 WHAT CHANGED FROM THE PREVIOUS MQTT VERSION:
   - All secrets (DB password, MQTT creds, Gmail app password) moved
     OUT of this file and into a .env file that never gets committed
     to Git. See .env.example for the template.
   - Added login/register via express-session + bcrypt (see auth.js
     and routes/auth.js).
   - Added routes/households.js for the admin household-management
     view and the household's own scoped data view.
   - /data, /history, /billing, /alerts are now admin/research-only
     (they show the WHOLE plant). A logged-in household user instead
     calls /households/me/data, which only returns their own node's
     rows — never anyone else's.
   - MQTT topics changed from 'biogas/node1/...' to a WILDCARD
     'biogas/+/...' so multiple households' ESP32 boards can each
     publish under their own node name and all get picked up by
     this one backend. IMPORTANT: this means every household's
     ESP32 sketch must set its own unique `node` value in the JSON
     it publishes (e.g. "node1", "node2", ...) matching the node_id
     you register for that household in the households table.

 HOW TO RUN THIS:
   1. Copy .env.example to .env and fill in your real values
   2. npm install express cors mysql2 nodemailer mqtt dotenv \
        bcrypt express-session express-mysql-session
   3. Run setup_database.sql, then schema_updates.sql
   4. node server.js
================================================================
*/

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const nodemailer = require('nodemailer');
const mqtt = require('mqtt');
const path = require('path');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);

const cron = require('node-cron');

const { requireAuth, requireRole } = require('./auth');
const buildAuthRoutes = require('./routes/auth');
const buildHouseholdRoutes = require('./routes/households');
const buildReportRoutes = require('./routes/reports');
const { generateReportForMonth, previousYearMonth } = require('./routes/reports');
const buildFaultRoutes = require('./routes/faults');
const buildMaintenanceRoutes = require('./routes/maintenance');
const buildNotificationRoutes = require('./routes/notifications');
const { notifyHousehold, notifyAdmins } = require('./notify');

// ================================================================
//  CONFIG — now pulled from environment variables, see .env.example
// ================================================================

const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'biogas_db',
};

const MQTT_BROKER_URL = process.env.MQTT_BROKER_URL;
const MQTT_USER = process.env.MQTT_USER;
const MQTT_PASS = process.env.MQTT_PASS;
const MQTT_CLIENT_ID = process.env.MQTT_CLIENT_ID || 'backend_subscriber';

// Wildcard '+' matches any single topic level, so 'biogas/node1/data',
// 'biogas/node2/data', etc. all arrive at this one subscription.
const TOPIC_DATA = 'biogas/+/data';
const TOPIC_BILLING = 'biogas/+/billing';
const TOPIC_STATUS = 'biogas/+/status';

const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const ALERT_EMAIL = process.env.ALERT_EMAIL;
const SESSION_SECRET = process.env.SESSION_SECRET;
const PORT = process.env.PORT || 5000;
// Don't re-email for the same ongoing alert on every 5s reading.
// Only email when the alert state changes, or after this cooldown
// if it's still the same alert (so a stuck alert still nags admins
// occasionally, just not 720x/hour).
const ALERT_EMAIL_COOLDOWN_MS = 5* 60 * 1000; // 15 minutes

// Tracks, per node, the last alert type we emailed about and when.
// key: node -> { alertType, lastSentAt }
const lastAlertEmail = new Map();

// ================================================================
//  APP SETUP
// ================================================================

const app = express();
app.use(cors({
  origin: true,        // reflects the request origin — needed so cookies work
  credentials: true,   // required for session cookies to be sent/received
  methods: ['GET', 'POST', 'PATCH'],
  allowedHeaders: ['Content-Type', 'ngrok-skip-browser-warning'],
}));
app.use(express.json());

const pool = mysql.createPool(DB_CONFIG);

// ── Sessions, backed by MySQL so logins survive a server restart ──
const sessionStore = new MySQLStore({}, pool);
app.use(session({
  key: 'connect.sid',
  secret: SESSION_SECRET,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 1000 * 60 * 60 * 8, // 8 hours
    httpOnly: true,
    sameSite: 'lax',
  },
}));

const mailer = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 587,
  secure: false,
  auth: { user: SMTP_USER, pass: SMTP_PASS },
});

async function sendAlertEmail(alertType, temp, pressure, node) {
  const body =
    `BIOGAS PLANT ALERT\n` +
    `===================\n` +
    `Node        : ${node}\n` +
    `Alert Type  : ${alertType}\n` +
    `Temperature : ${temp} C\n` +
    `Pressure    : ${pressure} kPa\n` +
    `Time        : ${new Date().toLocaleString()}\n\n` +
    `Please check the biogas plant immediately.`;

  try {
    await mailer.sendMail({
      from: SMTP_USER,
      to: ALERT_EMAIL,
      subject: `BIOGAS ALERT: ${alertType} (${node})`,
      text: body,
    });
    return true;
  } catch (err) {
    console.error('[EMAIL] Failed to send:', err.message);
    return false;
  }
}

// ================================================================
//  MQTT — connect to HiveMQ Cloud and subscribe (wildcard topics)
// ================================================================

const mqttClient = mqtt.connect(MQTT_BROKER_URL, {
  clientId: MQTT_CLIENT_ID,
  username: MQTT_USER,
  password: MQTT_PASS,
  reconnectPeriod: 5000,
});

mqttClient.on('connect', () => {
  console.log('[MQTT] Connected to HiveMQ Cloud ✓');
  mqttClient.subscribe([TOPIC_DATA, TOPIC_BILLING, TOPIC_STATUS], (err) => {
    if (err) {
      console.error('[MQTT] Subscribe failed:', err.message);
    } else {
      console.log(`[MQTT] Subscribed to: ${TOPIC_DATA}, ${TOPIC_BILLING}, ${TOPIC_STATUS}`);
    }
  });
});

mqttClient.on('reconnect', () => console.log('[MQTT] Reconnecting...'));
mqttClient.on('error', (err) => console.error('[MQTT] Connection error:', err.message));

mqttClient.on('message', async (topic, messageBuffer) => {
  const raw = messageBuffer.toString();
  const topicParts = topic.split('/'); // ['biogas', '<node>', 'data'|'billing'|'status']
  const topicNode = topicParts[1];
  const topicKind = topicParts[2];

  if (topicKind === 'status') {
    console.log(`[MQTT] Node ${topicNode} status: ${raw}`);
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    console.error('[MQTT] Bad JSON on', topic, ':', raw);
    return;
  }

  // Trust the topic's node segment over the payload if the two ever
  // disagree — the topic is harder for a misconfigured sketch to get wrong.
  payload.node = payload.node || topicNode;

  if (topicKind === 'data') {
    await handleSensorReading(payload);
  } else if (topicKind === 'billing') {
    await handleBillingCycle(payload);
  }
});

async function handleSensorReading(payload) {
  const { node, temp = 0, humidity = 0, pressure = 0, alert = 'OK', uptime = 0 } = payload;

  try {
    await pool.query(
      `INSERT INTO sensor_readings (node, temperature, humidity, pressure, alert, uptime_s)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [node, temp, humidity, pressure, alert, uptime]
    );

if (alert !== 'OK') {
  const now = Date.now();
  const prev = lastAlertEmail.get(node);
  const isNewAlert = !prev || prev.alertType !== alert;
  const cooldownElapsed = prev && (now - prev.lastSentAt) > ALERT_EMAIL_COOLDOWN_MS;
  const shouldEmail = isNewAlert || cooldownElapsed;

  let emailOk = false;
  if (shouldEmail) {
    emailOk = await sendAlertEmail(alert, temp, pressure, node);
    lastAlertEmail.set(node, { alertType: alert, lastSentAt: now });
  }

  // Always log the occurrence to the DB, even if we throttled the email,
  // so the alert history/dashboard still shows every reading that tripped.
  await pool.query(
    `INSERT INTO alert_log (node, alert_type, temperature, pressure, email_sent)
     VALUES (?, ?, ?, ?, ?)`,
    [node, alert, temp, pressure, emailOk ? 1 : 0]
  );

  const [[household]] = await pool.query('SELECT id, household_name FROM households WHERE node_id = ?', [node]);
  if (household) {
    // In-app notifications are cheap and useful every time — keep those unthrottled.
    await notifyHousehold(pool, household.id, 'alert', `Alert on your connection: ${alert}`);
    if (shouldEmail) {
      await notifyAdmins(pool, 'alert', `${household.household_name} (${node}) reported: ${alert}`);
    }
  }
} else {
  // Alert cleared — reset so the next alert (even if same type) emails immediately.
  lastAlertEmail.delete(node);
}

    console.log(`[DATA] Saved reading from ${node} (alert: ${alert})`);
  } catch (err) {
    console.error('[DB] Insert failed:', err.message);
  }
}

// ── Billing calculation now lives here, not in the firmware ──
// The ESP32 no longer computes money — it reports a raw measurement:
// `pressure_drop_used`, the accumulated pressure drop that happened
// specifically WHILE the usage switch/button read "ON" during this
// cycle (leak-while-idle pressure drop is excluded by the firmware
// before it ever gets here — that's still its job). This backend
// multiplies that raw number by whatever rate is currently stored
// for that household, so changing a price is an admin.html edit,
// not a re-flash.
async function handleBillingCycle(payload) {
  const { node, cycle_number = 0, avg_pressure = 0, pressure_drop_used = 0 } = payload;

  try {
    const [[household]] = await pool.query(
      'SELECT rate_per_kpa FROM households WHERE node_id = ?',
      [node]
    );
    if (!household) {
      console.warn(`[BILLING] No household registered for node "${node}" — skipping billing cycle.`);
      return;
    }
    const rate = parseFloat(household.rate_per_kpa);
    const periodBill = parseFloat(pressure_drop_used) * rate;

    // Running total = this node's last total_bill + this cycle's charge.
    // Reading it from billing_cycles (not recalculating from scratch)
    // means changing today's rate never rewrites yesterday's bills.
    const [[prevRow]] = await pool.query(
      'SELECT total_bill FROM billing_cycles WHERE node = ? ORDER BY id DESC LIMIT 1',
      [node]
    );
    const prevTotal = prevRow ? parseFloat(prevRow.total_bill) : 0;
    const totalBill = prevTotal + periodBill;

    await pool.query(
      `INSERT INTO billing_cycles (node, cycle_number, avg_pressure, period_bill, total_bill, period_start)
       VALUES (?, ?, ?, ?, ?, NOW())`,
      [node, cycle_number, avg_pressure, periodBill.toFixed(2), totalBill.toFixed(2)]
    );
    console.log(`[BILLING] Cycle #${cycle_number} for ${node}: ${pressure_drop_used} kPa used × ${rate}/kPa = ${periodBill.toFixed(2)} TZS`);
  } catch (err) {
    console.error('[DB] Billing insert failed:', err.message);
  }
}

// ================================================================
//  ROUTES
// ================================================================

// Auth routes: /auth/register, /auth/login, /auth/logout, /auth/me
app.use('/auth', buildAuthRoutes(pool));

// Household routes: /households (admin), /households/me/data (household)
app.use('/households', buildHouseholdRoutes(pool));

// Report routes: /reports (list), /reports/:yearMonth (view), /reports/:yearMonth/export (CSV)
app.use('/reports', buildReportRoutes(pool));

// Faults, maintenance requests, and in-app notifications
app.use('/faults', buildFaultRoutes(pool));
app.use('/maintenance', buildMaintenanceRoutes(pool));
app.use('/notifications', buildNotificationRoutes(pool));

// ── Monthly report snapshot job ──
// Runs at 00:05 on the 1st of every month, generating the snapshot
// for the month that JUST finished. Cron format: minute hour day month weekday.
cron.schedule('5 0 1 * *', async () => {
  const yearMonth = previousYearMonth();
  console.log(`[REPORTS] Monthly cron firing — generating report for ${yearMonth}`);
  try {
    await generateReportForMonth(pool, yearMonth);
    console.log(`[REPORTS] Snapshot for ${yearMonth} generated successfully.`);
  } catch (err) {
    console.error('[REPORTS] Monthly cron failed:', err.message);
  }
});

// Serve the right static page at the root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'login.html'));
});
app.use(express.static(path.join(__dirname, 'frontend')));

// ── Plant-wide data — admin and research roles only ──
// (A household user gets their own data from /households/me/data instead,
// so they can never see another household's numbers through these routes.)
app.get('/data', requireRole('admin', 'research'), async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 1');
    res.json({ status: 'ok', data: rows[0] || null });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/history', requireRole('admin', 'research'), async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 30, 500);
  try {
    const [rows] = await pool.query(
      `SELECT temperature, humidity, pressure, alert, recorded_at
       FROM sensor_readings ORDER BY recorded_at DESC LIMIT ?`,
      [limit]
    );
    res.json({ status: 'ok', data: rows.reverse() });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/billing', requireRole('admin', 'research'), async (req, res) => {
  try {
    const [cycles] = await pool.query('SELECT * FROM billing_cycles ORDER BY id DESC LIMIT 20');
    const [totalRow] = await pool.query('SELECT total_bill FROM billing_cycles ORDER BY id DESC LIMIT 1');
    const total = totalRow[0] ? totalRow[0].total_bill : 0;
    res.json({ status: 'ok', total, cycles: cycles.reverse() });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/alerts', requireRole('admin', 'research'), async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM alert_log ORDER BY triggered_at DESC LIMIT 20');
    res.json({ status: 'ok', data: rows });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Biogas Monitor backend running on http://0.0.0.0:${PORT}`);
});
