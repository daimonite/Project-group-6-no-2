/*
 * ================================================================
 *  BIOGAS MONITOR — ESP32  (MQTT + MPS20N0040D via HX710B)
 *  File   : arduino/biogas_monitor_mqtt/biogas_monitor_mqtt.ino
 *  Group 6 | CSN Project
 * ================================================================
 *
 *  WHAT CHANGED FROM biogas_monitor2.ino:
 *   - Communication  : HTTP POST  →  MQTT publish (PubSubClient)
 *   - Pressure sensor: analogRead(GPIO34)  →  HX710B (GPIO16/17)
 *   - No ngrok needed — ESP32 talks directly to HiveMQ Cloud
 *   - ESP32 still in STA mode (connects to your WiFi router)
 *
 *  PINS:
 *    DHT22           → GPIO 4
 *    HX710B DOUT     → GPIO 16
 *    HX710B SCK      → GPIO 17
 *    Green LED       → GPIO 2   (ON = powered up)
 *    Red LED         → GPIO 5   (flickers on alert)
 *    Buzzer          → GPIO 15
 *    Usage switch    → GPIO 27  (momentary push button, springs back —
 *                                 each press TOGGLES gas-in-use state
 *                                 in software; wired with internal
 *                                 pulldown so it reads LOW/idle when
 *                                 not pressed)
 *
 *  WIRING (HX710B breakout board → ESP32):
 *    VCC   → 3.3 V
 *    GND   → GND
 *    DOUT  → GPIO 16
 *    SCK   → GPIO 17
 *
 *  LIBRARIES — install all three via Tools → Manage Libraries:
 *    1. "DHT sensor library"      by Adafruit
 *    2. "Adafruit Unified Sensor" by Adafruit
 *    3. "PubSubClient"            by Nick O'Leary
 *
 *  NOTE: No HX711 library needed — the HX710B read is done with
 *        a simple bit-bang function included below.
 * ================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <DHT.h>

// ================================================================
//  ★ CHANGE THESE ★
// ================================================================

#define WIFI_SSID       "Iphone"
#define WIFI_PASSWORD   "daimonite29"

#define MQTT_BROKER     "79fa138d456b4b33a603bdfe099727e4.s1.eu.hivemq.cloud"
#define MQTT_PORT       8883
#define MQTT_USER       "biogas_monitor"
#define MQTT_PASS       "biogasESP32"
#define MQTT_CLIENT_ID  "ESP32_node1"

// ================================================================
//  PINS
// ================================================================

#define DHT_PIN        4
#define DHT_TYPE       DHT22
#define HX710B_DOUT    25
#define HX710B_SCK     26
#define LED_GREEN      2
#define LED_RED        5
#define BUZZER_PIN     15
#define USAGE_SWITCH_PIN 27   // Momentary push button (springs back) — each press
                              // TOGGLES gas-in-use state in software (see checkUsageSwitch())

// ================================================================
//  PRESSURE CALIBRATION  (MPS20N0040D + HX710B)
//
//  ZERO_OFFSET below is measured from YOUR actual sensor (good).
//  SCALE_FACTOR is an APPROXIMATION based on community-tested values
//  for this exact sensor+ADC combo (MPS20N0040D + HX710B), since no
//  calibration reference (manometer, known weight/pressure) was
//  available. Individual sensor units can vary — some real-world
//  tests found factors ranging roughly 170,000–710,000 counts/kPa
//  between "identical" units — so treat these pressure numbers as
//  reasonably-scaled estimates, good for trends and demos, not as
//  lab-accurate values. If you get access to any known reference
//  pressure later (even blowing into a tube at a measured PSI, or a
//  water column), follow the steps below to tighten this up.
//
//  HOW TO CALIBRATE (one-time, ~5 minutes):
//    1. Upload this sketch, open Serial Monitor (115200 baud)
//    2. Leave sensor open to air (zero gauge pressure)
//       Look for  [HX710B] raw=XXXXXX  in Serial Monitor
//       That number → set as ZERO_OFFSET
//    3. Apply a known reference pressure (e.g. 5 kPa)
//       1 kPa ≈ 10.2 cm of water column if you have no calibrator
//       Note the new raw value
//       SCALE_FACTOR = (raw_at_known - ZERO_OFFSET) / known_kPa
//    4. Replace both values below and re-upload
// ================================================================

#define ZERO_OFFSET    -2458017L   // Raw ADC at zero pressure  ← set from your Serial Monitor
#define SCALE_FACTOR   710000.0f   // ADC counts per 1 kPa      ← APPROXIMATE, not calibrated to your exact unit (see note below)

// ================================================================
//  TEMPERATURE CALIBRATION (DHT22)
//
//  If your DHT22 reads consistently high/low compared to a real
//  thermometer at the same spot, set this offset to correct it.
//  Example: sensor shows 42.0 but real temp is 34.0 → offset = -8.0
// ================================================================

#define TEMP_OFFSET_C   -9.0f      // ← set this after testing against a real thermometer

// ================================================================
//  ALERT THRESHOLDS
// ================================================================

#define TEMP_MAX   45.0f
#define TEMP_MIN   20.0f
#define PRES_MAX    2.0f
#define PRES_MIN    0.3f

// ================================================================
//  BILLING
// ================================================================
//  CHANGED: this sketch used to compute the actual TZS amount here
//  (avgPressure * RATE_PER_KPA) and publish a finished bill. That
//  meant changing anyone's price required re-flashing their board.
//  Now this sketch only reports a raw measurement — the pressure
//  drop that happened specifically WHILE the usage switch was ON
//  during this cycle — and the backend does the money math using
//  whatever rate is currently stored for this household in the
//  households table (editable from admin.html, no re-flash needed).

#define BILLING_PERIOD_MS  3600000UL   // 1 hour  (use 60000 to test in 1 min)

// ================================================================
//  MQTT TOPICS
// ================================================================

#define TOPIC_DATA     "biogas/node1/data"
#define TOPIC_BILLING  "biogas/node1/billing"
#define TOPIC_STATUS   "biogas/node1/status"

// ================================================================
//  GLOBALS
// ================================================================

float         pressureSum    = 0.0f;   // ALL readings this cycle — kept for avg_pressure monitoring/reporting
int           pressureCount  = 0;
float         pressureUsedSum   = 0.0f;   // NEW: only readings taken while usage switch was ON
int           pressureUsedCount = 0;
int           billingCycle   = 0;
unsigned long lastBilling    = 0;
unsigned long lastSensorRead = 0;
unsigned long lastHeartbeat  = 0;

const unsigned long SENSOR_INTERVAL    = 5000;
const unsigned long HEARTBEAT_INTERVAL = 30000;

// ── Usage switch (momentary button, toggled in software) ───────
bool          usageOn          = false; // persists between presses until toggled again
int           lastRawReading   = LOW;   // last raw pin read (for edge detect)
int           debouncedState   = LOW;   // debounced pin state
unsigned long lastDebounceTime = 0;
const unsigned long DEBOUNCE_DELAY = 50; // ms

DHT              dht(DHT_PIN, DHT_TYPE);
WiFiClientSecure wifiSecure;
PubSubClient     mqttClient(wifiSecure);

// ================================================================
//  HX710B bit-bang read
//
//  The HX710B uses a clocked serial protocol — analogRead() cannot
//  be used.  This function drives SCK to clock out 24 data bits
//  from DOUT, plus one extra pulse to set 40 SPS conversion rate.
//  Returns a signed 24-bit value, sign-extended to 32 bits.
// ================================================================

long readHX710B_raw() {
  unsigned long timeout = millis() + 200;
  while (digitalRead(HX710B_DOUT) == HIGH) {
    if (millis() > timeout) {
      Serial.println("[HX710B] Timeout — check wiring on GPIO 16/17");
      return 0L;
    }
    delay(1);
  }

  long value = 0;
  for (int i = 0; i < 24; i++) {
    digitalWrite(HX710B_SCK, HIGH);
    delayMicroseconds(1);
    value = (value << 1) | digitalRead(HX710B_DOUT);
    digitalWrite(HX710B_SCK, LOW);
    delayMicroseconds(1);
  }

  // 25th pulse → 40 SPS for next conversion
  digitalWrite(HX710B_SCK, HIGH);
  delayMicroseconds(1);
  digitalWrite(HX710B_SCK, LOW);
  delayMicroseconds(1);

  // Sign-extend 24-bit to 32-bit
  if (value & 0x800000L) value |= 0xFF000000L;

  return value;
}

// ── Convert raw ADC → kPa ─────────────────────────────────────

float rawToPressure(long raw) {
  float kPa = (float)(raw - ZERO_OFFSET) / SCALE_FACTOR;
  return max(kPa, 0.0f);
}

// ── Decide alert ──────────────────────────────────────────────

String getAlert(float temp, float pres) {
  if (temp > TEMP_MAX) return "HIGH_TEMP";
  if (temp < TEMP_MIN) return "LOW_TEMP";
  if (pres > PRES_MAX) return "HIGH_PRESSURE";
  if (pres < PRES_MIN) return "LOW_PRESSURE";
  return "OK";
}

// ── Red LED + buzzer flicker ──────────────────────────────────

void flickerAlert(const String& alert) {
  auto beep = [](int onMs, int offMs, int times) {
    for (int i = 0; i < times; i++) {
      digitalWrite(BUZZER_PIN, HIGH); digitalWrite(LED_RED, HIGH); delay(onMs);
      digitalWrite(BUZZER_PIN, LOW);  digitalWrite(LED_RED, LOW);  delay(offMs);
    }
  };
  if      (alert == "HIGH_PRESSURE") beep(120, 100, 5);
  else if (alert == "HIGH_TEMP")     beep(350, 200, 3);
  else if (alert == "LOW_PRESSURE")  beep(600, 300, 2);
  else if (alert == "LOW_TEMP")      beep(900,   0, 1);
}

// ── Check usage switch (debounced, toggles on press) ───────────
//
//  This is a momentary button (springs back), so it can't hold its
//  own state. Each press edge (LOW → HIGH) flips `usageOn`, which
//  stays true/false until the next press — that persisted flag is
//  what the sensor loop below reads, not a live pin level.
//
void checkUsageSwitch() {
  int reading = digitalRead(USAGE_SWITCH_PIN);

  if (reading != lastRawReading) {
    lastDebounceTime = millis();   // reset debounce timer on any change
  }

  if ((millis() - lastDebounceTime) > DEBOUNCE_DELAY) {
    if (reading != debouncedState) {
      debouncedState = reading;

      // Toggle only on the press edge (LOW → HIGH)
      if (debouncedState == HIGH) {
        usageOn = !usageOn;
        Serial.printf("[BUTTON] Usage → %s\n", usageOn ? "ON" : "idle");
      }
    }
  }

  lastRawReading = reading;
}

// ── Connect to WiFi ───────────────────────────────────────────

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.print("[WiFi] Connecting to ");
  Serial.print(WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int tries = 0;
  while (WiFi.status() != WL_CONNECTED && tries < 60) {
    delay(500); Serial.print("."); tries++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println();
    Serial.print("[WiFi] Connected! IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("\n[WiFi] FAILED — will retry next cycle");
  }
}

// ── Connect to MQTT broker ────────────────────────────────────

void connectMQTT() {
  if (mqttClient.connected()) return;
  if (WiFi.status() != WL_CONNECTED) { connectWiFi(); return; }

  Serial.print("[MQTT] Connecting as " MQTT_CLIENT_ID " ... ");

  // Last-will: if ESP32 crashes/loses power, broker publishes "offline"
  bool ok = mqttClient.connect(
    MQTT_CLIENT_ID, MQTT_USER, MQTT_PASS,
    TOPIC_STATUS, 0, true, "offline"
  );

  if (ok) {
    Serial.println("connected ✓");
    mqttClient.publish(TOPIC_STATUS, "online", true);
  } else {
    Serial.print("failed, rc=");
    Serial.print(mqttClient.state());
    Serial.println(" — retrying in 5 s");
    delay(5000);
  }
}

// ── Publish sensor reading ────────────────────────────────────

void publishData(float temp, float hum, float pres, const String& alert) {
  if (!mqttClient.connected()) return;

  char payload[192];
  snprintf(payload, sizeof(payload),
    "{\"node\":\"node1\","
    "\"temp\":%.2f,"
    "\"humidity\":%.1f,"
    "\"pressure\":%.3f,"
    "\"alert\":\"%s\","
    "\"uptime\":%lu}",
    temp, hum, pres, alert.c_str(), millis() / 1000UL
  );

  bool sent = mqttClient.publish(TOPIC_DATA, payload);
  Serial.print("[MQTT] Data ");
  Serial.println(sent ? "published ✓" : "publish FAILED (buffer full?)");
}

// ── Publish billing cycle ─────────────────────────────────────
// CHANGED: no more period_bill/total_bill — this sketch reports the
// raw "pressure_drop_used" measurement only. The backend multiplies
// it by this household's stored rate to get the actual TZS amount.

void publishBilling(float avgPres, float pressureDropUsed) {
  if (!mqttClient.connected()) return;

  char payload[160];
  snprintf(payload, sizeof(payload),
    "{\"node\":\"node1\","
    "\"cycle_number\":%d,"
    "\"avg_pressure\":%.3f,"
    "\"pressure_drop_used\":%.3f}",
    billingCycle, avgPres, pressureDropUsed
  );

  mqttClient.publish(TOPIC_BILLING, payload);
  Serial.println("[MQTT] Billing published ✓");
}

// ── Setup ─────────────────────────────────────────────────────

void setup() {
  Serial.begin(115200);
  delay(500);

  pinMode(LED_GREEN,   OUTPUT);
  pinMode(LED_RED,     OUTPUT);
  pinMode(BUZZER_PIN,  OUTPUT);
  pinMode(HX710B_SCK,  OUTPUT);
  pinMode(HX710B_DOUT, INPUT);
  pinMode(USAGE_SWITCH_PIN, INPUT_PULLDOWN);   // reads LOW when button not pressed
  digitalWrite(LED_GREEN,   HIGH);
  digitalWrite(LED_RED,     LOW);
  digitalWrite(BUZZER_PIN,  LOW);
  digitalWrite(HX710B_SCK,  LOW);

  dht.begin();

  Serial.println("=== Biogas Monitor | Group 6 | MQTT ===");
  Serial.printf("Broker    : %s:%d\n", MQTT_BROKER, MQTT_PORT);
  Serial.printf("Topics    : %s, %s\n", TOPIC_DATA, TOPIC_BILLING);
  Serial.printf("Billing   : every %lu s\n", BILLING_PERIOD_MS / 1000UL);
  Serial.println("---------------------------------------");
  Serial.println("⚠  Calibrate ZERO_OFFSET and SCALE_FACTOR before use!");
  Serial.println("---------------------------------------");

  wifiSecure.setInsecure();   // skip TLS cert check (fine for project)
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  mqttClient.setBufferSize(256);

  connectWiFi();
  connectMQTT();

  lastBilling    = millis();
  lastSensorRead = millis();
  lastHeartbeat  = millis();
}

// ── Loop ──────────────────────────────────────────────────────

void loop() {
  if (!mqttClient.connected()) connectMQTT();
  mqttClient.loop();
  checkUsageSwitch();   // poll every loop iteration so presses aren't missed

  unsigned long now = millis();

  // ── Sensors every 5 s ────────────────────────────────────────
  if (now - lastSensorRead >= SENSOR_INTERVAL) {
    lastSensorRead = now;

    float temp = dht.readTemperature();
    float hum  = dht.readHumidity();
    if (isnan(temp) || isnan(hum)) {
      Serial.println("[DHT22] Read failed — check wiring on GPIO 4");
      temp = 0.0f; hum = 0.0f;
    } else {
      temp += TEMP_OFFSET_C;   // apply calibration offset
    }

    long  raw   = readHX710B_raw();
    float pres  = rawToPressure(raw);
    String alert = getAlert(temp, pres);

    if (alert != "OK") flickerAlert(alert);
    else { digitalWrite(LED_RED, LOW); digitalWrite(BUZZER_PIN, LOW); }

    Serial.printf("[DATA] T=%.1fC  H=%.0f%%  P=%.3fkPa  raw=%ld  Alert=%s  Usage=%s\n",
                  temp, hum, pres, raw, alert.c_str(), usageOn ? "ON" : "idle");

    pressureSum   += pres;
    pressureCount += 1;

    // Only count this reading toward billing if the switch says gas is
    // actually being used — a leak while idle should never get billed.
    if (usageOn) {
      pressureUsedSum   += pres;
      pressureUsedCount += 1;
    }

    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("[WiFi] Dropped — reconnecting...");
      connectWiFi();
    }
    publishData(temp, hum, pres, alert);
  }

  // ── Heartbeat every 30 s ─────────────────────────────────────
  if (now - lastHeartbeat >= HEARTBEAT_INTERVAL) {
    lastHeartbeat = now;
    if (mqttClient.connected())
      mqttClient.publish(TOPIC_STATUS, "online", true);
  }

  // ── Billing cycle ─────────────────────────────────────────────
  if (now - lastBilling >= BILLING_PERIOD_MS) {
    lastBilling = now;
    billingCycle++;

    if (pressureCount > 0) {
      float avgPres = pressureSum / (float)pressureCount;
      // Average pressure during "in use" readings only. If the switch
      // was never ON this whole cycle, there's nothing to bill for it.
      float pressureDropUsed = (pressureUsedCount > 0)
        ? (pressureUsedSum / (float)pressureUsedCount)
        : 0.0f;

      pressureSum       = 0.0f;
      pressureCount     = 0;
      pressureUsedSum   = 0.0f;
      pressureUsedCount = 0;

      Serial.printf("=== BILLING CYCLE #%d ===\n", billingCycle);
      Serial.printf("Avg Pressure (all)   : %.3f kPa\n", avgPres);
      Serial.printf("Avg Pressure (in-use): %.3f kPa\n", pressureDropUsed);
      Serial.println("Money math now happens on the backend, using this household's stored rate.");

      publishBilling(avgPres, pressureDropUsed);

      for (int i = 0; i < 2; i++) {
        digitalWrite(BUZZER_PIN, HIGH); digitalWrite(LED_RED, HIGH); delay(80);
        digitalWrite(BUZZER_PIN, LOW);  digitalWrite(LED_RED, LOW);  delay(120);
      }
    }
  }
}
