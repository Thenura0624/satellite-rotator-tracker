# Satellite Antenna Rotator

A two-axis (azimuth / elevation) satellite antenna rotator built around an **ESP32**, with an **Electron** desktop app that predicts satellite positions (SGP4) and steers the antenna over Wi-Fi.

```
┌──────────────────────────┐   HTTP (GET, JSON)   ┌──────────────────────────┐
│  Electron desktop app    │ ───────────────────▶ │  ESP32 firmware          │
│  - TLE fetch (Celestrak) │   /target?az=&el=    │  - WebServer on port 80  │
│  - SGP4 look angles      │ ◀─────────────────── │  - 2x A4988 stepper      │
│  - maps, radar, telemetry│   status JSON        │  - 3 limit switches      │
└──────────────────────────┘                      └──────────────────────────┘
```

---

## Features

**Rotator (firmware)**
- Azimuth 0–360°, elevation 0–90°, driven by two stepper motors
- Automatic calibration on boot (limit-switch homing, steps/degree measured, not hard-coded)
- Both axes move together toward a target
- HTTP API with JSON status for every command

**Desktop app**
- Fetches current two-line element sets (2LE) from Celestrak by NORAD ID
- SGP4 propagation with `satellite.js`: azimuth, elevation, range, velocity
- **Horizon Scan**: check a whole Celestrak group (amateur, stations, weather, …) in one click and pick a satellite to track
- Offline 2D world map: ground station, sub-satellite point, past/future ground track, footprint, day/night terminator
- 3rd-person **Orbit Cam** view (satellite chase camera over a wireframe Earth)
- Sky radar, compass, virtual antenna gauges, 2-minute pointing-history charts, tracking-accuracy readout, next-pass prediction
- ESP32 IP is remembered, and the app finds the ESP32 on your LAN automatically if the saved address stops working

---

## Hardware

### Bill of materials

| Qty | Part | Notes |
|----:|------|-------|
| 1 | ESP32 development board | Any ESP32 dev board exposing the GPIOs below |
| 2 | A4988 stepper driver | One per axis |
| 2 | Stepper motor | One per axis; choose for your antenna weight and gearing |
| 3 | Limit switches (normally open) | EL home, EL 90°, AZ home |
| 1 | Motor power supply | Voltage/current to suit your motors and A4988 limits |
| 2 | 100 µF electrolytic capacitor | Across each A4988 motor supply (VMOT/GND), close to the driver |
| – | Mechanics | Antenna mount, gearing/belts, and a way to trip the switches at the right positions |

### Pin map

| Function | ESP32 GPIO |
|----------|-----------:|
| Elevation STEP | 27 |
| Elevation DIR | 26 |
| Elevation EN | 13 |
| Azimuth STEP | 33 |
| Azimuth DIR | 32 |
| Azimuth EN | 14 |
| Elevation HOME (0°) switch | 16 |
| Elevation 90° switch | 4 |
| Azimuth HOME switch | 17 |

### Wiring notes

- **Limit switches** use `INPUT_PULLUP`: wire each switch between its GPIO and **GND**. A pressed switch reads `LOW`.
- **A4988 enable** is active-low: `LOW` = motors energized, `HIGH` = disabled.
- Tie each driver's **RESET and SLEEP** pins together (or as your module requires) so the driver is awake.
- Set the A4988 **current limit** (Vref) for your motors before connecting them.
- Never connect or disconnect a motor while the driver is powered.
- Share **ground** between the ESP32, both drivers, and the motor supply.
- If a motor turns the wrong way, flip `EL_UP_DIRECTION` or `AZ_CW_DIRECTION` in the firmware.

### How calibration works

- **Elevation:** finds the 0° home switch, then travels to the 90° switch and measures the steps between them.
- **Azimuth:** finds the home switch, backs off, measures one full revolution until the switch trips again, then returns home.
- Steps-per-degree for each axis is computed from these measurements, so your gearing doesn't need to be entered anywhere.
- Safety caps stop a calibration that never finds its switch (`MAX_EL_CAL_STEPS`, `MAX_AZ_CAL_STEPS`).
- Targets are rejected with **HTTP 409** until the system is calibrated.

---

## Firmware

**File:** `firmcode.ino`

### Setup

1. Install the Arduino IDE (or PlatformIO) and the **ESP32 board package**.
2. Open `firmcode.ino`.
3. Set your Wi-Fi network name and password (`WIFI_SSID`, `WIFI_PASSWORD`).
4. Select your ESP32 board and port, then upload.
5. Open the serial monitor to see the IP address and calibration progress.

> **Do not commit Wi-Fi credentials.** Move them into a separate `secrets.h` (already listed in `.gitignore`) and `#include` it, and publish a `secrets.h.example` with placeholder values instead. If real credentials were ever committed, change the Wi-Fi password.

