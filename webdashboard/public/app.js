
const socket = io();

const nodeStore = new Map();
let currentAlerts = [];

// --------------------------------
// SOCKET CONNECTION
// --------------------------------

socket.on("connect", () => {
  document.getElementById("connectionStatus").textContent =
    "Connected to server";
});

socket.on("disconnect", () => {
  document.getElementById("connectionStatus").textContent =
    "Disconnected";
});

socket.on("initial-data", data => {
  nodeStore.clear();

  data.nodes.forEach(node => {
    nodeStore.set(node.id, node);
  });

  currentAlerts = data.alerts || [];

  renderDashboard();
});

socket.on("node-update", node => {
  nodeStore.set(node.id, node);
  renderDashboard();
});

socket.on("alerts-update", alerts => {
  currentAlerts = alerts;
  renderAlerts();
  updateStats();
});

// --------------------------------
// SAFE TEXT DISPLAY
// --------------------------------

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function number(value, digits = 2) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : "--";
}

// --------------------------------
// DASHBOARD RENDERING
// --------------------------------

function renderDashboard() {
  const container = document.getElementById("nodesContainer");

  if (nodeStore.size === 0) {
    container.innerHTML =
      '<p class="empty">Waiting for TTN uplinks...</p>';
  } else {
    container.innerHTML = Array.from(nodeStore.values())
      .map(createNodeCard)
      .join("");
  }

  renderAlerts();
  updateStats();
}

// --------------------------------
// STREETLIGHT VISUAL
// --------------------------------

function createLampSVG(tilt, lampState) {
  const angle = Math.max(-60, Math.min(60, Number(tilt) || 0));

  const lampColor =
    lampState === "ON" ? "#facc15" :
    lampState === "OFF" ? "#64748b" : "#94a3b8";

  const glow =
    lampState === "ON"
      ? "drop-shadow(0 0 9px #facc15)"
      : "none";

  return `
    <svg class="lamp-svg" viewBox="0 0 160 165">

      <defs>
        <radialGradient id="lampGlow">
          <stop offset="0%" stop-color="#facc15" stop-opacity=".5"/>
          <stop offset="100%" stop-color="#facc15" stop-opacity="0"/>
        </radialGradient>
      </defs>

      <ellipse cx="80" cy="148" rx="45" ry="7"
        fill="#334155"/>

      <g class="pole" style="transform:rotate(${angle}deg)">

        <rect x="75" y="45" width="10" height="103"
          rx="3" fill="#94a3b8"/>

        <path d="M80 48 L80 24 L120 24"
          stroke="#94a3b8" stroke-width="7"
          fill="none" stroke-linecap="round"/>

        ${
          lampState === "ON"
            ? `<ellipse cx="120" cy="32" rx="32" ry="24"
                 fill="url(#lampGlow)"/>`
            : ""
        }

        <path d="M103 23 L137 23 L145 33 L108 33 Z"
          fill="#64748b"/>

        <rect x="111" y="29" width="29" height="5"
          rx="2" fill="${lampColor}"
          style="filter:${glow}"/>

      </g>

    </svg>
  `;
}

// --------------------------------
// NODE CARD
// --------------------------------

function createNodeCard(node) {
  const s = node.sensors || {};

  const tilt = number(s.tilt);
  const online = node.online;

  const stateClass = online ? "online" : "offline";
  const stateText = online ? "ONLINE" : "OFFLINE";

  const warnings = node.warnings || [];

  const warningHTML = warnings.length
    ? `<div class="node-warning">
         ⚠ ${warnings.length} active warning(s)
       </div>`
    : "";

  return `
    <div class="node-card">

      <div class="node-header">
        <div>
          <h3>${escapeHTML(node.id)}</h3>
          <div class="node-id">
            ${escapeHTML(node.devEui || "")}
          </div>
        </div>

        <span class="status ${stateClass}">
          ${stateText}
        </span>
      </div>

      <div class="lamp-area">
        ${createLampSVG(s.tilt, node.lampState)}
      </div>

      <div style="text-align:center;margin-bottom:15px">

        <strong style="font-size:21px;
          color:${node.lampState === "ON" ? "#facc15" : "#94a3b8"}">

          ${escapeHTML(node.lampState)}

        </strong>

        <div style="font-size:12px;color:#94a3b8">
          Lamp state
        </div>

      </div>

      <div class="metrics">

        <div class="metric">
          <span>Voltage</span>
          <strong>${number(s.voltage)} V</strong>
        </div>

        <div class="metric">
          <span>Current</span>
          <strong>${number(s.current)} A</strong>
        </div>

        <div class="metric">
          <span>Power</span>
          <strong>${number(s.power)} W</strong>
        </div>

        <div class="metric">
          <span>Energy</span>
          <strong>${number(s.energy, 3)} kWh</strong>
        </div>

        <div class="metric">
          <span>Frequency</span>
          <strong>${number(s.frequency)} Hz</strong>
        </div>

        <div class="metric">
          <span>Power Factor</span>
          <strong>${number(s.powerFactor)}</strong>
        </div>

        <div class="metric">
          <span>Illuminance</span>
          <strong>${number(s.lux)} lux</strong>
        </div>

        <div class="metric">
          <span>Tilt</span>
          <strong style="color:${
            Math.abs(Number(s.tilt) || 0) > 10
              ? "#ef4444" : "#22c55e"
          }">
            ${tilt}°
          </strong>
        </div>

        <div class="metric">
          <span>RSSI</span>
          <strong>${number(node.signal?.rssi, 0)} dBm</strong>
        </div>

        <div class="metric">
          <span>SNR</span>
          <strong>${number(node.signal?.snr)} dB</strong>
        </div>

      </div>

      ${warningHTML}

      <div class="node-control">

        <button
          class="btn on-btn"
          ${!online ? "disabled" : ""}
          onclick="controlNode('${escapeHTML(node.id)}','ON')">

          ON

        </button>

        <button
          class="btn off-btn"
          ${!online ? "disabled" : ""}
          onclick="controlNode('${escapeHTML(node.id)}','OFF')">

          OFF

        </button>

      </div>

      <p style="font-size:11px;color:#94a3b8;margin-top:12px">
        Last update: ${new Date(node.lastSeen).toLocaleString()}
      </p>

      <p style="font-size:11px;color:#94a3b8;margin-top:5px">
        Command: ${escapeHTML(node.commandStatus || "IDLE")}
      </p>

    </div>
  `;
}

