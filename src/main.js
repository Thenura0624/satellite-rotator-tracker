const { app, BrowserWindow, ipcMain } = require("electron");

const satellite = require("satellite.js");

const https = require("https");

const os = require("os");

// ============================================================
// WINDOW
// ============================================================

function createWindow() {
  const win = new BrowserWindow({
    width: 1300,

    height: 900,

    webPreferences: {
      preload: require("path").join(__dirname, "preload.js"),

      contextIsolation: true,

      nodeIntegration: false,
    },
  });

  win.loadFile("src/index.html");
}

// ============================================================
// FETCH URL
// ============================================================

function fetchURL(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (response) => {
        let data = "";

        response.on("data", (chunk) => {
          data += chunk;
        });

        response.on("end", () => {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            resolve(data);
          } else {
            reject(new Error(`HTTP ${response.statusCode}`));
          }
        });
      })
      .on("error", reject);
  });
}

// ============================================================
// FETCH NORAD 2LE
// ============================================================

ipcMain.handle("fetch-2le", async (event, noradID) => {
  try {
    const id = String(noradID).trim();

    if (!/^\d+$/.test(id)) {
      throw new Error("NORAD ID must contain numbers only.");
    }

    console.log("Fetching NORAD:", id);

    const url = `https://celestrak.org/NORAD/elements/gp.php?CATNR=${id}&FORMAT=2LE`;

    const data = await fetchURL(url);

    const lines = data
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const line1 = lines.find((line) => line.startsWith("1 "));

    const line2 = lines.find((line) => line.startsWith("2 "));

    if (!line1 || !line2) {
      throw new Error("Could not find a valid 2LE for this NORAD ID.");
    }

    // Validate TLE
    satellite.twoline2satrec(line1, line2);

    return {
      success: true,

      norad: id,

      line1,

      line2,
    };
  } catch (error) {
    console.error("2LE error:", error);

    return {
      success: false,

      error: error.message,
    };
  }
});

// ============================================================
// SCAN HORIZON (bulk catalog visibility check)
// ============================================================
//
// Fetches an entire satellite group from Celestrak in one request
// (FORMAT=TLE gives name + 2LE per satellite), propagates every
// one of them for the requested time, and returns only the ones
// currently above the station's horizon, sorted highest-first.
// ============================================================

const SATELLITE_GROUPS = [
  "amateur",
  "stations",
  "weather",
  "visual",
  "cubesat",
  "gps-ops",
  "starlink",
  "active",
];

function parseTleGroup(raw) {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const sats = [];

  for (let i = 0; i + 2 < lines.length; i += 3) {
    const name = lines[i];
    const line1 = lines[i + 1];
    const line2 = lines[i + 2];

    if (!line1.startsWith("1 ") || !line2.startsWith("2 ")) {
      // Misaligned entry (shouldn't normally happen with FORMAT=TLE) —
      // skip just this one line rather than the whole file.
      i -= 2;
      continue;
    }

    sats.push({ name, line1, line2 });
  }

  return sats;
}

