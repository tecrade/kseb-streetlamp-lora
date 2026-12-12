//==============================RA08-H-Node-Two (3km Range)================================
#include <Arduino.h>
#include <Wire.h>
#include <Preferences.h>
#include <PZEM004Tv30.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include <hp_BH1750.h>

// Pin mapping definitions for ESP32
#define RX2_PIN   16 // Ra-08H tx
#define TX2_PIN   17 // Ra-08H rx
#define RX1_PIN   32 // PZEM TX
#define TX1_PIN   33 // PZEM RX
#define RELAY_PIN 23 // Streetlight Relay on D23 (NC wiring)

// Sensor & Flash Instances
PZEM004Tv30 pzem(Serial1, RX1_PIN, TX1_PIN);
Adafruit_MPU6050 mpu;
hp_BH1750 bh1750;
Preferences prefs;

// VERIFIED TARGET INDUSTRIAL NETWORK CREDENTIALS
const char* TARGET_DEVEUI = "70B3D57ED0079C36";
const char* TARGET_APPEUI = "0000000000000000";
const char* TARGET_APPKEY = "064D30E5977AE829F9A933A1AC579F80";

bool relayState = false;
float baselineTiltDeg = 0.0;
bool mpuReady = false;

// Bulb is wired to NC (Normally Closed):
// - Bulb ON  -> Relay coil OFF -> pinMode(RELAY_PIN, INPUT) (disconnects pin)
// - Bulb OFF -> Relay coil ON  -> pinMode(RELAY_PIN, OUTPUT); digitalWrite(RELAY_PIN, LOW);
void setRelay(bool turnOn, bool saveToFlash = true) {
  relayState = turnOn;
  bool energizeRelay = !turnOn;

  if (energizeRelay) {
    // Turn Relay Coil ON (pull pin to GND -> opens NC contact -> Bulb OFF)
    pinMode(RELAY_PIN, OUTPUT);
    digitalWrite(RELAY_PIN, LOW);
  } else {
    // Turn Relay Coil OFF (disconnect pin -> closes NC contact -> Bulb ON)
    pinMode(RELAY_PIN, INPUT);
  }

  if (saveToFlash) {
    prefs.putBool("lampOn", turnOn);
  }

  Serial.printf(">>> LAMP (D23 NC): %s | Relay Coil: %s | Mode: %s <<<\n",
                turnOn ? "ON " : "OFF",
                energizeRelay ? "ON " : "OFF",
                energizeRelay ? "OUTPUT LOW" : "INPUT (Hi-Z)");
}

float readRawTiltDeg() {
  sensors_event_t a, g, temp;
  mpu.getEvent(&a, &g, &temp);
  return atan2(-a.acceleration.x, sqrt(a.acceleration.y * a.acceleration.y + a.acceleration.z * a.acceleration.z)) * 180.0 / PI;
}

void calibrateMPU6050() {
  if (!mpuReady) return;
  Serial.println(F("Calibrating MPU6050 initial position (keep pole steady)..."));
  delay(500);
  float sum = 0.0;
  const int samples = 50;
  for (int i = 0; i < samples; i++) {
    sum += readRawTiltDeg();
    delay(20);
  }
  baselineTiltDeg = sum / samples;
  Serial.printf("MPU6050 Calibrated! Baseline angle set to: %.2f°\n", baselineTiltDeg);
}

String sendCommandGetResponse(const char* cmd, unsigned long timeoutMs = 2000) {
  String response = "";
  Serial2.print(cmd);
  Serial2.print("\r\n");

  unsigned long start = millis();
  while (millis() - start < timeoutMs) {
    while (Serial2.available()) {
      char c = Serial2.read();
      response += c;
    }
  }
  return response;
}

