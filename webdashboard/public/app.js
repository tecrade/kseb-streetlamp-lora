const socket = io();

const nodeStore = new Map();
let currentAlerts = [];
let currentGateway = null;
let currentFilter = "all";

// Map & location state
let activeLocationNodeId = null;
let isEditingLocation = false;
let leafletMap = null;
let nodeMarker = null;
let deviceMarker = null;
let routeLine = null;
let geoWatchId = null;
let currentDevicePos = null;

// --------------------------------
// SOCKET CONNECTION
// --------------------------------

socket.on("connect", () => {
  document.getElementById("connectionStatus").textContent = "Connected to server";
  document.getElementById("liveDot").classList.remove("disconnected");
});

socket.on("disconnect", () => {
  document.getElementById("connectionStatus").textContent = "Disconnected";
  document.getElementById("liveDot").classList.add("disconnected");
});

socket.on("initial-data", data => {
  nodeStore.clear();

  (data.nodes || []).forEach(node => {
    nodeStore.set(node.id, node);
  });

  currentAlerts = data.alerts || [];
  currentGateway = data.gateway || null;

  renderGateway();
  renderDashboard();
});

socket.on("nodes-sync", data => {
  (data.nodes || []).forEach(node => {
    nodeStore.set(node.id, node);
  });

  if (Array.isArray(data.alerts)) {
    currentAlerts = data.alerts;
  }

  renderDashboard();
  refreshActiveLocationModal();
});

socket.on("node-update", node => {
  nodeStore.set(node.id, node);
  renderDashboard();
  if (activeLocationNodeId === node.id) {
    refreshActiveLocationModal();
  }
});

socket.on("alerts-update", alerts => {
  currentAlerts = alerts || [];
  renderAlerts();
  updateStats();
});

socket.on("gateway-update", gateway => {
  currentGateway = gateway;
  renderGateway();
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
  if (value === null || value === undefined || value === "") return "--";
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : "--";
}

function formatTime(value) {
  if (!value) return "Never";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "Never" : d.toLocaleString();
}

// --------------------------------
// GATEWAY RENDERING
// --------------------------------

function renderGateway() {
  const gw = currentGateway;
  const idEl = document.getElementById("gatewayIdText");
  const badgeEl = document.getElementById("gatewayStatusBadge");
  const tempEl = document.getElementById("gatewayTemp");
  const protoEl = document.getElementById("gatewayProtocol");
  const trafficEl = document.getElementById("gatewayTraffic");
  const lastStatusEl = document.getElementById("gatewayLastStatus");
  const noteEl = document.getElementById("gatewayNote");

  if (!gw) {
    idEl.textContent = "Gateway: --";
    badgeEl.textContent = "UNKNOWN";
    badgeEl.className = "status offline";
    tempEl.textContent = "--";
    protoEl.textContent = "--";
    trafficEl.textContent = "0 / 0";
    lastStatusEl.textContent = "--";
    noteEl.textContent = "";
    return;
  }

  idEl.textContent = gw.id ? `Gateway ID: ${gw.id}` : "Gateway ID not configured";

  if (gw.online) {
    badgeEl.textContent = "ONLINE";
    badgeEl.className = "status online";
  } else {
    badgeEl.textContent = gw.configured ? "OFFLINE" : "UNCONFIGURED";
    badgeEl.className = "status offline";
  }

  if (gw.temperature !== null && gw.temperature !== undefined && Number.isFinite(Number(gw.temperature))) {
    const t = Number(gw.temperature);
    tempEl.textContent = `${t.toFixed(1)} °C`;
    tempEl.style.color = t >= 60 ? "#ef4444" : t >= 45 ? "#f59e0b" : "#22c55e";
  } else {
    tempEl.textContent = gw.online ? "Not reported" : "--";
    tempEl.style.color = "";
  }

  protoEl.textContent = gw.protocol || "--";
  trafficEl.textContent = `${gw.uplinks ?? 0} / ${gw.downlinks ?? 0}`;
  lastStatusEl.textContent = gw.lastStatusAt ? formatTime(gw.lastStatusAt) : "--";

  if (gw.error) {
    noteEl.textContent = gw.error;
    noteEl.className = "gateway-note error";
  } else if (gw.connectedAt) {
    noteEl.textContent = `Connected since ${formatTime(gw.connectedAt)} (checked ${formatTime(gw.checkedAt)})`;
    noteEl.className = "gateway-note";
  } else {
    noteEl.textContent = "";
    noteEl.className = "gateway-note";
  }
}

// --------------------------------
// DASHBOARD RENDERING
// --------------------------------

function setNodeFilter(filter) {
  currentFilter = filter;
  document.querySelectorAll("#nodeFilterTabs .filter-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.filter === filter);
  });
  renderNodesGrid();
}