ipcMain.handle("scan-horizon", async (event, payload) => {
  try {
    const group = String(payload.group || "amateur").toLowerCase();

    if (!SATELLITE_GROUPS.includes(group)) {
      throw new Error(`Unknown satellite group "${group}".`);
    }

    const lat = Number(payload.latitude);

    const lon = Number(payload.longitude);

    const height = Number(payload.altitude);

    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new Error("Invalid latitude.");
    }

    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error("Invalid longitude.");
    }

    const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=TLE`;

    const raw = await fetchURL(url);

    const sats = parseTleGroup(raw);

    if (sats.length === 0) {
      throw new Error("Celestrak returned no satellites for this group.");
    }

    const time = payload.time ? new Date(payload.time) : new Date();

    const observerGd = {
      longitude: satellite.degreesToRadians(lon),

      latitude: satellite.degreesToRadians(lat),

      height: height / 1000,
    };

    const gmst = satellite.gstime(time);

    const visible = [];

    for (const sat of sats) {
      try {
        const satrec = satellite.twoline2satrec(sat.line1, sat.line2);

        const pv = satellite.propagate(satrec, time);

        if (!pv.position) continue;

        const ecf = satellite.eciToEcf(pv.position, gmst);

        const look = satellite.ecfToLookAngles(observerGd, ecf);

        const el = satellite.radiansToDegrees(look.elevation);

        if (el <= 0) continue;

        let az = satellite.radiansToDegrees(look.azimuth);

        az = (az + 360) % 360;

        const noradMatch = sat.line1.match(/^1 (\d+)/);

        visible.push({
          name: sat.name,

          norad: noradMatch ? noradMatch[1] : null,

          line1: sat.line1,

          line2: sat.line2,

          az,

          el,

          rangeKm: look.rangeSat,
        });
      } catch (error) {
        // Skip individual satellites with malformed/decayed elements
        // rather than failing the whole scan.
        continue;
      }
    }

    visible.sort((a, b) => b.el - a.el);

    return {
      success: true,

      group,

      totalInGroup: sats.length,

      visible,
    };
  } catch (error) {
    return {
      success: false,

      error: error.message,
    };
  }
});

// ============================================================
// CALCULATE SATELLITE POSITION
// ============================================================

ipcMain.handle("calculate-look", async (event, payload) => {
  try {
    const lat = Number(payload.latitude);

    const lon = Number(payload.longitude);

    const height = Number(payload.altitude);

    const line1 = payload.line1;

    const line2 = payload.line2;

    const time = payload.time ? new Date(payload.time) : new Date();

    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new Error("Invalid latitude.");
    }

    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error("Invalid longitude.");
    }

    if (!Number.isFinite(height)) {
      throw new Error("Invalid altitude.");
    }

    const satrec = satellite.twoline2satrec(line1, line2);

    const positionAndVelocity = satellite.propagate(satrec, time);

    const positionEci = positionAndVelocity.position;

    if (!positionEci) {
      throw new Error("Could not calculate satellite position.");
    }

    const gmst = satellite.gstime(time);

    const positionEcf = satellite.eciToEcf(positionEci, gmst);

    const observerGd = {
      longitude: satellite.degreesToRadians(lon),

      latitude: satellite.degreesToRadians(lat),

      height: height / 1000,
    };

    const lookAngles = satellite.ecfToLookAngles(observerGd, positionEcf);

    let az = satellite.radiansToDegrees(lookAngles.azimuth);

    const el = satellite.radiansToDegrees(lookAngles.elevation);

    az = (az + 360) % 360;

    const rangeKm = lookAngles.rangeSat;

    const geodetic = satellite.eciToGeodetic(positionEci, gmst);

    let subLon = satellite.radiansToDegrees(geodetic.longitude);

    subLon = ((subLon + 540) % 360) - 180;

    const subLat = satellite.radiansToDegrees(geodetic.latitude);

    const altKm = geodetic.height;

    const velocityEci = positionAndVelocity.velocity;

    const velocityKmS = velocityEci
      ? Math.sqrt(velocityEci.x ** 2 + velocityEci.y ** 2 + velocityEci.z ** 2)
      : null;

    return {
      success: true,

      az,

      el,

      rangeKm,

      velocityKmS,

      subLat,

      subLon,

      altKm,

      visible: el > 0,

      utc: time.toISOString(),
    };
  } catch (error) {
    return {
      success: false,

      error: error.message,
    };
  }
});

// ============================================================
// PREDICT NEXT PASS
// ============================================================
//
// Coarse forward scan (30s steps, up to 48h) to find the next
// AOS/LOS window, then a fine refinement pass (2s steps) around
// the coarse AOS/LOS to sharpen the times. If the satellite is
// already above the horizon at the requested start time, AOS is
// reported as that start time and the scan looks for the LOS
// that ends the current pass.
// ============================================================

function elevationAtTime(satrec, observerGd, date) {
  const pv = satellite.propagate(satrec, date);

  if (!pv.position) return null;

  const gmst = satellite.gstime(date);

  const ecf = satellite.eciToEcf(pv.position, gmst);

  const look = satellite.ecfToLookAngles(observerGd, ecf);

  return satellite.radiansToDegrees(look.elevation);
}

function scanForPass(satrec, observerGd, startTime, stepSeconds, maxHours) {
  const maxSteps = Math.floor((maxHours * 3600) / stepSeconds);

  let prevEl = elevationAtTime(satrec, observerGd, startTime);

  if (prevEl === null) return null;

  let visible = prevEl > 0;

  let aosTime = visible ? new Date(startTime) : null;

  let losTime = null;

  let maxEl = prevEl;

  let t = new Date(startTime);

  for (let i = 1; i <= maxSteps && !losTime; i++) {
    t = new Date(startTime.getTime() + i * stepSeconds * 1000);

    const el = elevationAtTime(satrec, observerGd, t);

    if (el === null) continue;

    if (!visible && prevEl <= 0 && el > 0) {
      visible = true;

      aosTime = new Date(t);

      maxEl = el;
    } else if (visible) {
      if (el > maxEl) maxEl = el;

      if (prevEl > 0 && el <= 0) {
        losTime = new Date(t);
      }
    }

    prevEl = el;
  }

  return {
    currentlyVisible: elevationAtTime(satrec, observerGd, startTime) > 0,

    aos: aosTime,

    los: losTime,

    maxEl,
  };
}

ipcMain.handle("next-pass", async (event, payload) => {
  try {
    const lat = Number(payload.latitude);

    const lon = Number(payload.longitude);

    const height = Number(payload.altitude);

    const line1 = payload.line1;

    const line2 = payload.line2;

    const startTime = payload.time ? new Date(payload.time) : new Date();

    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new Error("Invalid latitude.");
    }

    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error("Invalid longitude.");
    }

    const satrec = satellite.twoline2satrec(line1, line2);

    const observerGd = {
      longitude: satellite.degreesToRadians(lon),

      latitude: satellite.degreesToRadians(lat),

      height: height / 1000,
    };

    const coarse = scanForPass(satrec, observerGd, startTime, 30, 48);

    if (!coarse) {
      throw new Error("Could not propagate satellite for pass prediction.");
    }

    if (!coarse.aos && !coarse.currentlyVisible) {
      return {
        success: true,

        found: false,

        message: "No pass found in the next 48 hours.",
      };
    }

    // Refine AOS/LOS with a finer step, scanning a window around
    // each coarse estimate.
    let refinedAos = coarse.aos;

    let refinedLos = coarse.los;

    if (coarse.aos && !coarse.currentlyVisible) {
      const window = new Date(coarse.aos.getTime() - 60000);

      const fine = scanForPass(satrec, observerGd, window, 2, 1 / 30);

      if (fine && fine.aos) refinedAos = fine.aos;
    }

    if (coarse.los) {
      const window = new Date(coarse.los.getTime() - 60000);

      const fine = scanForPass(satrec, observerGd, window, 2, 1 / 30);

      if (fine && fine.los) refinedLos = fine.los;
    }

    return {
      success: true,

      found: true,

      currentlyVisible: coarse.currentlyVisible,

      aos: refinedAos ? refinedAos.toISOString() : null,

      los: refinedLos ? refinedLos.toISOString() : null,

      maxElevation: coarse.maxEl,
    };
  } catch (error) {
    return {
      success: false,

      error: error.message,
    };
  }
});

// ============================================================
// GROUND TRACK
// ============================================================
//
// Sub-satellite points from `minutesPast` before to
// `minutesFuture` after the requested time. Returned as
// [lat, lon, tOffsetSeconds] triples.
//

ipcMain.handle("ground-track", async (event, payload) => {
  try {
    const satrec = satellite.twoline2satrec(payload.line1, payload.line2);

    const now = payload.time ? new Date(payload.time) : new Date();

    const minutesPast = Number(payload.minutesPast ?? 45);

    const minutesFuture = Number(payload.minutesFuture ?? 90);

    const stepSeconds = Number(payload.stepSeconds ?? 30);

    const points = [];

    for (let s = -minutesPast * 60; s <= minutesFuture * 60; s += stepSeconds) {
      const date = new Date(now.getTime() + s * 1000);

      const pv = satellite.propagate(satrec, date);

      if (!pv.position) continue;

      const g = satellite.eciToGeodetic(pv.position, satellite.gstime(date));

      let lon = satellite.radiansToDegrees(g.longitude);

      lon = ((lon + 540) % 360) - 180;

      points.push([satellite.radiansToDegrees(g.latitude), lon, s]);
    }

    return { success: true, points };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ============================================================
// LOCAL SUBNETS (for ESP32 auto-discovery)
// ============================================================
//
// The renderer has no access to networking info (nodeIntegration
// is off), so it asks the main process for the PC's own LAN
// address + netmask on each active interface. The renderer then
// scans that subnet itself for the rotator.
// ============================================================

ipcMain.handle("get-local-subnets", async () => {
  try {
    const interfaces = os.networkInterfaces();
    const subnets = [];

    Object.values(interfaces).forEach((ifaceList) => {
      (ifaceList || []).forEach((iface) => {
        if (iface.family === "IPv4" && !iface.internal) {
          subnets.push({ address: iface.address, netmask: iface.netmask });
        }
      });
    });

    return subnets;
  } catch (error) {
    return [];
  }
});

// ============================================================
// ELECTRON
// ============================================================

app.whenReady().then(() => {
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
