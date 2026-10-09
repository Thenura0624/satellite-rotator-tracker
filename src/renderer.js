// ============================================================
// STATE
// ============================================================

let satelliteData = null; // { norad, line1, line2, fetchedAt }

let tracking = false;
let trackingTimer = null;
let busy = false;

let wasAboveHorizon = false;
let recalibrating = false;
let stoppedFlag = false;

let espConnected = false;
let lastContactTime = null;

let lastAntAz = null;
let lastAntEl = null;
let lastCalibrated = null;

let lastTargetAz = null;
let lastTargetEl = null;
let lastSubLat = null;
let lastSubLon = null;
let lastAltKm = null;

// Which map view is active: "flat" (the 2D situation map) or "orbit" (the
// 3rd-person chase camera). Only the active one is rendered each tick.
let mapView = "flat";

let trailPoints = [];
const MAX_TRAIL_POINTS = 300;

let nextPassTimer = null;
let missionTimeouts = [];

let groundTrackFuture = null; // [[lat, lon, tOffset], ...]
let groundTrackPast = null;
let lastGroundTrackFetch = 0;

// Rolling history for the mini strip-charts
let history = []; // { t, targetAz, targetEl, antAz, antEl, err }
const HISTORY_MS = 120000;

// ============================================================
// ELEMENTS
// ============================================================

const $ = (id) => document.getElementById(id);

// ============================================================
// LOG / EVENT FEED
// ============================================================

function log(message) {
  const time = new Date().toLocaleTimeString();
  const box = $("log");
  box.textContent += `[${time}] ${message}\n`;
  box.scrollTop = box.scrollHeight;
  console.log(message);
}

// ============================================================
// CLOCK
// ============================================================

function tickClock() {
  const now = new Date();
  $("utcClock").textContent = now.toISOString().substring(11, 19);
  drawNightTerminator(now);
}

// ============================================================
// GET ESP32 IP
// ============================================================

const ESP_IP_STORAGE_KEY = "satrot.espIP";

function saveESPIP(ip) {
  try {
    localStorage.setItem(ESP_IP_STORAGE_KEY, ip);
  } catch (error) {
    // localStorage unavailable (e.g. storage disabled) — not fatal, the
    // user just has to re-enter the IP this session.
  }
}

function loadSavedESPIP() {
  try {
    const saved = localStorage.getItem(ESP_IP_STORAGE_KEY);
    if (saved) {
      $("espIP").value = saved;
      log(`Loaded saved ESP32 IP: ${saved}`);
      return true;
    }
  } catch (error) {
    // ignore
  }
  return false;
}

function getESPIP() {
  let ip = $("espIP").value.trim();
  ip = ip.replace(/^https?:\/\//, "");
  ip = ip.replace(/\/$/, "");
  if (!ip) {
    throw new Error("Enter ESP32 IP address.");
  }
  saveESPIP(ip);
  return ip;
}

// ============================================================
// ESP32 REQUEST
// ============================================================

async function espRequest(endpoint, timeoutMs = 5000) {
  const ip = getESPIP();
  const url = `http://${ip}${endpoint}`;

  log(`ESP32 → ${url}`);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `ESP32 HTTP ${response.status}${body ? " - " + body.trim() : ""}`,
      );
    }

    const text = await response.text();

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }

    espConnected = true;
    lastContactTime = new Date();
    updateConnectionUI();

    return data;
  } catch (error) {
    clearTimeout(timeout);

    espConnected = false;
    updateConnectionUI();
    updateSystemStatus();

    throw error;
  }
}

// ============================================================
// CONNECTION PANEL
// ============================================================

function updateConnectionUI() {
  const dot = $("connDot");
  const label = $("connLabel");
  const meta = $("connMeta");

  if (espConnected) {
    dot.className = "conn-dot online";
    label.textContent = "CONNECTED";
  } else {
    dot.className = "conn-dot offline";
    label.textContent = "DISCONNECTED";
  }

  meta.textContent = lastContactTime
    ? `LAST CONTACT: ${lastContactTime.toLocaleTimeString()}`
    : "LAST CONTACT: NEVER";
}

// ============================================================
// ESP32 AUTO-DISCOVERY
// ============================================================
//
// Scans the PC's own LAN subnet(s) for a device that answers
// /status with the rotator's known JSON shape. Used on startup
// (when there's no saved IP, or the saved one no longer answers)
// and via the "Auto-Discover on LAN" button.
//

let scanning = false;
let scanAbort = false;

function ipToInt(ip) {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function intToIp(int) {
  return [24, 16, 8, 0].map((shift) => (int >>> shift) & 255).join(".");
}

function candidateHosts(net) {
  const addr = ipToInt(net.address);
  const mask = ipToInt(net.netmask);
  const network = (addr & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  const hostCount = broadcast - network - 1;

  const hosts = [];

  if (hostCount > 0 && hostCount <= 1024) {
    for (let i = network + 1; i < broadcast; i++) {
      if (i !== addr) hosts.push(intToIp(i));
    }
  } else {
    // Subnet too large to scan fully in reasonable time (e.g. a /16) —
    // check a window of addresses around our own IP instead.
    for (let i = -128; i <= 128; i++) {
      const candidate = (addr + i) >>> 0;
      if (candidate !== addr) hosts.push(intToIp(candidate));
    }
  }

  return hosts;
}

async function probeCandidate(ip) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 450);

  try {
    const response = await fetch(`http://${ip}/status`, {
      method: "GET",
      signal: controller.signal,
    });

    clearTimeout(timeout);
    if (!response.ok) return null;

    const text = await response.text();

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }

    // Confirm it's actually the rotator firmware, not some other
    // device on the network that happens to answer on /status.
    if (data && "calibrated" in data && "azSteps" in data && "elSteps" in data) {
      return { ip, data };
    }
    return null;
  } catch (error) {
    clearTimeout(timeout);
    return null;
  }
}

async function scanSubnet(net) {
  const hosts = candidateHosts(net);
  const CONCURRENCY = 40;

  for (let i = 0; i < hosts.length; i += CONCURRENCY) {
    if (scanAbort) return null;

    const batch = hosts.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map((ip) => probeCandidate(ip)));
    const hit = results.find((r) => r);

    if (hit) return hit;
  }

  return null;
}

async function discoverESP32() {
  if (scanning) return false;

  scanning = true;
  scanAbort = false;

  $("discoverESP").disabled = true;
  $("connLabel").textContent = "SCANNING...";
  log("Scanning local network for the ESP32 rotator...");

  try {
    let subnets = [];
    try {
      subnets = await window.rotatorAPI.getLocalSubnets();
    } catch (error) {
      log(`SCAN ERROR: ${error.message}`);
    }

    if (!subnets || subnets.length === 0) {
      log("No active network interfaces found to scan.");
      return false;
    }

    for (const net of subnets) {
      log(`Scanning ${net.address} / ${net.netmask}...`);

      const found = await scanSubnet(net);

      if (found) {
        $("espIP").value = found.ip;
        saveESPIP(found.ip);
        applyESPStatus(found.data);

        espConnected = true;
        lastContactTime = new Date();
        updateConnectionUI();
        updateSystemStatus();

        log(`Found ESP32 rotator at ${found.ip}`);
        return true;
      }

      if (scanAbort) break;
    }

    log("No ESP32 rotator found on the local network. Enter the IP manually.");
    return false;
  } finally {
    scanning = false;
    $("discoverESP").disabled = false;
    updateConnectionUI();
  }
}

async function connectToESP32AtStartup() {
  const hadSaved = loadSavedESPIP();

  if (hadSaved) {
    const ok = await testESP();
    if (ok) return;
    log("Saved ESP32 IP did not respond — scanning the network instead.");
  }

  await discoverESP32();
}

// ============================================================
// APPLY ESP32 STATUS
// ============================================================