// --------------------------------
// STATISTICS
// --------------------------------

function updateStats() {
  const nodes = Array.from(nodeStore.values());

  document.getElementById("totalNodes").textContent =
    nodes.length;

  document.getElementById("onlineNodes").textContent =
    nodes.filter(n => n.online).length;

  document.getElementById("offlineNodes").textContent =
    nodes.filter(n => !n.online).length;

  document.getElementById("alertCount").textContent =
    currentAlerts.length;

  document.getElementById("alertCounter").textContent =
    `${currentAlerts.length} Alerts`;
}

// --------------------------------
// ALERT LIST
// --------------------------------

function renderAlerts() {
  const container = document.getElementById("alertsList");

  if (!currentAlerts.length) {
    container.innerHTML =
      '<p class="empty">✓ No active alerts detected.</p>';
    updateStats();
    return;
  }

  container.innerHTML = currentAlerts.map((alert, index) => `
    <div class="alert-item ${
      alert.severity === "critical" ? "critical" : ""
    }"
      onclick="showAlert(${index})">

      <div>
        <strong>
          ${escapeHTML(alert.parameter)} warning
        </strong>

        <small>
          Node: ${escapeHTML(alert.nodeId)}
          | Value: ${escapeHTML(alert.value)}
        </small>
      </div>

      <span>View →</span>

    </div>
  `).join("");

  updateStats();
}

// --------------------------------
// ALERT DETAILS
// --------------------------------

function showAlert(index) {
  const alert = currentAlerts[index];

  if (!alert) return;

  document.getElementById("alertDetails").innerHTML = `
    <p><strong>Node:</strong>
      ${escapeHTML(alert.nodeId)}</p>

    <p><strong>Parameter:</strong>
      ${escapeHTML(alert.parameter)}</p>

    <p><strong>Measured value:</strong>
      ${escapeHTML(alert.value)}</p>

    <p><strong>Expected threshold:</strong>
      ${escapeHTML(alert.threshold)}</p>

    <p><strong>Reason:</strong>
      ${escapeHTML(alert.message)}</p>

    <p><strong>Severity:</strong>
      ${escapeHTML(alert.severity)}</p>

    <p><strong>Detected:</strong>
      ${new Date(alert.time).toLocaleString()}</p>
  `;

  document.getElementById("alertModal").style.display =
    "flex";
}

function closeAlert() {
  document.getElementById("alertModal").style.display =
    "none";
}

// --------------------------------
// REMOTE CONTROL
// --------------------------------

async function controlNode(deviceId, command) {
  if (!confirm(`Turn ${command} ${deviceId}?`)) return;

  try {
    const response = await fetch(
      `/api/control/${encodeURIComponent(deviceId)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ command })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Control failed");
    }

    alert(data.message);

  } catch (error) {
    alert("Error: " + error.message);
  }
}

async function controlAll(command) {
  if (!confirm(`Turn ${command} all online streetlights?`)) {
    return;
  }

  try {
    const response = await fetch("/api/control-all", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ command })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Global control failed");
    }

    const successful = data.results.filter(r => r.success).length;

    alert(
      `${command} queued for ${successful} node(s). ` +
      `${data.results.length - successful} failed or offline.`
    );

  } catch (error) {
    alert("Error: " + error.message);
  }
}