void provisionNode() {
  Serial.println(F("\nPinging current LoRa module..."));
  sendCommandGetResponse("AT", 1000);

  String devEuiCheck = sendCommandGetResponse("AT+CDEVEUI?", 1500);
  String appEuiCheck = sendCommandGetResponse("AT+CAPPEUI?", 1500);
  String appKeyCheck = sendCommandGetResponse("AT+CAPPKEY?", 1500);
  String uldlCheck   = sendCommandGetResponse("AT+CULDLMODE?", 1500);

  bool needsProvisioning = false;
  char cmd[100];

  if (devEuiCheck.indexOf(TARGET_DEVEUI) == -1) {
    sprintf(cmd, "AT+CDEVEUI=%s", TARGET_DEVEUI);
    sendCommandGetResponse(cmd, 1500);
    needsProvisioning = true;
  }
  if (appEuiCheck.indexOf(TARGET_APPEUI) == -1) {
    sprintf(cmd, "AT+CAPPEUI=%s", TARGET_APPEUI);
    sendCommandGetResponse(cmd, 1500);
    needsProvisioning = true;
  }
  if (appKeyCheck.indexOf(TARGET_APPKEY) == -1) {
    sprintf(cmd, "AT+CAPPKEY=%s", TARGET_APPKEY);
    sendCommandGetResponse(cmd, 1500);
    needsProvisioning = true;
  }
  if (uldlCheck.indexOf("1") == -1) {
    sendCommandGetResponse("AT+CULDLMODE=1", 1000);
    needsProvisioning = true;
  }

  if (needsProvisioning) {
    Serial.println(F("Enforcing Regional Frequency Parameter Constraints..."));
    sendCommandGetResponse("AT+CFREQBANDMASK=0001", 1000);
    sendCommandGetResponse("AT+CULDLMODE=1", 1000);

    Serial.println(F("Writing credentials permanently to NVM..."));
    String saveResp = sendCommandGetResponse("AT+CSAVE", 2000);
    if (saveResp.indexOf("OK") != -1) {
      Serial.println(F(">>> SUCCESS: Node successfully provisioned! <<<"));
    } else {
      Serial.println(F(">>> ERROR: Flash save verification failure. <<<"));
    }
    sendCommandGetResponse("AT+IREBOOT=0", 2000);
    delay(2000);
  } else {
    Serial.println(F(">>> NOTICE: Connected node already configured. Skipping flash write. <<<"));
  }

  // --- 3KM RANGE PARAMETERS ---
  sendCommandGetResponse("AT+CTXP=0", 1000);
  sendCommandGetResponse("AT+CADR=0", 1000);
  sendCommandGetResponse("AT+CDATARATE=2", 1000);

  Serial.println(F("Initializing network join sequence stream..."));
  Serial.println(sendCommandGetResponse("AT+CJOIN=1,0,10,8", 6000));
}