function renderDashboard() {
  renderNodesGrid();
  renderInactiveNodes();
  renderAlerts();
  updateStats();
}

function renderNodesGrid() {
  const container = document.getElementById("nodesContainer");
  const allNodes = Array.from(nodeStore.values()).sort((a, b) =>
    String(a.id).localeCompare(String(b.id))
  );

  const filtered = allNodes.filter(node => {
    if (currentFilter === "online") return Boolean(node.online);
    if (currentFilter === "inactive") return !node.online;
    return true;
  });

  if (allNodes.length === 0) {
    container.innerHTML = '<p class="empty">Waiting for TTN application devices...</p>';
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = `<p class="empty">No ${escapeHTML(currentFilter)} nodes found.</p>`;
    return;
  }

  container.innerHTML = filtered.map(createNodeCard).join("");
}

function renderInactiveNodes() {
  const container = document.getElementById("inactiveNodesList");
  const counterEl = document.getElementById("inactiveCounter");

  const inactiveNodes = Array.from(nodeStore.values())
    .filter(node => !node.online)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));

  counterEl.textContent = `${inactiveNodes.length} Inactive`;

  if (nodeStore.size === 0) {
    container.innerHTML = '<p class="empty">Waiting for TTN application devices...</p>';
    return;
  }

  if (inactiveNodes.length === 0) {
    container.innerHTML = '<p class="empty">✓ All linked nodes are currently active.</p>';
    return;
  }

  container.innerHTML = inactiveNodes.map(node => {
    const connectivityWarning = (node.warnings || []).find(w => w.parameter === "Connectivity");
    const message = connectivityWarning?.message ||
      (node.lastSeen
        ? `Node is inactive or not connected (last seen ${formatTime(node.lastSeen)}).`
        : "Node is linked to the application but has never connected or sent an uplink.");

    return `
      <div class="inactive-item">
        <div>
          <strong>${escapeHTML(node.id)}${node.name ? ` (${escapeHTML(node.name)})` : ""}</strong>
          <small>${escapeHTML(message)}</small>
          <small>DevEUI: ${escapeHTML(node.devEui || "--")} | Last seen: ${escapeHTML(formatTime(node.lastSeen))}</small>
        </div>

        <span class="inactive-badge">
          ${node.lastSeen ? "OFFLINE" : "NEVER CONNECTED"}
        </span>
      </div>
    `;
  }).join("");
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
  const online = Boolean(node.online);

  const stateClass = online ? "online" : "offline";
  const stateText = online ? "ONLINE" : "OFFLINE";

  const warnings = node.warnings || [];
  const warningMessages = warnings
    .map(w => `<div>• <strong>${escapeHTML(w.parameter)}:</strong> ${escapeHTML(w.message)}</div>`)
    .join("");

  const warningHTML = warnings.length
    ? `<div class="node-warning">
         <div><strong>⚠ ${warnings.length} active warning(s)</strong></div>
         ${warningMessages}
       </div>`
    : "";

  const loc = node.location;
  const hasLocation = loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng));
  const encodedId = escapeHTML(node.id);

  const locationHTML = `
    <div class="node-location-box">
      <div class="node-location-coords">
        <strong>📍 ${hasLocation ? `${Number(loc.lat).toFixed(6)}, ${Number(loc.lng).toFixed(6)}` : "Location not configured"}</strong>
        <small>${hasLocation ? "Saved coordinates (click Map for live redirect)" : "Set coordinates manually or via device GPS"}</small>
      </div>
      <div class="node-location-actions">
        <button
          class="btn btn-sm info-btn"
          onclick="openLocationModal('${encodedId}', ${hasLocation ? "false" : "true"})">
          ${hasLocation ? "Map" : "Configure"}
        </button>
        ${
          hasLocation
            ? `<button class="btn btn-sm secondary-btn" onclick="openLocationModal('${encodedId}', true)">Edit</button>`
            : ""
        }
      </div>
    </div>
  `;

  return `
    <div class="node-card ${online ? "" : "inactive-card"}">

      <div class="node-header">
        <div>
          <h3>${escapeHTML(node.id)}</h3>
          ${node.name ? `<div class="node-id">${escapeHTML(node.name)}</div>` : ""}
          <div class="node-id">
            ${escapeHTML(node.devEui || "No DevEUI")}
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

          ${escapeHTML(node.lampState || "UNKNOWN")}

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
            s.tilt !== undefined && s.tilt !== null && Math.abs(Number(s.tilt) || 0) > 10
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

      ${locationHTML}

      <div class="node-control">

        <button
          class="btn on-btn"
          ${!online ? "disabled" : ""}
          onclick="controlNode('${encodedId}','ON')">

          ON

        </button>

        <button
          class="btn off-btn"
          ${!online ? "disabled" : ""}
          onclick="controlNode('${encodedId}','OFF')">

          OFF

        </button>

      </div>

      <p style="font-size:11px;color:#94a3b8;margin-top:12px">
        Last update: ${escapeHTML(formatTime(node.lastSeen))}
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

  document.getElementById("totalNodes").textContent = nodes.length;
  document.getElementById("onlineNodes").textContent = nodes.filter(n => n.online).length;
  document.getElementById("offlineNodes").textContent = nodes.filter(n => !n.online).length;
  document.getElementById("alertCount").textContent = currentAlerts.length;
  document.getElementById("alertCounter").textContent = `${currentAlerts.length} Alerts`;
}

// --------------------------------
// ALERT LIST
// --------------------------------

function renderAlerts() {
  const container = document.getElementById("alertsList");

  if (!currentAlerts.length) {
    container.innerHTML = '<p class="empty">✓ No active alerts detected.</p>';
    updateStats();
    return;
  }

  container.innerHTML = currentAlerts.map((alert, index) => `
    <div class="alert-item ${alert.severity === "critical" ? "critical" : ""}"
      onclick="showAlert(${index})">

      <div>
        <strong>
          ${escapeHTML(alert.parameter)} warning
        </strong>

        <small>
          Node: ${escapeHTML(alert.nodeId)}
          | Value: ${escapeHTML(alert.value)}
        </small>
        <small>${escapeHTML(alert.message)}</small>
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
      ${escapeHTML(formatTime(alert.time))}</p>
  `;

  document.getElementById("alertModal").style.display = "flex";
}

function closeAlert() {
  document.getElementById("alertModal").style.display = "none";
}

// --------------------------------
// POP-UP MAP, LOCATION & REDIRECTION
// --------------------------------

function setLocationBanner(message, type = "") {
  const banner = document.getElementById("locationStatusBanner");
  banner.textContent = message;
  banner.className = `location-banner ${type}`.trim();
}

function ensureMapInitialized() {
  const mapEl = document.getElementById("nodeMap");
  const fallbackEl = document.getElementById("mapFallback");

  if (typeof L === "undefined") {
    mapEl.style.display = "none";
    fallbackEl.style.display = "block";
    fallbackEl.textContent = "Interactive map tiles require Leaflet (internet connection). You can still configure coordinates and use Redirect to Maps.";
    return false;
  }

  mapEl.style.display = "block";
  fallbackEl.style.display = "none";

  if (!leafletMap) {
    leafletMap = L.map("nodeMap").setView([10.0, 76.3], 5);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors"
    }).addTo(leafletMap);

    leafletMap.on("click", e => {
      if (!isEditingLocation) return;
      const lat = Number(e.latlng.lat.toFixed(6));
      const lng = Number(e.latlng.lng.toFixed(6));
      document.getElementById("inputLat").value = lat;
      document.getElementById("inputLng").value = lng;
      updateNodeMarkerOnMap(lat, lng, `${activeLocationNodeId} (unsaved)`);
      setLocationBanner(`Selected coordinates (${lat}, ${lng}). Click "Save Location" to store.`, "warn");
    });
  }

  return true;
}

function updateNodeMarkerOnMap(lat, lng, label) {
  if (!leafletMap || !Number.isFinite(lat) || !Number.isFinite(lng)) return;

  if (!nodeMarker) {
    nodeMarker = L.marker([lat, lng]).addTo(leafletMap);
  } else {
    nodeMarker.setLatLng([lat, lng]);
  }

  nodeMarker.bindPopup(`<strong>${escapeHTML(label)}</strong><br>${lat.toFixed(6)}, ${lng.toFixed(6)}`);
  updateRouteOverlay();
}

function clearMapLayers() {
  if (nodeMarker && leafletMap) {
    leafletMap.removeLayer(nodeMarker);
    nodeMarker = null;
  }
  if (deviceMarker && leafletMap) {
    leafletMap.removeLayer(deviceMarker);
    deviceMarker = null;
  }
  if (routeLine && leafletMap) {
    leafletMap.removeLayer(routeLine);
    routeLine = null;
  }
}

function openLocationModal(nodeId, editMode = false) {
  const node = nodeStore.get(nodeId);
  if (!node) return;

  stopLiveTracking();
  activeLocationNodeId = nodeId;
  const hasLoc = Boolean(
    node.location &&
    Number.isFinite(Number(node.location.lat)) &&
    Number.isFinite(Number(node.location.lng))
  );

  isEditingLocation = editMode || !hasLoc;

  document.getElementById("inputLat").value = "";
  document.getElementById("inputLng").value = "";
  document.getElementById("locationModal").style.display = "flex";
  clearMapLayers();

  const mapReady = ensureMapInitialized();
  refreshActiveLocationModal();

  if (mapReady) {
    setTimeout(() => {
      leafletMap.invalidateSize();
      if (hasLoc) {
        leafletMap.setView([Number(node.location.lat), Number(node.location.lng)], 16);
      }
    }, 120);
  }

  // Start real-time device tracking automatically when opening a configured node's map
  if (hasLoc && !isEditingLocation) {
    startLiveTracking();
  }
}

function refreshActiveLocationModal() {
  if (!activeLocationNodeId) return;
  const node = nodeStore.get(activeLocationNodeId);
  if (!node) return;

  const hasLoc = Boolean(
    node.location &&
    Number.isFinite(Number(node.location.lat)) &&
    Number.isFinite(Number(node.location.lng))
  );

  document.getElementById("locationModalTitle").textContent = `Node Location: ${node.id}`;
  document.getElementById("locationModalSubtitle").textContent =
    `${node.online ? "ONLINE" : "OFFLINE"} • Lamp: ${node.lampState || "UNKNOWN"}${
      hasLoc ? ` • Saved: ${Number(node.location.lat).toFixed(6)}, ${Number(node.location.lng).toFixed(6)}` : ""
    }`;

  const formEl = document.getElementById("locationForm");
  const redirBar = document.getElementById("redirectionBar");
  const editToggleBtn = document.getElementById("toggleEditLocationBtn");
  const cancelBtn = document.getElementById("cancelEditLocationBtn");

  formEl.style.display = isEditingLocation ? "block" : "none";
  redirBar.style.display = hasLoc ? "flex" : "none";
  editToggleBtn.textContent = isEditingLocation ? "Hide Editor" : "Edit Location";
  editToggleBtn.style.display = hasLoc ? "inline-block" : "none";
  cancelBtn.style.display = hasLoc ? "inline-block" : "none";

  if (hasLoc) {
    const lat = Number(node.location.lat);
    const lng = Number(node.location.lng);

    if (!isEditingLocation) {
      document.getElementById("inputLat").value = lat;
      document.getElementById("inputLng").value = lng;
      updateNodeMarkerOnMap(lat, lng, node.id);
      setLocationBanner(
        `Showing saved location for ${node.id}. Real-time device tracking & map redirection ready.`,
        "success"
      );
    } else if (!document.getElementById("inputLat").value && !document.getElementById("inputLng").value) {
      document.getElementById("inputLat").value = lat;
      document.getElementById("inputLng").value = lng;
      updateNodeMarkerOnMap(lat, lng, node.id);
    }
  } else {
    if (!isEditingLocation) {
      isEditingLocation = true;
      formEl.style.display = "block";
    }
    if (!document.getElementById("inputLat").value && !document.getElementById("inputLng").value) {
      setLocationBanner(
        `No coordinates saved for ${node.id} yet. Enter coordinates, click the map, or use current device GPS.`,
        "warn"
      );
    }
  }
}

function toggleLocationEditor() {
  const node = nodeStore.get(activeLocationNodeId);
  if (!node) return;
  isEditingLocation = !isEditingLocation;

  if (isEditingLocation && node.location) {
    document.getElementById("inputLat").value = Number(node.location.lat);
    document.getElementById("inputLng").value = Number(node.location.lng);
    setLocationBanner("Edit coordinates below, click on the map, or use current device GPS.", "warn");
  }

  refreshActiveLocationModal();
}

function cancelLocationEdit() {
  const node = nodeStore.get(activeLocationNodeId);
  if (!node?.location) return;
  isEditingLocation = false;
  refreshActiveLocationModal();
  if (leafletMap) {
    leafletMap.setView([Number(node.location.lat), Number(node.location.lng)], 16);
  }
}

function useCurrentDeviceLocation() {
  if (!navigator.geolocation) {
    setLocationBanner("Geolocation is not supported by this browser.", "error");
    return;
  }

  setLocationBanner("Requesting current device location...", "warn");

  navigator.geolocation.getCurrentPosition(
    pos => {
      const lat = Number(pos.coords.latitude.toFixed(6));
      const lng = Number(pos.coords.longitude.toFixed(6));

      document.getElementById("inputLat").value = lat;
      document.getElementById("inputLng").value = lng;

      currentDevicePos = {
        lat,
        lng,
        accuracy: pos.coords.accuracy
      };

      updateNodeMarkerOnMap(lat, lng, `${activeLocationNodeId} (device GPS)`);
      if (leafletMap) {
        leafletMap.setView([lat, lng], 17);
      }

      setLocationBanner(
        `Captured device coordinates (${lat}, ${lng}, ±${Math.round(pos.coords.accuracy)}m). Click "Save Location" to save.`,
        "success"
      );
    },
    err => {
      setLocationBanner(`Could not get device location: ${err.message}`, "error");
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
  );
}

async function saveNodeLocation(event) {
  event.preventDefault();
  if (!activeLocationNodeId) return;

  const lat = Number(document.getElementById("inputLat").value);
  const lng = Number(document.getElementById("inputLng").value);

  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    setLocationBanner("Latitude must be between -90 and 90.", "error");
    return;
  }

  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    setLocationBanner("Longitude must be between -180 and 180.", "error");
    return;
  }

  try {
    const response = await fetch(`/api/locations/${encodeURIComponent(activeLocationNodeId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lat, lng })
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || "Failed to save location");
    }

    const node = nodeStore.get(activeLocationNodeId);
    if (node) {
      node.location = data.location;
      nodeStore.set(node.id, node);
    }

    isEditingLocation = false;
    renderDashboard();
    refreshActiveLocationModal();

    if (leafletMap) {
      leafletMap.setView([data.location.lat, data.location.lng], 16);
    }

    startLiveTracking();
    setLocationBanner(`Saved location for ${activeLocationNodeId} to node-locations.json.`, "success");
  } catch (error) {
    setLocationBanner(`Save failed: ${error.message}`, "error");
  }
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = deg => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDistance(meters) {
  if (!Number.isFinite(meters)) return "--";
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function updateRouteOverlay() {
  const node = nodeStore.get(activeLocationNodeId);
  const statusEl = document.getElementById("liveTrackingStatus");
  const distEl = document.getElementById("distanceDisplay");

  if (!node?.location || !currentDevicePos) {
    if (!geoWatchId) {
      distEl.textContent = "Distance: --";
    }
    return;
  }

  const nodeLat = Number(node.location.lat);
  const nodeLng = Number(node.location.lng);
  const devLat = currentDevicePos.lat;
  const devLng = currentDevicePos.lng;

  const meters = haversineMeters(devLat, devLng, nodeLat, nodeLng);
  distEl.textContent = `Distance: ${formatDistance(meters)}`;
  statusEl.textContent =
    `Device: ${devLat.toFixed(6)}, ${devLng.toFixed(6)} (±${Math.round(currentDevicePos.accuracy || 0)}m)`;

  if (leafletMap && typeof L !== "undefined") {
    if (!deviceMarker) {
      deviceMarker = L.circleMarker([devLat, devLng], {
        radius: 8,
        color: "#ffffff",
        weight: 2,
        fillColor: "#0284c7",
        fillOpacity: 1
      }).addTo(leafletMap);
    } else {
      deviceMarker.setLatLng([devLat, devLng]);
    }
    deviceMarker.bindPopup(`<strong>Your Current Device</strong><br>${devLat.toFixed(6)}, ${devLng.toFixed(6)}`);

    if (!routeLine) {
      routeLine = L.polyline([[devLat, devLng], [nodeLat, nodeLng]], {
        color: "#38bdf8",
        weight: 3,
        dashArray: "6, 8"
      }).addTo(leafletMap);
    } else {
      routeLine.setLatLngs([[devLat, devLng], [nodeLat, nodeLng]]);
    }
  }
}

function startLiveTracking() {
  const btn = document.getElementById("liveTrackToggleBtn");
  const statusEl = document.getElementById("liveTrackingStatus");

  if (!navigator.geolocation) {
    statusEl.textContent = "Geolocation not supported on this browser.";
    return;
  }

  if (geoWatchId !== null) return;

  statusEl.textContent = "Acquiring live device GPS...";
  btn.textContent = "Stop Live Update";

  geoWatchId = navigator.geolocation.watchPosition(
    pos => {
      currentDevicePos = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy
      };
      updateRouteOverlay();
    },
    err => {
      statusEl.textContent = `Live GPS unavailable: ${err.message}`;
      stopLiveTracking(false);
    },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
  );
}

