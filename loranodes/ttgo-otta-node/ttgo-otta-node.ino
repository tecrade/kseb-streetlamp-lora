#include <Arduino.h>
#include <SPI.h>
#include <WiFi.h>
#include <Preferences.h>
#include <RadioLib.h>

// -----------------------------------------------------------------------------
// TTGO LoRa32 (SX1276) SPI & RADIO PIN CONFIGURATION
// -----------------------------------------------------------------------------
#define LORA_SCK    5
#define LORA_MISO   19
#define LORA_MOSI   27
#define LORA_NSS    18
#define LORA_RST    14
#define LORA_DIO0   26
#define LORA_DIO1   33

#define RELAY_PIN   4

SPIClass loraSPI(VSPI);
SX1276 radio = new Module(LORA_NSS, LORA_DIO0, LORA_RST, LORA_DIO1, loraSPI);

// Change &EU868 to &IN865 or &US915 if your TTN application/gateway uses another plan
LoRaWANNode node(&radio, &EU868);
Preferences prefs;

// -----------------------------------------------------------------------------
// VERIFIED CREDENTIALS FROM TTGO SKETCH (MSB FORMAT)
// -----------------------------------------------------------------------------
uint64_t joinEUI = 0x0000000000000000ULL;
uint64_t devEUI  = 0x70B3D57ED0079C15ULL;

uint8_t appKey[] = { 0x8F, 0x16, 0xC8, 0x54, 0x6A, 0x3F, 0x7E, 0xE8, 0x4A, 0x37, 0x57, 0x9F, 0x51, 0xAE, 0x09, 0xDD };
uint8_t nwkKey[] = { 0x8F, 0x16, 0xC8, 0x54, 0x6A, 0x3F, 0x7E, 0xE8, 0x4A, 0x37, 0x57, 0x9F, 0x51, 0xAE, 0x09, 0xDD };

bool relayState = false;

void setRelay(bool turnOn, bool saveToFlash = true) {
  relayState = turnOn;
  bool energizeRelay = !turnOn;

  if (energizeRelay) {
    pinMode(RELAY_PIN, OUTPUT);
    digitalWrite(RELAY_PIN, LOW);
  } else {
    pinMode(RELAY_PIN, INPUT);
  }

  if (saveToFlash) {
    prefs.putBool("lampOn", turnOn);
  }

  Serial.printf(">>> LAMP (NC): %s | Relay Coil: %s | Mode: %s <<<\n",
                turnOn ? "ON " : "OFF",
                energizeRelay ? "ON " : "OFF",
                energizeRelay ? "OUTPUT LOW" : "INPUT (Hi-Z)");
}

void saveNoncesToNVS() {
  uint8_t* persistBuffer = node.getBufferNonces();
  prefs.putBytes("nonces", persistBuffer, RADIOLIB_LORAWAN_NONCES_BUF_SIZE);
}

void loadNoncesFromNVS() {
  uint8_t persistBuffer[RADIOLIB_LORAWAN_NONCES_BUF_SIZE];
  size_t len = prefs.getBytes("nonces", persistBuffer, RADIOLIB_LORAWAN_NONCES_BUF_SIZE);
  if (len == RADIOLIB_LORAWAN_NONCES_BUF_SIZE) {
    int state = node.setBufferNonces(persistBuffer);
    if (state == RADIOLIB_ERR_NONE) {
      Serial.println(F("Restored LoRaWAN nonces from NVS."));
      return;
    }
  }
  Serial.println(F("No valid saved nonces in NVS yet; starting fresh."));
}

bool joinLoRaWAN() {
  Serial.print(F("Activating session via OTAA handshake... "));
  int state = node.activateOTAA();

  // Save updated nonces right after activateOTAA() so a reboot never reuses DevNonce
  saveNoncesToNVS();

  if (state == RADIOLIB_ERR_NONE || state == RADIOLIB_LORAWAN_NEW_SESSION) {
    Serial.println(F("SUCCESS! Device has joined TTN!"));
    return true;
  }

  Serial.print(F("Join Failed, code: "));
  Serial.println(state);
  return false;
}