On boot the ESP32 connects to Wi-Fi, starts the web server, and **runs calibration automatically**. Calibration blocks the ESP32, so it won't answer HTTP requests until it finishes.

### HTTP API

All endpoints are `GET` and return the same JSON shape (`az`, `el`, `azSteps`, `elSteps`, `azMoving`, `elMoving`, `calibrated`, `homed`, `locked`, `stopped`, `message`, …).

| Endpoint | Purpose |
|----------|---------|
| `/` | Root page |
| `/status` | Current position and state |
| `/calibrate` | Run the full calibration (slow, blocking) |
| `/target?az=<deg>&el=<deg>` | Move both axes toward a target (409 if not calibrated) |
| `/moveAZ?angle=<deg>` | Move azimuth only |
| `/moveEL?angle=<deg>` | Move elevation only |
| `/home` | Return to home |
| `/stop` | Stop motion immediately |
| `/lock` | Stop motion and keep the drivers energized |
| `/unlock` | Clear the stop flag and allow movement again |

> **Security:** the API has no authentication and uses plain HTTP. Anyone on the same network can move the antenna. Run it only on a network you trust.

---

## Desktop app

### Requirements

- [Node.js](https://nodejs.org/) (current LTS)
- Windows, macOS or Linux
- Internet access (for Celestrak element sets); the world map is bundled and works offline
- The PC and the ESP32 on the **same Wi-Fi network / subnet**

### Project layout

`main.js` loads `src/index.html` and `preload.js` from its own folder, so the app expects:

```
satellite-rotator/
├── main.js             Electron main process (TLE fetch, SGP4, pass/track math, LAN info)
├── preload.js          Safe bridge exposed to the UI (contextIsolation on)
├── package.json
├── src/
│   ├── index.html      UI
│   ├── renderer.js     UI logic (map, radar, tracking, ESP32 control)
│   └── worldmap.js     Offline world map paths (generated from Natural Earth)
└── firmware/
    └── firmcode.ino
```

### Install and run

```bash
npm install
npm start
```

Dependencies: `electron` and `satellite.js`. If you don't have a `package.json` yet:

```bash
npm init -y
npm install electron satellite.js
```

Then set `"main": "main.js"` and add `"scripts": { "start": "electron ." }` in `package.json`.

### Using it

1. **Power the rotator** and wait for calibration to finish.
2. **Connect:** the app tries the saved IP first, then scans your LAN for the ESP32. You can also type the IP and press **Test Link**, or press **Auto-Discover on LAN**.
3. **Set your ground station** (latitude, longitude, altitude).
4. **Pick a satellite:** enter a NORAD ID and press **Acquire 2LE**, or use **Horizon Scan** to see what is above your horizon right now and press **Track** on one.
5. Press **Engage** to start automatic tracking. The status banner shows the system state.
6. Use **MAP / ORBIT CAM** to switch the centre view. Clicking the satellite icon on the map opens the Orbit Cam.

### Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| `ESP32 HTTP 409 - System not calibrated` | Calibration hasn't run or failed. Press **Run Calibration Sequence** and check the limit switches. |
| App can't find the ESP32 | PC and ESP32 on different networks, guest-network client isolation, or a firewall blocking port 80. Enter the IP from the serial monitor manually. |
| Commands time out during calibration | Expected. The ESP32 is blocked until calibration ends. |
| Motor turns the wrong way | Flip `EL_UP_DIRECTION` / `AZ_CW_DIRECTION` in the firmware. |
| Motor buzzes but doesn't turn | Wrong coil pairing, too little current, or `STEP_DELAY_US` too low. |
| Horizon Scan fails | No internet, or Celestrak is unreachable. |

---

## Known limitations

- The calibration progress shown in the app is a timed simulation; the firmware can't report live progress because calibration blocks the ESP32. Turning it into a non-blocking state machine would allow real progress reporting.
- The Orbit Cam uses a spherical Earth model for display, and the camera can behave oddly for an instant near the poles.
- Predictions are only as good as the element set: refetch before important passes.

## Safety

- Keep clear of the antenna while it moves; it can start moving as soon as tracking begins or calibration runs.
- Fit mechanical end stops in addition to the limit switches.
- Don't leave the rotator unattended during first-time calibration.

## Data sources and credits

- Orbital elements: [Celestrak](https://celestrak.org/)
- Orbit propagation: [satellite.js](https://github.com/shashwatak/satellite-js)
- World map: [Natural Earth](https://www.naturalearthdata.com/) via `world-atlas`
- Desktop shell: [Electron](https://www.electronjs.org/)

## License

Add a license of your choice (for example MIT) as `LICENSE`.
