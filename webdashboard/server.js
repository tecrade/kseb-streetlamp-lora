require("dotenv").config();

const express = require("express");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const CLUSTER_URL = (process.env.TTN_CLUSTER_URL || "").trim().replace(/\/+$/, "");
const APP_ID = (process.env.TTN_APP_ID || "").trim();
const API_KEY = (process.env.TTN_API_KEY || "").trim();
const GATEWAY_ID = (process.env.GATEWAY_ID || process.env.TTN_GATEWAY_ID || "").trim();

const LOCATIONS_FILE = path.join(__dirname, "node-locations.json");

// Store latest information for every node
const nodes = new Map();

// Store active alerts
const alerts = new Map();

// Store persisted node locations keyed by nodeId
const locations = new Map();

// Store latest gateway status and metrics
let gatewayStatus = {
  id: GATEWAY_ID || null,
  configured: Boolean(GATEWAY_ID),
  online: false,
  protocol: null,
  connectedAt: null,
  lastStatusAt: null,
  temperature: null,
  uplinks: 0,
  downlinks: 0,
  error: GATEWAY_ID ? "Checking gateway status..." : "GATEWAY_ID not configured",
  checkedAt: null
};

// Configurable thresholds
const LIMITS = {
  tilt: 10,
  voltageMin: 210,
  voltageMax: 250,
  frequencyMin: 49,
  frequencyMax: 51,
  currentMax: 16,
  lowLux: 20,
  offlineAfterMs: 120000,
  gatewayOfflineAfterMs: Number(process.env.GATEWAY_OFFLINE_AFTER_MS || 60000)
};

// --------------------------------
// NODE LOCATION PERSISTENCE
// --------------------------------

function loadLocations() {
  try {
    if (!fs.existsSync(LOCATIONS_FILE)) {
      fs.writeFileSync(LOCATIONS_FILE, JSON.stringify({}, null, 2), "utf8");
      return;
    }

    const raw = fs.readFileSync(LOCATIONS_FILE, "utf8").trim();
    if (!raw) return;

    const parsed = JSON.parse(raw);

    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (entry?.nodeId && Number.isFinite(Number(entry.lat)) && Number.isFinite(Number(entry.lng))) {
          locations.set(entry.nodeId, {
            nodeId: entry.nodeId,
            lat: Number(entry.lat),
            lng: Number(entry.lng),
            updatedAt: entry.updatedAt || null
          });
        }
      }
    } else if (parsed && typeof parsed === "object") {
      for (const [key, entry] of Object.entries(parsed)) {
        const nodeId = entry?.nodeId || key;
        if (nodeId && Number.isFinite(Number(entry?.lat)) && Number.isFinite(Number(entry?.lng))) {
          locations.set(nodeId, {
            nodeId,
            lat: Number(entry.lat),
            lng: Number(entry.lng),
            updatedAt: entry.updatedAt || null
          });
        }
      }
    }
  } catch (err) {
    console.error("Failed to load node locations:", err.message);
  }
}

let saveQueue = Promise.resolve();

function saveLocations() {
  const serialized = JSON.stringify(Object.fromEntries(locations), null, 2);
  saveQueue = saveQueue
    .then(() => fs.promises.writeFile(LOCATIONS_FILE, serialized, "utf8"))
    .catch(err => {
      console.error("Failed to save node locations:", err.message);
    });
  return saveQueue;
}