bool sendTelemetryAndCheckDownlink() {
  // 1. Read PZEM-004T
  float pzemVoltage = pzem.voltage();
  float pzemCurrent = pzem.current();
  float pzemPower   = pzem.power();
  float pzemEnergy  = pzem.energy();
  float pzemFreq    = pzem.frequency();
  float pzemPf      = pzem.pf();

  if (isnan(pzemVoltage)) pzemVoltage = 0.0;
  if (isnan(pzemCurrent)) pzemCurrent = 0.0;
  if (isnan(pzemPower))   pzemPower   = 0.0;
  if (isnan(pzemEnergy))  pzemEnergy  = 0.0;
  if (isnan(pzemFreq))    pzemFreq    = 0.0;
  if (isnan(pzemPf))      pzemPf      = 0.0;

  // 2. Read BH1750 safely
  bh1750.start();
  unsigned long startWait = millis();
  while (!bh1750.hasValue() && (millis() - startWait < 300)) {
    delay(10);
  }

  float rawLux = bh1750.getLux();
  float lux = rawLux;
  if (rawLux < 0) {
    Serial.printf("BH1750 read error (raw=%.2f), re-initializing sensor...\n", rawLux);
    bh1750.begin(BH1750_TO_GROUND);
    bh1750.start();
    delay(200);
    lux = 0.0;
  }

  // 3. Read Calibrated MPU6050 Tilt
  float tiltDeg = mpuReady ? (readRawTiltDeg() - baselineTiltDeg) : 0.0;

  Serial.printf("V: %.1fV | A: %.3fA | W: %.1fW | kWh: %.3f | Hz: %.1f | PF: %.2f | Lux: %.1f | Tilt: %.2f° | Lamp: %s\n",
                pzemVoltage, pzemCurrent, pzemPower, pzemEnergy, pzemFreq, pzemPf, lux, tiltDeg, relayState ? "ON" : "OFF");

  // 4. Scale parameters
  uint16_t encVoltage = (uint16_t)(pzemVoltage * 10);
  uint32_t encCurrent = (uint32_t)(pzemCurrent * 1000);
  uint32_t encPower   = (uint32_t)(pzemPower * 10);
  uint32_t encEnergy  = (uint32_t)(pzemEnergy * 1000);
  uint16_t encFreq    = (uint16_t)(pzemFreq * 10);
  uint16_t encPf      = (uint16_t)(pzemPf * 100);
  uint32_t encLux     = (uint32_t)(lux * 100);
  int16_t  encTilt    = (int16_t)(tiltDeg * 100);
  uint8_t  encRelay   = relayState ? 1 : 0;

  // 5. Construct 25-Byte Binary Payload (50 Hex characters)
  char hexPayload[64];
  sprintf(hexPayload, "%04X%08X%08X%08X%04X%04X%08X%04X%02X",
          encVoltage, encCurrent, encPower, encEnergy, encFreq, encPf, encLux, (uint16_t)encTilt, encRelay);

  char atBuffer[110];
  sprintf(atBuffer, "AT+DTRX=0,1,25,%s", hexPayload);

  Serial.print(F("Sending AT Command: "));
  Serial.println(atBuffer);

  // Wait 9000ms to cover SF10 airtime + TTN Rx1 Delay (5s) + Rx2 (6s) windows
  String txLog = sendCommandGetResponse(atBuffer, 9000);
  Serial.println(txLog);

  // 6. Check for TTN Downlink (OK+RECV:<Type>,<Port>,<Len>,<HexData>)
  int recvIndex = txLog.indexOf("OK+RECV:");
  if (recvIndex == -1) recvIndex = txLog.indexOf("+RECV:");

  if (recvIndex != -1) {
    int colonIndex = txLog.indexOf(':', recvIndex);
    int lineEnd = txLog.indexOf('\n', colonIndex);
    String params = (lineEnd != -1) ? txLog.substring(colonIndex + 1, lineEnd) : txLog.substring(colonIndex + 1);
    params.trim();

    int c1 = params.indexOf(',');
    int c2 = params.indexOf(',', c1 + 1);
    int c3 = params.indexOf(',', c2 + 1);

    // Only act if a 4th field (HexData) exists and payload length > 0
    if (c1 != -1 && c2 != -1 && c3 != -1) {
      String lenStr  = params.substring(c2 + 1, c3);
      String hexData = params.substring(c3 + 1);
      lenStr.trim();
      hexData.trim();
      hexData.toUpperCase();

      int payloadLen = (int)strtol(lenStr.c_str(), NULL, 16);

      if (payloadLen > 0 && hexData.length() > 0) {
        Serial.print(F(">>> REAL DOWNLINK HEX RECEIVED: "));
        Serial.println(hexData);

        if (hexData == "01" && !relayState) {
          setRelay(true);
          return true;
        } else if (hexData == "00" && relayState) {
          setRelay(false);
          return true;
        }
      }
    }
  }
  return false;
}

void setup() {
  // Start with the bulb OFF immediately (energize relay coil via OUTPUT LOW)
  setRelay(false, false);

  Serial.begin(115200);
  delay(1000);

  prefs.begin("streetlight", false);
  prefs.putBool("lampOn", false);
  setRelay(false, false);

  // Init I2C
  Wire.begin(21, 22);

  // Init & Calibrate MPU6050 on every reset
  if (!mpu.begin()) {
    Serial.println("Failed to find MPU6050 chip");
    mpuReady = false;
  } else {
    mpuReady = true;
    mpu.setAccelerometerRange(MPU6050_RANGE_2_G);
    mpu.setFilterBandwidth(MPU6050_BAND_5_HZ);
    calibrateMPU6050();
  }

  // Init BH1750
  bh1750.begin(BH1750_TO_GROUND);

  // Init Serial Pipelines
  Serial1.begin(9600, SERIAL_8N1, RX1_PIN, TX1_PIN);
  Serial2.begin(9600, SERIAL_8N1, RX2_PIN, TX2_PIN);

  provisionNode();
}

void loop() {
  Serial.println(F("\n--- Fetching Sensor Data & Telemetry Packet ---"));
  bool stateChanged = sendTelemetryAndCheckDownlink();

  if (stateChanged) {
    delay(2000);
    sendTelemetryAndCheckDownlink();
  }

  delay(52000);
}