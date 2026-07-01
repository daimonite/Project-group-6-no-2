/*
================================================================
 BIOGAS MONITOR — Node.js Backend (MQTT VERSION)
 File: backend/server.js
 Group 6 | CSN Project
================================================================

 WHAT CHANGED FROM THE HTTP/ngrok VERSION:
   - POST /data and POST /billing are GONE. The ESP32 no longer
     calls this server directly — it publishes to HiveMQ Cloud,
     and this server SUBSCRIBES to those same topics.
   - No more ngrok needed for the ESP32 -> backend leg at all.
   - GET /data, GET /history, GET /billing, GET /alerts are
     UNCHANGED — your dashboard.html keeps working exactly as
     before, polling these same endpoints every 5 seconds.
   - Email alert logic (Gmail SMTP) is UNCHANGED.

 IMPORTANT: your dashboard still needs to reach this server's
 GET routes from outside your laptop, so you still need ngrok
 (or a real deploy) for THAT leg — just not for the ESP32 leg
 anymore. Free ngrok's random URL is fine here since the
 dashboard only needs you to paste the URL once per session.

 HOW TO RUN THIS:
   1. Open a terminal in this backend/ folder
   2. Install packages (only needs doing once):
        npm install
      (this version also needs: npm install mqtt)
   3. Fill in your HiveMQ + Gmail credentials below
   4. Run the server:
        node server.js
   5. You should see:
        [MQTT] Connected to HiveMQ Cloud ✓
        Biogas Monitor backend running on http://0.0.0.0:5000
================================================================
*/

const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const nodemailer = require('nodemailer');
const mqtt = require('mqtt');
const path = require('path');

// ================================================================
//  CONFIG — fill these in
// ================================================================

const DB_CONFIG = {
  host: 'localhost',
  port: 3306,
  user: 'root',                    // created by setup_database.sql
  password: 'Kelvin2908', // must match setup_database.sql
  database: 'biogas_db',
};

// ── HiveMQ Cloud connection ──
// From console.hivemq.cloud -> your cluster -> Overview (URL)
// and Access Management (username/password you created)
const MQTT_BROKER_URL = 'mqtts://79fa138d456b4b33a603bdfe099727e4.s1.eu.hivemq.cloud:8883';
const MQTT_USER        = 'biogas_monitor';
const MQTT_PASS        = 'biogasESP32';
const MQTT_CLIENT_ID   = 'backend_subscriber';

// Must match the topics published by the ESP32 sketch
const TOPIC_DATA    = 'biogas/node1/data';
const TOPIC_BILLING = 'biogas/node1/billing';
const TOPIC_STATUS  = 'biogas/node1/status';

// ── Gmail SMTP settings for email alerts ──
// You need a Gmail "App Password" — NOT your real Gmail password.
// Google Account -> Security -> App Passwords -> Mail
// IMPORTANT: rotate/regenerate this if it was ever committed to
// Git or shared anywhere in plaintext before.
const SMTP_USER = 'kelvindaimon0829@gmail.com';
const SMTP_PASS = 'kelvindaimon2908';
const ALERT_EMAIL = 'YOUR_ALERT_RECIPIENT@gmail.com';
const PORT = 5000;

// ================================================================
//  APP SETUP
// ================================================================

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'ngrok-skip-browser-warning']
}));
app.use(express.json());

const pool = mysql.createPool(DB_CONFIG);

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
      subject: `BIOGAS ALERT: ${alertType}`,
      text: body,
    });
    return true;
  } catch (err) {
    console.error('[EMAIL] Failed to send:', err.message);
    return false;
  }
}

// ================================================================
//  MQTT — connect to HiveMQ Cloud and subscribe
// ================================================================