loadLocations();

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

  if (!node.online) {
    const reason = node.lastSeen
      ? `Node is inactive or not connected (last seen ${new Date(node.lastSeen).toLocaleString()}).`
      : "Node is linked to the application but has never connected or sent an uplink.";

    check(
      true,
      "Connectivity",
      node.lastSeen ? "Inactive / Offline" : "Never Connected",
      `Active within ${Math.round(LIMITS.offlineAfterMs / 1000)}s`,
      reason,
      "warning"
    );
  }

  if (s.tilt !== undefined && s.tilt !== null && Number.isFinite(Number(s.tilt))) {
    check(
      Math.abs(Number(s.tilt)) > LIMITS.tilt,
      "Tilt",
      s.tilt,
      `${LIMITS.tilt}°`,
      "Streetlight pole tilt exceeds the configured limit.",
      "critical"
    );
  }

  if (s.voltage !== undefined && s.voltage !== null && Number.isFinite(Number(s.voltage))) {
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

  if (s.frequency !== undefined && s.frequency !== null && Number.isFinite(Number(s.frequency))) {
    check(
      Number(s.frequency) < LIMITS.frequencyMin ||
      Number(s.frequency) > LIMITS.frequencyMax,
      "Frequency",
      s.frequency,
      `${LIMITS.frequencyMin}–${LIMITS.frequencyMax} Hz`,
      "Supply frequency is outside the configured range."
    );
  }

  if (s.current !== undefined && s.current !== null && Number.isFinite(Number(s.current))) {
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
    s.lux !== undefined &&
    s.lux !== null &&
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
// TTN DISCOVERY & GATEWAY POLLING
// --------------------------------

function isTimestampOnline(lastSeen) {
  if (!lastSeen) return false;
  const ts = new Date(lastSeen).getTime();
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts < LIMITS.offlineAfterMs;
}

async function fetchAllApplicationNodes() {
  if (!API_KEY || !APP_ID || !CLUSTER_URL) return;

  try {
    const url = `${CLUSTER_URL}/api/v3/applications/${encodeURIComponent(APP_ID)}/devices?field_mask=ids,name,last_seen_at`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(`Devices API error (${response.status}): ${await response.text()}`);
    }

    const data = await response.json();
    const devices = data.end_devices || [];

    for (const d of devices) {
      const id = d.ids?.device_id;
      if (!id) continue;

      const previous = nodes.get(id) || {};
      const apiLastSeen = d.last_seen_at || null;

      const prevMs = previous.lastSeen ? new Date(previous.lastSeen).getTime() : 0;
      const apiMs = apiLastSeen ? new Date(apiLastSeen).getTime() : 0;
      const lastSeen = apiMs >= prevMs ? apiLastSeen : (previous.lastSeen || null);

      const node = {
        id,
        name: d.name || previous.name || "",
        devEui: d.ids?.dev_eui || previous.devEui || "",
        devAddr: d.ids?.dev_addr || previous.devAddr || "",
        applicationId: d.ids?.application_ids?.application_id || previous.applicationId || APP_ID,

        sensors: previous.sensors || {},
        lampState: previous.lampState || "UNKNOWN",
        signal: previous.signal || { rssi: null, snr: null },
        frameCounter: previous.frameCounter ?? null,

        lastSeen,
        online: isTimestampOnline(lastSeen),
        location: locations.get(id) || previous.location || null,

        warnings: [],
        commandStatus: previous.commandStatus || "IDLE"
      };

      nodes.set(id, node);
      evaluateNode(node);
    }

    io.emit("nodes-sync", {
      nodes: Array.from(nodes.values()),
      alerts: Array.from(alerts.values())
    });
  } catch (error) {
    console.error("Failed to fetch TTN devices:", error.message);
  }
}

function isGatewayHeartbeatRecent(gwData) {
  const candidates = [
    gwData?.last_status_received_at,
    gwData?.last_status?.time,
    gwData?.last_uplink_received_at,
    gwData?.connected_at
  ];

  let latestTs = 0;
  let latestIso = null;

  for (const candidate of candidates) {
    if (!candidate) continue;
    const ts = new Date(candidate).getTime();
    if (Number.isFinite(ts) && ts > latestTs) {
      latestTs = ts;
      latestIso = candidate;
    }
  }

  if (!latestTs) {
    return { isOnline: false, heartbeatAt: null, ageMs: null };
  }

  const ageMs = Date.now() - latestTs;
  return {
    isOnline: ageMs < LIMITS.gatewayOfflineAfterMs,
    heartbeatAt: latestIso,
    ageMs
  };
}

async function fetchGatewayStatus() {
  if (!GATEWAY_ID) {
    gatewayStatus = {
      id: null,
      configured: false,
      online: false,
      protocol: null,
      connectedAt: null,
      lastStatusAt: null,
      temperature: null,
      uplinks: 0,
      downlinks: 0,
      error: "GATEWAY_ID not configured in .env",
      checkedAt: new Date().toISOString()
    };
    io.emit("gateway-update", gatewayStatus);
    return;
  }

  if (!API_KEY || !CLUSTER_URL) return;

  try {
    const url = `${CLUSTER_URL}/api/v3/gs/gateways/${encodeURIComponent(GATEWAY_ID)}/connection/stats`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        Accept: "application/json"
      }
    });

    if (response.status === 404) {
      gatewayStatus = {
        id: GATEWAY_ID,
        configured: true,
        online: false,
        protocol: null,
        connectedAt: null,
        lastStatusAt: null,
        temperature: null,
        uplinks: 0,
        downlinks: 0,
        error: "Gateway is currently OFFLINE",
        checkedAt: new Date().toISOString()
      };
      io.emit("gateway-update", gatewayStatus);
      return;
    }

    if (!response.ok) {
      throw new Error(`Gateway API error (${response.status}): ${await response.text()}`);
    }

    const gwData = await response.json();
    const metrics = gwData.last_status?.metrics || {};
    const parsedTemp =
      metrics.temp !== undefined && metrics.temp !== null && Number.isFinite(Number(metrics.temp))
        ? Number(metrics.temp)
        : null;

    const lastStatusAt = gwData.last_status_received_at || gwData.last_status?.time || null;
    const { isOnline, heartbeatAt, ageMs } = isGatewayHeartbeatRecent(gwData);
    const staleSeconds = ageMs !== null ? Math.round(ageMs / 1000) : null;
    const timeoutSeconds = Math.round(LIMITS.gatewayOfflineAfterMs / 1000);

    gatewayStatus = {
      id: GATEWAY_ID,
      configured: true,
      online: isOnline,
      protocol: gwData.protocol || "unknown",
      connectedAt: gwData.connected_at || null,
      lastStatusAt,
      heartbeatAt,
      temperature: parsedTemp,
      uplinks: gwData.uplink_count || 0,
      downlinks: gwData.downlink_count || 0,
      error: isOnline
        ? null
        : staleSeconds !== null
          ? `Gateway heartbeat timed out (${staleSeconds}s since last activity; limit ${timeoutSeconds}s)`
          : "No recent gateway heartbeat timestamp received",
      checkedAt: new Date().toISOString()
    };

    io.emit("gateway-update", gatewayStatus);
  } catch (error) {
    console.error("Failed to fetch gateway status:", error.message);
    gatewayStatus = {
      ...gatewayStatus,
      id: GATEWAY_ID,
      configured: true,
      online: false,
      error: error.message,
      checkedAt: new Date().toISOString()
    };
    io.emit("gateway-update", gatewayStatus);
  }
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
    name: previous.name || "",
    devEui: ids.dev_eui || previous.devEui || "",
    devAddr: ids.dev_addr || previous.devAddr || "",
    applicationId: ids.application_ids?.application_id || previous.applicationId || APP_ID,

    sensors,

    lampState,

    signal: {
      rssi: rx.rssi ?? null,
      snr: rx.snr ?? null
    },

    frameCounter: up.f_cnt,
    lastSeen: event.time || new Date().toISOString(),
    online: true,
    location: locations.get(id) || previous.location || null,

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
  let alertsChanged = false;

  for (const node of nodes.values()) {
    const wasOnline = node.online;
    node.online = isTimestampOnline(node.lastSeen);

    if (wasOnline !== node.online) {
      evaluateNode(node);
      io.emit("node-update", node);
      alertsChanged = true;
    }
  }

  if (alertsChanged) {
    io.emit("alerts-update", Array.from(alerts.values()));
  }

  if (gatewayStatus.online) {
    const hbTime = gatewayStatus.heartbeatAt ? new Date(gatewayStatus.heartbeatAt).getTime() : 0;
    const ageMs = hbTime ? Date.now() - hbTime : Infinity;

    if (ageMs >= LIMITS.gatewayOfflineAfterMs) {
      const staleSeconds = Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null;
      const timeoutSeconds = Math.round(LIMITS.gatewayOfflineAfterMs / 1000);

      gatewayStatus = {
        ...gatewayStatus,
        online: false,
        error: staleSeconds !== null
          ? `Gateway heartbeat timed out (${staleSeconds}s since last activity; limit ${timeoutSeconds}s)`
          : "No recent gateway heartbeat timestamp received",
        checkedAt: new Date().toISOString()
      };
      io.emit("gateway-update", gatewayStatus);
    }
  }
}, 5000);