function applyESPStatus(result) {
  lastAntAz = Number(result.az);
  lastAntEl = Number(result.el);
  lastCalibrated = !!result.calibrated;

  $("telAntAz").textContent = `${lastAntAz.toFixed(1)}°`;
  $("telAntEl").textContent = `${lastAntEl.toFixed(1)}°`;
  $("telSteps").textContent = `${result.azSteps} / ${result.elSteps}`;
  $("telMoving").textContent =
    `${result.azMoving ? "YES" : "no"} / ${result.elMoving ? "YES" : "no"}`;
  $("telFlags").textContent =
    `${result.homed ? "yes" : "NO"} / ${result.locked ? "YES" : "no"}`;
  $("telCalibrated").textContent = result.calibrated ? "YES" : "NO";
  $("telCalibrated").style.color = result.calibrated
    ? "var(--green)"
    : "var(--red)";

  updateVirtualAntenna(lastAntAz, lastAntEl);
  updateCompass();
  updateAntMarker(lastAntAz, lastAntEl);
  updateMapAntBeam();
  updateAccuracy();
  pushHistory();
  updateSystemStatus();
}

// ============================================================
// FETCH 2LE
// ============================================================

// Shared by fetch2LE() and the Horizon Scan "Track" button — anything
// that already has a valid {norad, line1, line2} loads the same way,
// whether it came from a fresh Celestrak fetch or a cached scan result.
async function loadSatelliteFromTLE(norad, line1, line2) {
  satelliteData = {
    norad,
    line1,
    line2,
    fetchedAt: new Date(),
  };

  $("norad").value = norad;
  $("tle").textContent = `${line1}\n${line2}`;
  $("satNorad").textContent = norad;
  $("satFetchedAt").textContent = satelliteData.fetchedAt.toLocaleTimeString();

  log(`Element set loaded for NORAD ${norad}`);

  trailPoints = [];
  $("trackTrail").setAttribute("points", "");
  wasAboveHorizon = false;
  history = [];
  groundTrackFuture = null;
  groundTrackPast = null;

  $("mapSat").setAttribute("opacity", "1");

  await calculateSatellite();
  await refreshNextPass();
  await refreshGroundTrack();

  if (nextPassTimer) clearInterval(nextPassTimer);
  nextPassTimer = setInterval(refreshNextPass, 60000);
}

async function fetch2LE() {
  const norad = $("norad").value.trim();

  if (!norad) {
    log("ERROR: Enter NORAD ID.");
    alert("Enter a NORAD ID first.");
    return;
  }

  if (!/^\d+$/.test(norad)) {
    alert("NORAD ID must contain numbers only.");
    return;
  }

  $("fetchTLE").disabled = true;
  log(`Fetching 2LE for NORAD ${norad}...`);

  try {
    const result = await window.rotatorAPI.fetch2LE(norad);

    if (!result.success) {
      throw new Error(result.error);
    }

    await loadSatelliteFromTLE(result.norad, result.line1, result.line2);
  } catch (error) {
    log(`2LE ERROR: ${error.message}`);
    alert(`Could not fetch 2LE:\n${error.message}`);
  } finally {
    $("fetchTLE").disabled = false;
  }
}

// ============================================================
// CALCULATE SATELLITE
// ============================================================

async function calculateSatellite() {
  if (!satelliteData) return;

  const latitude = Number($("latitude").value);
  const longitude = Number($("longitude").value);
  const altitude = Number($("altitude").value);

  const result = await window.rotatorAPI.calculateLook({
    latitude,
    longitude,
    altitude,
    line1: satelliteData.line1,
    line2: satelliteData.line2,
    time: new Date().toISOString(),
  });

  if (!result.success) {
    log(`Calculation ERROR: ${result.error}`);
    return;
  }

  lastTargetAz = result.az;
  lastTargetEl = result.el;
  lastSubLat = result.subLat;
  lastSubLon = result.subLon;
  lastAltKm = result.altKm;

  $("telTargetAz").textContent = `${result.az.toFixed(2)}°`;
  $("telTargetEl").textContent = `${result.el.toFixed(2)}°`;
  $("telRange").textContent = `${result.rangeKm.toFixed(1)} km`;
  $("telVelocity").textContent =
    result.velocityKmS != null ? `${result.velocityKmS.toFixed(2)} km/s` : "---";

  $("satRange").textContent = `${result.rangeKm.toFixed(1)} km`;
  $("satVelocity").textContent =
    result.velocityKmS != null ? `${result.velocityKmS.toFixed(2)} km/s` : "---";
  $("satVisibility").textContent = result.visible
    ? "ABOVE HORIZON"
    : "BELOW HORIZON";
  $("satVisibility").style.color = result.visible
    ? "var(--green)"
    : "var(--dim)";

  updateSatMarker(result.az, result.el);
  updateCompass();
  updateAccuracy();
  updateMapPositions(latitude, longitude, result.subLat, result.subLon, result.rangeKm, result.altKm);

  if (mapView === "orbit") updateOrbitCam();
  pushHistory();

  return result;
}

// ============================================================
// GROUND TRACK
// ============================================================

async function refreshGroundTrack() {
  if (!satelliteData) return;

  try {
    const result = await window.rotatorAPI.groundTrack({
      line1: satelliteData.line1,
      line2: satelliteData.line2,
      time: new Date().toISOString(),
      minutesPast: 45,
      minutesFuture: 90,
      stepSeconds: 30,
    });

    if (!result.success) throw new Error(result.error);

    groundTrackPast = result.points.filter((p) => p[2] <= 0);
    groundTrackFuture = result.points.filter((p) => p[2] >= 0);

    drawGroundTrack();
    lastGroundTrackFetch = Date.now();
  } catch (error) {
    log(`GROUND TRACK ERROR: ${error.message}`);
  }
}

// ============================================================
// SEND TARGET
// ============================================================

async function sendTarget(az, el) {
  const endpoint = `/target?az=${encodeURIComponent(
    az.toFixed(2),
  )}&el=${encodeURIComponent(el.toFixed(2))}`;

  const result = await espRequest(endpoint);
  applyESPStatus(result);

  log(`Target sent: AZ ${az.toFixed(2)}°, EL ${el.toFixed(2)}°`);

  return result;
}

// ============================================================
// TEST / STATUS
// ============================================================

async function testESP() {
  try {
    const result = await espRequest("/status");
    applyESPStatus(result);
    log("ESP32 connected successfully.");
    return true;
  } catch (error) {
    log(`ESP32 ERROR: ${error.message}`);
    return false;
  }
}

async function getESPStatus() {
  try {
    const result = await espRequest("/status");
    applyESPStatus(result);
    log(`AZ=${result.az} EL=${result.el}`);
  } catch (error) {
    log(`STATUS ERROR: ${error.message}`);
  }
}

// ============================================================
// CALIBRATE ESP32 (mission sequence)
// ============================================================

const MISSION_STAGES = [
  { key: "el-home", duration: 12000 },
  { key: "el-90", duration: 10000 },
  { key: "az-home", duration: 15000 },
  { key: "az-rotation", duration: 20000 },
  { key: "finalize", duration: 4000 },
];

function setStage(key, status) {
  const el = document.querySelector(`.mission-stage[data-stage="${key}"]`);
  if (!el) return;

  el.classList.remove("active", "done", "failed");
  const icon = el.querySelector(".stage-icon");

  if (status === "active") {
    el.classList.add("active");
  } else if (status === "done") {
    el.classList.add("done");
    icon.setAttribute("data-x", "✓");
  } else if (status === "failed") {
    el.classList.add("failed");
    icon.setAttribute("data-x", "✕");
  } else {
    icon.removeAttribute("data-x");
  }
}

function resetMissionStages() {
  MISSION_STAGES.forEach((s) => setStage(s.key, "pending"));
  $("missionResult").textContent = "";
}

function showMissionOverlay() {
  resetMissionStages();
  $("missionOverlay").classList.add("active");

  missionTimeouts.forEach((id) => clearTimeout(id));
  missionTimeouts = [];

  let elapsed = 0;

  MISSION_STAGES.forEach((stage, i) => {
    missionTimeouts.push(
      setTimeout(() => {
        if (i > 0) setStage(MISSION_STAGES[i - 1].key, "done");
        setStage(stage.key, "active");
      }, elapsed),
    );
    elapsed += stage.duration;
  });
}