const mqttClient = mqtt.connect(MQTT_BROKER_URL, {
  clientId: MQTT_CLIENT_ID,
  username: MQTT_USER,
  password: MQTT_PASS,
  reconnectPeriod: 5000, // auto-retry every 5s if connection drops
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

mqttClient.on('reconnect', () => {
  console.log('[MQTT] Reconnecting...');
});

mqttClient.on('error', (err) => {
  console.error('[MQTT] Connection error:', err.message);
});

mqttClient.on('message', async (topic, messageBuffer) => {
  const raw = messageBuffer.toString();

  // Status topic is just "online" / "offline" text, not JSON
  if (topic === TOPIC_STATUS) {
    console.log(`[MQTT] Node status: ${raw}`);
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    console.error('[MQTT] Bad JSON on', topic, ':', raw);
    return;
  }

  if (topic === TOPIC_DATA) {
    await handleSensorReading(payload);
  } else if (topic === TOPIC_BILLING) {
    await handleBillingCycle(payload);
  }
});

// ── Same logic as the old POST /data handler, now triggered by MQTT ──
async function handleSensorReading(payload) {
  const {
    node = 'node1',
    temp = 0,
    humidity = 0,
    pressure = 0,
    alert = 'OK',
    uptime = 0,
  } = payload;

  try {
    await pool.query(
      `INSERT INTO sensor_readings
         (node, temperature, humidity, pressure, alert, uptime_s)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [node, temp, humidity, pressure, alert, uptime]
    );

    if (alert !== 'OK') {
      const emailOk = await sendAlertEmail(alert, temp, pressure, node);
      await pool.query(
        `INSERT INTO alert_log
           (node, alert_type, temperature, pressure, email_sent)
         VALUES (?, ?, ?, ?, ?)`,
        [node, alert, temp, pressure, emailOk ? 1 : 0]
      );
    }

    console.log(`[DATA] Saved reading from ${node} (alert: ${alert})`);
  } catch (err) {
    console.error('[DB] Insert failed:', err.message);
  }
}

// ── Same logic as the old POST /billing handler, now triggered by MQTT ──
async function handleBillingCycle(payload) {
  const {
    node = 'node1',
    cycle_number = 0,
    avg_pressure = 0,
    period_bill = 0,
    total_bill = 0,
  } = payload;

  try {
    await pool.query(
      `INSERT INTO billing_cycles
         (node, cycle_number, avg_pressure, period_bill, total_bill, period_start)
       VALUES (?, ?, ?, ?, ?, NOW())`,
      [node, cycle_number, avg_pressure, period_bill, total_bill]
    );
    console.log(`[BILLING] Saved cycle #${cycle_number} for ${node}`);
  } catch (err) {
    console.error('[DB] Billing insert failed:', err.message);
  }
}

// ================================================================
//  DASHBOARD — serve dashboard.html at the root URL
//  Open https://your-ngrok-url.ngrok-free.app on any device/browser
//  dashboard.html must be in the same folder as server_mqtt.js
// ================================================================

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

// ================================================================
//  ROUTES — all GET routes unchanged, dashboard.html needs no edits
// ================================================================

app.get('/data', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM sensor_readings ORDER BY recorded_at DESC LIMIT 1'
    );
    res.json({ status: 'ok', data: rows[0] || null });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/history', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 30, 500);
  try {
    const [rows] = await pool.query(
      `SELECT temperature, humidity, pressure, alert, recorded_at
       FROM sensor_readings
       ORDER BY recorded_at DESC
       LIMIT ?`,
      [limit]
    );
    res.json({ status: 'ok', data: rows.reverse() }); // oldest first for charts
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/billing', async (req, res) => {
  try {
    const [cycles] = await pool.query(
      'SELECT * FROM billing_cycles ORDER BY id DESC LIMIT 20'
    );
    const [totalRow] = await pool.query(
      'SELECT total_bill FROM billing_cycles ORDER BY id DESC LIMIT 1'
    );
    const total = totalRow[0] ? totalRow[0].total_bill : 0;

    res.json({ status: 'ok', total, cycles: cycles.reverse() });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/alerts', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM alert_log ORDER BY triggered_at DESC LIMIT 20'
    );
    res.json({ status: 'ok', data: rows });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ================================================================
//  START THE SERVER
// ================================================================

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Biogas Monitor backend running on http://0.0.0.0:${PORT}`);
});