// --------------------------------
// LOCATION & GATEWAY API ROUTES
// --------------------------------

app.get("/api/gateway", (req, res) => {
  res.json(gatewayStatus);
});

app.get("/api/locations", (req, res) => {
  res.json({
    locations: Array.from(locations.values())
  });
});

async function handleSaveLocation(req, res) {
  const { deviceId } = req.params;
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);

  if (!deviceId) {
    return res.status(400).json({ error: "Device ID is required" });
  }

  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    return res.status(400).json({ error: "Latitude must be a valid number between -90 and 90" });
  }

  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    return res.status(400).json({ error: "Longitude must be a valid number between -180 and 180" });
  }

  const locationEntry = {
    nodeId: deviceId,
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    updatedAt: new Date().toISOString()
  };

  locations.set(deviceId, locationEntry);
  await saveLocations();

  if (nodes.has(deviceId)) {
    const node = nodes.get(deviceId);
    node.location = locationEntry;
    io.emit("node-update", node);
  }

  res.json({
    success: true,
    location: locationEntry
  });
}

app.put("/api/locations/:deviceId", handleSaveLocation);
app.post("/api/locations/:deviceId", handleSaveLocation);

app.delete("/api/locations/:deviceId", async (req, res) => {
  const { deviceId } = req.params;

  locations.delete(deviceId);
  await saveLocations();

  if (nodes.has(deviceId)) {
    const node = nodes.get(deviceId);
    node.location = null;
    io.emit("node-update", node);
  }

  res.json({ success: true });
});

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
    alerts: Array.from(alerts.values()),
    gateway: gatewayStatus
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

  fetchAllApplicationNodes();
  fetchGatewayStatus();

  setInterval(fetchAllApplicationNodes, 30000);
  setInterval(fetchGatewayStatus, 10000);

  startTTNStream();
});