function finalizeMissionOverlay(success, message) {
  missionTimeouts.forEach((id) => clearTimeout(id));
  missionTimeouts = [];

  if (success) {
    MISSION_STAGES.forEach((s) => setStage(s.key, "done"));
    $("missionResult").textContent = `✓ ${message || "Calibration complete."}`;
    $("missionResult").style.color = "var(--green)";
  } else {
    const current = MISSION_STAGES.find((s) => {
      const el = document.querySelector(`.mission-stage[data-stage="${s.key}"]`);
      return !el.classList.contains("done");
    });
    if (current) setStage(current.key, "failed");

    $("missionResult").textContent = `✕ ${message || "Calibration failed."}`;
    $("missionResult").style.color = "var(--red)";
  }

  setTimeout(() => {
    $("missionOverlay").classList.remove("active");
  }, 2200);
}

async function calibrateESP({ silent = false } = {}) {
  if (recalibrating) return;

  recalibrating = true;
  stoppedFlag = false;

  const wasTracking = tracking;

  if (trackingTimer) {
    clearInterval(trackingTimer);
    trackingTimer = null;
  }

  $("calibrateESP").disabled = true;
  showMissionOverlay();
  updateSystemStatus();

  if (!silent) log("Calibration requested.");

  try {
    const result = await espRequest("/calibrate", 180000);
    applyESPStatus(result);
    finalizeMissionOverlay(true, result.message);
    log(`Calibration finished: ${result.message}`);
  } catch (error) {
    finalizeMissionOverlay(false, error.message);
    log(`CALIBRATION ERROR: ${error.message}`);
  } finally {
    $("calibrateESP").disabled = false;
    recalibrating = false;
    wasAboveHorizon = false;
    updateSystemStatus();

    if (wasTracking && tracking) {
      const seconds = Number($("interval").value);
      const interval = Math.max(1, Math.min(60, seconds || 2));
      trackingTimer = setInterval(trackCurrentSatellite, interval * 1000);
    }
  }
}

// ============================================================
// HOME / STOP
// ============================================================

async function homeESP() {
  stoppedFlag = false;

  try {
    log("Sending HOME command...");
    const result = await espRequest("/home", 60000);
    applyESPStatus(result);
    log(`HOME result: ${result.message}`);
  } catch (error) {
    log(`HOME ERROR: ${error.message}`);
  }
}

async function stopEverything() {
  stoppedFlag = true;

  if (trackingTimer) {
    clearInterval(trackingTimer);
    trackingTimer = null;
  }
  tracking = false;

  $("trackingStatus").textContent = "TRACKING HALTED (EMERGENCY STOP)";

  log("EMERGENCY STOP triggered.");
  updateSystemStatus();

  try {
    const result = await espRequest("/stop", 8000);
    applyESPStatus(result);
    log(`ESP32 STOP: ${result.message}`);
  } catch (error) {
    log(`STOP ERROR: ${error.message}`);
  }

  updateSystemStatus();
}

// ============================================================
// TRACK ONE POSITION
// ============================================================

async function trackCurrentSatellite() {
  if (!satelliteData) return;
  if (busy || recalibrating) return;

  busy = true;

  try {
    const result = await calculateSatellite();
    if (!result) return;

    if (result.el <= 0) {
      $("trackingStatus").textContent = "SATELLITE BELOW HORIZON";

      if (wasAboveHorizon) {
        log(`Satellite dropped below horizon: EL ${result.el.toFixed(2)}°`);
        wasAboveHorizon = false;

        if ($("autoRecal").checked) {
          log("Auto-recalibrating for next pass...");
          calibrateESP({ silent: true });
        }
      }
      return;
    }

    wasAboveHorizon = true;

    $("trackingStatus").textContent =
      `TRACKING AZ ${result.az.toFixed(2)}° / EL ${result.el.toFixed(2)}°`;

    await sendTarget(result.az, result.el);
  } catch (error) {
    log(`TRACKING ERROR: ${error.message}`);
  } finally {
    busy = false;
  }
}

// ============================================================
// START / STOP TRACKING
// ============================================================

async function startTracking() {
  if (!satelliteData) {
    alert("Fetch a NORAD 2LE first.");
    return;
  }

  try {
    getESPIP();
  } catch (error) {
    alert(error.message);
    return;
  }

  if (tracking) return;

  tracking = true;
  stoppedFlag = false;
  wasAboveHorizon = false;

  const seconds = Number($("interval").value);
  const interval = Math.max(1, Math.min(60, seconds || 2));

  $("trackingStatus").textContent = "TRACKING ENGAGED";
  log(`Tracking started. Interval = ${interval}s`);
  updateSystemStatus();

  await trackCurrentSatellite();

  trackingTimer = setInterval(trackCurrentSatellite, interval * 1000);
}

function stopTracking() {
  tracking = false;

  if (trackingTimer) {
    clearInterval(trackingTimer);
    trackingTimer = null;
  }

  $("trackingStatus").textContent = "TRACKING STANDBY";
  log("Tracking stopped.");
  updateSystemStatus();
}

// ============================================================
// MANUAL AZ / EL
// ============================================================

async function manualAZ() {
  const angle = Number($("manualAZ").value);
  if (!Number.isFinite(angle) || angle < 0 || angle > 360) {
    alert("AZ must be between 0 and 360.");
    return;
  }
  stoppedFlag = false;

  try {
    const result = await espRequest(`/moveAZ?angle=${encodeURIComponent(angle)}`);
    applyESPStatus(result);
    log(`Manual AZ target: ${angle}°`);
  } catch (error) {
    log(`Manual AZ ERROR: ${error.message}`);
  }
}

async function manualEL() {
  const angle = Number($("manualEL").value);
  if (!Number.isFinite(angle) || angle < 0 || angle > 90) {
    alert("EL must be between 0 and 90.");
    return;
  }
  stoppedFlag = false;

  try {
    const result = await espRequest(`/moveEL?angle=${encodeURIComponent(angle)}`);
    applyESPStatus(result);
    log(`Manual EL target: ${angle}°`);
  } catch (error) {
    log(`Manual EL ERROR: ${error.message}`);
  }
}

// ============================================================
// NEXT PASS
// ============================================================