function stopLiveTracking(resetStatus = true) {
  if (geoWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(geoWatchId);
    geoWatchId = null;
  }

  const btn = document.getElementById("liveTrackToggleBtn");
  const statusEl = document.getElementById("liveTrackingStatus");
  if (btn) btn.textContent = "Start Live Update";
  if (resetStatus && statusEl) statusEl.textContent = "Live tracking paused.";
}

function toggleLiveTracking() {
  if (geoWatchId !== null) {
    stopLiveTracking(true);
  } else {
    startLiveTracking();
  }
}

function fitMapToLocations() {
  if (!leafletMap || typeof L === "undefined") return;
  const node = nodeStore.get(activeLocationNodeId);
  if (!node?.location) return;

  const points = [[Number(node.location.lat), Number(node.location.lng)]];
  if (currentDevicePos) {
    points.push([currentDevicePos.lat, currentDevicePos.lng]);
  }

  if (points.length === 2) {
    leafletMap.fitBounds(L.latLngBounds(points), { padding: [45, 45] });
  } else {
    leafletMap.setView(points[0], 16);
  }
}

function redirectToMaps() {
  const node = nodeStore.get(activeLocationNodeId);
  if (!node?.location) {
    setLocationBanner("Please configure and save the node location first.", "error");
    return;
  }

  const dest = `${Number(node.location.lat)},${Number(node.location.lng)}`;
  const url = currentDevicePos
    ? `https://www.google.com/maps/dir/?api=1&origin=${currentDevicePos.lat},${currentDevicePos.lng}&destination=${dest}&travelmode=driving`
    : `https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=driving`;

  window.open(url, "_blank", "noopener,noreferrer");
}

function closeLocationModal() {
  stopLiveTracking(true);
  activeLocationNodeId = null;
  isEditingLocation = false;
  currentDevicePos = null;
  document.getElementById("locationModal").style.display = "none";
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
