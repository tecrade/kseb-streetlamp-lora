
require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const CLUSTER_URL = process.env.TTN_CLUSTER_URL;
const APP_ID = process.env.TTN_APP_ID;
const API_KEY = process.env.TTN_API_KEY;

// Store latest information for every node
const nodes = new Map();

// Store active alerts
const alerts = new Map();

// Configurable thresholds
const LIMITS = {
  tilt: 10,
  voltageMin: 210,
  voltageMax: 250,
  frequencyMin: 49,
  frequencyMax: 51,
  currentMax: 16,
  lowLux: 20,
  offlineAfterMs: 120000
};

// --------------------------------
// ALERT ENGINE
// --------------------------------

function evaluateNode(node) {
  const s = node.sensors || {};
  const warnings = [];

  function check(condition, parameter, value, threshold, message, severity = "warning") {
    if (condition) {
      warnings.push({
        id: `${node.id}-${parameter}`,
        nodeId: node.id,
        parameter,
        value,
        threshold,
        message,
        severity,
        time: new Date().toISOString()
      });
    }
  }

  if (Number.isFinite(Number(s.tilt))) {
    check(
      Math.abs(Number(s.tilt)) > LIMITS.tilt,
      "Tilt",
      s.tilt,
      `${LIMITS.tilt}°`,
      "Streetlight pole tilt exceeds the configured limit.",
      "critical"
    );
  }

  if (Number.isFinite(Number(s.voltage))) {
    check(
      Number(s.voltage) < LIMITS.voltageMin,
      "Voltage",
      s.voltage,
      `${LIMITS.voltageMin} V minimum`,
      "Supply voltage is below the permitted range."
    );

    check(
      Number(s.voltage) > LIMITS.voltageMax,
      "Voltage",
      s.voltage,
      `${LIMITS.voltageMax} V maximum`,
      "Supply voltage is above the permitted range."
    );
  }

  if (Number.isFinite(Number(s.frequency))) {
    check(
      Number(s.frequency) < LIMITS.frequencyMin ||
      Number(s.frequency) > LIMITS.frequencyMax,
      "Frequency",
      s.frequency,
      `${LIMITS.frequencyMin}–${LIMITS.frequencyMax} Hz`,
      "Supply frequency is outside the configured range."
    );
  }

  if (Number.isFinite(Number(s.current))) {
    check(
      Number(s.current) > LIMITS.currentMax,
      "Current",
      s.current,
      `${LIMITS.currentMax} A maximum`,
      "Current exceeds the configured maximum.",
      "critical"
    );
  }

  // Only check low illumination if the device reports ON.
  if (
    node.lampState === "ON" &&
    Number.isFinite(Number(s.lux))
  ) {
    check(
      Number(s.lux) < LIMITS.lowLux,
      "Illuminance",
      s.lux,
      `${LIMITS.lowLux} lux minimum`,
      "Lamp is commanded ON but measured illumination is low."
    );
  }

  node.warnings = warnings;

  // Replace this node's previous alerts with current alerts.
  for (const [id, alert] of alerts) {
    if (alert.nodeId === node.id) {
      alerts.delete(id);
    }
  }

  warnings.forEach(w => alerts.set(w.id, w));

  return warnings;
}

// --------------------------------
// NODE PROCESSING
// --------------------------------

function processUplink(event) {
  if (event?.name !== "as.up.data.forward") return;

  const up = event.data?.uplink_message;
  const ids = event.data?.end_device_ids;

  if (!up || !ids?.device_id) return;

  const id = ids.device_id;
  const sensors = up.decoded_payload || {};
  const rx = up.rx_metadata?.[0] || {};

  const previous = nodes.get(id) || {};

  // Determine lamp state only from explicit firmware state
  // or measured power when available.
  let lampState = previous.lampState || "UNKNOWN";

  if (typeof sensors.lampOn === "boolean") {
    lampState = sensors.lampOn ? "ON" : "OFF";
  } else if (typeof sensors.power === "number") {
    lampState = sensors.power > 1 ? "ON" : "OFF";
  }

  const node = {
    id,
    devEui: ids.dev_eui,
    devAddr: ids.dev_addr,
    applicationId: ids.application_ids?.application_id,

    sensors,

    lampState,

    signal: {
      rssi: rx.rssi ?? null,
      snr: rx.snr ?? null
    },

    frameCounter: up.f_cnt,
    lastSeen: event.time || new Date().toISOString(),
    online: true,

    warnings: [],
    commandStatus: previous.commandStatus || "IDLE"
  };

  nodes.set(id, node);

  evaluateNode(node);

  io.emit("node-update", node);
  io.emit("alerts-update", Array.from(alerts.values()));

  console.log(`Uplink received: ${id}`, sensors);
}