function fmtDelta(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

async function refreshNextPass() {
  if (!satelliteData) {
    $("nextPassStatus").textContent = "NO SATELLITE LOADED";
    $("nextPassDetail").textContent = "";
    return;
  }

  const latitude = Number($("latitude").value);
  const longitude = Number($("longitude").value);
  const altitude = Number($("altitude").value);

  try {
    const result = await window.rotatorAPI.nextPass({
      latitude,
      longitude,
      altitude,
      line1: satelliteData.line1,
      line2: satelliteData.line2,
      time: new Date().toISOString(),
    });

    if (!result.success) throw new Error(result.error);

    if (!result.found) {
      $("nextPassStatus").textContent = "NO PASS IN NEXT 48H";
      $("nextPassDetail").textContent = "";
      return;
    }

    const now = Date.now();

    if (result.currentlyVisible) {
      const losMs = result.los ? new Date(result.los).getTime() - now : null;
      $("nextPassStatus").textContent =
        `VISIBLE NOW — LOS IN ${losMs !== null ? fmtDelta(losMs) : "unknown"}`;
      $("nextPassDetail").textContent =
        `Max elevation this pass: ${result.maxElevation.toFixed(1)}°`;
    } else {
      const aosMs = new Date(result.aos).getTime() - now;
      const losMs = result.los ? new Date(result.los).getTime() - now : null;
      $("nextPassStatus").textContent = `NEXT AOS IN ${fmtDelta(aosMs)}`;
      $("nextPassDetail").textContent =
        `${new Date(result.aos).toLocaleString()} · max elevation ${result.maxElevation.toFixed(1)}°` +
        (losMs !== null ? ` · duration ${fmtDelta(losMs - aosMs)}` : "");
    }
  } catch (error) {
    $("nextPassStatus").textContent = "PREDICTION FAILED";
    $("nextPassDetail").textContent = error.message;
    log(`NEXT PASS ERROR: ${error.message}`);
  }
}

// ============================================================
// HORIZON SCAN (bulk catalog visibility + pick-to-track)
// ============================================================
//
// One click: fetch an entire satellite group from Celestrak,
// check every one of them against the station's horizon, list
// whichever are currently visible (highest elevation first), and
// let the user click any result to start tracking it immediately
// — no re-fetch needed, the TLE lines are already in hand.
//

async function scanHorizonCatalog() {
  const group = $("scanGroup").value;
  const latitude = Number($("latitude").value);
  const longitude = Number($("longitude").value);
  const altitude = Number($("altitude").value);

  $("scanHorizonBtn").disabled = true;
  $("scanResults").innerHTML = "";
  $("scanStatus").textContent = `Fetching ${group} catalog and checking horizon...`;

  log(`Horizon scan: fetching "${group}" group and checking against station...`);

  try {
    const result = await window.rotatorAPI.scanHorizon({
      group,
      latitude,
      longitude,
      altitude,
      time: new Date().toISOString(),
    });

    if (!result.success) throw new Error(result.error);

    $("scanStatus").textContent =
      `${result.visible.length} of ${result.totalInGroup} satellites currently above horizon`;

    log(
      `Horizon scan: ${result.visible.length}/${result.totalInGroup} visible in "${group}" group`,
    );

    renderScanResults(result.visible);
  } catch (error) {
    $("scanStatus").textContent = `SCAN ERROR: ${error.message}`;
    log(`HORIZON SCAN ERROR: ${error.message}`);
  } finally {
    $("scanHorizonBtn").disabled = false;
  }
}

function renderScanResults(sats) {
  const box = $("scanResults");
  box.innerHTML = "";

  if (!sats || sats.length === 0) {
    box.textContent = "No satellites from this catalog are currently above horizon.";
    return;
  }

  sats.forEach((sat) => {
    const row = document.createElement("div");
    row.className = "scan-row";

    const info = document.createElement("div");
    info.innerHTML =
      `<b>${sat.name}</b><br>` +
      `<span class="meta">NORAD ${sat.norad ?? "?"} · AZ ${sat.az.toFixed(1)}° · EL ${sat.el.toFixed(1)}° · ${sat.rangeKm.toFixed(0)} km</span>`;

    const btn = document.createElement("button");
    btn.textContent = "Track";
    btn.className = "ghost";
    btn.addEventListener("click", () => {
      loadSatelliteFromTLE(sat.norad || sat.name, sat.line1, sat.line2);
      log(`Now tracking ${sat.name} (NORAD ${sat.norad ?? "?"}) from horizon scan.`);
    });

    row.appendChild(info);
    row.appendChild(btn);
    box.appendChild(row);
  });
}

// ============================================================
// WORLD MAP
// ============================================================

function geoToXY(lat, lon) {
  return {
    x: ((lon + 180) / 360) * 1000,
    y: ((90 - lat) / 180) * 500,
  };
}

function initWorldMap() {
  if (typeof WORLD_LAND_PATH !== "undefined") {
    $("mapLand").setAttribute("d", WORLD_LAND_PATH);
  }
  if (typeof WORLD_BORDERS_PATH !== "undefined") {
    $("mapBorders").setAttribute("d", WORLD_BORDERS_PATH);
  }

  const svgns = "http://www.w3.org/2000/svg";
  const g = $("mapGraticule");

  for (let lon = -180; lon <= 180; lon += 30) {
    const { x } = geoToXY(0, lon);
    const line = document.createElementNS(svgns, "line");
    line.setAttribute("x1", x);
    line.setAttribute("y1", 0);
    line.setAttribute("x2", x);
    line.setAttribute("y2", 500);
    line.setAttribute("stroke", "#0a2a2c");
    line.setAttribute("stroke-width", "0.4");
    g.appendChild(line);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const { y } = geoToXY(lat, 0);
    const line = document.createElementNS(svgns, "line");
    line.setAttribute("x1", 0);
    line.setAttribute("y1", y);
    line.setAttribute("x2", 1000);
    line.setAttribute("y2", y);
    line.setAttribute("stroke", "#0a2a2c");
    line.setAttribute("stroke-width", "0.4");
    g.appendChild(line);
  }

  // Ground station marker starts at the default lat/lon input values
  updateStationMarker();
}

function updateStationMarker() {
  const lat = Number($("latitude").value);
  const lon = Number($("longitude").value);
  const { x, y } = geoToXY(lat, lon);

  $("mapStation").setAttribute("transform", `translate(${x} ${y})`);
  $("hudStaLat").textContent = `${lat.toFixed(2)}°`;
  $("hudStaLon").textContent = `${lon.toFixed(2)}°`;
}

function greatCircleDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Approximate visibility radius (central angle) for the sub-satellite
// footprint on Earth's spherical surface — i.e. the satellite's horizon.
// Returns raw [lat, lon] points so both the flat map and the 3D orbital
// cam can reproject the same horizon circle into their own views.
function footprintPoints(lat, lon, altKm) {
  const Re = 6371;
  const cosGamma = Re / (Re + Math.max(1, altKm));
  const gammaDeg = (Math.acos(cosGamma) * 180) / Math.PI;

  const pts = [];
  for (let b = 0; b <= 360; b += 6) {
    const bearing = (b * Math.PI) / 180;
    const gamma = (gammaDeg * Math.PI) / 180;
    const lat1 = (lat * Math.PI) / 180;
    const lon1 = (lon * Math.PI) / 180;

    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(gamma) +
        Math.cos(lat1) * Math.sin(gamma) * Math.cos(bearing),
    );
    const lon2 =
      lon1 +
      Math.atan2(
        Math.sin(bearing) * Math.sin(gamma) * Math.cos(lat1),
        Math.cos(gamma) - Math.sin(lat1) * Math.sin(lat2),
      );

    let latDeg = (lat2 * 180) / Math.PI;
    let lonDeg = (((lon2 * 180) / Math.PI + 540) % 360) - 180;
    pts.push([latDeg, lonDeg]);
  }
  return pts;
}

function footprintPath(lat, lon, altKm) {
  const pts = footprintPoints(lat, lon, altKm);
  return trackToSvgPath(pts.map((p) => [p[0], p[1], 0]), true);
}

// Builds an SVG path from [lat, lon, tOffset] points, splitting into
// separate subpaths wherever the track crosses the +-180 date line so
// segments don't wrap horizontally across the whole map.
function trackToSvgPath(points, close) {
  if (!points || points.length === 0) return "";

  let d = "";
  let prevX = null;

  points.forEach((p, i) => {
    const { x, y } = geoToXY(p[0], p[1]);

    if (prevX !== null && Math.abs(x - prevX) > 500) {
      d += ` M${x.toFixed(1)},${y.toFixed(1)}`;
    } else {
      d += i === 0 ? `M${x.toFixed(1)},${y.toFixed(1)}` : ` L${x.toFixed(1)},${y.toFixed(1)}`;
    }

    prevX = x;
  });

  if (close) d += " Z";
  return d;
}

function drawGroundTrack() {
  if (groundTrackPast) {
    $("mapTrackPast").setAttribute("d", trackToSvgPath(groundTrackPast, false));
  }
  if (groundTrackFuture) {
    $("mapTrackFuture").setAttribute("d", trackToSvgPath(groundTrackFuture, false));
  }
}