bool sendDummyTelemetryAndCheckDownlink() {
  float pzemVoltage = 230.0;
  float pzemCurrent = 0.0;
  float pzemPower   = 0.0;
  float pzemEnergy  = 0.0;
  float pzemFreq    = 50.0;
  float pzemPf      = 1.0;
  float lux         = 120.0;
  float tiltDeg     = 0.0;

  uint16_t encVoltage = (uint16_t)(pzemVoltage * 10);
  uint32_t encCurrent = (uint32_t)(pzemCurrent * 1000);
  uint32_t encPower   = (uint32_t)(pzemPower * 10);
  uint32_t encEnergy  = (uint32_t)(pzemEnergy * 1000);
  uint16_t encFreq    = (uint16_t)(pzemFreq * 10);
  uint16_t encPf      = (uint16_t)(pzemPf * 100);
  uint32_t encLux     = (uint32_t)(lux * 100);
  int16_t  encTilt    = (int16_t)(tiltDeg * 100);
  uint8_t  encRelay   = relayState ? 1 : 0;

  uint8_t payload[25];
  payload[0]  = (encVoltage >> 8) & 0xFF;
  payload[1]  = encVoltage & 0xFF;

  payload[2]  = (encCurrent >> 24) & 0xFF;
  payload[3]  = (encCurrent >> 16) & 0xFF;
  payload[4]  = (encCurrent >> 8) & 0xFF;
  payload[5]  = encCurrent & 0xFF;

  payload[6]  = (encPower >> 24) & 0xFF;
  payload[7]  = (encPower >> 16) & 0xFF;
  payload[8]  = (encPower >> 8) & 0xFF;
  payload[9]  = encPower & 0xFF;

  payload[10] = (encEnergy >> 24) & 0xFF;
  payload[11] = (encEnergy >> 16) & 0xFF;
  payload[12] = (encEnergy >> 8) & 0xFF;
  payload[13] = encEnergy & 0xFF;

  payload[14] = (encFreq >> 8) & 0xFF;
  payload[15] = encFreq & 0xFF;

  payload[16] = (encPf >> 8) & 0xFF;
  payload[17] = encPf & 0xFF;

  payload[18] = (encLux >> 24) & 0xFF;
  payload[19] = (encLux >> 16) & 0xFF;
  payload[20] = (encLux >> 8) & 0xFF;
  payload[21] = encLux & 0xFF;

  uint16_t rawTilt = (uint16_t)encTilt;
  payload[22] = (rawTilt >> 8) & 0xFF;
  payload[23] = rawTilt & 0xFF;

  payload[24] = encRelay;

  uint8_t downData[64];
  size_t downLen = 0;
  int state = node.sendReceive(payload, sizeof(payload), 1, downData, &downLen, false);

  if (state < RADIOLIB_ERR_NONE) {
    Serial.print(F("Uplink failed, code: "));
    Serial.println(state);
    return false;
  }

  Serial.println(F("Uplink successful! Check TTN Live Data."));

  if (state > 0 && downLen > 0) {
    Serial.print(F(">>> REAL DOWNLINK HEX RECEIVED: "));
    for (size_t i = 0; i < downLen; i++) {
      if (downData[i] < 0x10) Serial.print('0');
      Serial.print(downData[i], HEX);
    }
    Serial.println();

    if (downLen == 1 && downData[0] == 0x01 && !relayState) {
      setRelay(true);
      return true;
    } else if (downLen == 1 && downData[0] == 0x00 && relayState) {
      setRelay(false);
      return true;
    }
  }

  return false;
}

void setup() {
  Serial.begin(115200);
  while (!Serial);
  delay(1000);

  Serial.println(F("========================================"));
  Serial.println(F("RadioLib TTGO Persistent Nonces Test"));
  Serial.println(F("========================================"));

  WiFi.mode(WIFI_OFF);

  prefs.begin("lorawan", false);
  bool savedState = prefs.getBool("lampOn", false);
  setRelay(savedState, false);

  loraSPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_NSS);
  int radioState = radio.begin();
  if (radioState != RADIOLIB_ERR_NONE) {
    Serial.print(F("Radio init failed, code: "));
    Serial.println(radioState);
    while (true);
  }

  node.beginOTAA(joinEUI, devEUI, nwkKey, appKey);
  loadNoncesFromNVS();
  joinLoRaWAN();
}

void loop() {
  Serial.println(F("\n--- Sending Test Telemetry Packet ---"));

  if (!node.isActivated()) {
    joinLoRaWAN();
  }

  if (node.isActivated()) {
    bool stateChanged = sendDummyTelemetryAndCheckDownlink();
    if (stateChanged) {
      delay(2000);
      sendDummyTelemetryAndCheckDownlink();
    }
  }

  delay(52000);
}