// --------------------------------
// TTN LIVE STREAM
// --------------------------------

function parseStreamLine(line) {
  line = line.trim();

  if (!line || line.startsWith(":")) return;

  // Support Server-Sent Events data lines.
  if (line.startsWith("data:")) {
    line = line.slice(5).trim();
  }

  try {
    const parsed = JSON.parse(line);
    processUplink(parsed.result || parsed);
  } catch (err) {
    console.error("Invalid TTN event:", err.message);
  }
}

async function listenForLiveUplinks() {
  const url = `${CLUSTER_URL}/api/v3/events`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream"
    },
    body: JSON.stringify({
      identifiers: [
        {
          application_ids: {
            application_id: APP_ID
          }
        }
      ]
    })
  });

  if (!response.ok) {
    throw new Error(
      `TTN error ${response.status}: ${await response.text()}`
    );
  }

  console.log("Connected to TTN live stream");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();

    if (done) throw new Error("TTN stream ended");

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";

    for (const line of lines) {
      parseStreamLine(line);
    }
  }
}

async function startTTNStream() {
  while (true) {
    try {
      await listenForLiveUplinks();
    } catch (error) {
      console.error("TTN disconnected:", error.message);
      console.log("Reconnecting in 5 seconds...");
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

// --------------------------------
// NODE CONNECTIVITY MONITOR
// --------------------------------

setInterval(() => {
  const now = Date.now();

  for (const node of nodes.values()) {
    const wasOnline = node.online;

    node.online =
      now - new Date(node.lastSeen).getTime() <
      LIMITS.offlineAfterMs;

    if (wasOnline !== node.online) {
      io.emit("node-update", node);
    }
  }
}, 5000);

// --------------------------------
// TTN DOWNLINK
// --------------------------------

async function sendDownlink(deviceId, command) {
  if (!["ON", "OFF"].includes(command)) {
    throw new Error("Invalid command");
  }

  const payload = command === "ON"
    ? process.env.TTN_ON_PAYLOAD
    : process.env.TTN_OFF_PAYLOAD;

  if (!payload) {
    throw new Error("Downlink payload not configured");
  }

  const url =
    `${CLUSTER_URL}/api/v3/as/applications/${APP_ID}` +
    `/devices/${deviceId}/down/push`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      downlinks: [
        {
          f_port: Number(process.env.TTN_F_PORT || 10),
          frm_payload: payload,
          priority: "NORMAL"
        }
      ]
    })
  });

  if (!response.ok) {
    throw new Error(
      `Downlink error ${response.status}: ${await response.text()}`
    );
  }

  return response.json();
}

// Individual node control
app.post("/api/control/:deviceId", async (req, res) => {
  const { deviceId } = req.params;
  const { command } = req.body;

  try {
    if (!nodes.has(deviceId)) {
      return res.status(404).json({
        error: "Node not discovered yet"
      });
    }

    const result = await sendDownlink(deviceId, command);

    const node = nodes.get(deviceId);

    node.commandStatus = `QUEUED_${command}`;

    io.emit("node-update", node);

    res.json({
      success: true,
      message: `${command} downlink queued`,
      result
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Global control
app.post("/api/control-all", async (req, res) => {
  const { command } = req.body;

  if (!["ON", "OFF"].includes(command)) {
    return res.status(400).json({
      error: "Invalid command"
    });
  }

  const results = [];

  // Sequential queueing to avoid submitting all at once.
  for (const node of nodes.values()) {
    if (!node.online) {
      results.push({
        deviceId: node.id,
        success: false,
        error: "Node offline"
      });
      continue;
    }

    try {
      await sendDownlink(node.id, command);

      node.commandStatus = `QUEUED_${command}`;
      io.emit("node-update", node);

      results.push({
        deviceId: node.id,
        success: true
      });

    } catch (error) {
      results.push({
        deviceId: node.id,
        success: false,
        error: error.message
      });
    }
  }

  res.json({ results });
});

// --------------------------------
// SOCKET.IO
// --------------------------------

io.on("connection", socket => {
  console.log("Dashboard connected");

  socket.emit("initial-data", {
    nodes: Array.from(nodes.values()),
    alerts: Array.from(alerts.values())
  });

  socket.on("disconnect", () => {
    console.log("Dashboard disconnected");
  });
});

// --------------------------------
// START SERVER
// --------------------------------

server.listen(PORT, () => {
  console.log(`Dashboard running: http://localhost:${PORT}`);

  if (!API_KEY || !APP_ID || !CLUSTER_URL) {
    console.error("Missing TTN environment configuration");
    return;
  }

  startTTNStream();
});