function updateMapPositions(staLat, staLon, subLat, subLon, rangeKm, altKm) {
  updateStationMarker();

  if (subLat == null || subLon == null) return;

  const { x, y } = geoToXY(subLat, subLon);
  $("mapSat").setAttribute("transform", `translate(${x} ${y})`);
  $("mapSat").setAttribute("opacity", "1");

  $("hudSubLat").textContent = `${subLat.toFixed(2)}°`;
  $("hudSubLon").textContent = `${subLon.toFixed(2)}°`;
  if (altKm != null) $("hudSubAlt").textContent = `${altKm.toFixed(0)} km`;

  const groundRangeKm = greatCircleDistanceKm(staLat, staLon, subLat, subLon);
  $("hudGroundRange").textContent = `${groundRangeKm.toFixed(0)} km`;

  // Line-of-sight beam, ground station -> satellite (only meaningful when
  // both are close on the map; still drawn as a straight chord for flavor)
  const sta = geoToXY(staLat, staLon);
  const los = $("mapLos");
  const dx = Math.abs(x - sta.x);

  if (dx < 500) {
    los.setAttribute("x1", sta.x);
    los.setAttribute("y1", sta.y);
    los.setAttribute("x2", x);
    los.setAttribute("y2", y);
    los.setAttribute("opacity", "0.8");
  } else {
    los.setAttribute("opacity", "0");
  }

  updateMapAntBeam();
}

function updateMapAntBeam() {
  // Small directional tick on the station marker showing current antenna
  // azimuth, so the map itself hints at where the dish is pointed.
  if (lastAntAz == null) return;

  const lat = Number($("latitude").value);
  const lon = Number($("longitude").value);
  const { x, y } = geoToXY(lat, lon);

  const rad = (lastAntAz * Math.PI) / 180;
  const len = 22;
  const x2 = x + len * Math.sin(rad);
  const y2 = y - len * Math.cos(rad);

  const beam = $("mapAntBeam");
  beam.setAttribute("x1", x);
  beam.setAttribute("y1", y);
  beam.setAttribute("x2", x2);
  beam.setAttribute("y2", y2);
  beam.setAttribute("opacity", "0.9");
}

function updateMapFootprint(subLat, subLon, altKm) {
  if (subLat == null || altKm == null) return;
  $("mapFootprint").setAttribute("d", footprintPath(subLat, subLon, altKm));
}

// ---- Approximate day/night terminator ----

function dayOfYearUTC(date) {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  return Math.floor((date.getTime() - start) / 86400000);
}

function drawNightTerminator(date) {
  const N = dayOfYearUTC(date);
  const declDeg = 23.44 * Math.sin(((360 / 365.25) * (N - 81) * Math.PI) / 180);
  const utcHours =
    date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  let lonSun = (12 - utcHours) * 15;
  lonSun = ((lonSun + 540) % 360) - 180;

  const delta = (declDeg * Math.PI) / 180;
  const eps = 1e-6;
  const td = Math.abs(delta) < eps ? (delta >= 0 ? eps : -eps) : delta;

  const nightPole = declDeg > 0 ? -90 : 90;

  const pts = [];
  for (let lon = -180; lon <= 180; lon += 4) {
    const h = ((lon - lonSun) * Math.PI) / 180;
    const tanPhi = -Math.cos(h) / Math.tan(td);
    const phi = (Math.atan(tanPhi) * 180) / Math.PI;
    pts.push(geoToXY(phi, lon));
  }

  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  pts.slice(1).forEach((p) => (d += ` L${p.x.toFixed(1)},${p.y.toFixed(1)}`));

  const poleY = geoToXY(nightPole, 180).y;
  d += ` L1000,${poleY.toFixed(1)} L0,${poleY.toFixed(1)} Z`;

  $("mapNight").setAttribute("d", d);
}

// ---- Cursor readout ----

function initMapCursor() {
  const svg = $("worldMap");
  svg.addEventListener("mousemove", (e) => {
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * 1000;
    const py = ((e.clientY - rect.top) / rect.height) * 500;
    const lon = (px / 1000) * 360 - 180;
    const lat = 90 - (py / 500) * 180;
    $("hudCursor").textContent = `${lat.toFixed(1)}°, ${lon.toFixed(1)}°`;
  });
  svg.addEventListener("mouseleave", () => {
    $("hudCursor").textContent = "---";
  });
}

// ============================================================
// ORBITAL CHASE CAMERA (3rd-person satellite view)
// ============================================================
//
// Everything here works in a simple Earth-fixed geocentric frame
// built straight from (lat, lon, altitude) — the same sub-satellite
// data the flat map already uses. The camera sits further out than
// the satellite, on the exact same line from Earth's center through
// the satellite ("chase cam locked to the radial vector"), always
// looking back at Earth. That makes the satellite render dead-center
// every frame while Earth — and everything on it — sweeps underneath
// as the satellite genuinely orbits: no canned animation, every frame
// is a real position recomputed from the live SGP4 propagation.
//
// The sphere-horizon visibility test (dot(camPos, P) >= R^2) is the
// exact same geometry already used for ground-station line-of-sight
// elsewhere in this file — it's what decides whether a point on
// Earth's surface is on the near side (visible) or far side (culled).
//

const EARTH_R = 6371; // km, same constant used by the flat-map helpers
const ORBIT_FOCAL = 620; // projection "focal length", tuned by eye against the 1000x500 viewBox

function v3(x, y, z) { return { x, y, z }; }
function vSub(a, b) { return v3(a.x - b.x, a.y - b.y, a.z - b.z); }
function vAdd(a, b) { return v3(a.x + b.x, a.y + b.y, a.z + b.z); }
function vScale(a, s) { return v3(a.x * s, a.y * s, a.z * s); }
function vDot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
function vCross(a, b) {
  return v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
}
function vLen(a) { return Math.sqrt(vDot(a, a)); }
function vUnit(a) {
  const l = vLen(a);
  return l > 1e-9 ? vScale(a, 1 / l) : v3(0, 0, 1);
}

function geoToECEF(latDeg, lonDeg, altKm) {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const r = EARTH_R + altKm;
  return v3(
    r * Math.cos(lat) * Math.cos(lon),
    r * Math.cos(lat) * Math.sin(lon),
    r * Math.sin(lat),
  );
}

function buildChaseCamera(satECEF, backoffKm) {
  const camDir = vUnit(satECEF);
  const satDist = vLen(satECEF);
  const camDist = satDist + backoffKm;
  const camPos = vScale(camDir, camDist);
  const forward = vScale(camDir, -1); // camera looks back toward Earth's center

  let worldUp = v3(0, 0, 1);
  let right = vCross(worldUp, forward);
  if (vLen(right) < 1e-6) {
    // Satellite near a pole — the usual up vector goes degenerate, so
    // fall back to a different reference axis to keep the camera stable.
    worldUp = v3(0, 1, 0);
    right = vCross(worldUp, forward);
  }
  right = vUnit(right);
  const up = vCross(forward, right);

  return { camPos, forward, right, up, camDist, satDist, camDir };
}

// Returns null if the point is behind the camera.
function projectPoint(P, cam) {
  const rel = vSub(P, cam.camPos);
  const z = vDot(rel, cam.forward);
  if (z <= 1e-6) return null;
  return {
    x: 500 + (vDot(rel, cam.right) / z) * ORBIT_FOCAL,
    y: 250 - (vDot(rel, cam.up) / z) * ORBIT_FOCAL,
    depth: z,
  };
}

// Sphere-horizon visibility test for a point ON Earth's surface (radius
// EARTH_R): true if the camera can see it (near side), false if it's
// hidden around the back of the globe.
function surfaceVisible(P, cam) {
  return vDot(cam.camPos, P) >= EARTH_R * EARTH_R;
}

function earthLimbPoints(cam, n = 72) {
  const h = (EARTH_R * EARTH_R) / cam.camDist;
  const r = Math.sqrt(Math.max(0, EARTH_R * EARTH_R - h * h));
  const center = vScale(cam.camDir, h);
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * 2 * Math.PI;
    pts.push(
      vAdd(center, vAdd(vScale(cam.right, r * Math.cos(a)), vScale(cam.up, r * Math.sin(a)))),
    );
  }
  return pts;
}

function pathFromProjected(points3D, cam, close) {
  let d = "";
  let started = false;
  points3D.forEach((P) => {
    const sp = projectPoint(P, cam);
    if (!sp) { started = false; return; }
    d += (started ? " L" : " M") + sp.x.toFixed(1) + "," + sp.y.toFixed(1);
    started = true;
  });
  if (close && d) d += " Z";
  return d.trim();
}

// Same day/night solar math as drawNightTerminator(), reused here to
// shade the night hemisphere of the 3D globe instead of the flat map.
function solarSubPoint(date) {
  const N = dayOfYearUTC(date);
  const declDeg = 23.44 * Math.sin(((360 / 365.25) * (N - 81) * Math.PI) / 180);
  const utcHours =
    date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  let lonSun = (12 - utcHours) * 15;
  lonSun = ((lonSun + 540) % 360) - 180;
  return { declDeg, lonSun };
}

let orbitStarsInit = false;

function initOrbitCam() {
  if (orbitStarsInit) return;
  orbitStarsInit = true;

  const svgns = "http://www.w3.org/2000/svg";
  const stars = $("starfield");
  for (let i = 0; i < 140; i++) {
    const s = document.createElementNS(svgns, "circle");
    s.setAttribute("cx", (Math.random() * 1000).toFixed(1));
    s.setAttribute("cy", (Math.random() * 500).toFixed(1));
    s.setAttribute("r", (Math.random() * 1.1 + 0.2).toFixed(2));
    s.setAttribute("fill", "#9fe8e0");
    s.setAttribute("opacity", (Math.random() * 0.6 + 0.2).toFixed(2));
    stars.appendChild(s);
  }
}

function switchMapView(view) {
  mapView = view;

  const flat = view === "flat";

  $("worldMap").style.display = flat ? "" : "none";
  $("orbitCam").style.display = flat ? "none" : "";
  $("viewMapBtn").classList.toggle("active", flat);
  $("viewOrbitBtn").classList.toggle("active", !flat);
  $("mapLegend").style.display = flat ? "" : "none";

  ["hudFlatTL", "hudFlatTR", "hudFlatBL", "hudFlatBR"].forEach(
    (id) => ($(id).style.display = flat ? "" : "none"),
  );
  ["hudOrbitTL", "hudOrbitTR", "hudOrbitBL", "hudOrbitBR"].forEach(
    (id) => ($(id).style.display = flat ? "none" : ""),
  );

  $("mapPanelTitle").textContent = flat ? "Global Situation Map" : "Orbital Chase Camera";

  if (!flat) {
    initOrbitCam();
    updateOrbitCam();
  }
}

function updateOrbitCam() {
  if (mapView !== "orbit") return;
  if (lastSubLat == null || lastSubLon == null || lastAltKm == null) return;

  const altKm = Math.max(1, lastAltKm);
  const satECEF = geoToECEF(lastSubLat, lastSubLon, altKm);

  // Backoff scales with altitude so both LEO (ISS-like) and much higher
  // orbits (GEO weather sats, GPS) frame reasonably instead of either
  // filling the screen or vanishing to a dot.
  const backoffKm = Math.max(1200, altKm * 0.6);
  const cam = buildChaseCamera(satECEF, backoffKm);

  // Earth disc + atmosphere glow — radius comes straight from the limb
  // circle's own projection, so it's exactly consistent with everything
  // else drawn through the same camera.
  const limbPts = earthLimbPoints(cam);
  const limbProj = limbPts.map((p) => projectPoint(p, cam)).filter(Boolean);
  const limbRadius =
    limbProj.reduce((sum, p) => sum + Math.hypot(p.x - 500, p.y - 250), 0) /
    Math.max(1, limbProj.length);

  $("orbitEarth").setAttribute("r", limbRadius.toFixed(1));
  $("orbitAtmo").setAttribute("r", (limbRadius * 1.06).toFixed(1));

  // Graticule: meridians every 30 deg + parallels every 30 deg, with
  // each point individually tested so only the near-side arcs are drawn.
  const grid = $("orbitGrid");
  grid.innerHTML = "";
  const svgns = "http://www.w3.org/2000/svg";

  for (let lon = -180; lon < 180; lon += 30) {
    const pts = [];
    for (let lat = -80; lat <= 80; lat += 4) pts.push(geoToECEF(lat, lon, 0));
    const seg = buildVisibleSegments(pts, cam);
    seg.forEach((d) => appendPath(grid, svgns, d, "#12555a", 0.6));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const pts = [];
    for (let lon = -180; lon <= 180; lon += 4) pts.push(geoToECEF(lat, lon, 0));
    const seg = buildVisibleSegments(pts, cam);
    seg.forEach((d) => appendPath(grid, svgns, d, lat === 0 ? "#1f8c86" : "#12555a", lat === 0 ? 1 : 0.6));
  }

  // Night-side shading
  const { declDeg, lonSun } = solarSubPoint(new Date());
  const termPts = [];
  for (let lon = -180; lon <= 180; lon += 4) {
    const h = ((lon - lonSun) * Math.PI) / 180;
    const delta = (declDeg * Math.PI) / 180;
    const eps = 1e-6;
    const td = Math.abs(delta) < eps ? (delta >= 0 ? eps : -eps) : delta;
    const phi = (Math.atan(-Math.cos(h) / Math.tan(td)) * 180) / Math.PI;
    termPts.push(geoToECEF(phi, lon, 0));
  }
  const nightPoleLat = declDeg > 0 ? -85 : 85;
  for (let lon = 180; lon >= -180; lon -= 10) termPts.push(geoToECEF(nightPoleLat, lon, 0));
  $("orbitTerminator").setAttribute("d", pathFromProjected(termPts, cam, true));

  // Satellite's own horizon (footprint) reprojected onto the 3D globe —
  // this is the actual "show the satellite's horizon" feature.
  const footPts = footprintPoints(lastSubLat, lastSubLon, altKm).map((p) =>
    geoToECEF(p[0], p[1], 0),
  );
  $("orbitFootprint").setAttribute("d", pathFromProjected(footPts, cam, true));

  // Ground track, reprojected at the current altitude as an orbital arc
  if (groundTrackPast) {
    const pts = groundTrackPast.map((p) => geoToECEF(p[0], p[1], altKm));
    $("orbitTrailPast").setAttribute("points", pointsAttrFromProjected(pts, cam));
  }
  if (groundTrackFuture) {
    const pts = groundTrackFuture.map((p) => geoToECEF(p[0], p[1], altKm));
    $("orbitTrailFuture").setAttribute("points", pointsAttrFromProjected(pts, cam));
  }

  // Ground station marker (only shown when it's on the near side, i.e.
  // actually facing the satellite)
  const staLat = Number($("latitude").value);
  const staLon = Number($("longitude").value);
  const staP = geoToECEF(staLat, staLon, 0);
  const staVisible = surfaceVisible(staP, cam);
  const staProj = staVisible ? projectPoint(staP, cam) : null;

  if (staProj) {
    $("orbitStation").setAttribute("transform", `translate(${staProj.x.toFixed(1)} ${staProj.y.toFixed(1)})`);
    $("orbitStation").setAttribute("opacity", "1");
    $("hudOrbitStation").textContent = "IN VIEW";
    $("hudOrbitStation").style.color = "var(--green)";
  } else {
    $("orbitStation").setAttribute("opacity", "0");
    $("hudOrbitStation").textContent = "OUT OF VIEW";
    $("hudOrbitStation").style.color = "var(--amber)";
  }

  $("orbitSat").setAttribute("opacity", "1");
  $("orbitSatLabel").textContent = satelliteData ? `NORAD ${satelliteData.norad}` : "SAT";

  const earthAngleDeg = (Math.asin(Math.min(1, EARTH_R / cam.camDist)) * 180) / Math.PI;
  $("hudOrbitAlt").textContent = `${altKm.toFixed(0)} km`;
  $("hudOrbitCamDist").textContent = `${(cam.camDist - EARTH_R).toFixed(0)} km`;
  $("hudOrbitAngle").textContent = `${(earthAngleDeg * 2).toFixed(1)}°`;
  $("hudOrbitSubLat").textContent = `${lastSubLat.toFixed(2)}°`;
  $("hudOrbitSubLon").textContent = `${lastSubLon.toFixed(2)}°`;
}

// Splits a chain of world points into visible-only sub-paths, so a
// graticule line that dips around the back of Earth doesn't draw a
// straight line cutting through the globe.
function buildVisibleSegments(points3D, cam) {
  const segments = [];
  let current = [];

  points3D.forEach((P) => {
    if (surfaceVisible(P, cam)) {
      current.push(P);
    } else if (current.length) {
      segments.push(current);
      current = [];
    }
  });
  if (current.length) segments.push(current);

  return segments
    .filter((seg) => seg.length > 1)
    .map((seg) => pathFromProjected(seg, cam, false));
}

function appendPath(group, svgns, d, color, width) {
  if (!d) return;
  const path = document.createElementNS(svgns, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", color);
  path.setAttribute("stroke-width", width);
  group.appendChild(path);
}

function pointsAttrFromProjected(points3D, cam) {
  return points3D
    .map((P) => {
      if (!surfaceVisible(P, cam)) return null;
      const sp = projectPoint(P, cam);
      return sp ? `${sp.x.toFixed(1)},${sp.y.toFixed(1)}` : null;
    })
    .filter(Boolean)
    .join(" ");
}

// ============================================================
// SKY PLOT (radar)
// ============================================================

const SKY_CENTER = 210;
const SKY_RADIUS = 190;

function skyToXY(az, el) {
  const r = (SKY_RADIUS * (90 - Math.max(0, Math.min(90, el)))) / 90;
  const rad = (az * Math.PI) / 180;
  return {
    x: SKY_CENTER + r * Math.sin(rad),
    y: SKY_CENTER - r * Math.cos(rad),
  };
}

function initSkyPlot() {
  const grid = $("skyGrid");
  const svgns = "http://www.w3.org/2000/svg";

  [0, 30, 60].forEach((el) => {
    const r = (SKY_RADIUS * (90 - el)) / 90;
    const circle = document.createElementNS(svgns, "circle");
    circle.setAttribute("cx", SKY_CENTER);
    circle.setAttribute("cy", SKY_CENTER);
    circle.setAttribute("r", r);
    circle.setAttribute("fill", "none");
    circle.setAttribute("stroke", "#0f3a3d");
    circle.setAttribute("stroke-width", "1");
    grid.appendChild(circle);

    const label = document.createElementNS(svgns, "text");
    label.setAttribute("x", SKY_CENTER + 4);
    label.setAttribute("y", SKY_CENTER - r + 13);
    label.setAttribute("fill", "#2c5153");
    label.setAttribute("font-size", "11");
    label.textContent = `${el}°`;
    grid.appendChild(label);
  });

  [
    [SKY_CENTER, SKY_CENTER - SKY_RADIUS, SKY_CENTER, SKY_CENTER + SKY_RADIUS],
    [SKY_CENTER - SKY_RADIUS, SKY_CENTER, SKY_CENTER + SKY_RADIUS, SKY_CENTER],
  ].forEach(([x1, y1, x2, y2]) => {
    const line = document.createElementNS(svgns, "line");
    line.setAttribute("x1", x1);
    line.setAttribute("y1", y1);
    line.setAttribute("x2", x2);
    line.setAttribute("y2", y2);
    line.setAttribute("stroke", "#0a2a2c");
    line.setAttribute("stroke-width", "1");
    grid.appendChild(line);
  });

  [
    ["N", SKY_CENTER, SKY_CENTER - SKY_RADIUS - 10],
    ["E", SKY_CENTER + SKY_RADIUS + 12, SKY_CENTER + 4],
    ["S", SKY_CENTER, SKY_CENTER + SKY_RADIUS + 18],
    ["W", SKY_CENTER - SKY_RADIUS - 14, SKY_CENTER + 4],
  ].forEach(([text, x, y]) => {
    const label = document.createElementNS(svgns, "text");
    label.setAttribute("x", x);
    label.setAttribute("y", y);
    label.setAttribute("fill", "#7fd8c8");
    label.setAttribute("font-size", "15");
    label.setAttribute("font-weight", "bold");
    label.setAttribute("text-anchor", "middle");
    label.textContent = text;
    grid.appendChild(label);
  });
}

function updateSatMarker(az, el) {
  const { x, y } = skyToXY(az, el);
  const marker = $("satMarker");
  marker.setAttribute("cx", x);
  marker.setAttribute("cy", y);
  marker.setAttribute("opacity", el >= 0 ? "1" : "0");

  if (el >= 0) {
    trailPoints.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    if (trailPoints.length > MAX_TRAIL_POINTS) trailPoints.shift();
    $("trackTrail").setAttribute("points", trailPoints.join(" "));
  }
}

function updateAntMarker(az, el) {
  const { x, y } = skyToXY(az, el);
  const marker = $("antMarker");
  marker.setAttribute("cx", x);
  marker.setAttribute("cy", y);
  marker.setAttribute("opacity", "1");

  const beam = $("antBeam");
  beam.setAttribute("x2", x);
  beam.setAttribute("y2", y);
  beam.setAttribute("opacity", el >= 0 ? "0.35" : "0");
}

function clearTrail() {
  trailPoints = [];
  $("trackTrail").setAttribute("points", "");
}

// ============================================================
// COMPASS
// ============================================================

const COMPASS_CENTER = 100;
const COMPASS_RADIUS = 85;
const COMPASS_NEEDLE_LEN = 78;

function initCompass() {
  const grid = $("compassGrid");
  const svgns = "http://www.w3.org/2000/svg";
  const cx = COMPASS_CENTER;
  const cy = COMPASS_CENTER;
  const r = COMPASS_RADIUS;

  const outer = document.createElementNS(svgns, "circle");
  outer.setAttribute("cx", cx);
  outer.setAttribute("cy", cy);
  outer.setAttribute("r", r);
  outer.setAttribute("fill", "none");
  outer.setAttribute("stroke", "#0f3a3d");
  outer.setAttribute("stroke-width", "1.5");
  grid.appendChild(outer);

  for (let deg = 0; deg < 360; deg += 10) {
    const rad = (deg * Math.PI) / 180;
    const isMajor = deg % 30 === 0;
    const r1 = isMajor ? r - 10 : r - 5;
    const x1 = cx + r1 * Math.sin(rad);
    const y1 = cy - r1 * Math.cos(rad);
    const x2 = cx + r * Math.sin(rad);
    const y2 = cy - r * Math.cos(rad);

    const tick = document.createElementNS(svgns, "line");
    tick.setAttribute("x1", x1);
    tick.setAttribute("y1", y1);
    tick.setAttribute("x2", x2);
    tick.setAttribute("y2", y2);
    tick.setAttribute("stroke", isMajor ? "#1b6b6a" : "#0f3a3d");
    tick.setAttribute("stroke-width", isMajor ? "1.5" : "1");
    grid.appendChild(tick);
  }

  [
    ["N", 0],
    ["E", 90],
    ["S", 180],
    ["W", 270],
  ].forEach(([text, deg]) => {
    const rad = (deg * Math.PI) / 180;
    const lx = cx + (r - 22) * Math.sin(rad);
    const ly = cy - (r - 22) * Math.cos(rad) + 4;

    const label = document.createElementNS(svgns, "text");
    label.setAttribute("x", lx);
    label.setAttribute("y", ly);
    label.setAttribute("fill", "#7fd8c8");
    label.setAttribute("font-size", "13");
    label.setAttribute("font-weight", "bold");
    label.setAttribute("text-anchor", "middle");
    label.textContent = text;
    grid.appendChild(label);
  });
}

function updateCompass() {
  const cx = COMPASS_CENTER;
  const cy = COMPASS_CENTER;
  const r = COMPASS_NEEDLE_LEN;

  if (lastTargetAz !== null) {
    const rad = (lastTargetAz * Math.PI) / 180;
    const x = cx + r * Math.sin(rad);
    const y = cy - r * Math.cos(rad);

    const needle = $("compassTargetNeedle");
    needle.setAttribute("x2", x);
    needle.setAttribute("y2", y);
    needle.setAttribute("opacity", "1");
    $("compassTargetAz").textContent = `${lastTargetAz.toFixed(1)}°`;
  }

  if (lastAntAz !== null) {
    const rad = (lastAntAz * Math.PI) / 180;
    const x = cx + r * Math.sin(rad);
    const y = cy - r * Math.cos(rad);

    const needle = $("compassAntNeedle");
    needle.setAttribute("x2", x);
    needle.setAttribute("y2", y);
    needle.setAttribute("opacity", "1");
    $("compassAntAz").textContent = `${lastAntAz.toFixed(1)}°`;
  }
}

// ============================================================
// VIRTUAL ANTENNA
// ============================================================

function updateVirtualAntenna(az, el) {
  $("vaAzGroup").setAttribute("transform", `rotate(${az} 55 75)`);
  $("vaElGroup").setAttribute("transform", `rotate(${-el} 140 150)`);
  $("vaAz").textContent = `${az.toFixed(1)}°`;
  $("vaEl").textContent = `${el.toFixed(1)}°`;
}

// ============================================================
// TRACKING ACCURACY
// ============================================================

function computeError() {
  if (lastTargetAz === null || lastAntAz === null) return null;
  const azErr = Math.abs(((lastTargetAz - lastAntAz + 540) % 360) - 180);
  const elErr = Math.abs(lastTargetEl - lastAntEl);
  return { azErr, elErr, total: Math.sqrt(azErr * azErr + elErr * elErr) };
}

function updateAccuracy() {
  const e = computeError();

  if (!e) {
    $("accuracyValue").textContent = "--.-°";
    $("accuracyLabel").textContent = "NO DATA";
    $("accuracyBar").style.width = "0%";
    $("accuracyAzErr").textContent = "--°";
    $("accuracyElErr").textContent = "--°";
    return;
  }

  $("accuracyValue").textContent = `${e.total.toFixed(1)}°`;
  $("accuracyAzErr").textContent = `${e.azErr.toFixed(1)}°`;
  $("accuracyElErr").textContent = `${e.elErr.toFixed(1)}°`;

  let color, label;
  if (e.total < 2) {
    color = "var(--green)";
    label = "LOCKED";
  } else if (e.total < 6) {
    color = "var(--amber)";
    label = "TRACKING";
  } else {
    color = "var(--red)";
    label = "OFF TARGET";
  }

  const pct = Math.max(4, 100 - Math.min(e.total, 50) * 2);

  $("accuracyValue").style.color = color;
  $("accuracyLabel").textContent = label;
  $("accuracyBar").style.background = color;
  $("accuracyBar").style.width = `${Math.min(100, pct)}%`;
}

// ============================================================
// POINTING HISTORY (mini strip-charts)
// ============================================================

function pushHistory() {
  const now = Date.now();
  const e = computeError();

  history.push({
    t: now,
    targetAz: lastTargetAz,
    targetEl: lastTargetEl,
    antAz: lastAntAz,
    antEl: lastAntEl,
    err: e ? e.total : null,
  });

  history = history.filter((h) => now - h.t <= HISTORY_MS);
  drawCharts();
}

function seriesPath(points, tNow, valFn, vMin, vMax, w, h) {
  const pts = points.filter((p) => valFn(p) !== null && valFn(p) !== undefined);
  if (pts.length < 2) return "";

  return pts
    .map((p, i) => {
      const x = w - ((tNow - p.t) / HISTORY_MS) * w;
      const v = Math.max(vMin, Math.min(vMax, valFn(p)));
      const y = h - ((v - vMin) / (vMax - vMin)) * h;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function drawCharts() {
  const now = Date.now();

  $("chartAzTarget").setAttribute(
    "d",
    seriesPath(history, now, (p) => p.targetAz, 0, 360, 300, 70),
  );
  $("chartAzAnt").setAttribute(
    "d",
    seriesPath(history, now, (p) => p.antAz, 0, 360, 300, 70),
  );
  $("chartElTarget").setAttribute(
    "d",
    seriesPath(history, now, (p) => p.targetEl, -30, 90, 300, 70),
  );
  $("chartElAnt").setAttribute(
    "d",
    seriesPath(history, now, (p) => p.antEl, -30, 90, 300, 70),
  );
  $("chartErrLine").setAttribute(
    "d",
    seriesPath(history, now, (p) => p.err, 0, 20, 300, 50),
  );
}

// ============================================================
// SYSTEM STATUS BANNER
// ============================================================

function updateSystemStatus() {
  const banner = $("statusBanner");
  const text = $("statusBannerText");

  banner.classList.remove(
    "state-ready",
    "state-tracking",
    "state-calibrating",
    "state-notcal",
    "state-offline",
    "state-stopped",
    "pulse",
  );

  if (recalibrating) {
    banner.classList.add("state-calibrating", "pulse");
    text.textContent = "CALIBRATING";
  } else if (stoppedFlag) {
    banner.classList.add("state-stopped");
    text.textContent = "EMERGENCY STOP";
  } else if (!espConnected) {
    banner.classList.add("state-offline");
    text.textContent = "ESP32 OFFLINE";
  } else if (lastCalibrated === false) {
    banner.classList.add("state-notcal");
    text.textContent = "NOT CALIBRATED";
  } else if (tracking) {
    banner.classList.add("state-tracking", "pulse");
    text.textContent = "TRACKING SATELLITE";
  } else {
    banner.classList.add("state-ready");
    text.textContent = "SYSTEM READY";
  }
}

// ============================================================
// BUTTONS
// ============================================================

$("fetchTLE").addEventListener("click", fetch2LE);
$("scanHorizonBtn").addEventListener("click", scanHorizonCatalog);
$("testESP").addEventListener("click", testESP);
$("discoverESP").addEventListener("click", discoverESP32);
$("getESPStatus").addEventListener("click", getESPStatus);
$("calibrateESP").addEventListener("click", () => calibrateESP());
$("homeESP").addEventListener("click", homeESP);
$("stopESP").addEventListener("click", stopEverything);
$("startTracking").addEventListener("click", startTracking);
$("stopTracking").addEventListener("click", stopTracking);
$("moveAZ").addEventListener("click", manualAZ);
$("moveEL").addEventListener("click", manualEL);
$("clearTrail").addEventListener("click", clearTrail);
$("nextPassRefresh").addEventListener("click", refreshNextPass);
$("viewMapBtn").addEventListener("click", () => switchMapView("flat"));
$("viewOrbitBtn").addEventListener("click", () => switchMapView("orbit"));
$("mapSat").addEventListener("click", () => {
  if (satelliteData) switchMapView("orbit");
});
$("latitude").addEventListener("change", updateStationMarker);
$("longitude").addEventListener("change", updateStationMarker);

$("espIP").addEventListener("change", () => {
  const value = $("espIP").value.trim();
  if (value) saveESPIP(value.replace(/^https?:\/\//, "").replace(/\/$/, ""));
});

// ============================================================
// AUTO REFRESH
// ============================================================

setInterval(async () => {
  if (satelliteData) {
    const result = await calculateSatellite();
    if (result && result.altKm != null) {
      updateMapFootprint(result.subLat, result.subLon, result.altKm);
    }
  }
}, 1000);

setInterval(() => {
  if (satelliteData && Date.now() - lastGroundTrackFetch > 5 * 60 * 1000) {
    refreshGroundTrack();
  }
}, 60000);

setInterval(tickClock, 1000);

// ============================================================
// STARTUP
// ============================================================

connectToESP32AtStartup();

initWorldMap();
initMapCursor();
initSkyPlot();
initCompass();
updateSystemStatus();
tickClock();

log("Satellite Rotator application started.");
log("Enter NORAD ID and ESP32 IP address.");