// override: true so .env actually wins over the `Environment=` lines in
// digitalpool-camera.service. dotenv's default is to leave any variable already
// present in process.env alone, which made the unit's Environment=CAMERA_DEVICE
// authoritative and every .env edit a silent no-op — the opposite of what the
// README documents, and it cost two days of debugging when a camera's node
// number changed and .env could not be pointed at the new one.
require("dotenv").config({ override: true });
const cameraDevices = require("./cameraDevices");
const express = require("express");
const http = require("http");
const socketIO = require("socket.io");
const session = require("express-session");
const { spawn, exec, execSync } = require("child_process");
const { promisify } = require("util");
const execAsync = promisify(exec);
const fsSync = require("fs");
const path = require("path");
const os = require("os");
const CameraController = require("./cameraController");
const StreamController = require("./streamController");
const WifiManager = require("./wifiManager");
const BleBridge   = require("./bleBridge");
const authManager = require("./authManager");
const { RecordingManager, safeRecordingName } = require("./recordingManager");
const { registerRestreamRoutes, removeLegacyAccounts } = require("./restream");
const { StreamAudience } = require("./streamAudience");
const { AlertMailer } = require("./alertMailer");
const { callDigitalPoolFunction } = require("./digitalpoolApi");
const subscriptionManager = require("./subscriptionManager");
const { SoftwareUpdater, install: installSoftware } = require("./softwareUpdate");
const connectivity = require("./connectivity");
const { BoxHeartbeat } = require("./boxHeartbeat");
const { BoxCommands } = require("./boxCommands");
const { BoxSignal } = require("./boxSignal");
const { HdmiOutput, hdmiTapSocket } = require("./hdmiOutput");
const { MEDIAMTX_API_TOKEN, MEDIAMTX_AUTH, MEDIAMTX_AUTH_HEADERS } = require("./mediamtxApi");

// HDMI ports → cameras: each port can show one camera's composited frames
// (overlays drawn, before encoding). See hdmiOutput.js / hdmi-output.py.
const hdmiOutput = new HdmiOutput();

// Local match recording, armed by a remote RTSP reader (i.e. Wowza pulling).
// Paths match streamController.js:67 — camera 1 publishes to `live`, camera 2
// to `live2`. Watching a path nothing publishes to is free: no reader, no
// recording, so camera 2 being absent needs no special case.
const recordingManager = new RecordingManager([
  { path: "live",  label: "cam1", streamId: 1 },
  { path: "live2", label: "cam2", streamId: 2 },
]);

// Whether anything is actually receiving each camera's stream. Only the local
// overlay renderer uses it, and only to decide whether an Ad Center ad it drew
// counts as an impression. Both helpers it leans on are hoisted declarations,
// so installing the callbacks here, above their definitions, is safe.
const streamAudience = new StreamAudience({
  get: (apiPath) => mediamtxGet(apiPath),
  cameras: () => [
    { index: 1, controller: streamController },
    { index: 2, controller: streamController2 },
  ]
    .filter((c) => c.controller)
    .map((c) => ({
      index: c.index,
      path: c.controller.mediamtxPathName,
      protocol: (c.controller.streamConfig && c.controller.streamConfig.protocol) || "",
      streaming: !!c.controller.isStreaming,
    })),
  onChange: (index) => syncOverlayStreamLive(index),
});

// Graphics overlay producer.
//
// This is overlayProducer, not puppeteerOverlay directly: it presents the same
// interface and picks between the headless-Chromium renderer and the local Skia
// renderer (overlayRenderer.js), falling back to the browser for any overlay the
// local one cannot draw faithfully. OVERLAY_ENGINE controls it and defaults to
// "chromium", so behaviour here is unchanged until that is set to "auto".
// The variable keeps its old name because every call site below is unchanged.
let PuppeteerOverlay = null;
try {
  PuppeteerOverlay = require("./overlayProducer");
  console.log(`✅ Overlay producer loaded (engine: ${PuppeteerOverlay.ENGINE}${PuppeteerOverlay.SHADOW ? ", shadow on" : ""})`);
} catch (err) {
  console.log("ℹ️  Overlay producer not available:", err.message);
}

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

const PORT = process.env.PORT || 3000;

// ── Input checks for camera sources (2026-12-24 hardening) ────────────────────
// A device path reaches shell commands (`v4l2-ctl -d ${dev}`, udevadm, fuser),
// and source URLs / NDI names reach GStreamer pipeline descriptions, where a
// `!` starts a new element. Before these checks, `"device":"/dev/video0;cmd"`
// ran cmd as dp — and again on every boot, since the source is saved.
const SAFE_DEVICE_RE = /^\/dev\/(video\d{1,3}|v4l\/by-(id|path)\/[A-Za-z0-9:._+-]+)$/;
function isSafeDevicePath(dev) {
  return typeof dev === "string" && SAFE_DEVICE_RE.test(dev);
}
function isSafeStreamUrl(url, schemes) {
  if (typeof url !== "string" || url.length > 2048) return false;
  // URLs only reach GStreamer pipeline text (never a shell), where whitespace,
  // quotes and `!` are what can break out; a URL with any of them never worked
  // as a source anyway. `$ & ;` stay allowed — camera passwords use them.
  if (/[\s"'`!\\]/.test(url)) return false;
  try { return schemes.includes(new URL(url).protocol.replace(/:$/, "")); } catch (_) { return false; }
}
function isSafeNdiName(name) {
  return typeof name === "string" && name.length <= 256 && !/["'`!\\\n\r\0]/.test(name);
}
function isSafeSavedSource(s) {
  if (!s || typeof s !== "object") return false;
  if (s.type === "usb")  return !s.device || isSafeDevicePath(s.device);
  if (s.type === "rtsp") return isSafeStreamUrl(s.rtspUrl, ["rtsp", "rtsps"]);
  if (s.type === "rtmp") return isSafeStreamUrl(s.rtmpUrl, ["rtmp", "rtmps"]);
  if (s.type === "ndi")  return isSafeNdiName(s.ndiName);
  return true;
}

/**
 * Assign a device to each camera slot.
 *
 * `/dev/videoN` numbers are reassigned by any uvcvideo re-probe, with no USB
 * disconnect to signal it, so a configured `/dev/videoN` can end up naming a
 * metadata node, the other camera, or nothing. Discovery is therefore the
 * default and CAMERA_DEVICE / CAMERA_DEVICE_2 are optional overrides, ignored
 * (loudly) when they do not name a present, unclaimed capture device.
 *
 * resolveSlots() guarantees the two slots never receive the same device. That
 * matters more than it sounds: two slots on one camera puts the app in an
 * unbreakable loop, each slot's cleanup killing the other's idle preview. The
 * old hardcoded /dev/video0 and /dev/video2 defaults made it impossible by
 * construction, and that property has to be kept deliberately now.
 */
/**
 * The USB device a slot's persisted source names, read before the controllers
 * are built.
 *
 * The saved source is the operator's own choice, so it must be what the slot
 * resolves to — not something applied afterwards. Resolving the slot to an
 * auto-detected path and then switching to the saved one meant constructing the
 * controllers on one path and immediately re-pointing them at a second path for
 * the same physical camera, because a by-path and a by-id string for one camera
 * compare unequal. That re-point re-ran camera-control discovery over USB for
 * nothing. Feeding the saved device into resolveSlots() instead makes the later
 * restore a no-op for USB sources.
 *
 * Deliberately a bare read, duplicating a little of loadCameraSource(): that
 * function and its file constants are defined ~2600 lines below, after the
 * controllers, and moving them up is a bigger change than this needs.
 */
function _savedUsbDevice(slot) {
  const file = path.join(__dirname, slot === 2 ? "camera-source-2.json" : "camera-source.json");
  try {
    const saved = JSON.parse(fsSync.readFileSync(file, "utf8"));
    return saved && saved.type === "usb" && saved.device && isSafeDevicePath(saved.device) ? saved.device : null;
  } catch (_) {
    return null; // absent or unparseable — fall through to env / auto-detect
  }
}

// Preference order per slot: the persisted source, then the env override, then
// discovery. All three go through one exclusivity pass.
const _slotAssignment = cameraDevices.resolveSlots([1, 2], (slot) =>
  _savedUsbDevice(slot) ||
  (slot === 2 ? process.env.CAMERA_DEVICE_2 : process.env.CAMERA_DEVICE)
);

function _slotDevice(slot, legacyDefault, takenByOtherSlot) {
  const { device, reason } = _slotAssignment.get(slot);
  if (device) {
    console.log(`📷 [Cam${slot}] ${device} (${reason})`);
    return device;
  }
  // No camera for this slot. Fall back to the legacy node only when it cannot
  // collide with the other slot — a colliding placeholder is worse than no
  // device at all, because the camera-present checks correctly report an empty
  // or absent path as absent instead of starting a fight over a real one.
  // Checked with sameDevice(), not string equality: the other slot may hold a
  // by-path symlink that resolves to this very node, which compares unequal.
  const placeholder =
    legacyDefault && !cameraDevices.sameDevice(legacyDefault, takenByOtherSlot) ? legacyDefault : "";
  console.warn(`⚠️  [Cam${slot}] no camera assigned (${reason})${placeholder ? ` — using ${placeholder} until one appears` : ""}`);
  return placeholder;
}

const CAMERA_DEVICE   = _slotDevice(1, "/dev/video0", null);
const CAMERA_DEVICE_2 = _slotDevice(2, "/dev/video2", CAMERA_DEVICE);
const DEFAULT_AP_IP = process.env.AP_IP || "192.168.50.1";
const HOTSPOT_SUBNET = process.env.HOTSPOT_SUBNET || "192.168.50.";

// ── Session middleware ────────────────────────────────────────────────────────
// Use SESSION_SECRET from .env; fall back to a random secret (regenerated each
// restart — existing sessions are invalidated on restart, which is acceptable
// for an embedded device).  Set SESSION_SECRET in .env for persistence.
const sessionMiddleware = session({
  secret:            process.env.SESSION_SECRET || require("crypto").randomBytes(32).toString("hex"),
  resave:            false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    maxAge:   24 * 60 * 60 * 1000, // 24 hours
    sameSite: "lax",
  },
});
app.use(sessionMiddleware);

// Share the session with Socket.IO so we can check auth on WS connections
io.use((socket, next) => sessionMiddleware(socket.request, socket.request.res || {}, next));

// ── Auth guard helpers ────────────────────────────────────────────────────────
// File extensions that are always served publicly (CSS, JS, images).
// Protecting them gains nothing because they contain no sensitive data.
const PUBLIC_EXTENSIONS = new Set([".css", ".js", ".png", ".jpg", ".jpeg", ".svg", ".ico", ".woff", ".woff2", ".map"]);

const _bareIp = (ip) => String(ip || "").replace(/^::ffff:/, "");

/**
 * Requests from a client on the box's own WiFi hotspot skip authentication, so
 * venue staff joining the AP reach the interface without credentials.
 *
 * Both ends of the connection must be the hotspot (2026-12-24 hardening). The
 * old test was `remoteAddress.includes("192.168.50.")`, which made every client
 * admin on any venue LAN that happens to use 192.168.50.0/24 (the default on
 * ASUS routers), and stayed on under BLE onboarding, where no hotspot exists.
 * Now the client must sit in the hotspot subnet AND have reached us at the AP's
 * own address, which only exists while the AP is up. Checking the client end
 * too stops a LAN host that routes to 192.168.50.1 through our wired address.
 * Takes an http.IncomingMessage — an Express req or socket.request.
 */
function isHotspotRequest(req) {
  const sock = req.socket || req.connection;
  if (!sock) return false;
  return _bareIp(sock.localAddress) === DEFAULT_AP_IP
      && _bareIp(sock.remoteAddress).startsWith(HOTSPOT_SUBNET);
}

function requireAuth(req, res, next) {
  // MediaMTX auth hook — called from localhost by MediaMTX, never needs a session
  if (req.path === "/api/mediamtx/auth") return next();
  // Health-check — used by the update poller to detect when the server is back up
  if (req.path === "/api/status") return next();
  // Reachability probe — the mobile app asks this before opening the web UI,
  // which is necessarily before it has a session (§10 step 5).
  if (req.path === "/api/ping") return next();

  if (isHotspotRequest(req))          return next();   // hotspot bypass
  if (req.session && req.session.user) return next();  // logged-in session

  const ext = path.extname(req.path);
  if (ext && PUBLIC_EXTENSIONS.has(ext)) return next(); // safe static assets

  // Unauthenticated
  if (req.path.startsWith("/api/") || req.path.startsWith("/video/")) {
    return res.status(401).json({ error: "Unauthorized", redirect: "/login" });
  }
  return res.redirect("/login");
}

// ── Camera 1 ─────────────────────────────────────────────────────────────────
const camera = new CameraController(CAMERA_DEVICE, { controllerId: 1 });
let cameraInitialized = false;
let cameraFormat = 'mjpeg'; // 'mjpeg' (OBSBOT etc.) or 'yuyv' (YUYV-only cameras)
const streamController = new StreamController(CAMERA_DEVICE, { streamId: 1 });

// ── Camera 2 ─────────────────────────────────────────────────────────────────
// Camera 2 is optional.  If CAMERA_DEVICE_2 is not connected the controller
// still initialises but commands will fail gracefully until a device appears.
const camera2 = new CameraController(CAMERA_DEVICE_2, { controllerId: 2 });
let cameraInitialized2 = false;
let cameraFormat2 = 'mjpeg';
const streamController2 = new StreamController(CAMERA_DEVICE_2, { streamId: 2 });

// Entitlements reach the pipeline builders through this: both controllers ask
// server.js whose overlay to composite rather than reading streamConfig alone,
// so a base-tier account gets the DigitalPool branded overlay instead of its
// own.  effectiveOverlay() is a hoisted function declaration further down, and
// these arrows only run at pipeline-build time, so the forward reference is safe.
streamController.resolveOverlay  = () => effectiveOverlay(streamController);
streamController2.resolveOverlay = () => effectiveOverlay(streamController2);

// Backstop for the starts that have no user behind them — autoStart on boot, the
// USB-reset restore, the stall watchdog's auto-resume. The user-facing paths run
// streamStartGate() themselves (with the dpadmin bypass) and pass
// skipEntitlementCheck, so this never double-gates them. Username is null here:
// there is nobody to bypass for.
streamController.startGate  = (cfg) => streamStartGate(null, cfg, streamController);
streamController2.startGate = (cfg) => streamStartGate(null, cfg, streamController2);

// ── Shared boot / restart flags ───────────────────────────────────────────────
// Flag to prevent /video/stream from spawning idle preview during boot
let bootComplete = false;
// Per-camera flag to suppress intermediate "stopped" events during an atomic restart.
// Keyed by camera index (1 or 2) so each camera is independent.
const isRestartInProgress = { 1: false, 2: false };
// Tracks whether the current stream cycle ever reached the "started" event.
// Used by the "stopped" handler to detect a pipeline that died during startup
// (e.g. ALSA "cannot open audio device") so we can clear isRestartInProgress
// and bring the idle preview back instead of leaving it permanently disabled.
const _streamReachedStarted = { 1: false, 2: false };

// ── Per-camera controller helpers ─────────────────────────────────────────────
/** Return the CameraController for index 1 or 2. */
// Email alerts. Inert unless ALERT_* is configured in .env — see alertMailer.js.
const alerts = new AlertMailer();

// Where the alert came from. Read per send rather than captured here, because a
// device can be registered (or moved to another venue) while the service runs,
// and both helpers are hoisted function declarations so this is safe to install
// before they appear in the file.
// Which table each camera covers, for the alert subject lines.
const tableNames = require("./tableNames");
tableNames.configure(() => {
  const cfg = loadRemoteConfig();
  return { venueId: cfg.venueId || "", deviceName: getDeviceName() };
});
tableNames.start();

alerts.setIdentity(() => {
  const cfg = loadRemoteConfig();
  return {
    venueName: cfg.venueName || "",
    deviceName: getDeviceName(),
    ownerEmail: cfg.ownerEmail || "",
    tables: { 1: tableNameFor(1), 2: tableNameFor(2) },   // see tableNameFor()
  };
});

/**
 * Which table a camera is pointed at, for the alert subject line.
 *
 * Taken from that camera's overlay URL, which carries the table slug
 * (/venues/<venue>/tables/table-7/overlays/134) and is the only place this box
 * knows it: registration records the venue, not the table. Parsed with
 * parseOverlayUrl() rather than a regex of its own, so there stays one
 * definition of what those URLs look like.
 *
 * Returns "" when no overlay is configured, and the subject then falls back to
 * the hostname exactly as it did before.
 */
function tableNameFor(camIdx) {
  // What DigitalPool says, which is per camera and survives a camera with no
  // overlay configured — the usual state of the second camera on a venue box.
  const known = tableNames.get(camIdx);
  if (known) return known;

  // Otherwise the camera's own overlay URL, which carries the table slug.
  try {
    const sc = camIdx === 2 ? streamController2 : streamController;
    const url = sc && sc.streamConfig && sc.streamConfig.overlayUrl;
    if (!url) return "";
    const parsed = require("./overlayDataSource").parseOverlayUrl(url);
    if (!parsed || !parsed.tableSlug) return "";
    // "table-7" → "Table 7"; a venue that names its tables something else
    // ("diamond-1") reads correctly too.
    const label = parsed.tableSlug
      .split("-")
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
    // Remember it, so an alert raised while DigitalPool is unreachable still
    // names the table.
    tableNames.seed(camIdx, label);
    return label;
  } catch (e) {
    return "";
  }
}

/** Short description of the deployed commit, for the service-started alert. */
function _runningVersion() {
  try {
    return require("child_process")
      .execSync("git log -1 --pretty=format:'%h %s' --no-color", { cwd: __dirname })
      .toString().trim();
  } catch (_) {
    return "unknown";
  }
}

function getCam(idx) { return idx === 2 ? camera2 : camera; }
/** Return the StreamController for index 1 or 2. */
function getSC(idx)  { return idx === 2 ? streamController2 : streamController; }

/**
 * Build the PTZ range payload the UI uses to size its pan/tilt/zoom controls.
 * Each entry carries the camera's real hardware min/max/step so the frontend can
 * drive sliders/steps in raw hardware units — zoom included, so its slider moves
 * in the camera's actual zoom increments instead of a forced 0-100 percentage.
 */
function buildPtzRanges(hwControls, cam = null) {
  const ranges = {};
  for (const name of ["pan_absolute", "tilt_absolute", "zoom_absolute"]) {
    const c = hwControls[name];
    if (c) ranges[name] = { min: c.min, max: c.max, step: c.step };
  }
  // An OBSBOT driven through its SDK moves in far smaller steps than V4L2's
  // (0.1 degree instead of 1). Offered as a separate fineStep so `step` keeps
  // its meaning for anything that does not know about it; a client that uses
  // fineStep says so by sending `unit` with each pan/tilt.
  const fine = cam && typeof cam.finePtzStep === "function" ? cam.finePtzStep() : null;
  if (fine) {
    if (ranges.pan_absolute) ranges.pan_absolute.fineStep = fine;
    if (ranges.tilt_absolute) ranges.tilt_absolute.fineStep = fine;
  }
  return ranges;
}

/**
 * Every control's real min/max/step/default (plus the accepted items of a menu
 * control) so the browser can size each slider to the ATTACHED camera.
 *
 * The image/exposure/white-balance sliders in index.html used to carry hardcoded
 * OBSBot ranges, which silently amputated other cameras: on the ELP 4K U3 the
 * gain slider stopped at 64 of a real 0-190 and the exposure slider at 2500 of
 * 10000, so a user could peg every brightness control in the UI and still have a
 * dark picture with no indication why.  Those attributes are now placeholders
 * that applyControlRanges() overwrites as soon as this data arrives.
 *
 * `percentage: true` marks the controls whose stored value is a 0-100 percentage
 * that cameraController scales into the hardware range — their sliders must stay
 * 0-100 on every camera.
 */
function buildControlRanges(hwControls) {
  const ranges = {};
  for (const [name, c] of Object.entries(hwControls || {})) {
    ranges[name] = {
      type: c.type || "int",
      min: c.min,
      max: c.max,
      step: c.step,
      default: c.default,
      percentage: CameraController.PERCENTAGE_CONTROLS.has(name),
    };
    if (c.menuItems) ranges[name].menuItems = c.menuItems;
  }
  return ranges;
}

// WiFi Manager — the hotspot is started by digitalpool-hotspot.service (systemd)
// before this process launches.  Here we only start the interface monitor so
// the /api/wifi/* endpoints and the 30-second AP health-check work correctly.
const wifiManager = new WifiManager();
wifiManager.startMonitor()
  .then(ok => ok
    ? console.log((process.env.ONBOARDING_MODE || "auto") === "ble"
        ? "✅ WiFi Manager: running (BLE onboarding — no hotspot)"
        : "✅ WiFi Manager: hotspot monitor running")
    : console.warn("⚠️  WiFi Manager: no wireless interface found — hotspot API limited"))
  .catch(err => console.error("❌ WiFi Manager monitor error:", err.message));

// Installing the latest version once a box has been registered
// (softwareUpdate.js): straight away when the app asks over Bluetooth
// (`update.start`, having told the person), otherwise once no phone has been
// connected for a minute and no camera is recording a match.
const softwareUpdater = new SoftwareUpdater({
  phonesConnected: () => (bleBridge ? bleBridge.connections.size : 0),
  busy: () => recordingManager.isCameraRecording(1) || recordingManager.isCameraRecording(2),
  restart: () => {
    console.log("🔄 Restarting into the updated software");
    _startShutdown();
  },
});
softwareUpdater.start();

// Who this box is to DigitalPool.
const boxIdentity = () => {
  const cfg = loadRemoteConfig();
  return {
    registered: isRegistered(),
    macAddress: cfg.macAddress || getPrimaryMac(),
    venueId:    cfg.venueId    || "",
    deviceId:   cfg.deviceId   || "",
    netbirdIp:  cfg.netbirdIp  || "",
  };
};

// Settings changed from a venue's Devices tab on digitalpool.com, collected with the
// heartbeat and carried out here (boxCommands.js, BOX_COMMANDS.md). The list is the
// whole of what DigitalPool can tell a box to do this way.
const boxCommands = new BoxCommands({
  getIdentity: boxIdentity,
  keysFile:  path.join(__dirname, "ble", "grant-keys.json"),
  stateFile: path.join(__dirname, "box-commands.json"),
  handlers: {
    "overlay.set": async ({ camera, id }) => {
      if (typeof id !== "string" || !id) throw new Error("No overlay was named.");
      // Past the minute-old cache: the overlay may have been made just now, or the
      // camera moved to another table, which its overlay URLs name.
      if (id !== NONE_OVERLAY_ID && id !== BUILTIN_OVERLAY_ID) await fetchOverlayList(camera, { refresh: true });
      await bleOverlaySet(camera, { id }, "from DigitalPool");
    },
  },
});

// Reporting in to DigitalPool every couple of minutes (boxHeartbeat.js), so
// /admin/duocast-boxes shows which boxes are up — nothing can reach a box from
// that page, so the box tells it instead. Registered or not: the server accepts a
// box it shipped, and refuses (and we back off from) a MAC it does not know.
const boxHeartbeat = new BoxHeartbeat({
  repoDir: __dirname,
  commands: boxCommands,
  getIdentity: boxIdentity,
  getCameras: async () => {
    const cams = [];
    for (const [camera, sc] of [[1, streamController], [2, streamController2]]) {
      let readers = 0;
      try {
        const p = await mediamtxGet(`/v3/paths/get/${sc.mediamtxPathName}`);
        readers = Array.isArray(p.readers) ? p.readers.length : 0;
      } catch { /* path not published: no readers */ }
      cams.push({ camera, streaming: !!sc.isStreaming, readers, overlay: reportedOverlay(camera) });
    }
    return cams;
  },
  getLocalIp: () => getLocalWanIp(),
  call: (payload) =>
    callDigitalPoolFunction(process.env.DIGITALPOOL_REGISTER_FUNCTION || "registerCameraDevice", payload, { timeout: 15000 }),
});
boxHeartbeat.start();
const boxSignal = new BoxSignal({ getMac: () => boxIdentity().macAddress, onSignal: () => boxHeartbeat.nudge() });
boxSignal.start();

// BLE onboarding bridge — the Node half of the phone-sets-the-network flow.
// ble/dp-ble.py owns the radio and connects to the socket this opens; see
// BLUETOOTH_ONBOARDING.md §4.3.  Starting the listener costs nothing on a box
// with no Bluetooth: the daemon simply never connects, and a device pinned to
// ONBOARDING_MODE=hotspot does not run the daemon at all.
let bleBridge = null;
if ((process.env.ONBOARDING_MODE || "auto") !== "hotspot") {
  bleBridge = new BleBridge({
    socketPath:          process.env.BLE_SOCKET || "/run/digitalpool-camera/ble.sock",
    getDeviceName:       () => getDeviceName(),
    getPrimaryMac:       () => getPrimaryMac(),
    isRegistered:        () => isRegistered(),
    loadRemoteConfig:    () => loadRemoteConfig(),
    checkInternetCached: (opts) => checkInternetCached(opts),
    checkConnectivityCached: (opts) => checkConnectivityCached(opts),
    createHandoffToken:  (identity) => createHandoffToken(identity),
    getDisplayName:      () => getDisplayName(),
    registerWith:        (credentials, opts) => registerWith(credentials, opts),
    removeRegistration:  (idToken) => removeRegistration(idToken),
    looksLikeIdToken:    (token) => looksLikeIdToken(token),
    streamStatus:        () => bleStreamStatus(),
    streamStart:         (camIdx) => bleStreamStart(camIdx),
    streamStop:          (camIdx) => bleStreamStop(camIdx),
    streamDestinationSet: (camIdx, args) => bleStreamDestinationSet(camIdx, args),
    cameraMove:          (camIdx, args) => bleCameraMove(camIdx, args),
    cameraHome:          (camIdx) => bleCameraHome(camIdx),
    cameraHomeSave:      (camIdx) => bleCameraHomeSave(camIdx),
    overlayList:         (camIdx, args) => bleOverlayList(camIdx, args),
    overlaySet:          (camIdx, args) => bleOverlaySet(camIdx, args),
    hdmiStatus:          () => bleHdmiStatus(),
    hdmiSet:             (port, camera) => bleHdmiSet(port, camera),
    updateStatus:        () => softwareUpdater.status(),
    updateStart:         () => softwareUpdater.startNow("asked for over Bluetooth"),
    onPhonesChanged:     () => softwareUpdater.noteBluetooth(),
    wifiManager,
    log: (...args) => console.log("🔵 BLE:", ...args),
  });
  bleBridge.start()
    .then(ok => ok && console.log("✅ BLE onboarding bridge listening"))
    .catch(err => console.error("❌ BLE bridge failed to start:", err.message));
}

// Initialize Puppeteer overlay (if available) — one instance per camera
let puppeteerOverlay = null;   // Camera 1
let puppeteerOverlay2 = null;  // Camera 2
// Game state for scoreboard (update this from your app)
let gameState = {
  player1Name: "Player 1",
  player2Name: "Player 2",
  player1Score: 0,
  player2Score: 0,
  matchTitle: "Match 53",
  // UI overlay configuration
  overlayFontSize: 32,
  overlayColor: "white",
  overlayBackground: "transparent",
};

// Function to regenerate the PNG overlay with updated game state
async function regenerateOverlay() {
  // Never render local scoreboard HTML when remote overlay is active —
  // the remote URL page handles its own rendering via Puppeteer periodic refresh
  const _ov = effectiveOverlay(streamController);
  const isRemote = _ov.enabled && !!_ov.url;
  if (!isRemote && puppeteerOverlay && puppeteerOverlay.isRunning) {
    await puppeteerOverlay.updateState(gameState);
  }
  // Broadcast to all clients
  io.emit("scoreUpdated", gameState);

  // Also write game state to JSON file (for any scripts that need it)
  try {
    const fs = require('fs');
    fs.writeFileSync('/tmp/graphics-overlay-state.json', JSON.stringify(gameState, null, 2));
  } catch (err) {
    console.error('Error writing game state JSON:', err);
  }
}

// ── Stream controller event handlers (Camera 1) ───────────────────────────────
streamController.on("preparing", () => {
  const status = streamController.getStatus();
  io.emit("streamStatus", { ...status, status: "preparing", cameraIndex: 1 });
});

streamController.on("started", () => {
  _streamReachedStarted[1] = true;
  isRestartInProgress[1] = false;
  syncOverlayStreamLive(1);
  const status = streamController.getStatus();
  io.emit("streamStatus", { ...status, status: "started", cameraIndex: 1 });
  // Starting the pipeline reopens the V4L2 device, and these cameras run a
  // mechanical self-home when they are opened — which is one of the ways a
  // camera ends up parked somewhere nobody asked for, with no PTZ command
  // coming to start a countdown.  Arm one.
  armAutoHome(1, "stream started");
});

streamController.on("stopped", (code) => {
  syncOverlayStreamLive(1);
  // If the pipeline died before reaching "started" (e.g. ALSA device missing,
  // GStreamer plugin error), nothing else will ever clear isRestartInProgress.
  // Clear it here and restore the idle preview so the UI doesn't stay blank.
  const reachedStarted = _streamReachedStarted[1];
  _streamReachedStarted[1] = false;
  if (!reachedStarted && isRestartInProgress[1]) {
    console.warn(`⚠️  [Cam1] Stream exited (code ${code}) before reaching 'started' — clearing restart flag and restoring idle preview`);
    isRestartInProgress[1] = false;
    startPersistentIdlePreview(1)
      .then(() => io.emit("refreshIdlePreview", { cameraIndex: 1 }))
      .catch((err) => console.error("⚠️  [Cam1] idle preview restore failed:", err.message));
  }
  if (isRestartInProgress[1]) return;
  const status = streamController.getStatus();
  io.emit("streamStatus", { ...status, status: "stopped", code, cameraIndex: 1 });
  io.emit("streamDrift",  { ppm: null, cameraIndex: 1 });
});

streamController.on("error", (error) => {
  io.emit("streamError", { error, cameraIndex: 1 });
});

// The pipeline is up but nothing is coming out of it. Killing it converts a
// stall — which no existing path recovers from, because nothing died — into the
// unexpected-stop case that _attemptStreamAutoResume() already handles.
streamController.on("stalled", ({ seconds, detail }) => {
  console.error(`🩺 [Cam1] Stream stalled for ${seconds}s (${detail}) — restarting it`);
  io.emit("streamError", {
    error: `Stream stalled for ${seconds}s — restarting automatically`,
    cameraIndex: 1,
  });
  alerts.sendAlert({
    eventClass: "stream",
    subject: `Camera 1 stream stalled — restarting it`,
    detail: `The pipeline was still running but publishing nothing for ${seconds}s (${detail}).\n` +
            `It is being torn down and restarted automatically.`,
    key: "stream-stalled-1",
    camera: 1,
  });
  streamController.killForRecovery(`stalled for ${seconds}s`);
});

streamController.on("log", (log) => {
  console.log("Stream log [Cam1]:", log);
});

streamController.on("fps", (fps) => {
  io.emit("streamFps", { fps, cameraIndex: 1 });
});

// Audio level meter, ~15/s per streaming camera (streamController
// _spawnAudioFfmpeg). Volatile: a browser that falls behind drops meter
// frames rather than queueing them, and with no browser connected nothing is
// sent at all. null = that camera's audio stopped.
for (const [sc, cameraIndex] of [[streamController, 1], [streamController2, 2]]) {
  sc.on("audioLevel", (lv) => {
    if (io.engine.clientsCount === 0) return;
    io.volatile.emit("audioLevel", { cameraIndex, ...(lv || { peak: null, rms: null }) });
  });
}

streamController.on("bitrate", (mbps) => {
  io.emit("streamBitrate", { mbps, cameraIndex: 1 });
});

streamController.on("drift", (ppm) => {
  io.emit("streamDrift", { ppm, cameraIndex: 1 });
});

// ── Stream controller event handlers (Camera 2) ───────────────────────────────
streamController2.on("preparing", () => {
  const status = streamController2.getStatus();
  io.emit("streamStatus", { ...status, status: "preparing", cameraIndex: 2 });
});

streamController2.on("started", () => {
  _streamReachedStarted[2] = true;
  isRestartInProgress[2] = false;
  syncOverlayStreamLive(2);
  const status = streamController2.getStatus();
  io.emit("streamStatus", { ...status, status: "started", cameraIndex: 2 });
  // Starting the pipeline reopens the V4L2 device, and these cameras run a
  // mechanical self-home when they are opened — which is one of the ways a
  // camera ends up parked somewhere nobody asked for, with no PTZ command
  // coming to start a countdown.  Arm one.
  armAutoHome(2, "stream started");
});

streamController2.on("stopped", (code) => {
  syncOverlayStreamLive(2);
  // If the pipeline died before reaching "started" (e.g. ALSA device missing,
  // GStreamer plugin error), nothing else will ever clear isRestartInProgress.
  // Clear it here and restore the idle preview so the UI doesn't stay blank.
  const reachedStarted = _streamReachedStarted[2];
  _streamReachedStarted[2] = false;
  if (!reachedStarted && isRestartInProgress[2]) {
    console.warn(`⚠️  [Cam2] Stream exited (code ${code}) before reaching 'started' — clearing restart flag and restoring idle preview`);
    isRestartInProgress[2] = false;
    startPersistentIdlePreview(2)
      .then(() => io.emit("refreshIdlePreview", { cameraIndex: 2 }))
      .catch((err) => console.error("⚠️  [Cam2] idle preview restore failed:", err.message));
  }
  if (isRestartInProgress[2]) return;
  const status = streamController2.getStatus();
  io.emit("streamStatus", { ...status, status: "stopped", code, cameraIndex: 2 });
  io.emit("streamDrift",  { ppm: null, cameraIndex: 2 });
});

streamController2.on("error", (error) => {
  io.emit("streamError", { error, cameraIndex: 2 });
});

// The pipeline is up but nothing is coming out of it. Killing it converts a
// stall — which no existing path recovers from, because nothing died — into the
// unexpected-stop case that _attemptStreamAutoResume() already handles.
streamController2.on("stalled", ({ seconds, detail }) => {
  console.error(`🩺 [Cam2] Stream stalled for ${seconds}s (${detail}) — restarting it`);
  io.emit("streamError", {
    error: `Stream stalled for ${seconds}s — restarting automatically`,
    cameraIndex: 2,
  });
  alerts.sendAlert({
    eventClass: "stream",
    subject: `Camera 2 stream stalled — restarting it`,
    detail: `The pipeline was still running but publishing nothing for ${seconds}s (${detail}).\n` +
            `It is being torn down and restarted automatically.`,
    key: "stream-stalled-2",
    camera: 2,
  });
  streamController2.killForRecovery(`stalled for ${seconds}s`);
});

streamController2.on("log", (log) => {
  console.log("Stream log [Cam2]:", log);
});

streamController2.on("fps", (fps) => {
  io.emit("streamFps", { fps, cameraIndex: 2 });
});

streamController2.on("bitrate", (mbps) => {
  io.emit("streamBitrate", { mbps, cameraIndex: 2 });
});

streamController2.on("drift", (ppm) => {
  io.emit("streamDrift", { ppm, cameraIndex: 2 });
});

// ── HDMI outputs, for the app over BLE ───────────────────────────────────────
// BLUETOOTH_ONBOARDING.md §6.19. The app's shape is camera: 1|2|null rather
// than the web UI's "off"/"1"/"2", and leaves out what only the web panel
// draws (connector name, resolution) — every byte is airtime on this link.
function bleHdmiStatus() {
  const st = hdmiOutput.getStatus();
  return {
    ports: st.ports.map((p) => ({
      port: p.port,
      connected: p.connected,
      camera: p.source === "off" ? null : Number(p.source),
      state: p.state,            // off | no-monitor | starting | slate | live | error
    })),
  };
}

function bleHdmiSet(port, camera) {
  if (!hdmiOutput.getStatus().ports.some((p) => p.port === port)) {
    const err = new Error(`This camera has no HDMI port ${port}`);
    err.bleCode = "NO_HDMI_PORT";
    throw err;
  }
  hdmiOutput.setPort(port, camera === null ? "off" : String(camera));
  return bleHdmiStatus();
}

// ── Live stream state, for the app over BLE ──────────────────────────────────
// BLUETOOTH_ONBOARDING.md §6.12. The pipeline already announces everything the
// phone needs, but it announces it and forgets: bitrate and fps arrive as
// events and are never stored, and nothing retains when a stream went live or
// what the last failure said. A phone that connects mid-stream would otherwise
// have to wait for the next tick to learn anything.
//
// These listeners are attached ALONGSIDE the Socket.IO ones above rather than
// folded into them — an EventEmitter takes as many as it likes, and keeping
// them separate means the web UI's behaviour cannot be changed by accident
// while editing the app's.
const _bleStream = {
  1: { state: "idle", liveSince: null, bitrateMbps: null, fps: null, lastError: null, lastErrorAt: 0 },
  2: { state: "idle", liveSince: null, bitrateMbps: null, fps: null, lastError: null, lastErrorAt: 0 },
};

// True while a BLE stream.start is in flight for that camera. Starting is noisy
// — the idle preview is killed, a previous pipeline is torn down — and the
// transient `stopped` and `error` events that produces are not the outcome.
// While this is set, the tracker records what happened but does not announce
// "error"; bleStreamStart() pushes the real state once it knows it.
const _bleStreamStarting = { 1: false, 2: false };

// A bitrate tick is once a second and a notification costs 10 ms of airtime at
// the current framing (§6.12), so pushing every one would spend a noticeable
// share of the link on a number nobody reads that fast. State changes are
// pushed immediately; bitrate no more than this often.
const BLE_STREAM_RATE_MS = 5000;
const _bleStreamPushedAt = { 1: 0, 2: 0 };

function pushBleStreamState(camIdx, { force = false } = {}) {
  if (!bleBridge) return;
  const now = Date.now();
  if (!force && now - _bleStreamPushedAt[camIdx] < BLE_STREAM_RATE_MS) return;
  _bleStreamPushedAt[camIdx] = now;
  const live = _bleStream[camIdx];
  bleBridge.broadcast("stream.state", {
    camera: camIdx,
    state: live.state,
    liveSince: live.liveSince,
    bitrateMbps: live.bitrateMbps,
    fps: live.fps,
    lastError: live.lastError,
  });
}

function trackStreamForBle(sc, camIdx) {
  const live = _bleStream[camIdx];
  sc.on("preparing", () => {
    live.state = "starting";
    live.lastError = null;
    live.lastErrorAt = 0;
    pushBleStreamState(camIdx, { force: true });
  });
  sc.on("started", () => {
    live.state = "streaming";
    live.liveSince = new Date().toISOString();
    live.lastError = null;
    pushBleStreamState(camIdx, { force: true });
  });
  sc.on("stopped", () => {
    // Tearing down the idle preview and any previous pipeline is part of
    // STARTING. Announcing "idle" here would contradict the start that is
    // still running, and it is what made a successful start report a failure.
    if (_bleStreamStarting[camIdx]) return;
    // A stop somebody ASKED for is clean, and clears whatever went wrong
    // before it — the operator has acted, and a stale error under an idle
    // camera is just confusing. An exit nobody asked for keeps its reason:
    // that is the only thing worth telling anyone.
    if (sc._stopRequested) {
      live.state = "idle";
      live.lastError = null;
    } else if (live.state !== "error") {
      live.state = "idle";
    }
    live.liveSince = null;
    live.bitrateMbps = null;
    live.fps = null;
    pushBleStreamState(camIdx, { force: true });
  });
  sc.on("error", (error) => {
    live.lastError = typeof error === "string" ? error : (error && error.message) || "Stream failed";
    live.lastErrorAt = Date.now();
    // Mid-start this is noise, not an outcome — a first attempt that exits and
    // retries would otherwise push an error to the phone for a stream that
    // goes on to work. The start decides and announces.
    if (_bleStreamStarting[camIdx]) return;
    live.state = "error";
    pushBleStreamState(camIdx, { force: true });
  });
  // The PUBLISH rate, not the egress rate. "bitrate" is bytes MediaMTX sent to
  // readers, which is 0 on a perfectly healthy stream nobody is watching —
  // right for the web UI's Total Out graph, wrong next to "streaming" on a
  // phone. b1b5 camera 2 was publishing 5.2 Mbps and reporting 0.
  sc.on("bitrateIn", (mbps) => {
    live.bitrateMbps = mbps;
    pushBleStreamState(camIdx);
  });
  sc.on("fps", (fps) => { live.fps = fps; });
}
trackStreamForBle(streamController, 1);
trackStreamForBle(streamController2, 2);

/** The destination kind, as §6.12 defines it — from the SAVED config. */
function bleDestinationKind(sc, camIdx) {
  const cfg = sc.streamConfig || {};
  // `youtube` and `facebook` are UI-only aliases that streamController
  // normalises to `rtmp` when a stream starts, so a running pipeline cannot be
  // asked which of the three it is. The saved value is the only place that
  // still knows.
  const saved = String(cfg.protocol || "").toLowerCase();
  if (saved === "youtube" || saved === "facebook") return saved;
  if (saved === "rtsp" || saved === "srt") {
    // Our datacenter pulls these; a venue pointing them anywhere else is still
    // "rtsp"/"srt" to the app, which only uses the kind to pick an icon.
    return saved;
  }
  if (saved === "rtmp") {
    const dest = String(cfg.destination || "");
    if (/youtube\./i.test(dest)) return "youtube";
    if (/facebook\./i.test(dest)) return "facebook";
    return dest ? "rtmp" : "digitalpool";
  }
  return saved || "digitalpool";
}

/**
 * The HLS preview URL, or null when there is nothing to watch.
 *
 * The path is the controller's own `previewPath` (/preview, /preview2) and NOT
 * the outgoing stream's (/live, /live2). That distinction is the whole thing:
 * `live` only exists while a stream is running, and the preview is wanted most
 * when one is NOT — aiming a camera at a table before a match. `previewPath`
 * carries video in both states, because the idle preview publishes to it
 * (streamController.js:2116) and the streaming pipeline tees to it as well
 * (:2935). One URL, always live, no new command and no on-demand plumbing.
 *
 * Confirmed on b1b5 with both cameras idle: MediaMTX had `preview` ready and
 * no `live` path at all, which is exactly what the app saw as a 404.
 */
function bleHlsPreview(camIdx, present) {
  if (!present) return null;          // nothing publishes for an empty slot
  const sc = getSC(camIdx);
  const ip = sc && typeof sc._getLocalIP === "function" ? sc._getLocalIP() : null;
  if (!ip || ip === "127.0.0.1") return null;
  const mtxPath = String(sc.previewPath || (camIdx === 2 ? "/preview2" : "/preview")).replace(/^\//, "");
  return { hls: `http://${ip}:8888/${mtxPath}/index.m3u8`, lanOnly: true };
}

// ── §6.14 camera.* — moving a camera from the app ────────────────────────────
//
// One step is 3600 hardware units out of a 936000 pan range — 260 steps end to
// end — so a single step per call would take 78 s to sweep at the app's 300 ms
// repeat. `speed` buys that back.
const PTZ_SPEED_STEPS = { 1: 2, 2: 6, 3: 15 };

// A camera.move that sends `step_deg` moves that many degrees per call, the
// app's step size (Ultra fine 0.1, Fine 0.5, Normal 1, Coarse 5). V4L2 counts
// pan/tilt in arc-seconds, 3600 to the degree, and moves in whole hardware
// steps (3600 on B1B5: 1 degree); an OBSBOT driven through its SDK moves in
// finePtzStep() units (360: 0.1 degree), so only it can do less than 1 degree.
// A step smaller than the camera can move is one of its own steps. Holding a
// button repeats at the chosen size, without speeding up. A move without
// step_deg keeps the speed steps above, for apps from before it.
const ARCSEC_PER_DEGREE = 3600;
const PTZ_MAX_STEP_DEG = 45;

/**
 * Steps for one move of `stepDeg` degrees on an axis: { steps, unit }, unit
 * being the hardware units per step (passed to pan/tilt as the web page passes it).
 * @param {{step:number}} ctrl - the axis' hardware control
 * @param {number|null} fineStep - cam.finePtzStep(): an OBSBOT's SDK step, else null
 */
function ptzDegreeSteps(ctrl, fineStep, stepDeg) {
  const unit = fineStep || ctrl.step || ARCSEC_PER_DEGREE;
  return { steps: Math.max(1, Math.round((stepDeg * ARCSEC_PER_DEGREE) / unit)), unit };
}

/**
 * What this camera can actually be told to do, per axis.
 *
 * Per camera and NOT per box, because the two in the field are not the same
 * camera: 85E4 exposes zoom_absolute and nothing else, while b1b5 has pan,
 * tilt, zoom and the rate controls. A box-level flag would draw pan buttons on
 * a camera with no pan motor.
 *
 * `confident: false` means absolute controls exist but the USB descriptor could
 * not confirm a motor is attached. It is reported, not enforced: writing to a
 * fixed camera's pan_absolute is harmless, and hiding the controls on a real
 * PTZ camera is the worse of the two mistakes.
 */
function blePtzCapability(camIdx) {
  const cam = getCam(camIdx);
  // ONLY what was read from the camera that is plugged in. `cam.controls` is a
  // hardcoded OBSBOT table used as a fallback elsewhere and describes nothing
  // about this device — falling back to it reported pan, tilt, zoom and focus
  // all true for an empty camera 2 slot on 85E4.
  const hw = cam.discoveredControls;
  const detected = _detection[camIdx] && _detection[camIdx].ptz;
  const confident = detected ? !!detected.confident : true;
  if (!hw || getActiveSource(camIdx).type !== "usb") {
    return { pan: false, tilt: false, zoom: false, focus: false, confident };
  }

  // An operator who switched PTZ off means pan and tilt are off, whatever the
  // hardware lists. It does NOT mean zoom is off — see below.
  const ptzOff = getCapabilityMode(camIdx, "ptz") === "off";
  return {
    pan: !ptzOff && !!hw.pan_absolute,
    tilt: !ptzOff && !!hw.tilt_absolute,
    // Zoom is deliberately NOT gated on the PTZ detection. That detection
    // answers "is there a motor to pan and tilt with", and on 85E4 it says no
    // — correctly, it is a fixed lens. But that camera exposes zoom_absolute
    // 0-50, the web UI zooms it, and gating zoom on the PTZ answer reported
    // zoom: false for a control that works.
    zoom: !!hw.zoom_absolute,
    focus: !!hw.focus_absolute && resolveCapability(camIdx, "focus").supported,
    // Pan/tilt in steps under a degree (an OBSBOT through its SDK), for camera.move's step_deg
    fine: !ptzOff && (!!hw.pan_absolute || !!hw.tilt_absolute) && typeof cam.finePtzStep === "function" && !!cam.finePtzStep(),
    confident,
  };
}

/**
 * Where a camera is now, in the shape §6.14 returns after every move.
 *
 * An axis the camera does not have reports null rather than a number.
 * `currentPan` is this controller's own counter and holds a stale value on a
 * camera with no pan motor — 85E4 answered `pan: -46800` for a fixed lens,
 * which is a number the app could draw a slider from and nothing could move.
 */
function blePtzPosition(camIdx) {
  const cam = getCam(camIdx);
  const caps = blePtzCapability(camIdx);
  return {
    camera: camIdx,
    pan: caps.pan ? (cam.currentPan ?? null) : null,
    tilt: caps.tilt ? (cam.currentTilt ?? null) : null,
    zoom: caps.zoom ? (cam.config ? (cam.config.zoom_absolute ?? null) : null) : null,
  };
}

function blePtzError(code, message) {
  const err = new Error(message);
  err.bleCode = code;
  return err;
}

/**
 * §6.14 `camera.move`. One discrete move per call — the app repeats while a
 * button is held, and stopping is what happens when the repeats stop.
 *
 * There is deliberately no dead-man timeout, because the runaway it would
 * guard against cannot happen here: every move is an absolute write that has
 * already finished when this returns. A dropped link means no further command,
 * and the camera stays where it is. The rate controls (pan_speed,
 * zoom_continuous) are the shape that CAN run away, and are not used.
 */
async function bleCameraMove(camIdx, args = {}) {
  const dir = (v) => (v === 1 || v === -1 ? v : Number(v) === 1 ? 1 : Number(v) === -1 ? -1 : 0);
  const pan = dir(args.pan), tilt = dir(args.tilt), zoom = dir(args.zoom);
  const speedRaw = Number(args.speed);
  const speed = PTZ_SPEED_STEPS[speedRaw] ? speedRaw : 2;
  const steps = PTZ_SPEED_STEPS[speed];
  // The app's step size in degrees (see ptzDegreeSteps), when sent
  const stepDegRaw = args.step_deg == null ? NaN : Number(args.step_deg);
  const stepDeg = stepDegRaw > 0 ? Math.min(PTZ_MAX_STEP_DEG, stepDegRaw) : null;

  if (!pan && !tilt && !zoom) return blePtzPosition(camIdx);   // a no-op, not an error

  const caps = blePtzCapability(camIdx);
  for (const [axis, want] of [["pan", pan], ["tilt", tilt], ["zoom", zoom]]) {
    if (want && !caps[axis]) {
      throw blePtzError("NO_PTZ", `This camera cannot ${axis}.`);
    }
  }

  const cam = getCam(camIdx);
  const hwControls = cam.discoveredControls || cam.controls || {};
  const fineStep = typeof cam.finePtzStep === "function" ? cam.finePtzStep() : null;
  // { steps, unit } for an axis: the app's step size, or the old speed steps (unit null = hardware step)
  const sized = (name) => (stepDeg && hwControls[name] ? ptzDegreeSteps(hwControls[name], fineStep, stepDeg) : { steps, unit: null });
  if (pan) {
    // §6.14 defines pan +1 as "the view moves right", which is what the app's
    // right arrow means. This codebase's step sign is the OPPOSITE for pan and
    // the SAME for tilt, which is genuinely surprising and was got wrong here:
    //
    //   public/app.js:919-920   Pan Left  = +steps   Pan Right = -steps
    //   public/app.js:921-922   Tilt Up   = +steps   Tilt Down = -steps
    //
    // So a view-right request is a NEGATIVE step count, and passing +1 through
    // unchanged panned left — exactly the reversal reported from the app.
    // Tilt needs no flip and gets none.
    const { steps: panSteps, unit: panUnit } = sized("pan_absolute");
    const viewSteps = -pan * panSteps;
    // Some cameras have the pan motor wired opposite to that convention. The
    // web UI corrects for it after applying the button's sign, so this must
    // too, in the same order, or the same box would pan one way from the
    // browser and the other from the phone.
    const inverted = getSC(camIdx).streamConfig?.panInverted || false;
    await cam.pan(inverted ? -viewSteps : viewSteps, panUnit);
  }
  // A camera mounted upside down needs tilt reversed as well as pan; same
  // flag the web UI's tilt handler honours, so phone and browser agree.
  if (tilt) {
    const tiltInverted = getSC(camIdx).streamConfig?.tiltInverted || false;
    const { steps: tiltSteps, unit: tiltUnit } = sized("tilt_absolute");
    await cam.tilt(tiltInverted ? -tilt * tiltSteps : tilt * tiltSteps, tiltUnit);
  }
  if (zoom) {
    const hw = hwControls.zoom_absolute || { min: 0, max: 100, step: 1 };
    const current = Number(cam.config?.zoom_absolute ?? hw.min ?? 0);
    // Zoom has no degrees: one of the camera's own steps per degree of the step size, at least one
    const zoomSteps = stepDeg ? Math.max(1, Math.round(stepDeg)) : steps;
    const next = Math.max(hw.min, Math.min(hw.max, current + zoom * zoomSteps * (hw.step || 1)));
    if (next !== current) await cam.zoom(next);
  }
  // Same as every other PTZ entry point: a camera that was moved should come
  // back on its own if nobody moves it again.
  armAutoHome(camIdx, "ble camera.move");
  return blePtzPosition(camIdx);
}

/** §6.14 `camera.home` — the saved startup position, which already exists. */
async function bleCameraHome(camIdx) {
  const cam = getCam(camIdx);
  if (!cam.loadStartupPosition()) {
    throw blePtzError("NO_HOME", "No home position has been saved for this camera yet.");
  }
  cancelAutoHome(camIdx);        // already going home; nothing for it to return
  await cam.applyStartupPosition();
  return blePtzPosition(camIdx);
}

/** §6.14 `camera.home.save` — home becomes wherever the camera is now. */
function bleCameraHomeSave(camIdx) {
  const caps = blePtzCapability(camIdx);
  if (!caps.pan && !caps.tilt && !caps.zoom) {
    throw blePtzError("NO_PTZ", "This camera has no position to save.");
  }
  cancelAutoHome(camIdx);        // home is here now, so there is nothing to return to
  const result = getCam(camIdx).saveStartupPosition();
  if (!result.success) throw blePtzError("INTERNAL", result.error || "Could not save the home position");
  return blePtzPosition(camIdx);
}

// ── §6.15 overlay.* — choosing a camera's overlay from the app ───────────────
//
// The box sends `mine` + `builtin` + `none` and NOT `public`. Measured on a
// real account: 55 overlays, 10,564 bytes of JSON, against §6.2's 4,335-byte
// ceiling — the full list is refused outright rather than merely slow. The app
// fetches public overlays from DigitalPool itself, which it can, because they
// are public.
//
// What cannot move to the app is validation: since it chooses from its own
// query, overlay.set can arrive with any id at all, and the only thing stopping
// a phone naming another account's overlay is the check here.

/** The DigitalPool branded layer, as a pickable entry. */
const BUILTIN_OVERLAY_ID = "builtin:digitalpool";
const NONE_OVERLAY_ID = "none";

/** Which overlay a camera is showing now, as §6.15 reports it. */
function bleCurrentOverlay(camIdx) {
  const sc = getSC(camIdx);
  const cfg = sc.streamConfig || {};
  const url = (cfg.overlayUrl || "").trim();
  if (!cfg.remoteOverlayEnabled || !url) return null;
  if (url === brandedOverlay().url) {
    return { id: BUILTIN_OVERLAY_ID, name: "DigitalPool" };
  }
  // Best effort on the name: it comes from the cached list, and is null when
  // the box has not fetched one since boot. The app has the list and fills it.
  const cached = _overlayListCache[camIdx].overlays || [];
  const hit = cached.find((o) => o.url === url);
  return { id: hit ? hit.id : url, name: hit ? hit.name : null };
}

/**
 * The overlay picked on a camera, for the heartbeat: { id, name?, forced? }. `forced`
 * says the stream carries DigitalPool's default whatever is picked (an account with no
 * plan). The id comes out of the URL when no list has been fetched since boot, and a URL
 * that is none of ours is only called "custom": it may hold something private.
 */
function reportedOverlay(camIdx) {
  const current = bleCurrentOverlay(camIdx);
  const forced = subscriptionManager.defaultOverlayRequired() ? { forced: true } : {};
  if (!current) return { id: NONE_OVERLAY_ID, ...forced };
  const inUrl = /\/overlays\/(\d+)(?:[/?#]|$)/.exec(current.id);
  const id = /^https?:/i.test(current.id) ? (inUrl ? inUrl[1] : "custom") : String(current.id);
  return { id, ...(current.name ? { name: current.name } : {}), ...forced };
}

/** §6.15 `overlay.list`. */
async function bleOverlayList(camIdx, args = {}) {
  const offset = Math.max(0, parseInt(args.offset, 10) || 0);
  const limitRaw = parseInt(args.limit, 10);
  const limit = Math.max(1, Math.min(Number.isFinite(limitRaw) ? limitRaw : 50, 100));

  let mine = [];
  try {
    const { overlays } = await fetchOverlayList(camIdx);
    mine = overlays.filter((o) => o.scope === "mine");
  } catch (e) {
    // An unregistered box, or one that cannot reach DigitalPool, still has
    // "none" and the branded layer to offer. Failing the whole command would
    // leave the app unable to turn an overlay OFF.
    if (!e.notRegistered && !e.upstream) throw e;
    console.warn(`overlay.list [Cam${camIdx}]: ${e.message} — offering builtin and none only`);
  }

  const all = [
    { id: NONE_OVERLAY_ID, name: "No overlay", scope: "none" },
    { id: BUILTIN_OVERLAY_ID, name: "DigitalPool", scope: "builtin",
      description: "The DigitalPool branded layer." },
    ...mine.map((o) => ({
      id: o.id, name: o.name, scope: "mine",
      ...(o.description ? { description: o.description } : {}),
      ...(o.thumbnail_url ? { thumbnail_url: o.thumbnail_url } : {}),
    })),
  ];

  const current = bleCurrentOverlay(camIdx);
  return {
    items: all.slice(offset, offset + limit),
    total: all.length,
    offset,
    limit,
    current: current ? current.id : null,
    // effectiveOverlay()'s answer: will this account's OWN overlay actually be
    // drawn, or replaced by the branded one? Always true since ENFORCE_PACKAGES
    // went false (2026-11-14) — kept because it matters the moment enforcement
    // returns, and the app must never offer an overlay the box would replace.
    customAllowed: subscriptionManager.can("overlays"),
  };
}

// A 1x1 fully transparent PNG, 68 bytes.
//
// Written in place of a deleted overlay so the running pipeline can simply
// hot-swap to "nothing" instead of being respawned. That matters more than it
// sounds: restarting the publisher makes MediaMTX start a NEW low-latency HLS
// muxer — a new EXT-X-MAP init segment and a window of #EXT-X-GAP entries —
// and a player that does not fully re-initialise sits on its last frame. Which
// looks exactly like "the overlay did not go away".
//
// Deliberately under 100 bytes: startPersistentIdlePreview() only includes
// gdkpixbufoverlay when the PNG exists AND is larger than that, so a later
// rebuild for any other reason correctly drops the element.
const TRANSPARENT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);

/**
 * Wait for a real overlay PNG to land, then rebuild the idle preview.
 *
 * Rebuilding the moment an overlay is SET is too early and silently produces a
 * pipeline with no overlay element: startPersistentIdlePreview() only includes
 * gdkpixbufoverlay when the PNG already exists and is over 100 bytes, and the
 * renderer needs a second or two — longer for a slow remote page — to produce
 * its first screenshot. The web UI's handler solves this by waiting for the
 * first real screenshot event; this waits for the file, which needs no
 * coupling to the producer and covers the Skia renderer too.
 */
async function rebuildIdlePreviewWhenOverlayReady(camIdx, reason, timeoutMs = 30000) {
  const sc = getSC(camIdx);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = fsSync.statSync(sc.pngOverlayPath);
      if (st.size > 100) break;
    } catch { /* not there yet */ }
    await new Promise((r) => setTimeout(r, 500));
    // The overlay may have been changed again, or turned off, while waiting.
    if (!sc.streamConfig.remoteOverlayEnabled || !sc.streamConfig.overlayUrl) return;
    if (sc.isStreaming) return;          // a stream took over; its pipeline composites
  }
  await rebuildIdlePreview(camIdx, reason);
}

/**
 * Rebuild a camera's idle preview so it picks up an overlay change.
 *
 * The idle preview is a gst-launch pipeline that decides at BUILD time whether
 * to include gdkpixbufoverlay, so it cannot add or drop the element by itself.
 *
 * **Draining the in-flight start first is the whole point.**
 * startPersistentIdlePreview() silently no-ops while another start is running —
 * boot warm-up, a source change, an auto-restart, /video/stream — so calling it
 * during one drops the rebuild on the floor and leaves the preview showing the
 * old overlay until something else restarts it. That is exactly what was
 * reported from the app, and the web UI's updateOverlay handler already carried
 * a comment warning about this trap. I walked into it anyway; this is the same
 * drain, in a function both can call.
 */
async function rebuildIdlePreview(camIdx, reason) {
  let q = camIdx === 2 ? _idlePreviewStartQueue2 : _idlePreviewStartQueue;
  while (q) {
    try { await q; } catch (_) { /* a failed start still clears the way */ }
    q = camIdx === 2 ? _idlePreviewStartQueue2 : _idlePreviewStartQueue;
  }
  console.log(`📸 [Cam${camIdx}] ${reason} — rebuilding idle preview`);
  await startPersistentIdlePreview(camIdx);
  io.emit("refreshIdlePreview", { cameraIndex: camIdx });
}

/**
 * Take a camera's overlay off the screen.
 *
 * Stopping the producer is what actually clears it: that DELETES the overlay
 * PNG, and the pipeline notices the file is gone on its next poll and drops the
 * composition. Nothing else does — applyEffectiveOverlay() only stops the
 * refresh timer, which leaves the last rendered PNG on disk with its old mtime,
 * and a running pipeline happily composites it forever.
 *
 * Shared with the web UI's updateOverlay handler so the two cannot disagree
 * about what "None" means.
 */
async function stopOverlayProducer(camIdx, why) {
  const camPuppeteer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;
  if (!camPuppeteer) return false;
  console.log(`🛑 [Cam${camIdx}] ${why} — stopping the overlay renderer...`);
  await camPuppeteer.stop();
  if (camIdx === 2) puppeteerOverlay2 = null;
  else puppeteerOverlay = null;
  return true;
}

/** §6.15 `overlay.set`. */
/**
 * The stream is up but was built without an overlay element, so there is
 * nothing for the renderer to draw into and the overlay can never appear on
 * its own. A GStreamer pipeline cannot grow an element while it runs, so the
 * only way through is to rebuild it, once; switching overlays after that is a
 * hot-swap.
 *
 * streamController leaves the element out when nothing needs it at start, and
 * above 1080p (where compositing means downscaling first, which is not
 * something to impose on a 4K stream that may never use one). Shared by the
 * web UI's overlay panel and BLE overlay.set, so ticking the box, or choosing an
 * overlay in the app, never appears to do nothing at all.
 */
function rebuildStreamForOverlay(camIdx, reason) {
  const sc = getSC(camIdx);
  if (!sc || !sc.isStreaming || sc.pipelineHasOverlayElement) return false;
  if (_overlayRebuildInFlight[camIdx]) {
    console.log(`⏳ [Cam${camIdx}] Overlay rebuild already in progress — skipping`);
    return false;
  }
  _overlayRebuildInFlight[camIdx] = true;
  console.log(`🔁 [Cam${camIdx}] ${reason} on a stream built without an overlay — rebuilding the pipeline`);
  (async () => {
    try {
      io.emit("streamStatus", { ...sc.getStatus(), status: "restarting", cameraIndex: camIdx });
      await sc.stopStream();
      const r = await sc.startStream({}, { skipEntitlementCheck: true });
      console.log(`🔁 [Cam${camIdx}] Pipeline rebuilt with overlay: ${r && r.success ? "ok" : (r && r.error) || "failed"}`);
    } catch (e) {
      console.error(`⚠️  [Cam${camIdx}] Overlay rebuild failed:`, e.message);
    } finally {
      _overlayRebuildInFlight[camIdx] = false;
    }
  })();
  return true;
}

/**
 * The overlay a camera starts with once its box is registered: DigitalPool's
 * stock DUOCAST Scoreboard (user_overlays 306, an is_example overlay every
 * box is offered — digitalpool-antd registerCameraDevice listOverlays). Found
 * by name in this camera's list, so a renumbered row still matches, then by
 * id.
 */
const DEFAULT_OVERLAY_NAME = "DUOCAST Scoreboard";
const DEFAULT_OVERLAY_ID = "306";

/** How often, and how many times, setting the default overlay is tried again. */
const DEFAULT_OVERLAY_RETRY_MS = 20 * 1000;
const DEFAULT_OVERLAY_TRIES = 12;   // about four minutes
let _defaultOverlayRun = null;

/**
 * Note at registration that every connected camera is owed the DUOCAST
 * Scoreboard, kept in remote.json (`defaultOverlayPending`, camera -> the
 * overlay URL it had then) so a restart straight after registering — the
 * app's update-after-register does exactly that — still gets it done.
 * Every registration, not just the first: the overlay URLs name the venue
 * and table, so whatever a re-registered box had pointed at its old ones.
 */
function owedDefaultOverlays() {
  const owed = {};
  for (const camIdx of [1, 2]) {
    if (cameraPresent(camIdx)) owed[camIdx] = (getSC(camIdx).streamConfig && getSC(camIdx).streamConfig.overlayUrl) || "";
  }
  return owed;
}

/**
 * Put the DUOCAST Scoreboard on each camera owed one. DigitalPool's reads
 * trail a fresh registration by up to a minute — listOverlays answered
 * "Device is not registered to this venue" two seconds after one on
 * 2026-12-12 — so a list it cannot give yet is asked for again every 20 s for
 * about four minutes. A camera whose overlay was changed meanwhile (someone
 * picked one in the app) is left alone. Never throws.
 */
function setDefaultOverlays(reason) {
  if (_defaultOverlayRun) return _defaultOverlayRun;
  _defaultOverlayRun = (async () => {
    for (let attempt = 1; attempt <= DEFAULT_OVERLAY_TRIES; attempt++) {
      const cfg = loadRemoteConfig();
      const owed = cfg.defaultOverlayPending || {};
      if (!Object.keys(owed).length) break;
      if (!cfg.registered) {
        // Removed from its venue before it got one: nothing is owed any more
        delete cfg.defaultOverlayPending;
        saveRemoteConfig(cfg);
        break;
      }

      for (const key of Object.keys(owed)) {
        const camIdx = Number(key);
        const done = () => { delete owed[key]; };
        const now = (getSC(camIdx).streamConfig && getSC(camIdx).streamConfig.overlayUrl) || "";
        if (now !== owed[key]) {
          console.log(`🎨 [Cam${camIdx}] Overlay changed since ${reason} — not setting the default`);
          done();
          continue;
        }
        try {
          const { overlays } = await fetchOverlayList(camIdx, { refresh: true });
          const hit = findDefaultOverlay(overlays);
          if (!hit) {
            console.warn(`🎨 [Cam${camIdx}] ${DEFAULT_OVERLAY_NAME} is not in this camera's overlay list — leaving the overlay as it is`);
          } else {
            await bleOverlaySet(camIdx, { id: hit.id });
            console.log(`🎨 [Cam${camIdx}] Default overlay set after ${reason}: ${hit.name} (#${hit.id})`);
          }
          done();
        } catch (e) {
          if (e.notRegistered) { done(); continue; }
          const last = attempt === DEFAULT_OVERLAY_TRIES;
          console.warn(`🎨 [Cam${camIdx}] Could not set the default overlay after ${reason} ` +
                       `(try ${attempt}/${DEFAULT_OVERLAY_TRIES}${last ? ", giving up" : ""}): ${e.message}`);
          if (last) done();
        }
      }

      const fresh = loadRemoteConfig();
      fresh.defaultOverlayPending = Object.keys(owed).length ? owed : undefined;
      saveRemoteConfig(fresh);
      if (!Object.keys(owed).length) break;
      await new Promise((r) => setTimeout(r, DEFAULT_OVERLAY_RETRY_MS));
    }
  })()
    .catch((e) => console.warn(`🎨 Default overlay: ${e.message}`))
    .finally(() => { _defaultOverlayRun = null; });
  return _defaultOverlayRun;
}

async function bleOverlaySet(camIdx, args = {}, via = "over BLE") {
  const raw = args.id;
  const id = raw === null || raw === undefined || raw === NONE_OVERLAY_ID ? null : String(raw);

  let url = "";
  if (id === BUILTIN_OVERLAY_ID) {
    const branded = brandedOverlay();
    if (!branded.url) {
      const err = new Error("This camera has no DigitalPool layer configured.");
      err.bleCode = "OVERLAY_NOT_ALLOWED";
      throw err;
    }
    url = branded.url;
  } else if (id !== null) {
    // Validated against the FULL list — the one that includes public — because
    // the app picks public overlays from its own query and the box never sent
    // them. Without this, any id the phone invented would be rendered.
    let overlays = [];
    try {
      ({ overlays } = await fetchOverlayList(camIdx));
    } catch (e) {
      const err = new Error(
        e.notRegistered
          ? "This camera is not registered to a DigitalPool account, so it cannot use that overlay."
          : `This camera could not check that overlay with DigitalPool: ${e.message}`
      );
      err.bleCode = e.bleCode || "INTERNAL";
      throw err;
    }
    const hit = overlays.find((o) => String(o.id) === id);
    if (!hit) {
      const err = new Error("That overlay is not available to this camera's DigitalPool account.");
      err.bleCode = "OVERLAY_NOT_ALLOWED";
      throw err;
    }
    url = hit.url;
  }

  // The same path the web UI's panel takes, so the two cannot drift: persist
  // on the controller, then retarget the live renderer. The composited PNG is
  // picked up by mtime, so nothing rebuilds the pipeline.
  const sc = getSC(camIdx);
  sc.updateOverlay({ remoteOverlayEnabled: !!url, overlayUrl: url });

  let hotSwapped = false;
  if (!url && subscriptionManager.defaultOverlayRequired()) {
    // No plan: "No overlay" is saved as the choice, but the stream keeps
    // Digital Pool's default overlay, so the renderer must not be stopped
    await applyEffectiveOverlay(camIdx);
  } else if (!url) {
    // Clearing is NOT the same path as setting, and treating it as one was the
    // bug: applyEffectiveOverlay() stops the refresh timer and nothing else, so
    // the last PNG stayed on disk and the pipeline kept drawing it. Stopping
    // the producer is what removes it, because that deletes the file.
    await stopOverlayProducer(camIdx, `Overlay set to None ${via}`);
    // Then put a transparent frame back, so a pipeline that already has the
    // overlay element can hot-swap to nothing rather than being respawned.
    // gst-idle-preview.py reloads on mtime, so this lands within its poll —
    // and the publisher keeps running, which is the whole point: a restart
    // resets MediaMTX's HLS muxer and leaves a player on its last frame.
    if (!sc.isStreaming && _idlePreviewHasOverlay[camIdx]) {
      try {
        fsSync.writeFileSync(sc.pngOverlayPath, TRANSPARENT_PNG);
        hotSwapped = true;
        console.log(`♻️  [Cam${camIdx}] Overlay cleared by hot-swap — no preview restart`);
      } catch (e) {
        console.warn(`⚠️  [Cam${camIdx}] transparent overlay write failed: ${e.message}`);
      }
    }
  } else {
    await applyEffectiveOverlay(camIdx);
  }
  syncOverlayStreamLive(camIdx);

  // A running stream built WITH the overlay element hot-swaps the PNG by mtime
  // and its tee to /preview follows. One built without it (no overlay was
  // selected when it started, or it is above 1080p) can't show one until it is
  // rebuilt — that was the 2026-12-09 bug on 85E4: overlay.set answered ok and
  // nothing appeared. Not awaited, for the same reason as below.
  if (url && sc.isStreaming) rebuildStreamForOverlay(camIdx, `Overlay set ${via}`);

  // An idle one does, and it is NOT awaited:
  // draining the start queue and respawning took 4.9 s when measured, which is
  // half the app's request timeout spent holding a BLE command slot on a link
  // that carries 1,700 bytes a second. The reply says the overlay was set,
  // which is true the moment the config is written; the preview catches up a
  // second or two later, which is what the app asked for.
  if (!sc.isStreaming && !hotSwapped) {
    const reason = `Overlay set to ${id || "none"} ${via}`;
    const warn = (e) => console.warn(`⚠️  [Cam${camIdx}] idle preview rebuild: ${e.message}`);
    if (url && _idlePreviewHasOverlay[camIdx]) {
      // The element is already in the running pipeline, which reloads the PNG
      // on mtime. Switching between overlays therefore needs no restart at all
      // — and not restarting is what keeps the HLS muxer, and the app's
      // player, from having to start over.
      console.log(`♻️  [Cam${camIdx}] Overlay switch — hot-swapping PNG in place (no rebuild)`);
    } else if (url) {
      rebuildIdlePreviewWhenOverlayReady(camIdx, reason).catch(warn);
    } else {
      rebuildIdlePreview(camIdx, reason).catch(warn);
    }
  }

  // Setting the SAME overlay again is a refresh, deliberately: it re-reads the
  // design and redraws. applyEffectiveOverlay() does nothing when the renderer
  // is already pointed at that URL, which is right for a retarget and wrong
  // for the "it has stopped following the table, try again" case the operator
  // is actually in. This is the same call /api/overlay/refresh makes.
  if (url) {
    const producer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;
    if (producer && typeof producer.refresh === "function") {
      try { producer.refresh(); } catch (e) { console.warn(`overlay refresh [Cam${camIdx}]: ${e.message}`); }
    }
  }
  io.emit("streamStatus", { ...sc.getStatus(), cameraIndex: camIdx });

  console.log(`🎨 [Cam${camIdx}] Overlay set ${via}: ${id || "none"}`);
  return { camera: camIdx, current: bleCurrentOverlay(camIdx) };
}

// Which table each camera is on can change in DigitalPool at any time — a
// camera gets reassigned on the devices tab, or by duocastCameras set_table —
// and tableNames refreshes on a SIX HOUR timer, which was fine when its only
// job was labelling alert emails. The app puts it on screen, so a stale label
// is wrong in front of somebody. This kicks a refresh when the cached answer
// is older than a minute, without blocking the status that asked: the caller
// gets what is cached now, the next one gets the new value.
const TABLE_NAME_MAX_AGE_MS = 60 * 1000;
let _tableNamesRefreshedAt = 0;
let _tableNamesRefreshing = false;

let _tableNamesRefresh = Promise.resolve();
/**
 * Refresh the table cache when it is more than a minute old. Returns the
 * refresh in flight (or a resolved promise), so a caller that can afford to
 * wait — the web page's status, which puts the tables in the heading — may;
 * the BLE status does not.
 */
function freshenTableNames() {
  const now = Date.now();
  if (_tableNamesRefreshing || now - _tableNamesRefreshedAt < TABLE_NAME_MAX_AGE_MS) return _tableNamesRefresh;
  _tableNamesRefreshing = true;
  _tableNamesRefreshedAt = now;
  _tableNamesRefresh = Promise.resolve()
    .then(() => tableNames.refresh())
    .catch((e) => console.warn(`table names refresh: ${e.message}`))
    .finally(() => { _tableNamesRefreshing = false; });
  return _tableNamesRefresh;
}

/** Whether a camera slot has a source that is there now: a USB device node that exists, or a configured network source. */
function cameraPresent(camIdx) {
  const source = getActiveSource(camIdx);
  if (source.type === "usb") return fsSync.existsSync(source.device || (camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE));
  if (source.type === "rtsp") return !!source.rtspUrl;
  if (source.type === "rtmp") return !!source.rtmpUrl;
  if (source.type === "ndi")  return !!source.ndiName;
  return false;
}

/**
 * The tables the page heading names: each present camera's table label, in
 * camera order, without repeats ("Table 2", or "Table 2" and "Table 5" when
 * the cameras cover two tables). An empty slot is skipped even when
 * tableNames still holds a label for it — on a one-camera box both slots can
 * carry the same cached label. Falls back to the table the box was
 * registered to when no camera's table is known yet.
 */
function headingTables(cfg) {
  const tables = [];
  for (const camIdx of [1, 2]) {
    if (!cameraPresent(camIdx)) continue;
    const label = tableNames.get(camIdx);
    if (label && !tables.includes(label)) tables.push(label);
  }
  if (!tables.length && cfg.tableName) tables.push(cfg.tableName);
  return tables;
}

/** §6.12 `stream.status`. One entry per camera slot. */
function bleStreamStatus() {
  const cfg = loadRemoteConfig();
  // Two shapes in the field. A box registered through the newer path gets a
  // `devices[]` with a row per camera; one registered earlier has a single
  // scalar `deviceId`, which is the box's own venue_devices row and therefore
  // camera 1's. Seen on 85E4: { registered: true, deviceId: 1713 } and no
  // array at all, which the array-only lookup read as "not registered yet".
  const devices = Array.isArray(cfg.devices) ? cfg.devices : [];
  const scalarDeviceId = !devices.length && cfg.deviceId ? String(cfg.deviceId) : null;
  freshenTableNames();
  const cameras = [1, 2].map((camIdx) => {
    const sc = getSC(camIdx);
    const live = _bleStream[camIdx];
    const present = cameraPresent(camIdx);

    // The controller is the authority on whether a pipeline is up; the tracker
    // adds what it cannot say — that a start is still in flight, and why the
    // last one failed. Reconciling them here means a phone that connects
    // mid-stream is told the truth rather than whatever this process happened
    // to witness.
    let state = live.state;
    if (sc.isStreaming && state !== "starting") state = "streaming";
    else if (!sc.isStreaming && state === "streaming") state = "idle";
    const dest = (sc.streamConfig && sc.streamConfig.destination) || "";
    const savedProtocol = String((sc.streamConfig && sc.streamConfig.protocol) || "").trim();
    const device = devices.find((d) => Number(d.camera) === camIdx) || null;
    return {
      camera: camIdx,
      // Two different things, kept apart because the app shows them together
      // as "<table> - Camera <n>":
      //   name  — a custom label for this camera, if the box has one
      //   table — the table its venue_devices row points at, refreshed above
      // An absent camera has neither. tableNames caches a label per slot, and
      // on a one-camera box both slots can hold the same one — 85E4 has
      // {"1":"Table 1","2":"Table 1"} — so letting an empty slot inherit it
      // put two cameras called "Table 1" in the app's list.
      name: present ? ((sc.streamConfig && sc.streamConfig.name) || null) : null,
      table: present ? (tableNames.get(camIdx) || null) : null,
      present,
      state,
      // A saved protocol IS a destination, whether or not there is a URL to go
      // with it. The normal DigitalPool setup — rtsp or srt, pulled by Wowza —
      // has no URL at all, and so did rtmp with no target, which publishes to
      // the local MediaMTX. Requiring a URL reported `destination: null` for a
      // perfectly configured camera, and the app read that as "nowhere to
      // stream" and greyed out Start. null now means only that nothing at all
      // is configured, which with protocol defaulting to "rtsp" is rare.
      destination: savedProtocol
        ? {
            kind: bleDestinationKind(sc, camIdx),
            url: dest ? StreamController.redactStreamKey(dest) : null,
            // What the phone called it when it set the key, e.g.
            // "YouTube · My Channel", so the camera row can say where it goes
            // without the app having to recognise an RTMP hostname.
            label: (sc.streamConfig && sc.streamConfig.destinationLabel) || null,
          }
        : null,
      liveSince: live.liveSince,
      bitrateMbps: live.bitrateMbps,
      fps: live.fps,
      recording: recordingManager.isCameraRecording(camIdx),
      deviceId: device ? String(device.id || device.device_id || "") || null
                       : (camIdx === 1 ? scalarDeviceId : null),
      lastError: live.lastError,
      ptz: blePtzCapability(camIdx),
      overlay: bleCurrentOverlay(camIdx),
      preview: bleHlsPreview(camIdx, present),
    };
  });
  return { cameras };
}

/** §6.12 `stream.start` — returns the RESULTING state, not an ack. */
async function bleStreamStart(camIdx) {
  const sc = getSC(camIdx);
  if (sc.isStreaming) {
    return { camera: camIdx, state: "streaming", liveSince: _bleStream[camIdx].liveSince, already: true };
  }
  const source = getActiveSource(camIdx);
  if (source.type === "none") {
    const err = new Error(
      `No camera is assigned to camera ${camIdx} on this box. `
      + "Open the camera's web page, go to Camera Settings and choose a camera for this slot."
    );
    err.bleCode = "NO_CAMERA";
    throw err;
  }
  // Rare — protocol defaults to "rtsp" — but a config with none would fail
  // deep in the pipeline builder with "Unsupported protocol: ", which is not
  // a sentence anybody can act on.
  if (!String((sc.streamConfig && sc.streamConfig.protocol) || "").trim()) {
    const err = new Error(
      "This camera has no output mode set. Open the camera's web page, go to "
      + "Stream Settings → Output and choose one."
    );
    err.bleCode = "NOT_CONFIGURED";
    throw err;
  }
  // The gate is registration-only now (fb90305), but go through it rather than
  // around it so the BLE path can never become the one that skips a check the
  // web UI makes.
  const refusal = streamStartGate(null, sc.streamConfig, sc);
  if (refusal) {
    const err = new Error(refusal.error);
    err.bleCode = refusal.registrationRequired ? "NOT_REGISTERED" : "STREAM_FAILED";
    throw err;
  }

  const live = _bleStream[camIdx];
  live.lastError = null;
  live.lastErrorAt = 0;
  _bleStreamStarting[camIdx] = true;
  let outcome;
  try {
    await sc.startStream(sc.streamConfig, { skipEntitlementCheck: true });
    outcome = await waitForStreamOutcome(camIdx);
  } finally {
    _bleStreamStarting[camIdx] = false;
  }

  // Whatever happened, the phone hears it once, from here.
  live.state = outcome.state;
  if (outcome.state === "streaming") {
    live.lastError = null;
    if (!live.liveSince) live.liveSince = new Date().toISOString();
  }
  pushBleStreamState(camIdx, { force: true });

  if (outcome.state !== "streaming") {
    const err = new Error(outcome.lastError || "The stream did not start");
    err.bleCode = "STREAM_FAILED";
    throw err;
  }
  return { camera: camIdx, state: "streaming", liveSince: live.liveSince };
}

/**
 * Wait for the pipeline to say what happened, up to §6.12's 15 s.
 *
 * **Polls `isStreaming` rather than racing the events**, which is the point.
 * Starting is noisy: startStream() kills the idle preview and tears down any
 * previous pipeline, so `stopped` fires while isStreaming is still false, and a
 * first attempt can exit and retry. Resolving on the FIRST of
 * started/error/stopped therefore answered "idle" — and so STREAM_FAILED — for
 * a camera that went on to stream perfectly. That is exactly what the app saw:
 * an error straight away, with the stream running.
 *
 * A start that ends up streaming can no longer report an error. One that really
 * fails still answers early, once an error has stood unrecovered for
 * STREAM_ERROR_GRACE_MS, rather than making somebody wait out the full timeout
 * for news that is already in.
 */
const STREAM_ERROR_GRACE_MS = 3000;

function waitForStreamOutcome(camIdx, timeoutMs = 15000) {
  const sc = getSC(camIdx);
  const live = _bleStream[camIdx];
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      // The controller is the authority. If it says it is streaming, it is,
      // whatever was emitted on the way here.
      if (sc.isStreaming) return resolve({ state: "streaming", lastError: null });
      const erroredFor = live.lastErrorAt ? Date.now() - live.lastErrorAt : 0;
      if (live.lastError && erroredFor >= STREAM_ERROR_GRACE_MS) {
        return resolve({ state: "error", lastError: live.lastError });
      }
      if (Date.now() >= deadline) {
        return resolve({ state: live.lastError ? "error" : "idle", lastError: live.lastError || null });
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

/**
 * §6.16 `stream.destination.set` — where a camera sends its video.
 *
 * Two kinds:
 *   digitalpool — back to the datacenter pull (rtsp). No URL, no key.
 *   rtmp        — a push the phone supplies: a YouTube reusable stream key, a
 *                 Facebook Page's persistent key, or any RTMP target.
 *
 * The protocol is baked into the pipeline when it is built, so a live camera
 * has to be restarted for a change to take effect. That is the operator's call
 * and not ours: a live camera refuses with STREAM_LIVE unless `restart: true`
 * is sent, so the app can ask first and the box never cuts a broadcast itself.
 */
async function bleStreamDestinationSet(camIdx, args = {}) {
  const kind = String(args.kind || "").toLowerCase();
  if (kind !== "digitalpool" && kind !== "rtmp") {
    const err = new Error('kind must be "digitalpool" or "rtmp"');
    err.bleCode = "BAD_REQUEST";
    throw err;
  }

  let protocol = "rtsp";
  let destination = "";
  let label = null;

  if (kind === "rtmp") {
    const server = String(args.server || "").trim().replace(/\/+$/, "");
    const key = String(args.key || "").trim();
    if (!/^rtmps?:\/\/[^/\s]+/i.test(server)) {
      const err = new Error("Give an RTMP server address, like rtmp://a.rtmp.youtube.com/live2");
      err.bleCode = "BAD_REQUEST";
      throw err;
    }
    if (!key) {
      const err = new Error("Give the stream key for that destination.");
      err.bleCode = "BAD_REQUEST";
      throw err;
    }
    protocol = "rtmp";
    destination = `${server}/${key}`;
    label = args.label ? String(args.label).slice(0, 120) : null;
  }

  const sc = getSC(camIdx);
  const changed = (sc.streamConfig.protocol || "") !== protocol
               || (sc.streamConfig.destination || "") !== destination;

  const wasStreaming = sc.isStreaming;
  if (wasStreaming && changed && args.restart !== true) {
    const err = new Error(
      "This camera is live. Changing where it streams restarts it, which "
      + "interrupts the broadcast. Send restart: true to go ahead."
    );
    err.bleCode = "STREAM_LIVE";
    throw err;
  }

  if (wasStreaming && changed) {
    await bleStreamStop(camIdx);
    await new Promise((r) => setTimeout(r, 1500));
  }

  sc.updateConfig({ protocol, destination, destinationLabel: label });

  let restarted = false;
  if (wasStreaming && changed) {
    await bleStreamStart(camIdx);
    restarted = true;
  }

  console.log(`📡 [Cam${camIdx}] Destination set over BLE: ${kind}${label ? ` (${label})` : ""}`);
  io.emit("streamStatus", { ...sc.getStatus(), cameraIndex: camIdx });
  return {
    camera: camIdx,
    destination: {
      kind: bleDestinationKind(sc, camIdx),
      url: destination ? StreamController.redactStreamKey(destination) : null,
      label,
    },
    restarted,
  };
}

/** §6.12 `stream.stop`. Idempotent — stopping an idle camera is not an error. */
async function bleStreamStop(camIdx) {
  const sc = getSC(camIdx);
  if (!sc.isStreaming) return { camera: camIdx, state: _bleStream[camIdx].state, already: true };
  await sc.stopStream();
  return { camera: camIdx, state: "idle" };
}

// ── CPU load broadcasting ─────────────────────────────────────────────────────
// Reads /proc/stat every 2 seconds and broadcasts the CPU usage percentage
// to all connected clients via socket.
let _prevCpuIdle = null;
let _prevCpuTotal = null;

function readCpuPercent() {
  try {
    const stat = fsSync.readFileSync("/proc/stat", "utf8");
    const vals = stat.split("\n")[0].split(/\s+/).slice(1).map(Number);
    // Fields: user nice system idle iowait irq softirq steal guest guest_nice
    const idle  = vals[3] + (vals[4] || 0); // idle + iowait
    const total = vals.reduce((a, b) => a + b, 0);
    if (_prevCpuIdle !== null) {
      const idleDelta  = idle  - _prevCpuIdle;
      const totalDelta = total - _prevCpuTotal;
      _prevCpuIdle  = idle;
      _prevCpuTotal = total;
      return totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0;
    }
    _prevCpuIdle  = idle;
    _prevCpuTotal = total;
    return null; // first read — no delta yet
  } catch (_) { return null; }
}

setInterval(() => {
  const percent = readCpuPercent();
  if (percent !== null) io.emit("cpuLoad", { percent });
}, 2000);

// ── Captive portal detection ──────────────────────────────────────────────
// iOS and Android run two independent checks when joining a WiFi network:
//
//   HTTP probe  (port 80 → 3000):
//     Always return 302 → admin UI.  This opens the OS captive-portal
//     mini-browser on EVERY connection automatically, so the user always
//     lands on the control panel without typing an IP address.
//
//   HTTPS probe (port 443 → 3443, iOS 14+):
//     Always return 200 Success.  This is the internet-connectivity check —
//     iOS uses it to decide whether to stay on the network.  A 200 here
//     keeps the phone on the hotspot even while the HTTP probe returns a
//     redirect.  These two checks are independent.
//
// Net result: portal opens on every connect AND phone never switches away.
// Requires the self-signed cert at /etc/ssl/digitalpool/cert.pem (see README § 7c).
//
// Windows NCSI always gets the literal text it expects; a redirect breaks it.

const _CAPTIVE_SUCCESS_HTML = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>';
const _CAPTIVE_PORTAL_URL   = `http://${DEFAULT_AP_IP}:${PORT}`;

function _sendCaptiveResponse(req, res) {
  const isHttps = !!(req.socket && req.socket.encrypted);
  const cleanIp = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (isHttps) {
    // HTTPS internet-connectivity check → always Success (keeps phone on hotspot)
    console.log(`📶 Captive portal probe (HTTPS✓): ${req.method} ${req.path} from ${cleanIp}`);
    res.set('Content-Type', 'text/html').set('Cache-Control', 'no-store').send(_CAPTIVE_SUCCESS_HTML);
  } else {
    // HTTP captive-portal probe → always redirect → mini-browser opens every time
    console.log(`📶 Captive portal probe (HTTP→portal): ${req.method} ${req.path} from ${cleanIp}`);
    res.set('Cache-Control', 'no-store').redirect(302, _CAPTIVE_PORTAL_URL);
  }
}

function _sendCaptive204(req, res) {
  const isHttps = !!(req.socket && req.socket.encrypted);
  const cleanIp = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  console.log(`📶 Captive portal probe (${isHttps ? 'HTTPS✓' : 'HTTP→portal'}): ${req.method} ${req.path} from ${cleanIp}`);
  if (isHttps) {
    res.status(204).end();
  } else {
    res.set('Cache-Control', 'no-store').redirect(302, _CAPTIVE_PORTAL_URL);
  }
}

// Apple probes (iOS 6+, macOS)
app.get('/hotspot-detect.html',          _sendCaptiveResponse);
app.get('/library/test/success.html',    _sendCaptiveResponse);
app.get('/success.html',                 _sendCaptiveResponse);
// Android / Chrome probes
app.get('/generate_204',                 _sendCaptive204);
app.get('/gen_204',                      _sendCaptive204);
// Windows NCSI — always return exact expected text (redirect breaks NCSI)
app.get('/ncsi.txt',        (req, res) => { console.log(`📶 Captive NCSI from ${req.ip}`);        res.send('Microsoft NCSI'); });
app.get('/connecttest.txt', (req, res) => { console.log(`📶 Captive connecttest from ${req.ip}`); res.send('Microsoft Connect Test'); });
app.get('/redirect',        (req, res) => { console.log(`📶 Captive redirect from ${req.ip}`);    res.send('Microsoft Connect Test'); });
// Amazon Kindle / Fire OS
app.get('/kindle-wifi/wifistub.html',    _sendCaptiveResponse);
// ─────────────────────────────────────────────────────────────────────────

// ── Public auth routes (no requireAuth guard) ────────────────────────────────
// Login page — serve the standalone HTML file directly
app.get("/login", (req, res) => {
  if (isHotspotRequest(req)) return res.redirect("/"); // hotspot: skip login
  if (req.session?.user)     return res.redirect("/"); // already logged in
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

app.post("/api/auth/login", express.json(), async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "Username and password are required" });
  try {
    const ok = await authManager.verifyPassword(username, password);
    if (!ok) return res.status(401).json({ error: "Invalid username or password" });
    const user = authManager.findUser(username);
    req.session.user = { username: user.username, role: user.role, forcePasswordChange: user.forcePasswordChange };
    req.session.save(() => res.json({ success: true, user: req.session.user }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

app.get("/api/auth/me", (req, res) => {
  if (isHotspotRequest(req)) return res.json({ user: { username: "hotspot", role: "admin", hotspot: true } });
  if (!req.session?.user)    return res.status(401).json({ error: "Unauthorized" });
  res.json({ user: req.session.user });
});

/**
 * GET /api/ping — "can this phone reach this camera, and is it the right one?"
 *
 * The app calls this before opening the web UI (§10 step 5). Two reasons it is
 * a real endpoint rather than a GET of `/`:
 *
 *   * `/` redirects to /login when there is no session, so the app would be
 *     measuring reachability by the shape of a redirect, and paying for an
 *     HTML response to do it.
 *   * **It answers a question the app cannot otherwise ask.** The address came
 *     from `net.status` over Bluetooth, and a LAN address is a lease, not an
 *     identity — by the time somebody taps "Manage Device" the router may have
 *     given it to a different device. `shortId` lets the app confirm it
 *     reached the camera it was talking to rather than whatever now answers on
 *     that IP, which matters because the next thing it does is hand over a
 *     one-time admin login.
 *
 * Unauthenticated by necessity, and deliberately thin: the name and shortId
 * are already broadcast to anyone in Bluetooth range (§5.2), so this exposes
 * nothing new. No venue, no owner, no registration state.
 */
app.get("/api/ping", (req, res) => {
  const mac = getPrimaryMac();
  res.json({
    ok: true,
    name: getDisplayName(),
    shortId: mac ? mac.replace(/:/g, "").slice(-4) : "",
    proto: 1,
  });
});

// ── One-time login links from the mobile app (BLUETOOTH_ONBOARDING.md §9.2) ──
//
// The app has already established who the user is, over an encrypted BLE link.
// Rather than make them type the shared admin password into a phone, it asks
// the box for a single-use link and opens it in an in-app browser; the box
// turns that link into a logged-in session.
//
// This is a password-free admin login, so the properties that keep it safe
// matter more than the convenience:
//
//   * A token is ONLY ever minted over BLE (bleBridge.cmdWebLink). There is no
//     HTTP route that issues one, so being able to reach this box over the
//     network is not enough to get one.
//   * 32 random bytes — 256 bits. Guessing is not a threat; the short life and
//     single use are about a link leaking after the fact (shoulder-surfing, a
//     screenshot, an in-app browser's history).
//   * In memory only. A restart invalidates every outstanding token, which is
//     the right default for something this powerful.
//   * Single use, 120 seconds.
//
// Until grants land (§7) the BLE side additionally refuses to mint one unless
// BLE_DEV_NO_AUTH=1, so a stranger in range cannot get themselves an admin
// session on a box in a bar.
const HANDOFF_TTL_MS = 120 * 1000;
const _handoffTokens = new Map();   // token -> { identity, expiresAt }

function createHandoffToken(identity) {
  const now = Date.now();
  // Opportunistic sweep — this map only ever holds a handful of entries, and
  // an expired token must not linger in memory longer than it has to.
  for (const [key, value] of _handoffTokens) {
    if (value.expiresAt <= now) _handoffTokens.delete(key);
  }
  const token = require("crypto").randomBytes(32).toString("hex");
  _handoffTokens.set(token, { identity, expiresAt: now + HANDOFF_TTL_MS });
  return { token, expiresIn: Math.round(HANDOFF_TTL_MS / 1000) };
}

function consumeHandoffToken(token) {
  if (typeof token !== "string" || !token) return null;
  const entry = _handoffTokens.get(token);
  if (!entry) return null;
  _handoffTokens.delete(token);          // single use, consumed even if expired
  if (entry.expiresAt <= Date.now()) return null;
  return entry.identity;
}

app.get("/auth/handoff", (req, res) => {
  const identity = consumeHandoffToken(req.query.t);
  if (!identity) {
    // Deliberately the same answer for "never existed", "already used" and
    // "expired" — there is nothing useful to tell a browser here, and the app
    // can always mint another.
    return res.redirect("/login?handoff=expired");
  }
  req.session.user = {
    username:            identity.username,
    displayName:         identity.displayName,
    role:                "admin",
    // The app user never had a local password and does not need one, so the
    // first-login prompt would be a dead end.
    forcePasswordChange: false,
    via:                 "app",
  };
  console.log(`🔑 App handoff: signed in as ${identity.username} (${identity.displayName})`);
  req.session.save(() => res.redirect("/"));
});

// ── Apply auth guard to everything below ────────────────────────────────────
app.use(requireAuth);

// ── Static files (guarded — index.html requires auth, assets pass through) ──
app.use(express.static("public"));
app.use(express.json());

// ── User management API (admin only) ─────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (isHotspotRequest(req)) return next(); // hotspot users are implicitly admin
  if (req.session?.user?.role === "admin") return next();
  res.status(403).json({ error: "Admin access required" });
}

// dpadmin-only — used for sensitive system toggles (SSH enable/disable, etc.)
// Hotspot users are NOT implicitly dpadmin: physical-network presence shouldn't
// grant the ability to open SSH on the box.
function requireDpAdmin(req, res, next) {
  if (req.session?.user?.username === "dpadmin") return next();
  res.status(403).json({ error: "dpadmin access required" });
}

app.get("/api/users", requireAdmin, (req, res) => {
  res.json({ users: authManager.listUsers() });
});

app.post("/api/users", requireAdmin, express.json(), async (req, res) => {
  try {
    const { username, password, role } = req.body || {};
    const user = await authManager.addUser(username, password, role);
    res.json({ success: true, user });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete("/api/users/:username", requireAdmin, async (req, res) => {
  try {
    const target = req.params.username;
    if (target === req.session?.user?.username)
      return res.status(400).json({ error: "You cannot delete your own account" });
    authManager.deleteUser(target);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put("/api/users/:username/role", requireAdmin, express.json(), async (req, res) => {
  try {
    authManager.updateRole(req.params.username, req.body.role);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Any authenticated user may change their own password; admin may change anyone's
app.put("/api/users/:username/password", express.json(), async (req, res) => {
  const { username } = req.params;
  const { oldPassword, newPassword } = req.body || {};
  const caller = req.session?.user;
  const isAdmin = isHotspotRequest(req) || caller?.role === "admin";
  // Non-admin can only change their own password
  if (!isAdmin && caller?.username !== username)
    return res.status(403).json({ error: "Forbidden" });
  try {
    // Non-admin must supply current password
    await authManager.changePassword(username, newPassword, !isAdmin, oldPassword);
    // Update session if user changed their own password
    if (req.session?.user?.username === username) {
      req.session.user.forcePasswordChange = false;
      req.session.save();
    }
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Remote Access (NetBird) API ── admin only ───────────────────────────────
const REMOTE_CONFIG_FILE = path.join(__dirname, "remote.json");

function loadRemoteConfig() {
  try {
    if (fsSync.existsSync(REMOTE_CONFIG_FILE))
      return JSON.parse(fsSync.readFileSync(REMOTE_CONFIG_FILE, "utf8"));
  } catch (e) { /* ignore */ }
  return { deviceName: "", enabled: false, registered: false, ownerEmail: "", registeredAt: null };
}

function saveRemoteConfig(cfg) {
  fsSync.writeFileSync(REMOTE_CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

/**
 * The device name is NOT user-settable.  It is permanently the system hostname
 * assigned at flash/reset time (dp-stream-<last 4 of MAC>).  The flash script
 * seeds remote.json with it; this returns the authoritative, sanitised value,
 * falling back to the live OS hostname if the config was cleared.
 */
function getDeviceName() {
  const cfg = loadRemoteConfig();
  const raw = cfg.deviceName || os.hostname() || "digitalpool-camera";
  return raw.trim().toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "digitalpool-camera";
}

/**
 * Return this device's primary hardware MAC address (lowercase, colon-separated).
 * Always prefers the wired ethernet NIC (en/eth) and returns its burned-in MAC
 * even when the port has no cable/link — this is the interface the hostname
 * suffix (dp-stream-<last 4>) is derived from, so the two always agree.  Falls
 * back to WiFi (wl) then any other physical NIC only when no wired port exists.
 * Returns "" if none can be read.
 */
/**
 * The product name for this unit: `DP-DuoCast-B1B5`.
 *
 * Deliberately separate from getDeviceName(). That one is the canonical
 * identifier — the hostname — and has to stay lowercase and DNS-safe because
 * the NetBird peer name and the mediamtx host entries are derived from it.
 * This is the human-facing form, and it is what the app's scan list, the web
 * UI and the sticker on the box all show. The two always share their last four
 * hex digits, so a box has one identity with two spellings.
 *
 * Derived from the MAC rather than from the hostname so that it is right even
 * on a box an operator has renamed, and so it matches what ble/dp-ble.py and
 * bleBridge.js compute independently.
 */
function getDisplayName() {
  const mac = getPrimaryMac();
  const suffix = mac ? mac.replace(/:/g, "").slice(-4).toUpperCase() : "0000";
  return `DP-DuoCast-${suffix}`;
}

function getPrimaryMac() {
  const NET_DIR = "/sys/class/net";
  // Lower rank = higher priority: wired ethernet first, then WiFi, then other.
  const rank = (n) => (/^(en|eth)/.test(n) ? 0 : /^wl/.test(n) ? 1 : 2);
  try {
    // Reading /sys/.../address returns the MAC regardless of carrier/link state,
    // so a wired port with no cable plugged in still wins over WiFi.
    const ordered = fsSync.readdirSync(NET_DIR).sort((a, b) => rank(a) - rank(b));
    for (const iface of ordered) {
      if (iface === "lo") continue;
      // Skip virtual interfaces (no backing device) — matches firstboot.
      if (!fsSync.existsSync(`${NET_DIR}/${iface}/device`)) continue;
      let mac = "";
      try { mac = fsSync.readFileSync(`${NET_DIR}/${iface}/address`, "utf8").trim().toLowerCase(); }
      catch { continue; }
      if (mac && mac !== "00:00:00:00:00:00") return mac;
    }
  } catch { /* not Linux / no sysfs — fall through */ }
  // Fallback: os.networkInterfaces() (skips internal + null MACs).  Note this
  // only lists interfaces that are up, so it's a last resort — the sysfs path
  // above is what covers a wired port with no active link.
  try {
    const nics = os.networkInterfaces();
    for (const name of Object.keys(nics).sort((a, b) => rank(a) - rank(b))) {
      if (name === "lo") continue;
      for (const addr of nics[name] || []) {
        if (addr.internal) continue;
        const mac = (addr.mac || "").toLowerCase();
        if (mac && mac !== "00:00:00:00:00:00") return mac;
      }
    }
  } catch { /* ignore */ }
  return "";
}

/**
 * POST a registration payload to the DigitalPool Firebase Cloud Function.
 * The function authenticates the operator's DigitalPool account server-side,
 * verifies venue ownership, records the device + its NetBird IP, and returns
 * the account's venue(s).  No Firebase API keys or SDK live on the device — the
 * only thing sent is the operator's email + password over HTTPS, and only during
 * registration (never persisted).
 *
 * Resolves to { statusCode, body }.  `body` is the parsed JSON response.
 */
function callDigitalPoolRegister(payload) {
  const fn = process.env.DIGITALPOOL_REGISTER_FUNCTION || "registerCameraDevice";
  return callDigitalPoolFunction(fn, payload);
}

// The recurring subscription check runs off the same cloud function under the
// `subscription` action, using the account id recorded at registration — no
// password is kept, so it cannot re-authenticate the operator.  Identity comes
// from remote.json, read fresh on every check so a re-registration is picked up.
subscriptionManager.init({
  getIdentity: () => {
    const cfg = loadRemoteConfig();
    return {
      registered: isRegistered(),
      userId:     cfg.userId     || "",
      ownerEmail: cfg.ownerEmail || "",
      deviceId:   cfg.deviceId   || "",
      deviceName: getDeviceName(),
      macAddress: cfg.macAddress || getPrimaryMac(),
      netbirdIp:  cfg.netbirdIp  || "",
      venueId:    cfg.venueId    || "",
    };
  },
  onChange: (status) => {
    io.emit("subscriptionStatus", status);
    // A package gained or lost changes whose overlay is composited.  Retarget
    // the renderer now; a running stream hot-swaps the PNG without restarting.
    for (const idx of [1, 2]) {
      Promise.resolve()
        .then(() => applyEffectiveOverlay(idx))
        .catch((e) => console.warn(`⚠️  [Cam${idx}] overlay retarget failed:`, e.message));
    }
    // No plan: the DUOCAST Scoreboard goes on, rebuilding a stream that has no
    // overlay element to draw it into
    if (status.defaultOverlay) enforceDefaultOverlay("subscription changed").catch(() => {});
  },
});

/**
 * Bring NetBird up with this device's hostname and poll until it has an IP.
 * Returns the assigned NetBird IP ("" if none within the deadline).
 */
async function ensureNetbirdUp() {
  const name          = getDeviceName();
  const setupKey      = process.env.NETBIRD_SETUP_KEY || "";
  const managementUrl = (process.env.NETBIRD_MANAGEMENT_URL || "").replace(/\/$/, "");
  if (!setupKey) throw new Error("NETBIRD_SETUP_KEY is not configured on this device");

  const cfg   = loadRemoteConfig();
  let upCmd   = `sudo /usr/bin/netbird up --hostname=${name}`;
  if (managementUrl) upCmd += ` --management-url=${managementUrl}`;
  upCmd += ` --setup-key=${setupKey}`;
  if (cfg.sshEnabled) upCmd += ` --allow-server-ssh --enable-ssh-root`;

  try {
    await execAsync(upCmd, { timeout: 30000 });
  } catch (e) {
    console.warn("netbird up (register) warning:", e.stderr || e.message);
  }

  // netbird up returns quickly (queues in background); IP assignment from the
  // management server typically takes 5–20 s on a fresh registration.
  let ip = "";
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    try {
      const st = await netbirdGetStatus();
      if (st.connected && st.ip) { ip = st.ip; break; }
      const remaining = Math.round((deadline - Date.now()) / 1000);
      console.log(`⏳ Registration: status=${st.raw?.daemonStatus || "unknown"} ip=${st.ip || "none"} (${remaining}s left)`);
    } catch { /* daemon not ready yet */ }
    await new Promise(r => setTimeout(r, 3000));
  }
  return ip;
}

/**
 * Return this device's primary local IPv4 address — the one on the interface
 * that holds the default route (the local WAN address the camera reaches the
 * internet through), as opposed to the NetBird/VPN IP.  Skips the NetBird
 * tunnel (wt*), link-local (169.254.*) and secondary DHCP leases.  Resolves to
 * "" if none can be determined.
 */
async function getLocalWanIp() {
  try {
    // Which interface holds the default route?
    let defaultIface = null;
    try {
      const { stdout } = await execAsync("ip route show default 2>/dev/null");
      const m = stdout.match(/dev\s+(\S+)/);
      if (m) defaultIface = m[1];
    } catch { /* fall through to first candidate */ }

    const { stdout } = await execAsync("ip -4 -o addr show scope global 2>/dev/null");
    const addrs = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim() || line.includes(" secondary ")) continue;
      // line format: "3: enp2s0    inet 192.168.1.170/24 brd ... scope global ..."
      const m = line.match(/^\d+:\s+(\S+)\s+inet\s+([0-9.]+)/);
      if (!m) continue;
      const [, iface, address] = m;
      if (address.startsWith("169.254.")) continue; // link-local
      if (/^wt\d+$/.test(iface)) continue;           // NetBird tunnel
      addrs.push({ iface, address });
    }
    if (defaultIface) {
      const hit = addrs.find(a => a.iface === defaultIface);
      if (hit) return hit.address;
    }
    return addrs.length ? addrs[0].address : "";
  } catch {
    // Fallback: os.networkInterfaces() (no way to identify the default route)
    for (const [name, nets] of Object.entries(os.networkInterfaces())) {
      if (/^wt\d+$/.test(name)) continue; // NetBird tunnel
      for (const net of nets) {
        if (!net.internal && net.family === "IPv4" && !net.address.startsWith("169.254."))
          return net.address;
      }
    }
    return "";
  }
}

/**
 * Registration is only allowed for a DigitalPool account that holds a
 * subscription (any plan level).  Reads the subscription the cloud function
 * reported on a verify/assign response, records it, and — when it says the
 * account is NOT subscribed — sends the refusal and returns true.
 *
 * A response that says nothing about subscriptions does not block: the device
 * must keep registering against a cloud function that has not been updated yet
 * (see SUBSCRIPTION_CHECK.md).
 */
/**
 * Did this registration response carry a subscription refusal?
 *
 * **Registering a camera no longer depends on a plan** (Tim, 2026-11-11), so
 * this no longer blocks anything. It is still called on every registration
 * response, for a reason that is easy to delete by accident: asking the
 * question is what RECORDS the subscription facts the device later runs on.
 * `classifyRegistration()` → `recordRegistrationResult()` → `applyParsed()` is
 * how `streamStartGate()` and `effectiveOverlay()` learn what this account
 * has. Stop calling it and a box registers fine, then streams with no idea
 * what it is entitled to until its next scheduled check.
 *
 * What the answer is used for now is wording: an older backend that still
 * refuses with a 402 would otherwise have its plan-and-pricing sentence shown
 * during registration, which is exactly what is not wanted.
 *
 * Returns null when nothing was refused, or a description of the refusal.
 */
function subscriptionRefusal(resp) {
  const { refused, reason, message, parsed } = subscriptionManager.classifyRegistration(resp);
  if (!refused) return null;
  const label = parsed.plan || parsed.status || (reason === "worded" ? "stated in the error text" : "none");
  // Not "refused" any more — registration carries on. Saying otherwise in the
  // journal is actively misleading now: it appeared one line above
  // "✅ Device registered" on the first real app registration, which is exactly
  // the sort of thing that sends somebody debugging a problem that is not there.
  console.log(`🧾 Registration: account has no active subscription [${reason}] (${label})`
            + `${message ? ` — ${message}` : ""} — registering anyway`);
  return {
    message: message || "This DigitalPool account does not have an active subscription. "
                      + "Subscribe at digitalpool.com, then register this camera again.",
    subscription: { plan: parsed.plan, status: parsed.status, expiresAt: parsed.expiresAt },
  };
}


/**
 * Does this look like a Firebase ID token?
 *
 * A shape check, not a validity check — only the backend can say whether a
 * token is genuine, and it does (`admin.auth().verifyIdToken`). The point here
 * is to refuse obvious rubbish before putting it on the wire, since the value
 * arrives over Bluetooth from whatever chose to connect.
 */
/**
 * What a registration failure says when the real reason was a plan.
 *
 * Nothing shown while somebody is setting a camera up mentions plans, pricing
 * or Enterprise (Tim, 2026-11-11). A current backend never refuses for those
 * reasons at all; this only covers a box talking to an older one, where the
 * alternative would be relaying its "subscribe at..." sentence verbatim.
 */
const PLAIN_REGISTRATION_FAILURE =
  "The camera could not be registered. Try again, and contact DigitalPool support if it keeps failing.";

/**
 * Turn a refused registration response into a code the app can act on.
 *
 * **The status code decides first.** An earlier version asked
 * `statusCode === 401 || ok === false || success === false` in one breath, so
 * ANY refusal carrying `success:false` became AUTH_FAILED whatever its status
 * — and the backend answers a missing venue with 404 and `success:false`. The
 * app duly told the user their sign-in had failed when the real problem was
 * the venue, which is the worst kind of wrong message: specific, confident and
 * about the wrong thing. Seen on 2026-11-11 as
 * `AUTH_FAILED "Venue not found"`.
 *
 * Returns a refusal object, or null when the response is not a refusal.
 */
function classifyRegistrationRefusal(resp, planRefusal) {
  const wording = (fallback) => (planRefusal ? PLAIN_REGISTRATION_FAILURE
                                             : (resp.body?.error || fallback));
  if (resp.statusCode === 401) {
    return {
      state: "refused", code: "AUTH_FAILED",
      message: wording("DigitalPool did not accept that sign-in"),
    };
  }
  if (resp.statusCode >= 400) {
    return {
      state: "refused", code: "REGISTRATION_FAILED",
      message: wording(`Registration service error (HTTP ${resp.statusCode})`),
    };
  }
  // A 2xx that still says no. The only thing it can mean is that the identity
  // was not accepted — a specific problem would have carried a status.
  if (resp.body?.ok === false || resp.body?.success === false) {
    return {
      state: "refused", code: "AUTH_FAILED",
      message: wording("DigitalPool did not accept that sign-in"),
    };
  }
  return null;
}

function looksLikeIdToken(token) {
  return typeof token === "string"
    && token.length >= 100 && token.length <= 8192
    && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}

/**
 * The credentials half of a registration call.
 *
 * Two ways in. The web UI sends the operator's DigitalPool email and password.
 * The mobile app sends the signed-in user's **Firebase ID token** instead, so
 * nobody types a password into a phone to set up a camera — the login they
 * already did is the authentication, and the backend verifies the token.
 *
 * Neither is ever written to disk, and neither is ever logged. What persists
 * is `userId` and `ownerEmail` from the response, which is what the recurring
 * subscription check is keyed by.
 */
function registrationCredentials(credentials) {
  if (credentials && credentials.idToken) return { idToken: credentials.idToken };
  return { email: credentials.email, password: credentials.password };
}

/**
 * Register this device, returning a result rather than writing to a response.
 *
 * This is the one registration path; `/api/setup/register` and the BLE
 * `register.start` are both thin callers of it, so the web UI and the app
 * cannot drift apart (§9.1). The ordering is the ordering registration has
 * always had, and each step is here for a reason:
 *
 *   1. NetBird first, because the device has to report an IP it actually has.
 *   2. Persist name/email/IP/MAC before calling out, so a crash mid-flight
 *      does not lose what we knew.
 *   3. Classify a subscription refusal BEFORE treating ok:false as an auth
 *      failure — a refusal legitimately arrives as ok:false, and reading it as
 *      "wrong password" sends the operator off fixing the wrong thing.
 *
 * Returns one of:
 *   { state: "registered",  venue, ip, ... }
 *   { state: "chooseVenue", venues, assignedVenueId, ip }
 *   { state: "needVenue",   ip }
 *   { state: "refused",     code, message, url? }
 *
 * `onProgress(stage)` reports "netbird" | "verifying" | "assigning".
 */
async function registerWith(credentials, {
  venueId = "", venueName = "", venueSlug = "",
  newVenue = null,
  tableId = "", newTable = null,
  alwaysChooseVenue = false,
  onProgress = () => {},
} = {}) {
  const deviceName = getDeviceName();
  const macAddress = getPrimaryMac();
  const auth = registrationCredentials(credentials);

  onProgress("netbird");
  let ip;
  try {
    ip = await ensureNetbirdUp();
  } catch (e) {
    return { state: "refused", code: "REGISTRATION_FAILED", message: e.message };
  }
  if (!ip) {
    return {
      state: "refused", code: "REGISTRATION_FAILED",
      message: "NetBird did not receive an IP within 90 s. Check service logs.",
    };
  }

  const cfg0 = loadRemoteConfig();
  cfg0.deviceName = deviceName;
  if (auth.email) cfg0.ownerEmail = auth.email;
  cfg0.netbirdIp  = ip;
  cfg0.macAddress = macAddress;
  saveRemoteConfig(cfg0);

  const localIp = await getLocalWanIp();

  // When a venue is already chosen — an existing one, or a new one to create —
  // this is the assign step; otherwise verify first and find out what the
  // account has.
  if (!venueId && !newVenue) {
    onProgress("verifying");
    let verify;
    try {
      verify = await callDigitalPoolRegister({
        action: "verify", ...auth, deviceName, macAddress, netbirdIp: ip, local_ip: localIp,
      });
    } catch (e) {
      return {
        state: "refused", code: "NO_INTERNET",
        message: `Could not reach DigitalPool: ${e.message}`,
      };
    }

    // Records the subscription facts; never refuses. See subscriptionRefusal().
    const noted = subscriptionRefusal(verify);
    // Both spellings: the cloud function answers `success:false` on a rejected
    // sign-in and `ok:false` elsewhere, and subscriptionManager already treats
    // the two as equivalent. Checking only one would let an HTTP 200 refusal
    // fall through to the success path and be read for a venue list it does
    // not have.
    const verifyRefusal = classifyRegistrationRefusal(verify, noted);
    if (verifyRefusal) return verifyRefusal;

    const verifiedUserId = verify.body?.user_id || verify.body?.userId || verify.body?.uid || "";
    const verifiedEmail  = verify.body?.email || verify.body?.ownerEmail || "";
    if (verifiedUserId || verifiedEmail) {
      const c = loadRemoteConfig();
      if (verifiedUserId) c.userId = verifiedUserId;
      // With an ID token the box never sees an email until the backend says
      // one, so this is where ownerEmail comes from on the app path.
      if (verifiedEmail && !c.ownerEmail) c.ownerEmail = verifiedEmail;
      saveRemoteConfig(c);
    }

    const rawVenues = Array.isArray(verify.body?.venues) ? verify.body.venues : [];
    const venues = rawVenues.map(v => ({
      id:   v.venue_id   || v.id   || "",
      name: v.venue_name || v.name || "",
      slug: v.venue_slug || v.slug || "",
      city: v.city || v.venue_city || "",
    })).filter(v => v.id);
    const assignedVenueId = verify.body?.assigned_venue_id || verify.body?.assignedVenueId || null;

    // The app always picks the venue, including when there is one obvious
    // candidate and including when there are none — it offers "Create a new
    // venue", so an empty list is a usable answer rather than a dead end
    // (Tim, 2026-11-11). Auto-selecting is what made registration appear to
    // choose a venue name on its own.
    //
    // The web setup page has no create option, so it keeps the old behaviour:
    // auto-select the obvious one, and say needVenue when there is nothing.
    if (alwaysChooseVenue) return { state: "chooseVenue", venues, assignedVenueId, ip };

    if (venues.length === 0) return { state: "needVenue", ip };

    const selected = assignedVenueId
      ? venues.find(v => v.id === assignedVenueId)
      : (venues.length === 1 ? venues[0] : null);
    if (!selected) return { state: "chooseVenue", venues, assignedVenueId, ip };

    venueId   = selected.id;
    venueName = selected.name || "";
    venueSlug = selected.slug || "";
  }

  onProgress("assigning");
  let assign;
  try {
    // Either an existing venue by id, or a new one to create — never both.
    const venueArgs = newVenue ? { newVenue } : { venueId };
    // Same for the table, and both are optional: with neither, the backend
    // picks the venue's first table or creates "Table 1", which is what the
    // web setup page relies on.
    const tableArgs = newTable ? { newTable } : (tableId ? { tableId } : {});
    assign = await callDigitalPoolRegister({
      action: "assign", ...auth, ...venueArgs, ...tableArgs,
      deviceName, macAddress, netbirdIp: ip, local_ip: localIp,
    });
  } catch (e) {
    return {
      state: "refused", code: "NO_INTERNET",
      message: `Could not reach DigitalPool: ${e.message}`,
    };
  }

  const noted = subscriptionRefusal(assign);
  const assignRefusal = classifyRegistrationRefusal(assign, noted);
  if (assignRefusal) return assignRefusal;

  const cfg = loadRemoteConfig();
  cfg.deviceName   = deviceName;
  cfg.ownerEmail   = assign.body?.email || assign.body?.ownerEmail || auth.email || cfg.ownerEmail || "";
  cfg.displayName  = assign.body?.display_name || assign.body?.displayName || cfg.displayName || "";
  cfg.userId       = assign.body?.user_id || assign.body?.userId || assign.body?.uid || cfg.userId || "";
  cfg.netbirdIp    = ip;
  cfg.macAddress   = macAddress;
  // With newVenue the id only exists in the response — there is nothing to
  // fall back to, which is why a backend that does not echo venue_id would
  // show up here as a registered box with no venue rather than an error.
  cfg.venueId      = assign.body?.venue_id   || assign.body?.venueId   || venueId;
  cfg.venueName    = assign.body?.venue_name || assign.body?.venueName || venueName
                     || (newVenue ? newVenue.name : "") || "";
  cfg.venueSlug    = assign.body?.venue_slug || assign.body?.venueSlug || venueSlug || "";
  // The response has never carried `device_id`; it returns `devices[]` — the
  // venue_devices rows it created, two per box ("… Camera 1" and "Camera 2").
  // The first is this device's record; both ids are kept because the second
  // camera's row is just as real and a deregister may want either.
  const assignedDevices = Array.isArray(assign.body?.devices) ? assign.body.devices : [];
  cfg.deviceIds    = assignedDevices.map(d => d && d.id).filter(Boolean);
  cfg.deviceId     = assign.body?.device_id || assign.body?.deviceId
                     || cfg.deviceIds[0] || "";
  // The table this DEVICE was registered to. Deliberately not fed into
  // tableNames/tableNameFor(), which answer a different question — which table
  // each CAMERA is pointed at, from its overlay URL. One box can carry two
  // cameras on two tables, so collapsing the two would be wrong.
  const assignedTable = assign.body?.table || null;
  cfg.tableId      = assignedTable?.id    || assign.body?.table_id    || tableId || "";
  cfg.tableName    = assignedTable?.label || assign.body?.table_label
                     || (newTable ? newTable.label : "") || "";
  cfg.registered   = true;
  cfg.registeredAt = new Date().toISOString();
  cfg.defaultOverlayPending = owedDefaultOverlays();
  saveRemoteConfig(cfg);
  console.log(`✅ Device registered: ${deviceName} / ${cfg.ownerEmail} → venue ${cfg.venueName || cfg.venueId}`
            + `${cfg.tableName ? `, ${cfg.tableName}` : ""} — NetBird IP ${ip}`);

  // A box ships with whatever the golden image held: bring it up to date now
  // that it has internet and an owner (softwareUpdate.js).
  softwareUpdater.markPending("registration");
  // Every camera starts on the DUOCAST Scoreboard. Not awaited: the reply goes
  // out now, and DigitalPool may need a minute before it will list overlays.
  setDefaultOverlays("registration");

  return {
    state: "registered", ip, deviceName,
    ownerEmail: cfg.ownerEmail,
    venue: { id: cfg.venueId, name: cfg.venueName, slug: cfg.venueSlug },
    table: cfg.tableId || cfg.tableName
      ? { id: cfg.tableId, label: cfg.tableName }
      : null,
    deviceId: cfg.deviceId,
    subscription: subscriptionManager.getStatus(),
  };
}

// ── NetBird Management API helpers ───────────────────────────────────────────

/**
 * Make a request to the NetBird Management REST API.
 * Requires NETBIRD_API_TOKEN in .env (personal access token from vpn.digitalpool.com).
 */
function netbirdApiRequest(method, apiPath, body = null) {
  const token   = process.env.NETBIRD_API_TOKEN || "";
  if (!token) return Promise.reject(new Error("NETBIRD_API_TOKEN is not configured"));

  const baseUrl = (process.env.NETBIRD_MANAGEMENT_URL || "https://vpn.digitalpool.com").replace(/\/$/, "");
  const fullUrl = `${baseUrl}/api${apiPath}`;
  const urlObj  = new URL(fullUrl);
  const mod     = fullUrl.startsWith("https") ? require("https") : require("http");
  const reqBody = body ? JSON.stringify(body) : null;

  return new Promise((resolve, reject) => {
    const options = {
      hostname: urlObj.hostname,
      port:     urlObj.port || (fullUrl.startsWith("https") ? 443 : 80),
      path:     urlObj.pathname + urlObj.search,
      method,
      headers: {
        Authorization: `Token ${token}`,
        Accept:        "application/json",
        ...(reqBody ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(reqBody) } : {}),
      },
      timeout: 10000,
    };
    const req = mod.request(options, (res) => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
        } else {
          reject(new Error(`NetBird API ${method} ${apiPath} → HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("NetBird API request timed out")); });
    if (reqBody) req.write(reqBody);
    req.end();
  });
}

/**
 * Find this device's peer record on the NetBird server (by matching the local
 * NetBird IP) and delete it.  Logs a warning and resolves null if the peer
 * cannot be found or the API token is not configured — the local wipe can still
 * proceed in that case.
 */
/**
 * REFUSES. A box never removes itself from NetBird.
 *
 * Decided 2026-11-17: once a box has enrolled, it stays on NetBird
 * permanently — through deregistration, a factory reset, a change of owner,
 * anything. NetBird is DigitalPool's management network, and the box that most
 * needs reaching is the one being moved or reset. If a box genuinely has to
 * leave, an admin removes the peer on the NetBird server, where the decision
 * can be seen and undone.
 *
 * Left in place as a refusal rather than deleted so that anyone who goes
 * looking for "how do I remove the peer" finds this answer instead of writing
 * the call again.
 */
async function netbirdDeleteCurrentPeer() {
  throw new Error(
    "A box does not remove itself from NetBird. Remove the peer on the NetBird "
    + "server if it genuinely has to leave."
  );
}

/** The former body, kept only so the API shape is documented. @deprecated */
async function _netbirdDeleteCurrentPeerDisabled() {
  let localIp;
  try {
    const st = await netbirdGetStatus();
    localIp = st.ip; // e.g. "100.64.0.10"
  } catch {
    console.warn("⚠️ netbirdDeleteCurrentPeer: could not get local status — skipping server-side delete");
    return null;
  }

  if (!localIp) {
    console.warn("⚠️ netbirdDeleteCurrentPeer: NetBird not connected — skipping server-side delete");
    return null;
  }

  const peers = await netbirdApiRequest("GET", "/peers");
  // The API returns IP in CIDR form (e.g. "100.64.0.10/16") — strip the prefix for comparison
  const peer = Array.isArray(peers)
    ? peers.find(p => (p.ip || "").split("/")[0] === localIp)
    : null;

  if (!peer) {
    console.warn(`⚠️ netbirdDeleteCurrentPeer: no peer with IP ${localIp} found on server`);
    return null;
  }

  console.log(`🗑️ Deleting NetBird peer: ${peer.name} (id: ${peer.id}, ip: ${localIp})`);
  await netbirdApiRequest("DELETE", `/peers/${peer.id}`);
  console.log("✅ Peer deleted from NetBird server");
  return peer.id;
}

// ── Registration helpers ─────────────────────────────────────────────────────

/**
 * Returns true when the device has been registered (netbird up succeeded with
 * a name + email stored).  Backwards-compat: devices already deployed that have
 * a deviceName but no `registered` field are treated as registered so existing
 * deployments are not broken.
 */
function isRegistered() {
  const cfg = loadRemoteConfig();
  if (cfg.registered === true) return true;
  if (cfg.registered === undefined && cfg.deviceName) return true;
  return false;
}

// Whether the box is online, and why not when it isn't (connectivity.js). It
// used to be one HEAD to vpn.digitalpool.com, so a network that blocked only
// that host made a working box report itself offline (4704, 2026-12-27).
//
// A check costs up to 5 s and the UI and the BLE advertiser both poll it, so
// the answer is shared for a few seconds and concurrent callers wait on one
// check rather than starting their own. `fresh` skips the cache, for the
// button whose entire job is to ask again right now.
let _connCache = { at: 0, result: null, inflight: null };
let _connLastLogged = null;
const INTERNET_TTL_MS = 10000;

function checkConnectivityCached({ fresh = false } = {}) {
  if (!fresh && _connCache.result && Date.now() - _connCache.at < INTERNET_TTL_MS) {
    return Promise.resolve(_connCache.result);
  }
  if (_connCache.inflight) return _connCache.inflight;
  _connCache.inflight = connectivity.checkConnectivity().then((result) => {
    _connCache = { at: Date.now(), result, inflight: null };
    // Logged when the diagnosis changes, not on every poll.
    const line = connectivity.describe(result);
    const key = `${result.internet}|${result.problem}`;
    if (key !== _connLastLogged) {
      _connLastLogged = key;
      console.log(`🌐 Connectivity: ${line}`);
    }
    return result;
  }).catch((e) => {
    _connCache.inflight = null;
    return { internet: false, problem: "NO_INTERNET", clock: new Date().toISOString(), probes: {}, error: e.message };
  });
  return _connCache.inflight;
}

/** true when the box can reach the internet at all (any probe answered). */
function checkInternetCached(opts) {
  return checkConnectivityCached(opts).then((r) => r.internet);
}

/**
 * The single answer to "may this user start a stream right now?", shared by the
 * REST route and both socket handlers so the three paths cannot drift apart.
 * Three things in order: registration, a live subscription, and the package the
 * requested output mode needs.  dpadmin bypasses all of them for support.
 *
 * Returns null when allowed, or a rejection payload to hand back to the client.
 * Deliberately only consulted on START/RESTART — a running stream is never torn
 * down by a lapse, so a match in progress survives.
 *
 * @param {string} username  session user
 * @param {object} [config]  the config the client is starting with (its
 *                           `protocol` wins over what is saved on the controller)
 * @param {object} [sc]      the stream controller the request is for
 */
function streamStartGate(username, config, sc) {
  if (username === "dpadmin") return null;
  if (!isRegistered()) {
    return {
      error: "Device not registered. Complete registration in Admin Settings first.",
      registrationRequired: true,
    };
  }
  // Streaming no longer requires a subscription (Tim, 2026-11-11). Registration
  // above is the bar; a registered camera streams whether or not the account
  // holds a plan. subscriptionManager keeps checking and keeps reporting —
  // Admin Settings still shows what the account has, and the UI still links to
  // DigitalPool — it just no longer stops anything here.
  //
  // The package check below is deliberately left in place: it is a different
  // question. "Does this account have a plan at all" is no longer asked; "does
  // it have the package for the output modes our datacenter pays to receive"
  // still is.
  // Output mode: RTSP/SRT Server reach DigitalPool's datacenter and need the
  // Advanced Streaming package.  RTMP push (and its YouTube/Facebook presets)
  // goes to the venue's own destination and is fine on any plan.
  const protocol = config?.protocol || sc?.streamConfig?.protocol || "";
  const pkg = subscriptionManager.gateProtocol(protocol);
  if (pkg) {
    console.log(`⛔ Stream start blocked — ${protocol} needs the ${pkg.feature} package`);
    return { error: pkg.message, packageRequired: pkg.feature, subscriptionCode: pkg.code };
  }
  return null;
}

/** Express flavour of streamStartGate(). */
function requireActiveStream(req, res, next) {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const refusal = streamStartGate(req.session?.user?.username, req.body, getSC(camIdx));
  if (!refusal) return next();
  if (refusal.registrationRequired) return res.status(403).json(refusal);
  return res.status(402).json(refusal);
}

/**
 * Parse `netbird status --json` and return { ip, connected }.
 * netbirdIp is returned in CIDR form (e.g. "100.64.0.10/16"); we strip the prefix.
 * Handles both legacy ("status"/"IP") and current ("daemonStatus"/"netbirdIp") field names.
 */
async function netbirdGetStatus() {
  const { stdout } = await execAsync("netbird status --json 2>/dev/null");
  const nb = JSON.parse(stdout);
  const lp = nb.localPeerState || {};

  // Field name varies across netbird versions — try all known variants
  let rawIp = lp.netbirdIp || lp.IP || lp.ip || null;

  // Fallback: some netbird versions (0.73.x on Linux) return localPeerState: {}
  // even when fully connected.  Parse the human-readable text output instead.
  if (!rawIp) {
    try {
      const { stdout: txt } = await execAsync("netbird status 2>/dev/null");
      const m = txt.match(/NetBird IP:\s*([\d.]+(?:\/\d+)?)/);
      if (m) rawIp = m[1];
    } catch { /* ignore */ }
  }

  const ip = rawIp ? rawIp.split("/")[0] : null;
  const connected = nb.daemonStatus === "Connected" || nb.status === "Connected";
  return { ip, connected, raw: nb };
}

// Stream Destinations (YouTube, Facebook) for the admin page, kept on DigitalPool: restream.js
registerRestreamRoutes(app, { requireAdmin, json: express.json(), loadRemoteConfig, getPrimaryMac });

app.get("/api/remote/status", requireAdmin, async (req, res) => {
  try {
    // netbird status --json gives us everything we need
    const { ip, connected, raw } = await netbirdGetStatus();
    const state = raw.daemonStatus || raw.status || "Disconnected";
    res.json({ enabled: connected, ip, deviceName: getDeviceName(), backendState: state });
  } catch {
    // netbird not installed or daemon not running yet
    res.json({ enabled: false, ip: null, deviceName: getDeviceName(), backendState: "Stopped" });
  }
});

// ── Device registration ──────────────────────────────────────────────────────

// GET /api/setup/status — UI polls this to decide what to show
app.get("/api/setup/status", requireAdmin, async (req, res) => {
  const cfg = loadRemoteConfig();
  const registered = isRegistered();
  // Probed for a registered device too. It used to be assumed true once
  // registered — "the device clearly has connectivity" — which is only true of
  // the moment it registered. A camera that moves between venues, or whose WiFi
  // drops, is exactly the one that needs the UI to notice, and it could not.
  // The probe is cached, so polling this endpoint stays cheap.
  const conn = await checkConnectivityCached({ fresh: req.query.fresh === "1" });
  const hasInternet = conn.internet;
  let netbirdIp = null;
  try {
    const st = await netbirdGetStatus();
    netbirdIp = st.ip || null;
  } catch { /* netbird not running */ }
  // The heading names each camera's table, and a camera moved to another
  // table in DigitalPool should show on the next page load, not hours later.
  // Waits for a stale cache to refresh, but never long: an offline box answers
  // with what it has.
  if (registered) {
    await Promise.race([freshenTableNames(), new Promise((r) => setTimeout(r, 2500))]);
  }
  res.json({
    registered,
    hasInternet,
    // Why not, when something is unreachable (connectivity.js `problem`).
    connectivityProblem: conn.problem,
    deviceName:   getDeviceName(),
    // The product spelling, for anything a person reads.  getDeviceName() stays
    // the canonical lowercase identifier the backend and NetBird know it by.
    displayName:  getDisplayName(),
    ownerEmail:   cfg.ownerEmail   || "",
    venueName:    cfg.venueName    || "",
    venueId:      cfg.venueId      || "",
    venueSlug:    cfg.venueSlug    || "",
    // For the page heading: "DuoCast Camera Control - <venue> Table 2"
    tables:       registered ? headingTables(cfg) : [],
    registeredAt: cfg.registeredAt || null,
    netbirdIp,
    subscription: subscriptionManager.getStatus(),
  });
});

// ── Subscription ─────────────────────────────────────────────────────────────
// The device may only stream while the DigitalPool account it is registered to
// holds a subscription.  State is cached locally and refreshed on a timer; these
// routes expose it and let an operator force a refresh after subscribing.

// Readable by any signed-in user (not just admins) so an operator's UI can show
// the blocker banner and keep the Start button honest.
app.get("/api/subscription/status", (req, res) => {
  res.json(subscriptionManager.getStatus());
});

// POST /api/subscription/check — the "Check Now" button.  Asks DigitalPool
// straight away rather than waiting for the next scheduled check, so a venue
// that has just purchased or upgraded does not sit locked out for up to two
// weeks.  Open to any signed-in user (not just admins): whoever is at the venue
// when the upgrade is bought is the one who needs it to take effect.
let _lastManualCheckAt = 0;
const MANUAL_CHECK_THROTTLE_MS = 10000;

app.post("/api/subscription/check", async (req, res) => {
  // Each check is an outbound HTTPS call; a held-down button must not become a
  // request loop.  Inside the window, answer with the state we already have.
  const since = Date.now() - _lastManualCheckAt;
  if (since < MANUAL_CHECK_THROTTLE_MS) {
    return res.json({ success: true, throttled: true, ...subscriptionManager.getStatus() });
  }
  _lastManualCheckAt = Date.now();
  const result = await subscriptionManager.checkNow("manual");
  const status = subscriptionManager.getStatus();
  if (!result.ok) return res.status(502).json({ error: result.error || "Subscription check failed", ...status });
  res.json({ success: true, ...status });
});

// ── Branded overlay (base-tier accounts) ─────────────────────────────────────
// An account without the Advanced Streaming package streams to its own YouTube /
// Facebook / RTMP destination, and carries the DigitalPool branded overlay
// instead of its own graphics overlay.  The source is a URL rendered by the same
// headless-Chromium path the venue's own overlay uses, defaulting to the page
// this device serves at /branded-overlay.html.
//
// Settable by dpadmin only, deliberately: a venue admin who could point this at
// a blank page would simply switch the branding off.
const BRANDING_FILE = path.join(__dirname, "branding.json");

// The page is static, so it is sampled rarely — a branded overlay must not cost
// a venue the same Chromium CPU a live scoreboard does.
const BRANDED_REFRESH_MS = 5 * 60 * 1000;

function defaultBrandedUrl() {
  return `http://127.0.0.1:${PORT}/branded-overlay.html`;
}

// Cached: effectiveOverlay() consults this on every pipeline build AND on every
// score update (regenerateOverlay), so it must not be a disk read each time.
let _brandingCache = null;

function loadBrandingConfig() {
  if (_brandingCache) return _brandingCache;
  let cfg = {};
  try {
    if (fsSync.existsSync(BRANDING_FILE))
      cfg = JSON.parse(fsSync.readFileSync(BRANDING_FILE, "utf8"));
  } catch (e) { /* fall through to defaults */ }
  _brandingCache = cfg;
  return cfg;
}

/** The branded overlay as the renderer needs it. */
function brandedOverlay() {
  const cfg = loadBrandingConfig();
  return {
    enabled:   cfg.enabled !== false,                      // on unless switched off
    url:       (cfg.overlayUrl || "").trim() || defaultBrandedUrl(),
    refreshMs: parseInt(cfg.refreshMs, 10) > 0 ? parseInt(cfg.refreshMs, 10) : BRANDED_REFRESH_MS,
    isDefault: !(cfg.overlayUrl || "").trim(),
  };
}

// ── Digital Pool's default overlay ──────────────────────────────────────────
// An account with no plan streams the DUOCAST Scoreboard — Digital Pool's own
// overlay, served from digitalpool.com and edited there — whatever is picked
// on the box (subscriptionManager.defaultOverlayRequired()). Its URL names the
// camera's venue and table, so it is taken from the camera's own overlay list
// whenever one is fetched, kept in remote.json (defaultOverlayUrls) for a box
// that starts offline, and built from the venue and table as a last resort.

/** The DUOCAST Scoreboard in an overlay list: by name, then by its id. */
function findDefaultOverlay(overlays) {
  return (overlays || []).find((o) => String(o.name || "").trim().toLowerCase() === DEFAULT_OVERLAY_NAME.toLowerCase())
      || (overlays || []).find((o) => String(o.id) === DEFAULT_OVERLAY_ID)
      || null;
}

function rememberDefaultOverlayUrl(camIdx, overlays) {
  const hit = findDefaultOverlay(overlays);
  if (!hit || !hit.url) return;
  const cfg = loadRemoteConfig();
  const urls = cfg.defaultOverlayUrls || {};
  if (urls[camIdx] === hit.url) return;
  urls[camIdx] = hit.url;
  cfg.defaultOverlayUrls = urls;
  saveRemoteConfig(cfg);
}

/** A table's slug as digitalpool.com makes one from its label ("Table 2" → "table-2"). */
function tableSlugFromLabel(label) {
  return String(label || "").trim().toLowerCase()
    .replace(/[*+~.,()"#!:/@]/g, "")
    .replace(/\s+/g, "-");
}

/** The DUOCAST Scoreboard's URL for a camera, or "" when the box cannot tell its venue. */
function defaultOverlayUrl(camIdx) {
  const cfg = loadRemoteConfig();
  const known = cfg.defaultOverlayUrls && cfg.defaultOverlayUrls[camIdx];
  if (known) return known;
  const table = tableSlugFromLabel(tableNames.get(camIdx) || cfg.tableName);
  if (!cfg.venueSlug || !table) return "";
  return `https://digitalpool.com/venues/${encodeURIComponent(cfg.venueSlug)}/tables/${encodeURIComponent(table)}/overlays/${DEFAULT_OVERLAY_ID}`;
}

/**
 * When the default is required: learn each present camera's URL from its
 * overlay list, retarget the renderer, and rebuild a running stream that was
 * built without an overlay element (it would otherwise carry nothing until
 * its next start). Never throws.
 */
async function enforceDefaultOverlay(reason) {
  if (!subscriptionManager.defaultOverlayRequired()) return;
  for (const camIdx of [1, 2]) {
    if (!cameraPresent(camIdx)) continue;
    try { await fetchOverlayList(camIdx, { refresh: true }); }
    catch (e) { console.warn(`🎨 [Cam${camIdx}] default overlay: could not refresh the overlay list (${e.message}) — using ${defaultOverlayUrl(camIdx) || "nothing yet"}`); }
    try {
      const want = await applyEffectiveOverlay(camIdx);
      const sc = getSC(camIdx);
      if (want && want.enabled && sc.isStreaming && !sc.pipelineHasOverlayElement) {
        rebuildStreamForOverlay(camIdx, `Default overlay required (${reason})`);
      }
    } catch (e) {
      console.warn(`🎨 [Cam${camIdx}] default overlay: ${e.message}`);
    }
  }
}

/**
 * Which graphics overlay a camera should actually render, after entitlements.
 * Every place that starts, stops or builds an overlay goes through this, so the
 * pipeline, the idle preview and the Puppeteer renderer can never disagree about
 * whose overlay is on screen.
 *
 * Returns { enabled, url, zoom, refreshMs, branded }.  `branded: true` means the
 * venue's own overlay was replaced by ours.
 */
function effectiveOverlay(sc, configOverride) {
  const cfg = configOverride || sc.streamConfig || {};
  const ownUrl = (cfg.overlayUrl || "").trim();
  const own = {
    enabled: !!(cfg.skiaGraphicsEnabled || (cfg.remoteOverlayEnabled && ownUrl)),
    url:     ownUrl,
    zoom:    cfg.overlayZoom || 100,
    refreshMs: 0,          // 0 = leave the renderer's configured cadence alone
    branded: false,
  };
  // An account with no plan carries Digital Pool's default overlay, whatever
  // is picked here — "No overlay" included. Before can(): this holds whether
  // or not ENFORCE_PACKAGES is on.
  if (subscriptionManager.defaultOverlayRequired()) {
    const url = defaultOverlayUrl(sc === streamController2 ? 2 : 1);
    if (url) return { enabled: true, url, zoom: 100, refreshMs: 0, branded: false, required: true };
  }
  if (subscriptionManager.can("overlays")) return own;

  const branded = brandedOverlay();
  if (!branded.enabled) return { enabled: false, url: "", zoom: 100, refreshMs: 0, branded: false };
  return { enabled: true, url: branded.url, zoom: 100, refreshMs: branded.refreshMs, branded: true };
}

/**
 * Point a camera's overlay renderer at whatever effectiveOverlay() now says.
 * Used when the branding or the subscription changes under a device that is
 * already running: the composited PNG is hot-swapped by mtime, so this retargets
 * a live overlay without rebuilding any pipeline.  It deliberately does NOT
 * restart the idle preview — a camera that had no overlay element built in picks
 * the new one up on its next start.
 */
async function applyEffectiveOverlay(camIdx) {
  const sc = getSC(camIdx);
  if (!sc) return null;
  const want = effectiveOverlay(sc);
  let camPuppeteer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;

  if (!want.enabled || !want.url) {
    if (camPuppeteer) camPuppeteer._stopPeriodicRefresh();
    return want;
  }
  if (!camPuppeteer) {
    if (!PuppeteerOverlay) return want;
    camPuppeteer = new PuppeteerOverlay();
    if (camIdx === 2) puppeteerOverlay2 = camPuppeteer;
    else puppeteerOverlay = camPuppeteer;
  }
  if (!camPuppeteer.isRunning) await camPuppeteer.initialize(PORT, sc.pngOverlayPath);
  camPuppeteer.setOverlayUrl(want.url, {
    zoom: want.zoom,
    ...(want.refreshMs ? { refreshInterval: want.refreshMs } : {}),
  });
  camPuppeteer.startPeriodicRefresh();
  console.log(`🖼️  [Cam${camIdx}] Overlay renderer → ${want.branded ? "branded" : "venue"} ${want.url}`);
  return want;
}

// GET /api/overlay/default — dpadmin only. Whether this box's stream is made to
// carry Digital Pool's default overlay (no plan: subscriptionManager.
// defaultOverlayRequired()), and what each camera draws. Read-only: the overlay
// itself is edited on digitalpool.com, not here.
app.get("/api/overlay/default", requireDpAdmin, (req, res) => {
  const required = subscriptionManager.defaultOverlayRequired();
  res.json({
    required,
    name: DEFAULT_OVERLAY_NAME,
    overlayId: DEFAULT_OVERLAY_ID,
    editUrl: `https://digitalpool.com/overlay-builder/${DEFAULT_OVERLAY_ID}`,
    cameras: [1, 2].filter((camIdx) => cameraPresent(camIdx)).map((camIdx) => {
      const want = effectiveOverlay(getSC(camIdx));
      return { camera: camIdx, url: defaultOverlayUrl(camIdx) || null, drawing: want.enabled ? want.url : null, forced: !!want.required };
    }),
  });
});

// POST /api/setup/register — step 1 of registration.
// Body: { email, password } (DigitalPool account credentials).
// Brings NetBird up to obtain this device's VPN IP, then verifies the account
// and lists its venues via the DigitalPool cloud function.  The cloud-function
// payload also carries deviceName, the device's primary MAC address, and the
// NetBird IP.  Outcomes:
//   • one venue (or one already assigned) → auto-assigns + finalizes (success)
//   • multiple venues → { chooseVenue: true, venues } (client shows a picker)
//   • no venue        → { needVenue: true }
// Per design: NetBird stays up even if verification fails (the peer is kept).
// The password is used only for the cloud-function calls and is never persisted.
/** Map a registerWith() refusal onto the HTTP shapes the web UI expects. */
function sendRegistrationResult(res, result, { ip } = {}) {
  switch (result.state) {
    case "needVenue":
      return res.json({ needVenue: true, ip: result.ip });
    case "chooseVenue":
      return res.json({ chooseVenue: true, venues: result.venues, ip: result.ip });
    case "registered":
      return res.json({
        success: true, ip: result.ip, deviceName: result.deviceName,
        ownerEmail: result.ownerEmail,
        venueId: result.venue.id, venueName: result.venue.name, venueSlug: result.venue.slug,
        deviceId: result.deviceId, subscription: result.subscription,
      });
    default: {
      // No SUBSCRIPTION_REQUIRED any more — registering a camera does not
      // depend on a plan (Tim, 2026-11-11). The web UI's no-subscription block
      // is unreachable from here and has been removed with it.
      if (result.code === "AUTH_FAILED") return res.status(401).json({ error: result.message });
      if (result.code === "NO_INTERNET") return res.status(502).json({ error: result.message });
      return res.status(500).json({ error: result.message });
    }
  }
}

// POST /api/setup/register — step 1 from the web UI.  A thin wrapper over
// registerWith(), which the BLE path also calls, so the two cannot drift (§9.1).
app.post("/api/setup/register", requireAdmin, express.json(), async (req, res) => {
  const email    = (req.body?.email || req.body?.ownerEmail || "").trim().toLowerCase();
  const password = req.body?.password || "";
  if (!email || !password)
    return res.status(400).json({ error: "DigitalPool email and password are required" });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: "Invalid email address" });

  try {
    return sendRegistrationResult(res, await registerWith({ email, password }));
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// POST /api/setup/register/venue — step 2, called when the operator picks a venue.
app.post("/api/setup/register/venue", requireAdmin, express.json(), async (req, res) => {
  const email     = (req.body?.email || "").trim().toLowerCase();
  const password  = req.body?.password  || "";
  const venueId   = req.body?.venueId   || "";
  const venueName = req.body?.venueName || "";   // known from the picker; assign response wins
  const venueSlug = req.body?.venueSlug || "";
  if (!email || !password || !venueId)
    return res.status(400).json({ error: "Email, password and venue are required" });

  try {
    const result = await registerWith({ email, password }, { venueId, venueName, venueSlug });
    return sendRegistrationResult(res, result);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.post("/api/remote/enable", requireAdmin, express.json(), async (req, res) => {
  const cfg = loadRemoteConfig();
  // Device name is not user-settable — always the system hostname.
  const name = getDeviceName();
  // force:true = cloned-device / re-registration path — wipes node identity so
  // NetBird assigns a completely fresh peer and IP.
  const force = !!req.body?.force;

  cfg.deviceName = name;
  cfg.enabled    = true;
  saveRemoteConfig(cfg);
  try {
    const managementUrl = process.env.NETBIRD_MANAGEMENT_URL || "";
    const setupKey      = process.env.NETBIRD_SETUP_KEY || "";

    if (force) {
      // REFUSED since 2026-11-17. This used to stop the daemon, delete
      // /var/lib/netbird/ and enrol a fresh peer — the "cloned SD card" case,
      // where a box carries another box's identity.
      //
      // That case is real, but this is the wrong place to handle it: it is an
      // admin endpoint that can be pointed at a perfectly healthy enrolled box,
      // and the result is unrecoverable from the box itself. dp-firstboot.sh is
      // where a cloned image sheds the identity it inherited, before the box has
      // ever enrolled as itself. After that, the peer is permanent.
      return res.status(409).json({
        error:
          "This camera will not re-enrol with a new NetBird peer. A box keeps its "
          + "peer for life once enrolled. A cloned image sheds the identity it "
          + "inherited on first boot (dp-firstboot.sh); if this box genuinely needs "
          + "a new peer, remove the old one on the NetBird server first.",
        code: "NETBIRD_PEER_IS_PERMANENT",
      });
    }

    // Build the netbird up command.
    // --hostname sets the display name in the NetBird dashboard.
    // Omit --timeout so the command doesn't exit early on a fresh state wipe —
    // the daemon will keep trying in the background and we poll for Connected below.
    const latestCfg2 = loadRemoteConfig();
    let upCmd = `sudo /usr/bin/netbird up --hostname=${name}`;
    if (managementUrl)       upCmd += ` --management-url=${managementUrl}`;
    if (setupKey)            upCmd += ` --setup-key=${setupKey}`;
    if (latestCfg2.sshEnabled) upCmd += ` --allow-server-ssh --enable-ssh-root`;

    try {
      await execAsync(upCmd, { timeout: 30000 });
    } catch (e) {
      // Non-zero exit is sometimes returned even on success (e.g. "already connected")
      // so we fall through and poll for Connected state below.
      console.warn("netbird up warning:", e.stderr || e.message);
    }

    // Poll netbird status until daemonStatus === "Connected" + IP assigned (up to 90 s).
    let ip = "";
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      try {
        const st = await netbirdGetStatus();
        if (st.connected && st.ip) {
          ip = st.ip;
          break;
        }
        const remaining = Math.round((deadline - Date.now()) / 1000);
        console.log(`⏳ NetBird status: ${st.raw?.daemonStatus || st.raw?.status || "unknown"} ip=${st.ip || "none"} (${remaining}s left)`);
      } catch { /* status not ready yet */ }
      await new Promise(r => setTimeout(r, 3000));
    }

    if (ip) {
      // NOTE: enabling the VPN does NOT mark the device registered.  Registration
      // is a separate step that must go through the DigitalPool cloud function
      // (/api/setup/register) so the account is verified and a venue is assigned.
      const latestCfg = loadRemoteConfig();
      latestCfg.netbirdIp = ip;
      saveRemoteConfig(latestCfg);
      res.json({ success: true, ip, deviceName: name, reregistered: force });
    } else {
      res.status(500).json({ error: "NetBird registered but did not reach Connected state within 30 s. Check service logs." });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/remote/disable", requireAdmin, async (req, res) => {
  const cfg = loadRemoteConfig();
  cfg.enabled = false;
  saveRemoteConfig(cfg);
  try {
    await execAsync("sudo netbird down");
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/remote/wipe — delete this peer from the NetBird server AND wipe
// local identity, but do NOT run netbird up.  The UI then shows the registration
// form so the user can submit fresh details via /api/setup/register.
/**
 * Everything a deregistration does ON THIS BOX, with no opinion about why.
 *
 * Three callers, deliberately sharing one implementation because getting a
 * partial wipe is worse than not wiping: `/api/remote/wipe` (the web UI),
 * `register.remove` over BLE, and the subscription check noticing the device
 * was removed on the website (§9.5). Each decides *whether* to wipe; this
 * decides *what* that means.
 *
 * Does NOT call the backend — the callers do that, because what they send and
 * how they treat a refusal differ.
 */
async function wipeDeviceLocally({ reason = "deregistered" } = {}) {
  const log = [];

  // A deregistered device must not keep streaming, and streamStartGate() only
  // blocks NEW streams — an already-running one would otherwise carry on.
  if (streamController.isStreaming || streamController2.isStreaming) {
    log.push("🔄 Stopping active stream(s) before deregister…");
    try { await streamController.stopStream(); }  catch { /* not streaming */ }
    try { await streamController2.stopStream(); } catch { /* not streaming */ }
    log.push("✅ Stream(s) stopped");
  }

  // NetBird is deliberately LEFT ALONE (Tim, 2026-11-17).
  //
  // This used to delete the peer from the NetBird server, stop the daemon,
  // `rm -rf /var/lib/netbird/` and restart it — so a deregistered box lost its
  // peer identity and its address, came back as a new peer if it ever
  // re-enrolled, and was unreachable in between. That is the opposite of what
  // is wanted: NetBird is OUR management network, not the venue's, and a box
  // being moved between accounts is exactly the one somebody needs to reach.
  // The backend now keeps each box's last NetBird address permanently, keyed
  // by MAC, which only works if the box is still answering at it.
  //
  // So removal wipes the DIGITALPOOL registration — remote.json, the
  // subscription, the linked broadcast accounts — and nothing else. The peer,
  // its key under /var/lib/netbird, the setup key in .env and the running
  // daemon all survive, and re-registering to a different account reuses them.
  log.push("🔗 NetBird left enrolled — the box stays reachable at the same address");

  // Clear registered state + venue association.  Name/email/MAC are kept, for
  // pre-fill and because the MAC is this box's identity either way.
  const cfg = loadRemoteConfig();
  cfg.registered   = false;
  cfg.registeredAt = null;
  cfg.venueId      = "";
  cfg.venueName    = "";
  cfg.venueSlug    = "";
  cfg.deviceId     = "";
  cfg.userId       = "";
  cfg.tableId      = "";
  cfg.tableName    = "";
  // Both name the venue it is leaving
  delete cfg.defaultOverlayUrls;
  delete cfg.defaultOverlayPending;
  saveRemoteConfig(cfg);
  // The cached subscription belonged to the previous owner's account — drop it
  // so the next registration decides the entitlement from scratch.
  subscriptionManager.clear();

  // The box holds no YouTube or Facebook sign-ins: Stream Destinations are kept on
  // DigitalPool, per camera, and go with the camera's registration.

  // Tell the BLE advertisement immediately rather than waiting for its
  // 15-second refresh. The app decides which list a box belongs in from the
  // advertised `registered` bit, so a box that still claims to be registered
  // after a wipe belongs to no list at all — the backend no longer counts it
  // among the owner's devices, and "Nearby Unregistered Boxes" filters it out.
  if (bleBridge) {
    bleBridge.lastBits = null;          // force a push even if nothing else moved
    bleBridge._pushAdvState().catch(() => { /* advertising is best-effort */ });
  }

  log.push(`✅ Wipe complete (${reason}) — ready for re-registration`);
  console.log(log.join("\n"));
  return { log, cfg };
}

/**
 * Ask the backend to remove this device's record.
 *
 * `credentials` is `{ idToken }` from the app, or `{}` for the web UI path
 * which identifies the device by the stored email and ids instead. Returns
 * `{ ok, statusCode, error }` and never throws.
 */
async function callBackendDeregister(credentials = {}) {
  const cfg = loadRemoteConfig();
  try {
    const resp = await callDigitalPoolRegister({
      action:     "deregister",
      ...(credentials.idToken ? { idToken: credentials.idToken } : { email: cfg.ownerEmail || "" }),
      deviceName: getDeviceName(),
      macAddress: cfg.macAddress || getPrimaryMac(),
      netbirdIp:  cfg.netbirdIp  || "",
      venueId:    cfg.venueId    || "",
      deviceId:   cfg.deviceId   || "",
    });
    const refused = resp.statusCode >= 400
      || resp.body?.ok === false || resp.body?.success === false;
    // `removedCount: 0` means the call succeeded and removed NOTHING.
    //
    // This is not hypothetical. The deregister action deployed on 2026-11-11
    // ignores `idToken` completely and answers
    //   200 {"success":true,"action":"deregister","removedCount":0,"removed":[]}
    // to any caller, with any token, valid or not. Taking that as agreement
    // would wipe the box locally while the venue kept the device — the exact
    // split-brain the caller ordering exists to prevent — and, because
    // register.* needs no grant, anyone in Bluetooth range could do it.
    //
    // So a removal is only believed when the backend says it removed
    // something. A backend that does not report the field at all is trusted,
    // since that is the older contract.
    const removedNothing = typeof resp.body?.removedCount === "number"
      && resp.body.removedCount === 0;
    // …with one exception the backend states explicitly: the token verified,
    // and there was no device row to remove because it had already gone (a
    // removal done on the website). Without this, such a box could never be
    // reset from the app at all — the guard above would refuse it forever.
    //
    // It is not a way round the guard: only a backend that verifies the token
    // sends this field, and the version deployed on 2026-11-11 does not know
    // it exists, so today it is never present and nothing is weakened.
    const notRegisteredUpstream = resp.body?.notRegistered === true;
    return {
      ok: !refused && (!removedNothing || notRegisteredUpstream),
      removedNothing: removedNothing && !notRegisteredUpstream,
      notRegisteredUpstream,
      statusCode: resp.statusCode,
      error: resp.body?.error || resp.body?.message || "",
    };
  } catch (e) {
    return { ok: false, statusCode: 0, error: e.message };
  }
}

/**
 * Remove this camera's registration at the app user's request (§9.6).
 *
 * The backend decides whether this person may: only the venue's owner or an
 * active manager can remove a box, checked against the Firebase ID token. So
 * the ordering here is the opposite of the web UI's — **nothing is wiped
 * locally unless the backend agreed**. A box that wiped itself on a refusal
 * would be deregistered on the device and still present in the venue, which is
 * the worst of both and needs someone on site to undo.
 *
 * Returns { ok } or { ok: false, code, message }.
 */
async function removeRegistration(idToken) {
  if (!isRegistered()) {
    return { ok: false, code: "NOT_REGISTERED", message: "This camera is not registered." };
  }
  const dereg = await callBackendDeregister({ idToken });
  if (!dereg.ok) {
    if (dereg.removedNothing) {
      console.warn("⛔ Deregister removed nothing upstream — refusing to wipe locally. "
                 + "Either this account may not remove this camera, or the backend "
                 + "does not yet verify ID tokens for deregister.");
      return {
        ok: false, code: "NOT_AUTHORIZED",
        message: "This camera could not be removed. Only the owner or a manager of "
               + "its venue can remove it.",
      };
    }
    if (dereg.statusCode === 401) {
      return {
        ok: false, code: "AUTH_FAILED",
        message: "That sign-in was not accepted. Sign in to the app again and retry.",
      };
    }
    if (dereg.statusCode === 403) {
      // The backend's own words name the venue; ours do not need to.
      return {
        ok: false, code: "NOT_AUTHORIZED",
        message: "Only the owner or a manager of this camera's venue can remove it.",
      };
    }
    console.warn(`⛔ Deregister refused (HTTP ${dereg.statusCode}): ${dereg.error}`);
    return {
      ok: false, code: "REGISTRATION_FAILED",
      message: "The camera could not be removed. Try again, and contact DigitalPool support if it keeps failing.",
    };
  }
  await wipeDeviceLocally({ reason: "removed from the app" });
  return { ok: true };
}

/**
 * DigitalPool says this device is no longer registered to any venue (§9.5).
 *
 * This is the only path by which a removal done on the WEBSITE ever reaches
 * the box — nothing else calls home — and without it such a box advertises
 * itself as registered indefinitely, landing in neither of the app's lists.
 *
 * Guarded hard, because it is the one destructive action a remote party can
 * trigger: subscriptionManager only calls this on HTTP 200 with ok:true and a
 * literal `device_registered: false`. A missing field, an outage, or any other
 * answer means "do not know", and "do not know" never removes a camera. It is
 * also serialised, so a check that overlaps a wipe cannot start a second one.
 */
let _selfWipeInFlight = null;
function onRemovedUpstream() {
  if (_selfWipeInFlight) return _selfWipeInFlight;
  if (!isRegistered()) return Promise.resolve();
  console.warn("⚠️  DigitalPool reports this device is no longer registered to a venue "
             + "— it was removed on the website. Clearing local registration.");
  _selfWipeInFlight = wipeDeviceLocally({ reason: "removed on DigitalPool" })
    .catch((e) => console.error("❌ Self-wipe failed:", e.message))
    .finally(() => { _selfWipeInFlight = null; });
  return _selfWipeInFlight;
}
subscriptionManager.setOnDeviceRemoved(onRemovedUpstream);

app.post("/api/remote/wipe", requireAdmin, async (req, res) => {
  const log = [];
  try {
    // Best-effort for the web UI: a backend refusal must not leave the box
    // stuck registered to a venue the operator is standing in front of.
    const cfg0 = loadRemoteConfig();
    if (cfg0.deviceId || cfg0.macAddress || cfg0.netbirdIp) {
      const dereg = await callBackendDeregister();
      log.push(dereg.ok
        ? "✅ Device removed from DigitalPool"
        : `⚠️ DigitalPool deregister returned HTTP ${dereg.statusCode}: ${dereg.error || "error"} — continuing local wipe`);
    }

    const { log: wipeLog, cfg } = await wipeDeviceLocally({ reason: "web UI" });
    log.push(...wipeLog);
    res.json({ success: true, deviceName: cfg.deviceName, ownerEmail: cfg.ownerEmail, log });
  } catch (e) {
    console.error("❌ /api/remote/wipe error:", e.message);
    res.status(500).json({ error: e.message, log });
  }
});

// ── SSH (openssh-server) ── dpadmin only ─────────────────────────────────────
// Toggles ssh.socket AND ssh.service.  Modern Ubuntu uses socket activation, so
// stopping ssh.service alone leaves ssh.socket listening on :22 and the
// service is respawned on the next connection — both must be toggled.
// Requires NOPASSWD sudoers entries:
//   ubuntu ALL=(ALL) NOPASSWD: /usr/bin/systemctl enable --now ssh
//   ubuntu ALL=(ALL) NOPASSWD: /usr/bin/systemctl disable --now ssh
//   ubuntu ALL=(ALL) NOPASSWD: /usr/bin/systemctl enable --now ssh.socket
//   ubuntu ALL=(ALL) NOPASSWD: /usr/bin/systemctl disable --now ssh.socket
// SSH is a sensitive system toggle, so it is restricted to the dpadmin support
// account — venue admins/operators and hotspot users cannot open SSH on the box.
app.get("/api/remote/ssh/status", requireDpAdmin, async (req, res) => {
  const cfg = loadRemoteConfig();
  // systemctl returns non-zero when inactive/disabled/missing, so swallow the
  // rejection and read the stdout that execAsync attaches to the error object.
  const probe = async (cmd) => {
    try { return (await execAsync(cmd)).stdout.trim(); }
    catch (e) { return (e.stdout || "").trim(); }
  };
  const [svcActive, svcEnabled, sockActive, sockEnabled] = await Promise.all([
    probe("systemctl is-active ssh"),
    probe("systemctl is-enabled ssh"),
    probe("systemctl is-active ssh.socket"),
    probe("systemctl is-enabled ssh.socket"),
  ]);
  // Either unit being up means SSH is reachable; either being enabled means
  // it'll come back on reboot.
  const active  = svcActive  === "active"  || sockActive  === "active";
  const enabled = svcEnabled === "enabled" || sockEnabled === "enabled";
  let ip = null;
  try {
    const st = await netbirdGetStatus();
    ip = st.ip || null;
  } catch { /* netbird not running */ }
  // Only dpadmin reaches this handler (requireDpAdmin), so toggling is allowed.
  res.json({ active, enabled, ip, persisted: !!cfg.sshEnabled, isDpAdmin: true, canToggleSsh: true });
});

// Helper: run a sudo command and tolerate "unit not found" / "no such file"
// errors so a box without ssh.socket (or without ssh.service) doesn't fail
// the whole toggle — we only need at least one of the two to succeed.
async function tryUnitCmd(cmd) {
  try { await execAsync(cmd); return { ok: true }; }
  catch (e) {
    const err = ((e.stderr || e.message || "") + "").toLowerCase();
    if (err.includes("not found") || err.includes("no such")) return { ok: false, missing: true };
    return { ok: false, error: (e.stderr || e.message || "").trim() };
  }
}

app.post("/api/remote/ssh/enable", requireDpAdmin, async (req, res) => {
  // 1. Enable the SSH daemon (socket activation + service fallback)
  const sock = await tryUnitCmd("sudo /usr/bin/systemctl enable --now ssh.socket");
  const svc  = await tryUnitCmd("sudo /usr/bin/systemctl enable --now ssh");
  if (!sock.ok && !svc.ok) {
    return res.status(500).json({ error: sock.error || svc.error || "Failed to enable SSH" });
  }

  // 2. Restart NetBird with --allow-server-ssh --enable-ssh-root so the VPN
  //    daemon opens its SSH listener and configures the firewall to allow it.
  //    The device is already registered so no setup-key is needed — the daemon
  //    reads its identity from /var/lib/netbird/.
  try {
    await execAsync("sudo /usr/bin/netbird down").catch(() => {});
    await new Promise(r => setTimeout(r, 1500));
    await execAsync(
      "sudo /usr/bin/netbird up --allow-server-ssh --enable-ssh-root",
      { timeout: 30000 }
    ).catch(e => console.warn("netbird up (ssh-enable) warning:", e.stderr || e.message));
  } catch (e) {
    console.warn("NetBird restart (ssh-enable) failed:", e.message);
    // Non-fatal — SSH daemon is up; VPN SSH access may not work until restarted
  }

  const cfg = loadRemoteConfig();
  cfg.sshEnabled = true;
  saveRemoteConfig(cfg);
  res.json({ success: true, active: true });
});

app.post("/api/remote/ssh/disable", requireDpAdmin, async (req, res) => {
  // 1. Disable the SSH daemon — socket first to close the listener immediately,
  //    then service.  Existing sessions stay open by design.
  const sock = await tryUnitCmd("sudo /usr/bin/systemctl disable --now ssh.socket");
  const svc  = await tryUnitCmd("sudo /usr/bin/systemctl disable --now ssh");
  if (!sock.ok && !svc.ok) {
    return res.status(500).json({ error: sock.error || svc.error || "Failed to disable SSH" });
  }

  // 2. Restart NetBird without the SSH flags so it removes its internal SSH
  //    listener and reverts the firewall rules.
  try {
    await execAsync("sudo /usr/bin/netbird down").catch(() => {});
    await new Promise(r => setTimeout(r, 1500));
    await execAsync(
      "sudo /usr/bin/netbird up",
      { timeout: 30000 }
    ).catch(e => console.warn("netbird up (ssh-disable) warning:", e.stderr || e.message));
  } catch (e) {
    console.warn("NetBird restart (ssh-disable) failed:", e.message);
  }

  const cfg = loadRemoteConfig();
  cfg.sshEnabled = false;
  saveRemoteConfig(cfg);
  res.json({ success: true, active: false });
});

// NOTE: the device name is NOT user-settable — it is permanently the system
// hostname (dp-stream-<last 4 of MAC>) assigned at flash/reset time.  The former
// PUT /api/remote/name rename endpoint has been removed; use getDeviceName().

/** Drops this box's own session cookie (express-session's default `connect.sid`) from a Cookie header. */
function stripBoxSessionCookie(cookieHeader) {
  if (!cookieHeader) return "";
  return cookieHeader.split(";").map((c) => c.trim())
    .filter((c) => c && !c.startsWith("connect.sid="))
    .join("; ");
}

// Helper function to proxy any URL
function proxyUrl(targetUrl, res, req = null) {
  const https = require("https");
  const http = require("http");

  const parsedUrl = new URL(targetUrl);
  const protocol = parsedUrl.protocol === "https:" ? https : http;

  const requestId = Math.random().toString(36).substring(7);
  console.log(
    `[${requestId}] Proxying URL:`,
    targetUrl,
    req ? `(${req.method})` : "(GET)",
  );

  // For GET requests or when no req object is provided
  if (!req || req.method === "GET") {
    protocol
      .get(targetUrl, (proxyRes) => {
        console.log(
          `[${requestId}] Response status: ${proxyRes.statusCode}, Content-Type: ${proxyRes.headers["content-type"]}`,
        );

        // Remove X-Frame-Options and CSP headers that would block iframe embedding
        const headers = { ...proxyRes.headers };
        delete headers["x-frame-options"];
        delete headers["content-security-policy"];
        delete headers["content-security-policy-report-only"];
        delete headers["content-encoding"]; // Remove encoding header since we're decompressing

        // Set CORS headers to allow embedding
        headers["access-control-allow-origin"] = "*";

        // For HTML or JavaScript content, collect and potentially modify it
        const contentType = headers["content-type"] || "";
        if (
          contentType.includes("text/html") ||
          contentType.includes("javascript")
        ) {
          let body = "";
          proxyRes.setEncoding("utf8");
          proxyRes.on("data", (chunk) => {
            body += chunk;
          });
          proxyRes.on("end", () => {
            if (contentType.includes("text/html")) {
              console.log(`[${requestId}] HTML content length:`, body.length);
              console.log(
                `[${requestId}] HTML preview (first 500 chars):`,
                body.substring(0, 500),
              );
            }

            // Rewrite hardcoded GraphQL URLs to use our proxy
            if (contentType.includes("javascript")) {
              // Look for any GraphQL endpoint URLs and log them
              const graphqlUrlMatch = body.match(
                /https:\/\/[^"'\s]+graphql[^"'\s]*/gi,
              );
              if (graphqlUrlMatch) {
                console.log(
                  `[${requestId}] Found GraphQL URLs in JavaScript:`,
                  graphqlUrlMatch,
                );
              }

              // Replace the actual production API URLs with our local proxy
              const originalLength = body.length;

              // Replace both HTTP and WebSocket URLs
              body = body.replace(
                /https:\/\/api-prod\.digitalpool\.com\/v1\/graphql/g,
                "/graphql",
              );
              body = body.replace(
                /wss:\/\/api-prod\.digitalpool\.com\/v1\/graphql/g,
                "ws://192.168.1.114:3000/graphql",
              );

              // Also replace the old proxy URL if it exists
              body = body.replace(/https:\/\/proxy\.digitalpool\.com/g, "");

              if (body.length !== originalLength) {
                console.log(
                  `[${requestId}] Rewrote GraphQL URLs in JavaScript bundle`,
                );
                headers["content-length"] = Buffer.byteLength(body);
              }
            }

            res.writeHead(proxyRes.statusCode, headers);
            res.end(body);
          });
        } else {
          // Just pipe through - don't modify content
          console.log(
            `[${requestId}] Piping ${contentType} response directly to client`,
          );
          res.writeHead(proxyRes.statusCode, headers);
          proxyRes.pipe(res);
        }
      })
      .on("error", (err) => {
        console.error("Proxy error:", err);
        res.status(500).send("Failed to fetch URL: " + err.message);
      });
  } else {
    // For POST/PUT/etc requests, we need to forward the body
    // Prepare the body first to calculate content-length
    const bodyStr = req.body ? JSON.stringify(req.body) : "";

    // Forward important headers including cookies for authentication
    const headers = {
      "content-type": req.headers["content-type"] || "application/json",
      "content-length": Buffer.byteLength(bodyStr),
      "user-agent": req.headers["user-agent"] || "Mozilla/5.0",
      host: parsedUrl.hostname,
      origin: `${parsedUrl.protocol}//${parsedUrl.hostname}`,
      referer: targetUrl,
    };

    // Forward cookies if present (needed for authentication) — but never the
    // box's own session cookie, which is a login to THIS box, not to digitalpool.
    const fwdCookie = stripBoxSessionCookie(req.headers.cookie);
    if (fwdCookie) headers.cookie = fwdCookie;

    // Forward authorization header if present
    if (req.headers.authorization) {
      headers.authorization = req.headers.authorization;
    }

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: req.method,
      headers: headers,
    };

    console.log(
      `[${requestId}] Making ${req.method} request with body (${bodyStr.length} bytes):`,
      bodyStr.substring(0, 200),
    );

    const proxyReq = protocol.request(options, (proxyRes) => {
      const responseContentType = proxyRes.headers["content-type"] || "";
      console.log(
        `[${requestId}] Response status: ${proxyRes.statusCode}, Content-Type: ${responseContentType}`,
      );

      // Remove X-Frame-Options and CSP headers
      const headers = { ...proxyRes.headers };
      delete headers["x-frame-options"];
      delete headers["content-security-policy"];
      delete headers["content-security-policy-report-only"];
      delete headers["content-encoding"]; // Remove encoding header since we're decompressing

      // Set CORS headers
      headers["access-control-allow-origin"] = "*";

      // Collect response body for logging
      let body = "";
      proxyRes.setEncoding("utf8");
      proxyRes.on("data", (chunk) => {
        body += chunk;
        console.log(`[${requestId}] Received ${chunk.length} bytes`);
      });
      proxyRes.on("end", () => {
        console.log(
          `[${requestId}] Response complete, total body length: ${body.length}`,
        );
        if (responseContentType.includes("application/json")) {
          console.log(
            `[${requestId}] ✅ GraphQL Response (JSON):`,
            body.substring(0, 500),
          );
        } else {
          console.log(
            `[${requestId}] ❌ GraphQL Response (HTML - ERROR):`,
            body.substring(0, 200),
          );
        }
        res.writeHead(proxyRes.statusCode, headers);
        res.end(body);
      });
      proxyRes.on("error", (err) => {
        console.error(`[${requestId}] Response stream error:`, err);
      });
    });

    proxyReq.on("error", (err) => {
      console.error(`[${requestId}] Proxy error:`, err);
      if (!res.headersSent) {
        res.status(500).send("Failed to fetch URL: " + err.message);
      }
    });

    // Set a timeout for the request (30 seconds)
    proxyReq.setTimeout(30000, () => {
      console.error(`[${requestId}] Request timeout after 30 seconds`);
      proxyReq.destroy();
      if (!res.headersSent) {
        res.status(504).send("Gateway timeout");
      }
    });

    // Forward the request body
    if (bodyStr) {
      console.log(
        `[${requestId}] Writing ${bodyStr.length} bytes to proxy request`,
      );
      proxyReq.write(bodyStr);
    }
    proxyReq.end();
    console.log(`[${requestId}] Request sent, waiting for response...`);
  }
}

// (GET /proxy?url= was removed 2026-12-24: nothing used it, and it fetched any
// URL — localhost services, the venue LAN — for any logged-in user.)

// Main page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});


// API endpoint to check server status
app.get("/api/status", (req, res) => {
  res.json({
    status: "ok",
    camera_device: CAMERA_DEVICE,
    timestamp: new Date().toISOString(),
  });
});

// API endpoint to return software version from package.json
app.get("/api/version", (req, res) => {
  try {
    const pkg = JSON.parse(fsSync.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    res.json({ version: pkg.version || "unknown" });
  } catch {
    res.json({ version: "unknown" });
  }
});

// Whether newer software is available (admins). The admin page asks once it
// loads after a login; softwareUpdater reuses a check made in the last five
// minutes, so reloads don't fetch again. ?fresh=1 always fetches. Only a forward
// move counts: a bench box ahead of main shows as up to date. A failed fetch (no
// internet) is reported as such, with the running version still filled in.
app.get("/api/software/check", requireAdmin, async (req, res) => {
  let current = null;
  try {
    const { stdout } = await execAsync('git log -1 --format="%h|%cd" --date=format:"%Y-%m-%d"', { cwd: __dirname });
    const [hash, date] = stdout.trim().split("|");
    current = { hash, date };
  } catch { /* not a git checkout */ }
  try {
    const c = await softwareUpdater.checkForUpdate({ fresh: req.query.fresh === "1" });
    res.json({
      success: true, current,
      available: c.available, from: c.from, to: c.to, commits: c.commits,
      checkedAt: new Date(c.at).toISOString(),
      installing: softwareUpdater.installing,
    });
  } catch (e) {
    res.json({ success: false, current, error: "Could not reach the update server — is the camera online?" });
  }
});

// Install the latest software (any admin). Latest main only, and only forward —
// choosing a version or rolling back stays with dpadmin's /api/update. Answers
// with what was installed (for the restarting overlay), then restarts.
app.post("/api/software/install", requireAdmin, async (req, res) => {
  const who = req.session?.user?.username || "hotspot";
  try {
    const { output, migrations, update } = await softwareUpdater.installLatest(`admin page, ${who}`);
    res.json({ success: true, output, migrations, update });
  } catch (e) {
    const status = e.code === "UP_TO_DATE" || e.code === "INSTALLING" ? 409 : e.code === "CHECK_FAILED" ? 503 : 500;
    return res.status(status).json({ success: false, code: e.code || null, error: e.message });
  }
  setTimeout(() => {
    console.log(`🔄 Software update installed from the admin page by ${who} — restarting`);
    process.exit(0);
  }, 800);
});

// API endpoint to restart the service without updating code (any logged-in user)
// process.exit(0) causes systemd (Restart=always) to bring it straight back up.
app.post("/api/restart", requireAuth, async (req, res) => {
  res.json({ success: true });
  setTimeout(() => {
    console.log("🔄 Restart requested via admin panel — restarting service via process.exit");
    process.exit(0);
  }, 800);
});

// API endpoint to reboot the entire device (any logged-in user)
app.post("/api/reboot", requireAdmin, async (req, res) => {
  res.json({ success: true });
  setTimeout(() => {
    console.log("⚡ Device reboot requested via admin panel — running sudo reboot");
    execAsync("sudo reboot").catch(() => {});
  }, 800);
});

// API endpoint to power down the entire device (any logged-in user).
// Optional body { wakeAt: <unix-epoch-seconds> } schedules an automatic power-on
// via the RTC alarm — Intel/x86 (N97/N100) only; RK3588 (arm64) can't wake from
// a full power-off, so a wake request on arm64 is rejected.
app.post("/api/shutdown", requireAdmin, express.json(), async (req, res) => {
  const wakeAt   = parseInt(req.body?.wakeAt, 10);
  const wantWake = Number.isFinite(wakeAt) && wakeAt > Math.floor(Date.now() / 1000);

  if (wantWake && process.arch !== "x64") {
    return res.status(400).json({ success: false, error: "Timed wake is only supported on Intel (x86) devices." });
  }

  res.json({ success: true, scheduledWake: wantWake ? wakeAt : null });
  setTimeout(() => {
    if (wantWake) {
      console.log(`⚡ Timed shutdown requested — arming RTC wake for ${new Date(wakeAt * 1000).toISOString()}, then powering off`);
      execAsync(`sudo /usr/bin/bash ${path.join(__dirname, "wake-shutdown.sh")} ${wakeAt}`)
        .catch((e) => console.error("⚠️  wake-shutdown.sh failed:", e.message));
    } else {
      console.log("⚡ Device power down requested via admin panel — running sudo poweroff");
      execAsync("sudo poweroff").catch(() => {});
    }
  }, 800);
});

// GET /api/power/capabilities — which power/maintenance features this board supports,
// so the UI can hide the ones the hardware can't do (RTC wake-from-off is x86-only).
app.get("/api/power/capabilities", requireAuth, (req, res) => {
  res.json({ success: true, arch: process.arch, timedWake: process.arch === "x64" });
});

// POST /api/camera/usb-reset?cam=N — targeted USB reset of one camera.
// Unbinds/rebinds just this camera's USB bus port (not the xHCI controller), the
// software equivalent of unplug/replug — clears a wedged UVC device without
// disturbing the USB WiFi dongle or the other camera. Coordinates with the
// stream/idle-preview lifecycle so nothing holds the V4L2 fd during re-enumeration,
// then restores whatever was running (live stream or idle preview).
app.post("/api/camera/usb-reset", requireAuth, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const sc  = getSC(camIdx);
  const src = getActiveSource(camIdx);

  if (src.type !== "usb") {
    return res.status(400).json({ success: false, error: `Camera ${camIdx} is not a USB camera — nothing to reset.` });
  }
  const dev = src.device || (camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE);

  // Resolve the USB bus port id (e.g. "3-1") from the /dev/videoN sysfs path.
  //   /devices/.../usb3/3-1/3-1:1.0/video4linux/video0  →  port "3-1"
  let port = null;
  try {
    const { stdout } = await execAsync(`udevadm info --query=path --name=${dev} 2>/dev/null`, { timeout: 3000 });
    const m = stdout.trim().match(/\/usb\d+\/(\d+-[\d.]+)\//);
    if (m) port = m[1];
  } catch (_) { /* handled by the !port guard below */ }

  if (!port) {
    return res.status(404).json({ success: false,
      error: `Could not locate ${dev} on the USB bus — the camera may have dropped off entirely. A full reboot is needed.` });
  }

  const wasStreaming = sc.isStreaming;
  const savedConfig  = wasStreaming ? { ...sc.streamConfig } : null;

  console.log(`🔌 [Cam${camIdx}] USB reset requested — port ${port} (${dev}), wasStreaming=${wasStreaming}`);
  // Respond immediately; the disruptive work runs after. The UI shows a "resetting…"
  // state and reconnects on the refreshIdlePreview / streamStatus emits below.
  res.json({ success: true, port, device: dev, wasStreaming });

  // Suppress the automatic idle-preview restart that the "stopped" event would
  // otherwise fire — we bring the camera back ourselves once it re-enumerates.
  isRestartInProgress[camIdx] = true;
  try {
    if (wasStreaming) {
      io.emit("streamStatus", { ...sc.getStatus(), status: "stopping", cameraIndex: camIdx });
      try { await sc.stopStream(); } catch (_) { /* not streaming / already down */ }
    }
    // Release the V4L2 fd (tracked idle preview + any orphan holders) so the
    // device tears down cleanly during the unbind.
    await _killIdlePreviewForCamera(camIdx);

    // Unbind/rebind the port (root, via sudoers → usb-reset.sh).
    try {
      const { stdout } = await execAsync(
        `sudo /usr/bin/bash ${path.join(__dirname, "usb-reset.sh")} ${port}`,
        { timeout: 20000 }
      );
      console.log(`🔌 [Cam${camIdx}] usb-reset.sh: ${stdout.trim().replace(/\n/g, " | ")}`);
    } catch (e) {
      console.error(`⚠️  [Cam${camIdx}] usb-reset.sh failed:`, (e.stderr || e.message || "").toString().trim());
    }

    // Wait for the device node to re-appear after re-enumeration (up to ~12 s).
    let back = false;
    for (let i = 0; i < 24; i++) {
      if (fsSync.existsSync(dev)) { back = true; break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    console.log(`🔌 [Cam${camIdx}] ${dev} ${back ? "re-appeared" : "did NOT re-appear"} after USB reset`);
    // Let udev finish creating the node and applying permissions before we open it.
    await new Promise((r) => setTimeout(r, 800));
  } finally {
    isRestartInProgress[camIdx] = false;
  }

  // Restore: resume the live stream if it was running, otherwise the idle preview.
  try {
    if (wasStreaming && savedConfig) {
      await sc.startStream(savedConfig);
    } else {
      await startPersistentIdlePreview(camIdx);
    }
  } catch (e) {
    console.error(`⚠️  [Cam${camIdx}] failed to restore camera after USB reset:`, e.message);
    try { await startPersistentIdlePreview(camIdx); } catch (_) { /* best effort */ }
  }
  io.emit("refreshIdlePreview", { cameraIndex: camIdx });
  io.emit("streamStatus", { ...sc.getStatus(), cameraIndex: camIdx });
});

// ── System image (golden clone) API — dpadmin only ────────────────────────────
// Captures a filesystem-level image of this device to a FILE on disk (see
// dp-create-image.sh), which is then downloaded (resumable) and managed from the
// UI. Bake it into a self-installing USB with dp-build-recovery-iso.sh (or flash
// by hand with dp-restore.sh); sanitised on first boot by dp-firstboot.sh.
// See SYSTEM_IMAGE.md and FACTORY_INSTALL.md.
//
// Requires NOPASSWD sudoers (see SYSTEM_IMAGE.md):
//   dp ALL=(root) NOPASSWD: /usr/bin/bash /home/dp/digitalpool-camera/dp-create-image.sh *
const IMAGE_SCRIPT = path.join(__dirname, "dp-create-image.sh");
// MUST match the --exclude in dp-create-image.sh so captures don't tar in old images.
const IMAGES_DIR   = "/home/dp/system-images";

// In-memory state of the current/last capture job (only one runs at a time).
let imageJob = null; // { filename, path, startedAt, running, error, exitCode }

function isDpAdmin(req, res) {
  if (req.session?.user?.username !== "dpadmin") { res.status(403).json({ success: false, error: "Access denied" }); return false; }
  return true;
}
// Guard against path traversal: only our own image / recovery-ISO filenames are
// addressable (dp-image-*.tar.zst captures, dp-recovery-*.iso recovery media).
function safeImageName(name) {
  return typeof name === "string" && !name.includes("..") &&
    /^dp-(image|recovery)-[A-Za-z0-9._-]+\.(tar\.zst|iso)$/.test(name);
}
function imageFileSize(p) { try { return fsSync.statSync(p).size; } catch { return 0; } }
// Local-time YYYYMMDD-HHMM for filenames (uses the device's configured timezone,
// not UTC, so the stamp matches the operator's wall clock).
function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// Non-destructive: arch/disk/used/free so the UI can preview + gate.
app.get("/api/system/image/info", requireAdmin, async (req, res) => {
  if (!isDpAdmin(req, res)) return;
  try {
    const val = async (cmd) => (await execAsync(cmd).catch(() => ({ stdout: "" }))).stdout.trim();
    const arch     = await val("uname -m");
    const rootSrc  = await val("findmnt -no SOURCE / | head -n1");
    // Walk the block-device stack to the whole disk. Works for plain partitions
    // (nvme0n1p2→nvme0n1) AND device-mapper/LVM roots (ubuntu--vg-ubuntu--lv→sda),
    // where PKNAME returns nothing.
    const base     = rootSrc ? await val("lsblk -rnso NAME " + rootSrc + " | tail -n1") : "";
    const disk     = base ? "/dev/" + base : "";
    const usedB    = parseInt(await val("df -B1 --output=used / | tail -n1"), 10) || 0;
    const diskB    = disk ? parseInt(await val("blockdev --getsize64 " + disk), 10) || 0 : 0;
    const freeB    = parseInt(await val("df -B1 --output=avail / | tail -n1"), 10) || 0;
    const hasTools = !!(await val("command -v zstd")) && !!(await val("command -v sfdisk"));
    const scriptOk = fsSync.existsSync(IMAGE_SCRIPT);
    res.json({
      success: true, arch, disk, diskBytes: diskB, usedBytes: usedB, freeBytes: freeB,
      ready: hasTools && scriptOk && !!disk,
      missing: [ !hasTools && "zstd/sfdisk", !scriptOk && "dp-create-image.sh", !disk && "root disk" ].filter(Boolean),
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// List saved images + the state of any in-progress capture.
app.get("/api/system/image/list", requireAdmin, (req, res) => {
  if (!isDpAdmin(req, res)) return;
  let images = [];
  try {
    if (fsSync.existsSync(IMAGES_DIR)) {
      images = fsSync.readdirSync(IMAGES_DIR)
        // Only our own captures + recovery ISOs (hides the cached Ubuntu base ISO).
        .filter((f) => safeImageName(f))
        .map((f) => ({
          name: f,
          kind: f.endsWith(".iso") ? "iso" : "image",
          bytes: imageFileSize(path.join(IMAGES_DIR, f)),
          mtime: fsSync.statSync(path.join(IMAGES_DIR, f)).mtimeMs,
          partial: !!(imageJob && imageJob.running && imageJob.filename === f),
        }))
        .sort((a, b) => b.mtime - a.mtime);
    }
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
  res.json({
    success: true, images,
    job: imageJob ? {
      kind: imageJob.kind || "capture", filename: imageJob.filename, running: imageJob.running,
      startedAt: imageJob.startedAt, error: imageJob.error || null, phase: imageJob.phase || null,
      bytes: imageFileSize(imageJob.progressPath || imageJob.path),
    } : null,
  });
});

// Start a capture to a file (async job). Returns immediately; poll /list for progress.
app.post("/api/system/image/create", requireAdmin, async (req, res) => {
  if (!isDpAdmin(req, res)) return;
  if (imageJob && imageJob.running)
    return res.status(409).json({ success: false, error: "A capture is already running" });
  if (!fsSync.existsSync(IMAGE_SCRIPT))
    return res.status(500).json({ success: false, error: "dp-create-image.sh not found" });
  try { fsSync.mkdirSync(IMAGES_DIR, { recursive: true }); }
  catch (e) { return res.status(500).json({ success: false, error: "cannot create " + IMAGES_DIR + ": " + e.message }); }
  // Rough free-space guard.
  try {
    const avail = parseInt((await execAsync("df -B1 --output=avail / | tail -n1")).stdout.trim(), 10) || 0;
    if (avail < 4e9) return res.status(400).json({ success: false, error: "Not enough free space (need >4 GB free on /)" });
  } catch { /* ignore */ }

  // Quiesce active streams so tar sees a settled filesystem.
  try { await streamController.stopStream(); }  catch { /* not streaming */ }
  try { await streamController2.stopStream(); } catch { /* not streaming */ }
  await execAsync("sync").catch(() => {});

  let appVersion = "unknown";
  try { appVersion = JSON.parse(fsSync.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "unknown"; } catch { /* ignore */ }
  const created = new Date().toISOString();          // manifest metadata (UTC, unambiguous)
  const arch = (await execAsync("uname -m").catch(() => ({ stdout: "unknown" }))).stdout.trim() || "unknown";
  const host = os.hostname().replace(/[^a-zA-Z0-9_-]/g, "");
  const filename = `dp-image-${host}-${arch}-${localStamp()}.tar.zst`; // local-time stamp
  const outPath = path.join(IMAGES_DIR, filename);

  const out = fsSync.createWriteStream(outPath);
  console.log(`💾 System image capture started → ${outPath}`);
  const child = spawn("sudo", ["/usr/bin/bash", IMAGE_SCRIPT,
    "--created", created, "--app-version", appVersion], { stdio: ["ignore", "pipe", "pipe"] });
  imageJob = { kind: "capture", filename, path: outPath, progressPath: outPath, startedAt: Date.now(), running: true, error: null, exitCode: null };
  child.stdout.pipe(out);
  child.stderr.on("data", (d) => process.stderr.write(`[dp-create-image] ${d}`));
  child.on("error", (err) => {
    console.error("💾 capture spawn error:", err.message);
    imageJob.running = false; imageJob.error = err.message;
    out.destroy(); try { fsSync.unlinkSync(outPath); } catch { /* ignore */ }
    io.emit("systemImageJob", { running: false, filename, error: err.message });
  });
  child.on("close", (code) => {
    out.end(() => {
      imageJob.running = false; imageJob.exitCode = code;
      // tar exits 1 when files changed during the live read — archive is still valid.
      if (code !== 0 && code !== 1) {
        imageJob.error = `capture failed (exit ${code})`;
        try { fsSync.unlinkSync(outPath); } catch { /* ignore */ }
        console.error(`💾 capture failed (exit ${code}) — removed partial ${filename}`);
      } else {
        console.log(`💾 System image capture finished (exit ${code}) → ${outPath} (${imageFileSize(outPath)} bytes)`);
      }
      io.emit("systemImageJob", { running: false, filename, error: imageJob.error || null });
    });
  });
  res.json({ success: true, filename });
});

// Download a saved image. res.download() sets Content-Length + supports Range, so
// the browser shows real progress and can RESUME an interrupted download.
app.get("/api/system/image/file/:name", requireAdmin, (req, res) => {
  if (!isDpAdmin(req, res)) return;
  const name = req.params.name;
  if (!safeImageName(name)) return res.status(400).json({ success: false, error: "bad image name" });
  const p = path.join(IMAGES_DIR, name);
  if (!fsSync.existsSync(p)) return res.status(404).json({ success: false, error: "not found" });
  if (imageJob && imageJob.running && imageJob.filename === name)
    return res.status(409).json({ success: false, error: "image is still being captured" });
  res.download(p, name);
});

// Delete a saved image.
app.delete("/api/system/image/file/:name", requireAdmin, (req, res) => {
  if (!isDpAdmin(req, res)) return;
  const name = req.params.name;
  if (!safeImageName(name)) return res.status(400).json({ success: false, error: "bad image name" });
  if (imageJob && imageJob.running && imageJob.filename === name)
    return res.status(409).json({ success: false, error: "cannot delete an image while it is being captured" });
  try { fsSync.unlinkSync(path.join(IMAGES_DIR, name)); }
  catch (e) { return res.status(500).json({ success: false, error: e.message }); }
  res.json({ success: true });
});

// Build an all-in-one bootable install/recovery ISO from a captured image (async
// job). The ISO's DEFAULT boot entry images a unit with no operator input at all
// (that is what the OEM factory is shipped — see FACTORY_INSTALL.md); a manual
// restore entry is still in its boot menu. Automates: ensure Ubuntu base ISO
// (auto-download + cache), then run dp-build-recovery-iso.sh. xorriso must be
// installed once: sudo apt install -y xorriso.
const ISO_BUILDER = path.join(__dirname, "dp-build-recovery-iso.sh");
app.post("/api/system/image/build-iso", requireAdmin, async (req, res) => {
  if (!isDpAdmin(req, res)) return;
  if (imageJob && imageJob.running)
    return res.status(409).json({ success: false, error: "A job is already running" });
  const name = (req.body && req.body.image) || "";
  if (!safeImageName(name) || !name.endsWith(".tar.zst"))
    return res.status(400).json({ success: false, error: "pick a captured image (.tar.zst)" });
  if (!fsSync.existsSync(path.join(IMAGES_DIR, name)))
    return res.status(404).json({ success: false, error: "image not found" });
  if (!fsSync.existsSync(ISO_BUILDER))
    return res.status(500).json({ success: false, error: "dp-build-recovery-iso.sh not found" });
  runIsoBuild(name);  // fire-and-forget; progress via /list
  res.json({ success: true });
});

// Background worker for the ISO build (updates imageJob for /list progress).
async function runIsoBuild(imageName) {
  const arch = (await execAsync("uname -m").catch(() => ({ stdout: "" }))).stdout.trim();
  const isoArch = arch === "x86_64" ? "amd64" : (arch === "aarch64" ? "arm64" : arch);
  const imgPath = path.join(IMAGES_DIR, imageName);
  const outName = `dp-recovery-${localStamp()}.iso`;
  const outPath = path.join(IMAGES_DIR, outName);
  const baseIso = path.join(IMAGES_DIR, `ubuntu-base-${isoArch}.iso`);
  imageJob = { kind: "iso", filename: outName, path: outPath, progressPath: null,
    startedAt: Date.now(), running: true, error: null, phase: "preparing" };
  console.log(`💿 Recovery ISO build started → ${outName} (from ${imageName})`);

  const run = (cmd, args) => new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", (d) => process.stderr.write(`[build-iso] ${d}`));
    c.stderr.on("data", (d) => process.stderr.write(`[build-iso] ${d}`));
    c.on("error", reject);
    c.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)));
  });

  try {
    if (!(await execAsync("command -v xorriso").catch(() => ({ stdout: "" }))).stdout.trim())
      throw new Error("xorriso not installed — run once on the device: sudo apt install -y xorriso");

    // Ensure the cached Ubuntu base ISO (auto-download amd64; other arches must be pre-placed).
    if (!fsSync.existsSync(baseIso) || imageFileSize(baseIso) < 1e9) {
      if (isoArch !== "amd64") throw new Error(`No Ubuntu base ISO for ${isoArch} — place one at ${baseIso}`);
      imageJob.phase = "finding Ubuntu ISO";
      const listing = (await execAsync("curl -fsSL https://releases.ubuntu.com/24.04/").catch(() => ({ stdout: "" }))).stdout;
      // Live-server ISO (~2.6 GB) — much smaller than desktop; the flash flow is CLI-only.
      const matches = listing.match(/ubuntu-24\.04[0-9.]*-live-server-amd64\.iso/g);
      if (!matches) throw new Error("could not locate an Ubuntu 24.04 live-server amd64 ISO to download");
      const iso = [...new Set(matches)].sort().pop();
      imageJob.phase = "downloading Ubuntu ISO";
      imageJob.progressPath = baseIso + ".part";
      await run("wget", ["-q", "-O", baseIso + ".part", `https://releases.ubuntu.com/24.04/${iso}`]);
      fsSync.renameSync(baseIso + ".part", baseIso);
    }

    imageJob.phase = "building ISO";
    imageJob.progressPath = outPath;
    await run("bash", [ISO_BUILDER, baseIso, imgPath, outPath]);

    imageJob.running = false; imageJob.phase = "done";
    console.log(`💿 Recovery ISO built → ${outPath} (${imageFileSize(outPath)} bytes)`);
    io.emit("systemImageJob", { running: false, filename: outName, error: null });
  } catch (e) {
    imageJob.running = false; imageJob.error = e.message; imageJob.phase = "error";
    try { if (fsSync.existsSync(outPath) && imageFileSize(outPath) === 0) fsSync.unlinkSync(outPath); } catch { /* ignore */ }
    console.error("💿 ISO build failed:", e.message);
    io.emit("systemImageJob", { running: false, filename: outName, error: e.message });
  }
}

// API endpoint to list recent commits from origin (dpadmin only).
// Fetches from origin first so the list always includes commits not yet on the device.
app.get("/api/commits", requireAdmin, async (req, res) => {
  if (req.session?.user?.username !== "dpadmin")
    return res.status(403).json({ success: false, error: "Access denied" });
  try {
    // Fetch latest refs so we can see commits ahead of the local checkout.
    await execAsync("git fetch origin", { cwd: __dirname });
    // Format: <hash>|<date>|<subject>
    const { stdout } = await execAsync(
      'git log origin/main --oneline --format="%H|%cd|%s" --date=format:"%Y-%m-%d %H:%M" -n 30',
      { cwd: __dirname }
    );
    // Also get the currently checked-out commit so the UI can highlight it.
    const { stdout: headOut } = await execAsync("git rev-parse HEAD", { cwd: __dirname });
    const currentHash = headOut.trim();
    const commits = stdout.trim().split("\n").filter(Boolean).map((line) => {
      const [hash, date, ...subjectParts] = line.split("|");
      return { hash: hash.trim(), date: date.trim(), subject: subjectParts.join("|").trim() };
    });
    res.json({ success: true, commits, current: currentHash });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// API endpoint to deploy a specific commit or pull latest (dpadmin only).
// Body: { commit: "<full-hash>" }  — omit or pass "latest" to update to origin/main HEAD.
// Uses git reset --hard so the working tree always matches the target exactly.
app.post("/api/update", requireAdmin, async (req, res) => {
  if (req.session?.user?.username !== "dpadmin")
    return res.status(403).json({ success: false, error: "Access denied" });

  const requestedCommit = (req.body?.commit || "latest").trim();
  // Validate: must be "latest" or a hex git hash (7–40 chars)
  if (requestedCommit !== "latest" && !/^[0-9a-f]{7,40}$/i.test(requestedCommit))
    return res.status(400).json({ success: false, error: "Invalid commit hash" });

  try {
    // The same install the box does by itself after registering
    // (softwareUpdate.js): fetch, reset --hard, the root migration runner. The
    // list of commits it returns goes on the UI's restarting overlay: once that
    // backdrop is up the admin panel behind it is unreadable, so the answer has
    // to travel with the update.
    const target = requestedCommit === "latest" ? "origin/main" : requestedCommit;
    const { output, migrations, update } = await installSoftware(target);
    res.json({ success: true, output, migrations, update });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
  // Give the response time to flush, then exit — systemd will restart the process
  setTimeout(() => {
    console.log("🔄 Software update requested — restarting service via process.exit");
    process.exit(0);
  }, 800);
});

// ── Email alert test ─────────────────────────────────────────────────────────
// Verifying alert config by waiting for a real incident is no way to find out
// that the sender address was never verified with the provider. This sends one
// now. The send itself is fire-and-forget, so the response reports the
// configuration and the journal (grep 📧) reports delivery.
app.post("/api/alerts/test", requireAdmin, (req, res) => {
  const status = alerts.describe();
  if (!alerts.enabled) return res.json({ success: false, status });
  alerts.sendAlert({
    eventClass: "service",
    subject: "Test alert",
    detail: "This is a test, sent from the admin panel. If you are reading it, alerts work.",
    key: "test-alert",
    force: true,
  });
  res.json({
    success: true,
    status,
    message: "Test alert queued — check the inbox, and journalctl for a 📧 line if it doesn't arrive.",
  });
});

// ── System stats API ─────────────────────────────────────────────────────────
// GET /api/system/stats — CPU temperature, RAM usage, and Intel RAPL power draw.
// Any authenticated user may read these (no sensitive data).
app.get("/api/system/stats", requireAuth, (req, res) => {
  // _readSystemStats is initialised by the polling block near the bottom of server.js.
  const fn = global._readSystemStats;
  res.json(fn ? { success: true, ...fn() } : { success: false, error: "stats not ready" });
});

// ── Timezone API (admin only) ─────────────────────────────────────────────────
// Curated list of common timezones grouped by region.
// Each entry: { value: IANA name, label: human-friendly display }
const COMMON_TIMEZONES = [
  // ── United States ──────────────────────────────────────────────
  { value: "America/New_York",       label: "Eastern Time (New York)" },
  { value: "America/Chicago",        label: "Central Time (Chicago)" },
  { value: "America/Denver",         label: "Mountain Time (Denver)" },
  { value: "America/Phoenix",        label: "Mountain Time – no DST (Phoenix)" },
  { value: "America/Los_Angeles",    label: "Pacific Time (Los Angeles)" },
  { value: "America/Anchorage",      label: "Alaska Time (Anchorage)" },
  { value: "Pacific/Honolulu",       label: "Hawaii Time (Honolulu)" },
  { value: "America/Indiana/Indianapolis", label: "Eastern Time – no DST (Indianapolis)" },
  // ── Canada ─────────────────────────────────────────────────────
  { value: "America/Halifax",        label: "Atlantic Time (Halifax)" },
  { value: "America/Toronto",        label: "Eastern Time (Toronto)" },
  { value: "America/Winnipeg",       label: "Central Time (Winnipeg)" },
  { value: "America/Edmonton",       label: "Mountain Time (Edmonton)" },
  { value: "America/Vancouver",      label: "Pacific Time (Vancouver)" },
  { value: "America/St_Johns",       label: "Newfoundland Time (St. John's)" },
  // ── Mexico / Central America ────────────────────────────────────
  { value: "America/Mexico_City",    label: "Central Time (Mexico City)" },
  { value: "America/Monterrey",      label: "Central Time (Monterrey)" },
  { value: "America/Tijuana",        label: "Pacific Time (Tijuana)" },
  { value: "America/Guatemala",      label: "Central America (Guatemala)" },
  { value: "America/Costa_Rica",     label: "Central America (Costa Rica)" },
  { value: "America/Panama",         label: "Eastern – no DST (Panama)" },
  // ── Caribbean ──────────────────────────────────────────────────
  { value: "America/Puerto_Rico",    label: "Atlantic – no DST (Puerto Rico)" },
  { value: "America/Havana",         label: "Cuba (Havana)" },
  { value: "America/Jamaica",        label: "Eastern – no DST (Jamaica)" },
  // ── South America ───────────────────────────────────────────────
  { value: "America/Bogota",         label: "Colombia (Bogotá)" },
  { value: "America/Lima",           label: "Peru (Lima)" },
  { value: "America/Caracas",        label: "Venezuela (Caracas)" },
  { value: "America/Santiago",       label: "Chile (Santiago)" },
  { value: "America/Argentina/Buenos_Aires", label: "Argentina (Buenos Aires)" },
  { value: "America/Sao_Paulo",      label: "Brazil – East (São Paulo)" },
  { value: "America/Manaus",         label: "Brazil – West (Manaus)" },
  // ── Europe ──────────────────────────────────────────────────────
  { value: "UTC",                    label: "UTC (Coordinated Universal Time)" },
  { value: "Europe/London",          label: "GMT/BST (London)" },
  { value: "Europe/Dublin",          label: "GMT/IST (Dublin)" },
  { value: "Europe/Lisbon",          label: "WET (Lisbon)" },
  { value: "Europe/Paris",           label: "CET (Paris)" },
  { value: "Europe/Berlin",          label: "CET (Berlin)" },
  { value: "Europe/Madrid",          label: "CET (Madrid)" },
  { value: "Europe/Rome",            label: "CET (Rome)" },
  { value: "Europe/Amsterdam",       label: "CET (Amsterdam)" },
  { value: "Europe/Brussels",        label: "CET (Brussels)" },
  { value: "Europe/Zurich",          label: "CET (Zurich)" },
  { value: "Europe/Vienna",          label: "CET (Vienna)" },
  { value: "Europe/Stockholm",       label: "CET (Stockholm)" },
  { value: "Europe/Warsaw",          label: "CET (Warsaw)" },
  { value: "Europe/Prague",          label: "CET (Prague)" },
  { value: "Europe/Budapest",        label: "CET (Budapest)" },
  { value: "Europe/Athens",          label: "EET (Athens)" },
  { value: "Europe/Bucharest",       label: "EET (Bucharest)" },
  { value: "Europe/Helsinki",        label: "EET (Helsinki)" },
  { value: "Europe/Kyiv",            label: "EET (Kyiv)" },
  { value: "Europe/Istanbul",        label: "Turkey Time (Istanbul)" },
  { value: "Europe/Moscow",          label: "Moscow Time (Moscow)" },
  // ── Africa ──────────────────────────────────────────────────────
  { value: "Africa/Casablanca",      label: "WET (Casablanca)" },
  { value: "Africa/Cairo",           label: "EET (Cairo)" },
  { value: "Africa/Lagos",           label: "WAT (Lagos)" },
  { value: "Africa/Nairobi",         label: "EAT (Nairobi)" },
  { value: "Africa/Johannesburg",    label: "SAST (Johannesburg)" },
  // ── Middle East ─────────────────────────────────────────────────
  { value: "Asia/Jerusalem",         label: "Israel Time (Jerusalem)" },
  { value: "Asia/Beirut",            label: "EET (Beirut)" },
  { value: "Asia/Riyadh",            label: "AST (Riyadh)" },
  { value: "Asia/Dubai",             label: "GST (Dubai)" },
  { value: "Asia/Tehran",            label: "IRST (Tehran)" },
  { value: "Asia/Baghdad",           label: "AST (Baghdad)" },
  // ── South & Central Asia ────────────────────────────────────────
  { value: "Asia/Baku",              label: "AZT (Baku)" },
  { value: "Asia/Karachi",           label: "PKT (Karachi)" },
  { value: "Asia/Kolkata",           label: "IST (India – Kolkata)" },
  { value: "Asia/Kathmandu",         label: "NPT (Kathmandu)" },
  { value: "Asia/Dhaka",             label: "BST (Dhaka)" },
  { value: "Asia/Almaty",            label: "ALMT (Almaty)" },
  { value: "Asia/Yangon",            label: "MMT (Yangon)" },
  // ── East & Southeast Asia ───────────────────────────────────────
  { value: "Asia/Bangkok",           label: "ICT (Bangkok)" },
  { value: "Asia/Jakarta",           label: "WIB (Jakarta)" },
  { value: "Asia/Singapore",         label: "SGT (Singapore)" },
  { value: "Asia/Kuala_Lumpur",      label: "MYT (Kuala Lumpur)" },
  { value: "Asia/Hong_Kong",         label: "HKT (Hong Kong)" },
  { value: "Asia/Shanghai",          label: "CST (Shanghai)" },
  { value: "Asia/Taipei",            label: "CST (Taipei)" },
  { value: "Asia/Manila",            label: "PHT (Manila)" },
  { value: "Asia/Seoul",             label: "KST (Seoul)" },
  { value: "Asia/Tokyo",             label: "JST (Tokyo)" },
  // ── Australia & Pacific ─────────────────────────────────────────
  { value: "Australia/Perth",        label: "AWST (Perth)" },
  { value: "Australia/Darwin",       label: "ACST (Darwin)" },
  { value: "Australia/Adelaide",     label: "ACST/ACDT (Adelaide)" },
  { value: "Australia/Brisbane",     label: "AEST – no DST (Brisbane)" },
  { value: "Australia/Sydney",       label: "AEST/AEDT (Sydney)" },
  { value: "Australia/Melbourne",    label: "AEST/AEDT (Melbourne)" },
  { value: "Pacific/Auckland",       label: "NZST/NZDT (Auckland)" },
  { value: "Pacific/Fiji",           label: "FJT (Fiji)" },
  { value: "Pacific/Guam",           label: "ChST (Guam)" },
];

app.get("/api/timezone", requireAdmin, async (req, res) => {
  try {
    const tzRes  = await execAsync("timedatectl show --property=Timezone --value 2>/dev/null");
    const current = tzRes.stdout.trim();
    res.json({ success: true, current, timezones: COMMON_TIMEZONES });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/timezone", requireAdmin, express.json(), async (req, res) => {
  const tz = (req.body?.timezone || "").trim();
  if (!tz) return res.status(400).json({ success: false, error: "Timezone is required" });
  // Allow only safe timezone characters (e.g. America/New_York, UTC+5:30)
  if (!/^[A-Za-z0-9/_+\-:]+$/.test(tz))
    return res.status(400).json({ success: false, error: "Invalid timezone format" });
  try {
    await execAsync(`sudo timedatectl set-timezone "${tz}"`);
    console.log(`🕐 Timezone set to: ${tz}`);
    res.json({ success: true, timezone: tz });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// API endpoint to get device IP addresses
app.get("/api/network", async (req, res) => {
  const addresses = [];
  try {
    // Use `ip -4 -o addr show scope global` and exclude secondary addresses.
    // os.networkInterfaces() returns both primary and secondary DHCP leases
    // with no flag to distinguish them — `ip addr` marks secondary addresses
    // explicitly so we can filter them out.
    const { stdout } = await execAsync("ip -4 -o addr show scope global 2>/dev/null");
    for (const line of stdout.split("\n")) {
      if (!line.trim() || line.includes(" secondary ")) continue;
      // line format: "3: enp2s0    inet 192.168.1.170/24 brd ... scope global ..."
      const m = line.match(/^\d+:\s+(\S+)\s+inet\s+([0-9.]+)/);
      if (!m) continue;
      const [, iface, address] = m;
      if (address.startsWith("169.254.")) continue; // skip link-local
      addresses.push({ interface: iface, address });
    }
  } catch (_) {
    // Fallback to os.networkInterfaces() if ip command unavailable
    for (const [name, nets] of Object.entries(os.networkInterfaces())) {
      for (const net of nets) {
        if (!net.internal && net.family === "IPv4" && !net.address.startsWith("169.254.")) {
          addresses.push({ interface: name, address: net.address });
        }
      }
    }
  }

  // Determine which interface holds the default route
  let defaultIface = null;
  try {
    const { stdout } = await execAsync("ip route show default 2>/dev/null");
    const m = stdout.match(/dev\s+(\S+)/);
    if (m) defaultIface = m[1];
  } catch (_) {}

  const tagged = addresses.map(a => ({ ...a, primary: a.interface === defaultIface }));
  res.json({ success: true, addresses: tagged, defaultIface });
});

// ============ WIFI / HOTSPOT API ENDPOINTS ============

// Get WiFi + AP status
app.get("/api/wifi/status", async (req, res) => {
  try {
    const status = await wifiManager.getStatus();
    res.json({ success: true, ...status });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Get client WiFi (USB dongle) status only
app.get("/api/wifi/client/status", requireAdmin, async (req, res) => {
  try {
    const status = await wifiManager.getClientWifiStatus();
    res.json({ success: true, ...status });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Scan for nearby WiFi networks
app.get("/api/wifi/networks", async (req, res) => {
  try {
    const networks = await wifiManager.scanNetworks();
    res.json({ success: true, networks });
  } catch (err) {
    res.json({ success: false, error: err.message, networks: [] });
  }
});

// Connect to a WiFi network (client mode, AP stays running)
app.post("/api/wifi/connect", requireAdmin, express.json(), async (req, res) => {
  const { ssid, password } = req.body || {};
  if (!ssid) return res.json({ success: false, error: "ssid is required" });
  try {
    const result = await wifiManager.connectToNetwork(ssid, password);
    res.json(result);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Disconnect from current client WiFi network
app.post("/api/wifi/disconnect", requireAdmin, async (req, res) => {
  try {
    const result = await wifiManager.disconnectFromNetwork();
    res.json(result);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Update AP SSID / password (and restart the hotspot)
app.post("/api/wifi/ap/config", requireAdmin, express.json(), async (req, res) => {
  const { ssid, password } = req.body || {};
  if (!ssid && !password)
    return res.json({ success: false, error: "Provide ssid and/or password" });
  if (password && password.length < 8)
    return res.json({ success: false, error: "Password must be at least 8 characters" });
  try {
    await wifiManager.updateAPConfig({ ssid, password });
    const status = await wifiManager.getStatus();
    res.json({ success: true, ...status });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ============ ETHERNET / IP CONFIG API ============
// Ubuntu 24.04 manages wired ethernet via netplan → systemd-networkd, not
// NetworkManager. The ethernet interface (end1) shows as "unmanaged" in nmcli.
// We write a dedicated netplan override file and run `netplan apply` instead.

const NETPLAN_ETH_FILE = '/etc/netplan/99-digitalpool-ethernet.yaml';
const ETH_CONFIG_FILE  = path.join(__dirname, 'ethernet-config.json');

/**
 * Find the ethernet interface name.
 * Tries nmcli device status first (type == 'ethernet'), then falls back to
 * os.networkInterfaces() matching common ethernet name patterns.
 */
async function _findEthernetIface() {
  try {
    const { stdout } = await execAsync("nmcli -t -f DEVICE,TYPE device status 2>/dev/null");
    for (const line of stdout.trim().split('\n')) {
      const parts = line.split(':');
      // device type here is 'ethernet' (not '802-3-ethernet')
      if (parts[1] === 'ethernet' && parts[0] && parts[0] !== 'lo') return parts[0];
    }
  } catch (_) { /* nmcli unavailable */ }
  // Fallback: check os.networkInterfaces() for known ethernet name patterns
  const ifaces = os.networkInterfaces();
  const ethName = Object.keys(ifaces).find(n => /^(eth|end|enp|ens|eno)/.test(n));
  return ethName || null;
}

// GET /api/ethernet/config — return current ethernet IP mode and saved settings
app.get("/api/ethernet/config", async (req, res) => {
  try {
    const iface = await _findEthernetIface();

    // Load our persisted config (written whenever the user saves).
    // Defaults to DHCP if no config file exists yet.
    let saved = { method: 'dhcp', ip: '', prefix: '24', gateway: '', dns: '' };
    try {
      saved = { ...saved, ...JSON.parse(fsSync.readFileSync(ETH_CONFIG_FILE, 'utf8')) };
    } catch (_) { /* first run — no saved config yet */ }

    // Get the live IP that the OS currently has on the interface
    let currentIp = '', connected = false;
    if (iface) {
      try {
        const { stdout } = await execAsync(`ip -4 addr show dev ${iface} 2>/dev/null`);
        const m = stdout.match(/inet\s+([0-9.]+)/);
        if (m) { currentIp = m[1]; connected = true; }
      } catch (_) {}
    }

    res.json({ success: true, iface: iface || null, connected, currentIp, ...saved });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// POST /api/ethernet/config — write a netplan override file and apply it
app.post("/api/ethernet/config", requireAdmin, express.json(), async (req, res) => {
  const { method, ip, prefix, gateway, dns } = req.body || {};

  if (!['dhcp', 'static'].includes(method))
    return res.json({ success: false, error: "method must be 'dhcp' or 'static'" });
  if (method === 'static' && !ip)
    return res.json({ success: false, error: "ip is required for static mode" });
  // These go into a netplan file that root applies. Unchecked, a newline in any
  // of them added arbitrary YAML to it (2026-12-24). IPv4 only, as the UI asks.
  const net = require("net");
  if (method === 'static') {
    if (!net.isIPv4(String(ip)))
      return res.json({ success: false, error: "ip must be an IPv4 address" });
    if (prefix !== undefined && prefix !== '' && !/^([0-9]|[12][0-9]|3[0-2])$/.test(String(prefix)))
      return res.json({ success: false, error: "prefix must be 0-32" });
    if (gateway && !net.isIPv4(String(gateway)))
      return res.json({ success: false, error: "gateway must be an IPv4 address" });
    if (dns && !String(dns).split(/[\s,]+/).filter(Boolean).every((d) => net.isIPv4(d)))
      return res.json({ success: false, error: "dns must be IPv4 addresses" });
  }

  try {
    const iface = await _findEthernetIface();
    if (!iface) return res.json({ success: false, error: 'No ethernet interface found' });

    // Build netplan YAML
    let yaml;
    if (method === 'dhcp') {
      yaml = [
        'network:',
        '  version: 2',
        '  ethernets:',
        `    ${iface}:`,
        '      dhcp4: true',
        '',
      ].join('\n');
    } else {
      const pfx = prefix || '24';
      const lines = [
        'network:',
        '  version: 2',
        '  ethernets:',
        `    ${iface}:`,
        '      dhcp4: false',
        '      addresses:',
        `        - ${ip}/${pfx}`,
      ];
      if (gateway) lines.push('      routes:', '        - to: default', `          via: ${gateway}`);
      if (dns)     lines.push('      nameservers:', '        addresses:', ...String(dns).split(/[\s,]+/).filter(Boolean).map((d) => `          - ${d}`));
      lines.push('');
      yaml = lines.join('\n');
    }

    // Write via `sudo tee` (pipe content directly — no temp file needed)
    // Requires: ubuntu ALL=(ALL) NOPASSWD: /usr/bin/tee /etc/netplan/99-digitalpool-ethernet.yaml
    await new Promise((resolve, reject) => {
      const proc = spawn('sudo', ['tee', NETPLAN_ETH_FILE], { stdio: ['pipe', 'ignore', 'pipe'] });
      let errMsg = '';
      proc.stderr.on('data', d => { errMsg += d.toString(); });
      proc.on('close', code => code === 0 ? resolve() : reject(new Error(errMsg || `tee exited ${code}`)));
      proc.stdin.write(yaml);
      proc.stdin.end();
    });

    // Apply the new netplan config
    // Requires: ubuntu ALL=(ALL) NOPASSWD: /usr/sbin/netplan apply
    await execAsync('sudo netplan apply');

    // Persist our config state so GET can read it back without needing root
    const toSave = { method, ip: ip || '', prefix: prefix || '24', gateway: gateway || '', dns: dns || '' };
    fsSync.writeFileSync(ETH_CONFIG_FILE, JSON.stringify(toSave, null, 2));

    const label = method === 'dhcp' ? 'Switched to DHCP' : `Static IP ${ip}/${prefix || 24} applied`;
    console.log(`✅ Ethernet config updated on ${iface}: ${label}`);
    res.json({ success: true, message: label });
  } catch (err) {
    console.error('❌ Ethernet config error:', err.message);
    res.json({ success: false, error: err.message });
  }
});

// ============ END WIFI API ============

// API endpoint to get current scoreboard
app.get("/api/scoreboard", (req, res) => {
  res.json({
    success: true,
    gameState,
  });
});

// API endpoint to update scoreboard
app.post("/api/scoreboard", express.json(), (req, res) => {
  console.log(`📊 REST API: Updating scoreboard:`, req.body);

  // Update game state
  if (req.body.player1Name !== undefined) gameState.player1Name = req.body.player1Name;
  if (req.body.player2Name !== undefined) gameState.player2Name = req.body.player2Name;
  if (req.body.player1Score !== undefined) gameState.player1Score = req.body.player1Score;
  if (req.body.player2Score !== undefined) gameState.player2Score = req.body.player2Score;
  if (req.body.matchTitle !== undefined) gameState.matchTitle = req.body.matchTitle;

  // Regenerate the PNG overlay
  regenerateOverlay();

  // Broadcast to all Socket.IO clients
  io.emit("scoreUpdated", gameState);

  res.json({
    success: true,
    gameState,
  });
});

/**
 * Tell a camera's overlay producer whether that camera is streaming.
 *
 * Only the local renderer uses it, and only to decide whether an Ad Center ad
 * it draws counts as an impression. The producer runs for as long as an
 * overlay URL is configured — which on a venue box is most of the day — so
 * without this, every idle hour would bill the venue's advertisers for ads
 * that went into a PNG no pipeline was reading.
 */
function syncOverlayStreamLive(camIdx) {
  const producer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;
  const sc = camIdx === 2 ? streamController2 : streamController;
  if (producer && typeof producer.setStreamLive === "function") {
    // Streaming is necessary but not sufficient: a box publishes whether or not
    // anything is pulling, and on 2026-10-26 every Ariakon box was encoding
    // camera 2 to zero readers. An ad shown into a stream nobody is receiving
    // has been shown to nobody — see streamAudience.js.
    producer.setStreamLive(!!(sc && sc.isStreaming) && streamAudience.has(camIdx));
  }
}

// API endpoint to set/change the overlay URL (for remote JS-based overlays)
app.post("/api/overlay-url", express.json(), async (req, res) => {
  const { url, refreshInterval, jsDelay } = req.body;
  console.log(`🌍 REST API: Setting overlay URL:`, url || "(disabled)");

  if (puppeteerOverlay) {
    puppeteerOverlay.setOverlayUrl(url, { refreshInterval, jsDelay });
    if (url && url.trim()) {
      puppeteerOverlay.startPeriodicRefresh();
      syncOverlayStreamLive(1);
    }
    // No local scoreboard rendering — remote overlay handles its own content
  }

  // Also save to stream config so it persists (applies to camera 1 overlay URL)
  const _scForOverlay = getSC(1);
  _scForOverlay.streamConfig.overlayUrl = url || "";
  _scForOverlay.saveConfig();

  res.json({ success: true, overlayUrl: url || "" });
});

// Re-read a camera's overlay from scratch, for an overlay that has stopped
// following its table: the browser engine reloads the page (which subscribes to
// the table again), the local engine re-subscribes and re-reads the canvas and
// match data. The result lands as an ordinary overlay frame and is hot-swapped
// by mtime, so this is safe mid-stream.
app.post("/api/overlay/refresh", requireAuth, (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const camPuppeteer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;
  if (!camPuppeteer || !camPuppeteer.refresh()) {
    return res.json({ ok: false, error: "No remote overlay is running on this camera" });
  }
  console.log(`🔄 [Cam${camIdx}] Overlay refresh requested (${camPuppeteer.engine || "unknown"} engine)`);
  res.json({ ok: true });
});

// Which overlay engine each camera is actually using, and why.
//
// The point of this endpoint is the rollout: with OVERLAY_ENGINE=auto a device
// may be drawing overlays locally, or may have fallen back to the browser for a
// reason worth knowing (an unported overlay mode, an element the local renderer
// cannot draw, a data source that stopped answering). `activeEngine` is the
// truth; `demoted` lists URLs that failed and will not be retried until restart.
app.get("/api/overlay/engine", requireAuth, (req, res) => {
  const forCamera = (producer) => (producer && producer.stats ? producer.stats() : null);
  res.json({
    success: true,
    configuredEngine: PuppeteerOverlay ? PuppeteerOverlay.ENGINE : null,
    shadow: PuppeteerOverlay ? PuppeteerOverlay.SHADOW : false,
    cameras: {
      1: forCamera(puppeteerOverlay),
      2: forCamera(puppeteerOverlay2),
    },
    // Why a camera is or is not counting impressions: `ads.counting` in the
    // camera stats is the answer, this is the evidence behind it.
    audience: streamAudience.stats(),
  });
});

// API endpoint to list the overlays available to this device's DigitalPool
// account — the owner's own custom overlays plus public overlays for the venue.
// Identity-based (no password), keyed on the identifiers stored in remote.json
// during registration; same cloud function + client as register/deregister.
// Cached per camera, not per device. The list is camera-specific because a
// venue can point each camera at a different tournament table, and the
// mirrored overlay comes back in this answer — one shared cache would serve
// camera 1's mirror to camera 2 for the next minute.
const _overlayListCache = { 1: { at: 0, overlays: null }, 2: { at: 0, overlays: null } };
const OVERLAY_LIST_TTL_MS = 60000;
/**
 * The overlays this camera's account may use, from DigitalPool.
 *
 * Shared by the web route and the BLE §6.15 commands so the two cannot offer
 * different sets — and, more importantly, so `overlay.set` validates against
 * exactly what `overlay.list` was built from.
 *
 * Throws with a message an operator reads; the callers decide how to report it.
 */
async function fetchOverlayList(camIdx, { refresh = false } = {}) {
  const cfg = loadRemoteConfig();
  if (!cfg.registered) {
    const err = new Error("This camera is not registered to a DigitalPool account yet.");
    err.bleCode = "NOT_REGISTERED";
    err.notRegistered = true;
    throw err;
  }

  const cache = _overlayListCache[camIdx];
  if (!refresh && cache.overlays && Date.now() - cache.at < OVERLAY_LIST_TTL_MS) {
    return { overlays: cache.overlays, cached: true };
  }

  let result;
  try {
    result = await callDigitalPoolRegister({
      action:     "listOverlays",
      ownerEmail: cfg.ownerEmail || "",
      venueId:    cfg.venueId    || "",
      // No deviceId: registration has never written one into remote.json, so
      // this only ever sent "". The box is identified by its MAC, and the
      // camera by `camera`.
      camera:     camIdx,
      macAddress: cfg.macAddress || getPrimaryMac(),
    });
  } catch (e) {
    console.warn("listOverlays failed:", e.message);
    const err = new Error(`Could not reach DigitalPool to list overlays: ${e.message}`);
    err.bleCode = "NO_INTERNET";
    err.upstream = true;
    throw err;
  }

  if (result.statusCode >= 400 || result.body?.ok === false) {
    const err = new Error(result.body?.error || `Overlay service error (HTTP ${result.statusCode})`);
    err.bleCode = "INTERNAL";
    err.upstream = true;
    throw err;
  }

  // Normalize: keep only entries with a usable URL; default missing scope to
  // public. description and thumbnail_url are carried through for §6.15 — the
  // web UI ignores them, and dropping them here meant the BLE list could not
  // show what the backend already knew.
  const overlays = (Array.isArray(result.body?.overlays) ? result.body.overlays : [])
    .map((o) => ({
      id:    o.id ?? o.url ?? "",
      name:  o.name || o.title || o.url || "Overlay",
      url:   typeof o.url === "string" ? o.url.trim() : "",
      scope: o.scope === "mine" ? "mine" : "public",
      ...(o.description ? { description: o.description } : {}),
      ...(o.thumbnail_url ? { thumbnail_url: o.thumbnail_url } : {}),
    }))
    .filter((o) => o.url);

  _overlayListCache[camIdx] = { at: Date.now(), overlays };
  rememberDefaultOverlayUrl(camIdx, overlays);
  return { overlays, cached: false };
}

app.get("/api/overlays", async (req, res) => {
  // Which of this box's two cameras is asking. The backend resolves the mirror
  // from (device, camera); omitting it made it fall back to the box's first
  // camera, so camera 2 was handed camera 1's answer.
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  try {
    const { overlays, cached } = await fetchOverlayList(camIdx, { refresh: req.query.refresh === "1" });
    res.json({ ok: true, overlays, ...(cached ? { cached: true } : {}) });
  } catch (e) {
    if (e.notRegistered) return res.json({ ok: false, error: "device not registered", overlays: [] });
    res.status(502).json({ ok: false, error: e.message, overlays: [] });
  }
});

// API endpoint to get all controls
app.get("/api/controls", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const result = await getCam(camIdx).getAllControls();
  res.json(result);
});

// API endpoint to get specific control
app.get("/api/control/:name", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const result = await getCam(camIdx).getControl(req.params.name);
  res.json(result);
});

// API endpoint to set control
app.post("/api/control/:name", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const { value } = req.body;
  const result = await getCam(camIdx).setControl(req.params.name, value);
  res.json(result);
});

// API endpoint to get camera configuration
app.get("/api/camera/config", (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  res.json({ success: true, config: getCam(camIdx).config });
});

// ── Camera source persistence ─────────────────────────────────────────────────
// The active input source (USB device path or RTSP URL) survives restarts via
// camera-source.json — same pattern as remote.json, ethernet-config.json, etc.
const CAMERA_SOURCE_FILE   = path.join(__dirname, "camera-source.json");
const CAMERA_SOURCE_FILE_2 = path.join(__dirname, "camera-source-2.json");

function loadCameraSource(idx = 1) {
  const file = idx === 2 ? CAMERA_SOURCE_FILE_2 : CAMERA_SOURCE_FILE;
  try {
    if (fsSync.existsSync(file)) {
      const saved = JSON.parse(fsSync.readFileSync(file, "utf8"));
      // A saved source from before the 2026-12-24 input checks may carry a
      // value that would be run as a shell command on every start.
      if (!isSafeSavedSource(saved)) {
        console.warn(`⚠️  Cam${idx}: ignoring ${path.basename(file)} — its source fails the input checks`);
        return null;
      }
      // Validate minimal shape before trusting it
      if (saved && (saved.type === "usb" || saved.type === "rtsp" || saved.type === "rtmp" || saved.type === "ndi")) {
        let detail = "";
        if (saved.type === "rtsp") detail = " → " + saved.rtspUrl;
        else if (saved.type === "rtmp") detail = " → " + saved.rtmpUrl;
        else if (saved.type === "ndi") detail = " → " + (saved.ndiName || "(no name)");
        else detail = " → " + saved.device;
        console.log(`📷 Cam${idx}: Loaded camera source from file: ${saved.type}${detail}`);
        return saved;
      }
    }
  } catch (e) {
    console.warn(`⚠️  Could not load ${path.basename(file)}:`, e.message);
  }
  return null;
}

function saveCameraSource(source, idx = 1) {
  const file = idx === 2 ? CAMERA_SOURCE_FILE_2 : CAMERA_SOURCE_FILE;
  try {
    fsSync.writeFileSync(file, JSON.stringify(source, null, 2));
  } catch (e) {
    console.error(`❌ Could not save ${path.basename(file)}:`, e.message);
  }
}

// Active camera sources — updated at runtime via /api/camera/source.
// Initialised from disk so the chosen source survives restarts.
const _savedSource  = loadCameraSource(1);
const _savedSource2 = loadCameraSource(2);

/**
 * Upgrade a persisted USB source that stored an unstable `/dev/videoN`.
 *
 * Saved sources predate stable-path discovery, so an existing device has a bare
 * node on disk. Left alone it breaks on the next renumber exactly as a pinned
 * CAMERA_DEVICE did. Rewriting it here — and re-saving, so it is fixed once
 * rather than on every boot — heals the device with no operator action.
 *
 * `taken` is the device the other slot already holds. A healed value that would
 * collide with it is refused: two slots sharing one camera is the one outcome
 * that cannot be allowed to happen.
 */
function _healSavedSource(saved, idx, resolvedDefault, taken) {
  if (!saved || saved.type !== "usb" || !saved.device) return saved;

  // Canonicalise, don't just stabilise. A saved by-id path is "stable" yet is
  // NOT the address listCaptureCameras() reports for that camera (it canonicalises
  // to by-path), so leaving it alone left the slot holding one path while the
  // controller held another for the same camera — two names for one device, which
  // every string comparison downstream reads as a mismatch.
  let healed = saved.device;
  if (resolvedDefault && cameraDevices.sameDevice(saved.device, resolvedDefault)) {
    healed = resolvedDefault;
  } else if (!cameraDevices.isStablePath(saved.device)) {
    const stable = cameraDevices.toStablePath(saved.device);
    healed = stable !== saved.device ? stable : resolvedDefault;
  }

  if (healed && taken && healed === taken) {
    console.error(
      `❌ [Cam${idx}] saved source resolves to ${healed}, already held by the other camera slot — ` +
      `falling back to ${resolvedDefault || "no camera"}`
    );
    healed = resolvedDefault && resolvedDefault !== taken ? resolvedDefault : "";
  }

  if (!healed) {
    // Keep the saved device rather than clearing the slot. USB cameras enumerate
    // over tens of seconds — on one device the two cameras appeared 23s apart —
    // so "not present at startup" routinely means "not present yet", and
    // clearing the slot to type:"none" would disable that camera until someone
    // reassigned it by hand. Leaving the path in place lets the existing
    // camera-present checks pick the camera up when it arrives.
    console.warn(
      `⚠️  [Cam${idx}] saved source ${saved.device} does not resolve to a present camera — ` +
      `keeping it in case the camera is still enumerating`
    );
    return saved;
  }
  if (healed === saved.device) return saved;

  console.log(`📷 [Cam${idx}] saved source ${saved.device} → ${healed}`);
  const upgraded = { ...saved, device: healed };
  saveCameraSource(upgraded, idx);
  return upgraded;
}

let activeCameraSource  = _healSavedSource(_savedSource,  1, CAMERA_DEVICE,   null)
  || { type: "usb", device: CAMERA_DEVICE,   rtspUrl: "", rtmpUrl: "", ndiName: "" };
let activeCameraSource2 = _healSavedSource(_savedSource2, 2, CAMERA_DEVICE_2, activeCameraSource.type === "usb" ? activeCameraSource.device : null)
  || { type: "usb", device: CAMERA_DEVICE_2, rtspUrl: "", rtmpUrl: "", ndiName: "" };

// Hard backstop. Every path above is meant to keep the slots distinct, but the
// consequence of getting it wrong is a restart loop that no backoff escapes and
// that looks nothing like its cause, so the invariant is checked rather than
// trusted. Clearing slot 2 loses one camera; leaving them to fight loses both.
if (
  activeCameraSource.type === "usb" && activeCameraSource2.type === "usb" &&
  cameraDevices.sameDevice(activeCameraSource.device, activeCameraSource2.device)
) {
  console.error(
    `❌ Both camera slots resolved to ${activeCameraSource.device}. Clearing camera 2 — ` +
    `two slots cannot share one device. Check ./camera-nodes.sh and assign camera 2 in the UI.`
  );
  activeCameraSource2 = { type: "none", device: "", rtspUrl: "", rtmpUrl: "", ndiName: "" };
}

/** Return the active source object for camera index 1 or 2. */
function getActiveSource(idx) { return idx === 2 ? activeCameraSource2 : activeCameraSource; }

// ── PTZ capability ───────────────────────────────────────────────────────────
//
// Whether a camera can really pan/tilt/zoom cannot be determined reliably: UVC
// firmware advertises the Camera Terminal controls whether or not the mechanics
// exist (the ELP 4K U3 is fixed yet offers all three and retains values written
// to them).  cameraController.detectPtzCapability() makes an evidence-based
// guess; the operator's choice, stored per camera slot, overrides it.
//
// ptzMode: "auto" (trust detection) | "on" (force shown) | "off" (force hidden).
// Only MECHANICAL capabilities need this treatment. Pan, tilt, optical zoom and
// focus all need a motor that the firmware advertises whether or not it exists.
// The ELECTRONIC ones — auto exposure, auto white balance, brightness, gain — are
// computed in the camera's own image pipeline, so advertising them IS implementing
// them; they need no detection and get none.
const CAPABILITIES = {
  ptz:   { key: "ptzMode",   label: "PTZ",       icon: "🎮" },
  focus: { key: "focusMode", label: "Autofocus", icon: "🔍" },
};

// Last detection result per feature per camera: _detection[idx][feature].
const _detection = { 1: {}, 2: {} };

/** The operator's stored preference for a feature, defaulting to "auto". */
function getCapabilityMode(idx, feature) {
  const mode = getActiveSource(idx)[CAPABILITIES[feature].key];
  return mode === "on" || mode === "off" ? mode : "auto";
}

/**
 * Resolve detection + override into what the UI should actually do.
 * Kept out of the detection path so the reported reason always explains the
 * decision that was made, not the one detection would have made alone.
 */
function resolveCapability(idx, feature) {
  const mode = getCapabilityMode(idx, feature);
  const detected = _detection[idx][feature];
  const source = getActiveSource(idx);
  const found = detected ? (feature === "ptz" ? detected.ptz : detected.focus) : null;

  // Meaningless for network sources — there's no camera to command.
  if (source.type !== "usb") {
    return { feature, supported: false, mode, detected: null,
             reason: `${source.type.toUpperCase()} sources have no camera controls` };
  }
  if (mode === "on")  return { feature, supported: true,  mode, detected: found, reason: "forced on by user" };
  if (mode === "off") return { feature, supported: false, mode, detected: found, reason: "turned off by user" };
  if (!detected)      return { feature, supported: true,  mode, detected: null,
                               reason: `not yet detected — assuming ${CAPABILITIES[feature].label}` };
  return { feature, supported: found, mode, detected: found,
           reason: detected.reason, confident: detected.confident };
}

/** Every feature's resolved state, as the UI consumes it. */
function resolveCapabilities(idx) {
  const out = {};
  for (const feature of Object.keys(CAPABILITIES)) out[feature] = resolveCapability(idx, feature);
  return out;
}

/** Re-run detection for one feature and cache it. Safe to call on any source. */
async function refreshDetection(idx, feature) {
  const source = getActiveSource(idx);
  if (source.type !== "usb") { _detection[idx][feature] = null; return null; }
  const cam = getCam(idx);
  try {
    const result = feature === "ptz"
      ? await cam.detectPtzCapability(source.device)
      : await cam.detectFocusCapability(source.device);
    _detection[idx][feature] = result;
    const found = feature === "ptz" ? result.ptz : result.focus;
    console.log(`${CAPABILITIES[feature].icon} [Cam${idx}] ${CAPABILITIES[feature].label} detection: ` +
                `${found ? "supported" : "not supported"}${result.confident ? "" : " (low confidence)"} — ${result.reason}`);
    return result;
  } catch (e) {
    console.warn(`⚠️  [Cam${idx}] ${CAPABILITIES[feature].label} detection failed: ${e.message}`);
    _detection[idx][feature] = null;
    return null;
  }
}

/** Re-run detection for every feature on a camera slot. */
async function refreshAllDetection(idx) {
  for (const feature of Object.keys(CAPABILITIES)) await refreshDetection(idx, feature);
}

// ── Auto-home ────────────────────────────────────────────────────────────────
//
// A PTZ camera left pointing away from the table ruins the shot, and nothing in
// the app used to notice.  Two ways it happens: an operator nudges the d-pad to
// look at something and never nudges back, or a boot where applyStartupPosition()
// loses the race against the camera's own mechanical self-home and the camera
// stays parked wherever that sweep ended.  So every PTZ command (re)arms a
// countdown — `streamConfig.autoHomeMinutes`, per camera slot — and when it
// expires with no further movement the camera is sent back to its saved home.
//
// Deliberate limits, all re-checked when the timer fires (the source or the
// camera can change during a long countdown):
//   • Only with a home position SAVED.  Without one, resetPosition() drives
//     pan/tilt to 0,0 — that would yank a hand-framed camera off the table
//     rather than restore anything.
//   • Only USB sources whose PTZ capability resolves as supported: a network
//     source has no camera to command, a fixed camera has nothing to move.
//   • Disarmed once it fires, and by an explicit Home press — the camera is at
//     home either way, so there is nothing left to return.
const AUTO_HOME_MAX_MINUTES = 240;
const _autoHomeTimers = { 1: null, 2: null };
// When each slot last logged an arming, so a held d-pad button — which re-arms
// several times a second — reports once rather than hundreds of times.
const _autoHomeLastLog = { 1: 0, 2: 0 };
const AUTO_HOME_LOG_INTERVAL_MS = 15000;

/** Configured idle timeout in minutes; 0 (absent, invalid or ≤0) = disabled. */
function getAutoHomeMinutes(idx) {
  const raw = Number(getSC(idx).streamConfig?.autoHomeMinutes);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, AUTO_HOME_MAX_MINUTES);
}

/**
 * Why auto-home can't run for this slot right now, or "" when it can.
 * A string rather than a bool because every one of these reads as "the feature
 * silently did nothing" from the outside, and the journal should say which.
 *
 * Tests the saved-home file by existence rather than loadStartupPosition() —
 * this runs on every PTZ button repeat, and that method parses and logs.
 */
function autoHomeBlockedBecause(idx) {
  if (!getAutoHomeMinutes(idx)) return "auto-home is turned off (0 minutes)";
  const type = getActiveSource(idx).type;
  if (type !== "usb") return `source is ${type.toUpperCase()}, not a USB camera`;
  const cap = resolveCapability(idx, "ptz");
  if (!cap.supported) return `PTZ not available — ${cap.reason}`;
  if (!fsSync.existsSync(getCam(idx).startupConfigFile)) {
    return "no home position saved for this camera — press Set Home once";
  }
  return "";
}

function cancelAutoHome(idx) {
  if (_autoHomeTimers[idx]) {
    clearTimeout(_autoHomeTimers[idx]);
    _autoHomeTimers[idx] = null;
  }
}

/** (Re)start the countdown for one camera. Safe to call on every PTZ command. */
function armAutoHome(idx, reason = "PTZ command") {
  const wasArmed = !!_autoHomeTimers[idx];
  cancelAutoHome(idx);

  const blocked = autoHomeBlockedBecause(idx);
  if (blocked) {
    // Only for the once-per-event callers — a held d-pad button would repeat
    // this several times a second.
    if (reason === "boot" || reason === "setting changed") {
      console.log(`🏠 [Cam${idx}] Auto-home not armed (${reason}) — ${blocked}`);
    }
    return;
  }

  const minutes = getAutoHomeMinutes(idx);
  _autoHomeTimers[idx] = setTimeout(() => fireAutoHome(idx), minutes * 60 * 1000);
  // A pending countdown must not hold the event loop open at shutdown.
  if (typeof _autoHomeTimers[idx].unref === "function") _autoHomeTimers[idx].unref();

  // Re-arming is the normal case — it is what makes the countdown measure time
  // since the camera last MOVED rather than time since the first nudge — so it
  // has to be visible, or the journal reads as though moving the camera did
  // nothing.  Throttled because a held d-pad button re-arms several times a
  // second; the first arm after an idle period always prints.
  const now = Date.now();
  if (!wasArmed || now - _autoHomeLastLog[idx] >= AUTO_HOME_LOG_INTERVAL_MS) {
    _autoHomeLastLog[idx] = now;
    console.log(`🏠 [Cam${idx}] Auto-home ${wasArmed ? "re-armed" : "armed"} — ` +
                `${minutes} min from now (${reason})`);
  }
}

async function fireAutoHome(idx) {
  _autoHomeTimers[idx] = null;
  const blocked = autoHomeBlockedBecause(idx);
  if (blocked) {
    console.log(`🏠 [Cam${idx}] Auto-home skipped — ${blocked}`);
    return;
  }
  try {
    console.log(`🏠 [Cam${idx}] Idle ${getAutoHomeMinutes(idx)} min — returning camera to home position`);
    // forceMotion: this path exists for a camera parked somewhere its firmware
    // doesn't admit to, where a plain absolute write to the position it already
    // reports does nothing at all.
    const result = await getCam(idx).resetPosition({ forceMotion: true });
    if (result && result.success && result.position) {
      // Same event the manual Home button uses, so open clients sync their
      // sliders (the zoom slider in particular) to where the camera now is.
      io.emit("positionReset", { cameraIndex: idx, position: result.position, auto: true });
    }
  } catch (e) {
    console.warn(`⚠️  [Cam${idx}] Auto-home failed: ${e.message}`);
  }
}

// ── Camera presence monitor ──────────────────────────────────────────────────
//
// Nothing in the app watched for a camera physically going away: the device
// node is only checked when the UI asks for config. These cameras do drop off
// the USB bus on their own and re-enumerate ~12s later, and the node can also
// move (see the by-path/by-id pinning), so an operator can be looking at a dead
// slot with no indication of why.
//
// Two consecutive misses (≈60s) before reporting: a re-enumeration blip would
// otherwise send a "camera gone" mail followed immediately by "camera back",
// which trains people to ignore the alerts.
const CAMERA_PRESENCE_POLL_MS = 30000;
const _cameraPresence = { 1: { present: null, misses: 0 }, 2: { present: null, misses: 0 } };

function _cameraDeviceFor(idx) {
  const source = getActiveSource(idx);
  if (source.type !== "usb") return null;   // network sources have no node to watch
  return source.device || (idx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE);
}

function _pollCameraPresence() {
  for (const idx of [1, 2]) {
    const dev = _cameraDeviceFor(idx);
    const state = _cameraPresence[idx];
    if (!dev) { state.present = null; state.misses = 0; continue; }

    const here = fsSync.existsSync(dev);
    if (here) {
      state.misses = 0;
      if (state.present === false) {
        console.log(`📷 [Cam${idx}] Camera is back at ${dev}`);
        // A camera that dropped off USB has power-cycled and may have come
        // back in its own AI mode. Give the node a moment to settle first.
        setTimeout(() => getCam(idx).applyObsbotPolicy("apply", "camera reconnected"), 3000);
        alerts.sendAlert({
          eventClass: "camera",
          subject: `Camera ${idx} is back`,
          detail: `The device node ${dev} exists again.`,
          key: `camera-back-${idx}`,
          camera: idx,
        });
      }
      state.present = true;
      continue;
    }

    state.misses += 1;
    if (state.present !== false && state.misses >= 2) {
      console.warn(`📷 [Cam${idx}] Camera device ${dev} has been missing for ` +
                   `${(state.misses * CAMERA_PRESENCE_POLL_MS) / 1000}s`);
      alerts.sendAlert({
        eventClass: "camera",
        subject: `Camera ${idx} has disappeared`,
        detail: `The device node ${dev} is gone. The camera has been unplugged, has lost ` +
                `power, or has dropped off the USB bus without re-enumerating.\n` +
                `Any stream on this camera will be down until it returns.`,
        key: `camera-gone-${idx}`,
        camera: idx,
      });
      state.present = false;
    }
  }
}

// Started after boot (see the boot sequence) so the first poll doesn't race
// camera initialisation and report a slot missing while it is still coming up.
function startCameraPresenceMonitor() {
  const t = setInterval(_pollCameraPresence, CAMERA_PRESENCE_POLL_MS);
  if (typeof t.unref === "function") t.unref();
  // Seed the initial state without alerting: whatever is here at boot is the
  // baseline, and a camera absent from the start is reported by init, not here.
  for (const idx of [1, 2]) {
    const dev = _cameraDeviceFor(idx);
    _cameraPresence[idx].present = dev ? fsSync.existsSync(dev) : null;
  }
  console.log("📷 Camera presence monitor started");
  startKernelHealthMonitor();
}

// ── Will this box come back if it reboots? ──────────────────────────────────
// A kernel with no initramfs boots to a panic: no dm/LVM, so the root volume
// cannot be opened. Four boxes at Ariakon died that way on 2026-10-21, eight
// days after the upgrade that armed them, and the only symptom in the meantime
// was a line in a log nobody reads.
//
// dp-kernel-guard (migrations/0025) repairs what it can at boot and daily.
// This is the other half: if a box is in a state that would brick it, somebody
// hears about it while the box is still up and reachable.
const KERNEL_HEALTH_POLL_MS = 60 * 60 * 1000;   // hourly; nothing here changes fast
const KERNEL_GUARD_STATE = "/var/lib/digitalpool-camera/kernel-guard.json";
const _kernelHealth = { bad: null };

/** Kernels in /boot that have no initramfs, by release. */
function _kernelsWithoutInitrd() {
  let entries;
  try {
    entries = fsSync.readdirSync("/boot");
  } catch (e) {
    return [];                            // not a Linux box, or /boot unreadable
  }
  const missing = [];
  for (const name of entries) {
    if (!name.startsWith("vmlinuz-")) continue;
    const release = name.slice("vmlinuz-".length);
    // A vmlinuz with no module tree is a leftover, not something GRUB will run.
    if (!fsSync.existsSync(`/lib/modules/${release}`)) continue;
    if (!fsSync.existsSync(`/boot/initrd.img-${release}`)) missing.push(release);
  }
  return missing;
}

async function _pollKernelHealth() {
  const missing = _kernelsWithoutInitrd();

  // Packages left half-configured are how the missing initramfs happens in the
  // first place, so they are worth reporting even while everything still boots.
  let pending = 0;
  try {
    const { stdout } = await execAsync("dpkg --audit 2>/dev/null || true", { timeout: 10000 });
    pending = stdout.split("\n").filter((l) => /^ [a-z]/.test(l)).length;
  } catch (e) { /* dpkg missing or slow — the initrd check is the important one */ }

  let guard = null;
  try {
    guard = JSON.parse(fsSync.readFileSync(KERNEL_GUARD_STATE, "utf8"));
  } catch (e) { /* guard has not run yet, or is not installed on this box */ }

  const bad = missing.length > 0 || (guard && guard.unbootable && guard.unbootable.length > 0);
  const was = _kernelHealth.bad;
  _kernelHealth.bad = bad;

  if (bad) {
    const detail =
      `These kernels are installed but have no initramfs:\n` +
      `  ${missing.join(", ") || (guard.unbootable || []).join(", ")}\n\n` +
      `GRUB boots the newest kernel it finds. Without an initramfs there is no ` +
      `dm/LVM, so the root volume cannot be opened and the box panics with\n` +
      `  "Cannot open root device /dev/mapper/ubuntu--vg-ubuntu--lv".\n\n` +
      `IT IS STILL RUNNING on the kernel it booted, and will keep running until ` +
      `something reboots it — a watchdog, a power cut, an update.\n\n` +
      `Fix it before that happens:\n` +
      `  sudo /usr/local/sbin/dp-kernel-guard\n` +
      `and if that cannot build one, run the migrations (0022/0023 cover the ` +
      `aic8800 DKMS build that caused this the first time).` +
      (pending ? `\n\n${pending} package(s) are also half-configured (dpkg --audit).` : "");
    // force: this is the one alert that must not be swallowed by the throttle —
    // the window between arming and bricking has been as long as eight days.
    alerts.sendAlert({
      eventClass: "service",
      subject: "This box will NOT boot if it restarts",
      detail,
      key: "kernel-no-initrd",
    });
    if (was !== true) {
      console.error(`🚨 Kernel(s) with no initramfs: ${missing.join(", ")} — ` +
                    `this box will panic on its next reboot`);
    }
    return;
  }

  if (was === true) {
    console.log("✅ Every installed kernel has an initramfs again");
    alerts.sendAlert({
      eventClass: "service",
      subject: "Boot problem resolved — every kernel has an initramfs",
      detail: "The box can reboot safely again.",
      key: "kernel-initrd-ok",
    });
  }
  if (was === null) {
    const n = (guard && guard.checked && guard.checked.length) || "all";
    console.log(`🐧 Kernel boot check: ${n} kernel(s) bootable` +
                (pending ? `, ${pending} package(s) half-configured` : ""));
  }
}

function startKernelHealthMonitor() {
  const t = setInterval(() => { _pollKernelHealth().catch(() => {}); }, KERNEL_HEALTH_POLL_MS);
  if (typeof t.unref === "function") t.unref();
  // Not at startup: let the boot settle, and let dp-kernel-guard have its turn
  // first so a box that repaired itself does not send an alert about it.
  setTimeout(() => { _pollKernelHealth().catch(() => {}); }, 90000).unref?.();
}

// List the USB cameras that can actually be streamed from.
//
// Reports only capture nodes, addressed by their stable /dev/v4l/by-id path.
// The previous implementation parsed `v4l2-ctl --list-devices`, which lists a
// UVC camera's metadata node alongside its capture node without distinguishing
// them — so half the offered devices could not stream — and returned bare
// /dev/videoN paths that got persisted by /api/camera/source and then broke on
// the next uvcvideo re-probe.
app.get("/api/camera/devices", requireAuth, (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const current = getActiveSource(camIdx);
  try {
    const devices = cameraDevices.listCaptureCameras().map((c) => ({
      ...c,
      // Identical camera models are common (one per table), so the label has to
      // carry something that distinguishes them: the serial, else the USB port.
      label: `${c.name} — ${c.node}${c.serial ? ` · s/n ${c.serial}` : c.portPath ? ` · ${c.portPath}` : ""}`,
    }));
    res.json({ success: true, devices, current });
  } catch (e) {
    res.json({ success: false, error: e.message, devices: [], current });
  }
});

// Report which encode resolutions the active camera source supports.
// For USB sources, parses `v4l2-ctl --list-formats-ext` to see whether the
// device can deliver 720p / 1080p / 4K. For RTSP (or any non-USB source),
// no V4L2 capability check applies, so all resolutions are reported as
// available — the user can transcode to whatever the encoder will allow.
app.get("/api/camera/capabilities", requireAuth, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const activeSource = getActiveSource(camIdx);
  const defaultDevice = camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE;
  // RTSP and NDI sources are network streams — no V4L2 capability check applies.
  // All resolutions are reported as available; the transcoder will handle whatever
  // the source delivers.
  if (activeSource.type !== "usb") {
    return res.json({
      success: true,
      source: activeSource.type,
      supports720p: true,
      supports1080p: true,
      supports4K: true,
      maxWidth: 0,
      maxHeight: 0,
      // Network sources are transcoded — the encoder, not the camera, sets the
      // framerate ceiling, so report no per-resolution constraint (empty map).
      framerates: {},
    });
  }
  const dev = activeSource.device || defaultDevice;
  // Report framerates for the format the streaming pipeline actually captures in
  // (MJPEG vs YUYV) — the two formats can advertise different rates, and picking
  // the wrong block would let the UI offer an fps the pipeline can't negotiate.
  const wantFmt = (getSC(camIdx).captureFormat || "mjpeg").toLowerCase() === "yuyv"
    ? "YUYV" : "MJPG";
  try {
    const { stdout } = await execAsync(
      `sudo v4l2-ctl -d ${dev} --list-formats-ext 2>/dev/null || true`,
      { timeout: 4000 },
    );
    let maxW = 0, maxH = 0;
    let supports720p = false, supports1080p = false, supports4K = false;
    // Per-resolution supported framerates ("WxH" → sorted unique int fps),
    // scoped to the capture format the pipeline will use.
    const framerates = {};
    let curFmt = null, curSize = null;
    for (const line of stdout.split("\n")) {
      const fmtM = line.match(/\[\d+\]:\s*'(\w+)'/);
      if (fmtM) { curFmt = fmtM[1]; curSize = null; continue; }
      const sizeM = line.match(/Size: Discrete (\d+)x(\d+)/);
      if (sizeM) {
        curSize = `${sizeM[1]}x${sizeM[2]}`;
        const w = parseInt(sizeM[1], 10), h = parseInt(sizeM[2], 10);
        if (w >= 1280 && h >= 720)  supports720p  = true;
        if (w >= 1920 && h >= 1080) supports1080p = true;
        if (w >= 3840 && h >= 2160) supports4K    = true;
        if (w * h > maxW * maxH) { maxW = w; maxH = h; }
        continue;
      }
      const fpsM = line.match(/\(([\d.]+)\s*fps\)/);
      if (fpsM && curSize && curFmt === wantFmt) {
        const fps = Math.round(parseFloat(fpsM[1]));
        const list = framerates[curSize] || (framerates[curSize] = []);
        if (!list.includes(fps)) list.push(fps);
      }
    }
    for (const k of Object.keys(framerates)) framerates[k].sort((a, b) => a - b);
    res.json({ success: true, source: "usb", device: dev, captureFormat: wantFmt, supports720p, supports1080p, supports4K, maxWidth: maxW, maxHeight: maxH, framerates });
  } catch (e) {
    // On parse / exec failure, fall back to the safe set (no 4K) so the UI
    // doesn't accidentally enable an option the camera can't satisfy.
    res.json({ success: false, error: e.message, supports720p: true, supports1080p: true, supports4K: false, maxWidth: 0, maxHeight: 0, framerates: {} });
  }
});

// List available ALSA capture devices (microphones / audio inputs).
// Uses execAsync (non-blocking) with a hard 3 s timeout so a hung ALSA
// subsystem never stalls the Node.js event loop.
app.get("/api/audio/devices", requireAuth, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  try {
    // arecord -l output format:
    //   card 3: SE [OBSBOT Tiny SE], device 0: USB Audio [USB Audio]
    //
    // The device-type field before the bracketed name can be multiple words
    // (e.g. "USB Audio", "dailink-multicodecs ES8323 HiFi-0"), so we use
    // [^\[]+ (anything up to the opening bracket) instead of \S+\s+ which
    // only matches a single word.
    const { stdout } = await execAsync("arecord -l 2>/dev/null || true", { timeout: 3000 });
    const devices = [];
    const re = /^card\s+(\d+):\s+(\S+)\s+\[([^\]]+)\],\s+device\s+(\d+):\s+[^\[]*\[([^\]]*)\]/;
    for (const line of stdout.split("\n")) {
      const m = re.exec(line.trim());
      if (!m) continue;
      const [, card, cardId, cardName, device, devName] = m;
      // Use plughw: instead of hw: so the ALSA plug layer handles format and
      // channel conversion automatically (mono dongle → stereo, S16 → float).
      // Note that plug does NOT rescue an unsupported *rate*: the hardware's
      // advertised rate set is still enforced, which is why the capture rate is
      // discovered per card in streamController._detectAlsaCaptureParams()
      // rather than hardcoded.
      //
      // Named by the card's id, not its number (2026-12-29): ALSA numbers USB
      // cards in the order they appear, so "plughw:2,0" can be another device
      // after a reboot; "plughw:CARD=Lite,DEV=0" stays with the OBSBOT. See
      // StreamController.normaliseAlsaDevice().
      const hw = /^[A-Za-z0-9_-]+$/.test(cardId)
        ? `plughw:CARD=${cardId},DEV=${device}`
        : `plughw:${card},${device}`;
      const label = devName ? `${cardName} — ${devName} (${hw})` : `${cardName} (${hw})`;
      devices.push({ device: hw, name: label });
    }
    // A setting still saved by number is shown as the card it points at now,
    // so the list pre-selects it.
    const saved = getSC(camIdx).streamConfig.audioDevice || "";
    const current = StreamController.normaliseAlsaDevice(saved) ?? saved;
    res.json({ success: true, devices, current });
  } catch (e) {
    res.json({ success: false, error: e.message, devices: [] });
  }
});

// Discover NDI sources on the local network.
// Spawns ndi-discover.py which uses the NDI SDK via ctypes to enumerate
// mDNS/UDP announcements.  The optional ?timeout query param controls how
// long the script waits (ms); default 5000.  The process itself is given
// an extra 3 s on top of that for startup overhead.
app.get("/api/ndi/sources", requireAuth, async (req, res) => {
  const timeoutMs = Math.min(Math.max(parseInt(req.query.timeout, 10) || 5000, 1000), 15000);
  const scriptPath = path.join(__dirname, "ndi-discover.py");
  try {
    const { stdout } = await execAsync(
      `python3 "${scriptPath}" ${timeoutMs}`,
      { timeout: timeoutMs + 4000 }
    );
    let sources;
    try {
      sources = JSON.parse(stdout.trim() || "[]");
    } catch {
      sources = [];
    }
    // Separate real sources from error objects the script may emit
    const errors  = sources.filter(s => s.error);
    const results = sources.filter(s => s.name);
    if (errors.length && !results.length) {
      return res.json({ success: false, error: errors[0].error, sources: [] });
    }
    res.json({ success: true, sources: results });
  } catch (e) {
    console.error("❌ NDI discovery error:", e.message);
    res.json({ success: false, error: e.message, sources: [] });
  }
});

// Poll until TCP port is accepting connections, or timeout.
// Used to verify GStreamer actually started serving before telling the client.
function waitForPort(port, timeoutMs = 8000) {
  const net = require("net");
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    function attempt() {
      const s = net.connect({ port, host: "127.0.0.1" });
      s.once("connect", () => { s.destroy(); resolve(true); });
      s.once("error", () => {
        s.destroy();
        if (Date.now() < deadline) setTimeout(attempt, 300);
        else resolve(false);
      });
    }
    attempt();
  });
}

// Poll until MediaMTX reports an active publisher on the given path name, or timeout.
// Used to verify the idle preview (or live) RTMP push is live before telling clients.
function waitForRtmpPublisher(pathName, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    function attempt() {
      const req = http.get(
        { hostname: "127.0.0.1", port: 9997, auth: MEDIAMTX_AUTH, path: `/v3/paths/get/${pathName}`, timeout: 1500 },
        (res) => {
          let body = "";
          res.on("data", (d) => { body += d; });
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              // readyTime is set when a publisher is actively pushing frames
              if (data.readyTime) { resolve(true); return; }
            } catch (_) { /* ignore parse errors */ }
            if (Date.now() < deadline) setTimeout(attempt, 500);
            else resolve(false);
          });
        }
      );
      req.on("error", () => {
        if (Date.now() < deadline) setTimeout(attempt, 500);
        else resolve(false);
      });
      req.on("timeout", () => { req.destroy(); });
    }
    attempt();
  });
}

// Switch the active camera source (USB device or RTSP URL).
// If a live stream is running, it is stopped first, the new source is validated
// via the idle preview, and then the stream is restarted automatically.
app.post("/api/camera/source", requireAuth, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const cam = getCam(camIdx);
  const sc  = getSC(camIdx);
  const defaultDevice = camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE;
  const { type, device, rtspUrl, rtmpUrl, ndiName } = req.body;

  // ── Validate inputs before touching any state ────────────────────────────
  if (type === "rtsp" && !rtspUrl) {
    return res.status(400).json({ success: false, error: "rtspUrl required" });
  }
  if (type === "rtmp" && !rtmpUrl) {
    return res.status(400).json({ success: false, error: "rtmpUrl required" });
  }
  if (type === "ndi" && !ndiName) {
    return res.status(400).json({ success: false, error: "ndiName required" });
  }
  if (type !== "usb" && type !== "rtsp" && type !== "rtmp" && type !== "ndi" && type !== "none") {
    return res.status(400).json({ success: false, error: "Unknown source type" });
  }
  // These values end up in shell commands (v4l2-ctl, udevadm, fuser) and in
  // GStreamer pipeline descriptions, so only plain, well-formed values pass.
  if (type === "usb" && device && !isSafeDevicePath(device)) {
    return res.status(400).json({ success: false, error: "Not a camera device path" });
  }
  if (type === "rtsp" && !isSafeStreamUrl(rtspUrl, ["rtsp", "rtsps"])) {
    return res.status(400).json({ success: false, error: "rtspUrl must be a plain rtsp:// URL" });
  }
  if (type === "rtmp" && !isSafeStreamUrl(rtmpUrl, ["rtmp", "rtmps"])) {
    return res.status(400).json({ success: false, error: "rtmpUrl must be a plain rtmp:// URL" });
  }
  if (type === "ndi" && !isSafeNdiName(ndiName)) {
    return res.status(400).json({ success: false, error: "Unusual characters in the NDI name" });
  }

  const activeSource      = getActiveSource(camIdx);
  const previousSource    = { ...activeSource };
  const wasStreaming      = sc.isStreaming;
  const savedStreamConfig = wasStreaming ? { ...sc.streamConfig } : null;

  // The slot is about to point at a different camera (or none): a countdown
  // armed for the outgoing one would home the incoming one to a home position
  // that was never its own.  The next PTZ command re-arms it.
  cancelAutoHome(camIdx);

  // ── "No Camera" — clear this slot entirely ───────────────────────────────
  // Stops any running stream, tears down the idle preview so the physical
  // device's V4L2 fd is released, and clears discovered PTZ controls.  This
  // frees the device so it can be re-assigned to the other camera slot (the
  // whole point: swapping which physical camera drives camera 1 vs camera 2).
  // Unlike the connect-and-verify flow below there is nothing to bring up or
  // wait for, so we persist and return immediately.
  if (type === "none") {
    const newSource = { type: "none", device: "", rtspUrl: "", rtmpUrl: "", ndiName: "" };
    // Flip the active source to "none" FIRST so any in-flight idle-preview
    // auto-restart (fired by the stop below) hits the "none" guard in
    // startPersistentIdlePreview() and bails instead of re-opening the device.
    if (camIdx === 2) activeCameraSource2 = newSource; else activeCameraSource = newSource;
    sc.setInputSource(newSource);

    isRestartInProgress[camIdx] = true;
    if (wasStreaming) {
      io.emit("streamStatus", { ...sc.getStatus(), status: "stopping", cameraIndex: camIdx });
      console.log(`📷 [Cam${camIdx}] Camera source cleared: stopping active stream…`);
      await sc.stopStream();
    }
    // Kill the tracked idle preview process so its V4L2 fd is released.
    await _killIdlePreviewForCamera(camIdx);
    // _killIdlePreviewForCamera only fuser -k's a "usb" source, and we've
    // already switched to "none" — so release the PREVIOUS device explicitly to
    // clear any orphan holders, freeing it for the other camera slot.
    if (previousSource.type === "usb") {
      const prevDev = previousSource.device || defaultDevice;
      try {
        execSync(`fuser -k "${prevDev}" 2>/dev/null || true`);
        console.log(`🔓 [Cam${camIdx}] fuser -k ${prevDev} — device released for reassignment`);
        await new Promise((r) => setTimeout(r, 500));
      } catch (_) { /* fuser not installed or device already free — ignore */ }
    }
    isRestartInProgress[camIdx] = false;

    // Drop all stale camera state so no PTZ ranges leak from the removed camera.
    cam.currentPan = 0;
    cam.currentTilt = 0;
    cam.discoveredControls = null;
    cam._ptzQueue = Promise.resolve();
    _detection[camIdx] = {};

    saveCameraSource(newSource, camIdx);
    io.emit("refreshIdlePreview", { cameraIndex: camIdx });
    io.emit("cameraConfig", { cameraIndex: camIdx, success: true, config: cam.config, supportedControls: [], ptzRanges: {}, controlRanges: {}, capabilities: resolveCapabilities(camIdx) });
    io.emit("streamStatus", { ...sc.getStatus(), cameraIndex: camIdx });
    console.log(`📷 [Cam${camIdx}] Camera source set to "No Camera" — device released`);
    return res.json({ success: true, source: newSource, wasStreaming, streamRestarted: false });
  }

  // ── Step 1: Stop the live stream if running ──────────────────────────────
  // isRestartInProgress suppresses the automatic idle-preview restart that the
  // "stopped" event handler would otherwise trigger — we handle that ourselves.
  if (wasStreaming) {
    isRestartInProgress[camIdx] = true;
    io.emit("streamStatus", { ...sc.getStatus(), status: "stopping", cameraIndex: camIdx });
    console.log(`📷 [Cam${camIdx}] Camera source switch: stopping active stream…`);
    await sc.stopStream();
    // Allow extra time for the old device/RTSP/RTMP/NDI session to fully release.
    const stopDelay = (previousSource.type === "rtsp" || previousSource.type === "rtmp" || previousSource.type === "ndi") ? 2500 : 1000;
    await new Promise((r) => setTimeout(r, stopDelay));
  }

  // ── Step 2: Switch to the new source ────────────────────────────────────
  if (type === "usb") {
    const dev = device || defaultDevice;
    const newSource = { type: "usb", device: dev, rtspUrl: "", ndiName: "" };
    if (camIdx === 2) activeCameraSource2 = newSource; else activeCameraSource = newSource;
    cam.device = dev;

    // Reset all stale state from the previous camera so nothing leaks into
    // the new camera's session: tracked positions, discovered control ranges,
    // and the PTZ command queue (reset to a resolved promise).
    cam.currentPan = 0;
    cam.currentTilt = 0;
    cam.discoveredControls = null;
    cam._ptzQueue = Promise.resolve();

    // Re-discover controls and format for the new device.
    await cam.discoverControls(dev);
    const fmt = await cam.detectCaptureFormat(dev);
    if (camIdx === 2) cameraFormat2 = fmt; else cameraFormat = fmt;
    sc.captureFormat = fmt;
    console.log(`📹 [Cam${camIdx}] New USB camera: format=${fmt.toUpperCase()}, controls=${Object.keys(cam.discoveredControls || {}).join(", ")}`);
    // A different camera may be an OBSBOT (or stop being one).
    cam.obsbot = null;
    await cam.applyObsbotPolicy("apply", "camera assigned to slot");
    // A different camera means a different PTZ verdict — and a stale "auto"
    // result from the previous device would gate the wrong controls.
    await refreshAllDetection(camIdx);
  } else if (type === "rtmp") {
    const newSource = { type: "rtmp", device: defaultDevice, rtspUrl: "", rtmpUrl, ndiName: "" };
    if (camIdx === 2) activeCameraSource2 = newSource; else activeCameraSource = newSource;
  } else if (type === "ndi") {
    const newSource = { type: "ndi", device: defaultDevice, rtspUrl: "", rtmpUrl: "", ndiName };
    if (camIdx === 2) activeCameraSource2 = newSource; else activeCameraSource = newSource;
  } else {
    const newSource = { type: "rtsp", device: defaultDevice, rtspUrl, rtmpUrl: "", ndiName: "" };
    if (camIdx === 2) activeCameraSource2 = newSource; else activeCameraSource = newSource;
  }
  sc.setInputSource(getActiveSource(camIdx));

  // Ensure this controller's encoder matches the actual hardware before we build
  // any pipeline.  A controller whose camera was absent at boot — e.g. camera 2
  // defaulting to a non-existent /dev/video2 — skips initialize()/_autoDetectEncoder(),
  // so its encoder is still the Rockchip default "mpph264enc".  On an Intel box that
  // makes the idle preview select the nonexistent mpph264enc / mppjpegdec elements and
  // fail to launch ("no element mppjpegdec"), which loops into backoff and reverts the
  // source.  Re-detecting here (gst-inspect only, no camera needed) corrects the encoder
  // — and the JPEG decoder derived from it — and persists the fix.
  try {
    await sc._autoDetectEncoder();
  } catch (e) {
    console.warn(`⚠️ [Cam${camIdx}] Encoder auto-detect failed:`, e.message);
  }

  // The stop in Step 1 set isRestartInProgress to suppress the "stopped" event's
  // automatic idle-preview restart mid-switch.  Clear it now — the stop is done
  // and the new source is set — so the validation preview below can actually
  // start.  Without this, changing the source of a *streaming* camera always
  // fails: startPersistentIdlePreview() bails on "restart in progress", the
  // waitForRtmpPublisher() times out, and the source reverts every time.
  isRestartInProgress[camIdx] = false;
  // Also clear any idle-preview failure backoff so the validation preview starts
  // immediately — a stale backoff (e.g. streak from earlier failures) would eat
  // the waitForRtmpPublisher window and cause a spurious revert.
  if (camIdx === 2) _idlePreviewFailStreak2 = 0; else _idlePreviewFailStreak = 0;

  // ── Step 3: Bring up idle preview on the new source ─────────────────────
  try {
    await startPersistentIdlePreview(camIdx);
  } catch (e) {
    console.error(`⚠️ [Cam${camIdx}] Failed to start idle preview after source change:`, e.message);
  }

  // Give GStreamer time to negotiate: RTSP, RTMP, and NDI need up to 12 s; USB is fast.
  const previewPath = sc.previewPath.replace(/^\//, ""); // strip leading /
  const timeoutMs = (type === "rtsp" || type === "rtmp" || type === "ndi") ? 12000 : 5000;
  const ready = await waitForRtmpPublisher(previewPath, timeoutMs);

  if (!ready) {
    // ── Revert on failure ────────────────────────────────────────────────
    console.error(`⚠️ [Cam${camIdx}] Camera source (${type}) did not respond in time — reverting`);
    if (camIdx === 2) activeCameraSource2 = { ...previousSource }; else activeCameraSource = { ...previousSource };
    if (previousSource.type === "usb") {
      const prevDev = previousSource.device || defaultDevice;
      cam.device = prevDev;
      cam.currentPan = 0;
      cam.currentTilt = 0;
      cam.discoveredControls = null;
      cam._ptzQueue = Promise.resolve();
      await cam.discoverControls(prevDev);
      const fmt = await cam.detectCaptureFormat(prevDev);
      if (camIdx === 2) cameraFormat2 = fmt; else cameraFormat = fmt;
      sc.captureFormat = fmt;
      console.log(`📹 [Cam${camIdx}] Reverted USB camera: format=${fmt.toUpperCase()}`);
      await refreshAllDetection(camIdx);
    }
    sc.setInputSource(getActiveSource(camIdx));
    try { await startPersistentIdlePreview(camIdx); } catch (_) {}
    io.emit("refreshIdlePreview", { cameraIndex: camIdx });

    // Broadcast reverted camera capabilities to all clients.
    {
      const hwControls = cam.discoveredControls || cam.controls;
      const ptzRanges = buildPtzRanges(hwControls, cam);
      const controlRanges = buildControlRanges(hwControls);
      io.emit("cameraConfig", { cameraIndex: camIdx, success: true, config: cam.config, supportedControls: Object.keys(hwControls), ptzRanges, controlRanges, capabilities: resolveCapabilities(camIdx) });
    }

    // Restart the stream on the reverted source if it was running before.
    if (wasStreaming) {
      isRestartInProgress[camIdx] = false;
      io.emit("streamStatus", { ...sc.getStatus(), status: "starting", cameraIndex: camIdx });
      const revertRestart = await sc.startStream(savedStreamConfig);
      io.emit("streamStatus", { ...sc.getStatus(), cameraIndex: camIdx });
      if (!revertRestart.success) {
        console.error(`⚠️ [Cam${camIdx}] Failed to restart stream after source revert:`, revertRestart.error);
      }
    }

    return res.json({
      success: false,
      error: type === "rtsp"
        ? "RTSP source did not respond. Check the URL is reachable and try again."
        : type === "rtmp"
        ? "RTMP source did not respond. Check the URL is correct and the stream is live."
        : type === "ndi"
        ? "NDI source did not respond. Check the source name is correct and the NDI sender is active on the network."
        : "USB device did not start. Check the device path.",
    });
  }

  // ── Step 4: Persist and notify clients ──────────────────────────────────
  saveCameraSource(getActiveSource(camIdx), camIdx);
  io.emit("refreshIdlePreview", { cameraIndex: camIdx });
  // The incoming camera was just opened for the first time and may have parked
  // wherever its self-home ended.  (The cancel at the top of this handler was
  // for the OUTGOING camera; this arms the new one on its own terms.)
  armAutoHome(camIdx, "camera source changed");

  // Broadcast updated camera capabilities (controls, PTZ ranges, format) so
  // every connected browser immediately reflects the new camera without a
  // page reload.  This mirrors what getCameraConfig emits on demand.
  {
    const hwControls = cam.discoveredControls || cam.controls;
    const ptzRanges = buildPtzRanges(hwControls, cam);
    const controlRanges = buildControlRanges(hwControls);
    io.emit("cameraConfig", { cameraIndex: camIdx, success: true, config: cam.config, supportedControls: Object.keys(hwControls), ptzRanges, controlRanges, capabilities: resolveCapabilities(camIdx) });
  }

  // ── Step 5: Restart the stream on the new source (if it was running) ────
  if (wasStreaming) {
    isRestartInProgress[camIdx] = false;
    console.log(`📷 [Cam${camIdx}] Camera source switch: restarting stream on new source…`);
    io.emit("streamStatus", { ...sc.getStatus(), status: "starting", cameraIndex: camIdx });
    const restartResult = await sc.startStream(savedStreamConfig);
    io.emit("streamStatus", { ...sc.getStatus(), cameraIndex: camIdx });
    if (!restartResult.success) {
      console.error(`⚠️ [Cam${camIdx}] Failed to restart stream after source change:`, restartResult.error);
      return res.json({
        success: true,
        source: getActiveSource(camIdx),
        wasStreaming,
        streamRestarted: false,
        streamError: restartResult.error,
      });
    }
  }

  res.json({ success: true, source: getActiveSource(camIdx), wasStreaming, streamRestarted: wasStreaming });
});

// API endpoint to get stream configuration
app.get("/api/stream/config", (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  res.json({ success: true, config: getSC(camIdx).streamConfig });
});

// Returns the MediaMTX WHEP base URL the browser should use for WebRTC preview.
// The browser connects directly to MediaMTX on port 8889 (CORS is open there).
// Using req.socket.localAddress instead of window.location.hostname ensures the
// URL matches the interface this connection arrived on, which is guaranteed to
// be one of MediaMTX's ICE candidates (it's a live local interface).
// This fixes NetBird, hotspot, and any other non-LAN interface automatically.
// ── Viewer page (public/viewer.html) ─────────────────────────────────────────
// What the large viewer should play for a camera. The stream itself (live /
// live2: 1080p30 as it goes out, overlays and all) when it is being published
// locally as H.264 — browsers cannot play H.265 over WebRTC, and SRT output is
// not published to MediaMTX at all — otherwise the preview.
//
// A viewer that reached the box remotely (NetBird 100.64/10, or through the
// cameras.digitalpool.com proxy) gets the preview unless it asks for the full
// stream with ?full=1: a 1080p30 copy would leave over the venue's upload,
// which the broadcast is already limited by.
app.get("/api/viewer/source", requireAuth, async (req, res) => {
  const cam = parseInt(req.query.cam, 10) === 2 ? 2 : 1;
  const sc = getSC(cam);
  const livePath = sc.rtspPath.replace(/^\//, "");
  const previewPath = sc.previewPath.replace(/^\//, "");
  let local = req.socket.localAddress || "";
  if (local.startsWith("::ffff:")) local = local.slice(7);
  const m = /^100\.(\d+)\./.exec(local);
  const remote = !!req.headers["x-forwarded-for"] || (m && +m[1] >= 64 && +m[1] <= 127);

  let tracks = null;
  try {
    const r = await fetch(`http://127.0.0.1:9997/v3/paths/get/${livePath}`, { headers: MEDIAMTX_AUTH_HEADERS, signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const p = await r.json();
      if (p.ready) tracks = p.tracks || [];
    }
  } catch (_) { /* MediaMTX unreachable → preview */ }

  let reason = null;
  if (!tracks) reason = "not-streaming";
  else if (!tracks.includes("H264")) reason = "codec";          // H.265, or no local publish
  else if (remote && req.query.full !== "1") reason = "remote";

  res.json({
    success: true,
    camera: cam,
    path: reason ? previewPath : livePath,
    kind: reason ? "preview" : "stream",
    reason,                       // null | not-streaming | codec | remote
    remote,
    name: (typeof getDisplayName === "function" ? getDisplayName() : "DuoCast") + ` · Camera ${cam}`,
  });
});

app.get("/api/stream/whep-base", requireAuth, (req, res) => {
  let host = req.socket.localAddress || "127.0.0.1";
  // Strip IPv6-mapped IPv4 prefix (e.g. ::ffff:192.168.1.81 → 192.168.1.81)
  if (host.startsWith("::ffff:")) host = host.slice(7);
  // Wrap bare IPv6 in brackets for a valid URL
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  res.json({ whepBase: `http://${urlHost}:8889` });
});

// API endpoint to reset camera to defaults.  Also re-discovers hardware
// capabilities (resetToDefaults clears and re-queries the control map) and
// returns the fresh supportedControls/ptzRanges so the UI can refresh its
// dim state without a separate getCameraConfig round-trip.
app.post("/api/camera/reset", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const cam = getCam(camIdx);
  const result = await cam.resetToDefaults();
  // resetToDefaults re-reads the control set, so re-run the PTZ guess with it.
  await refreshAllDetection(camIdx);
  const hwControls = cam.discoveredControls || cam.controls;
  const ptzRanges = buildPtzRanges(hwControls, cam);
  const controlRanges = buildControlRanges(hwControls);
  res.json({
    success: true,
    results: result,
    config: cam.config,
    supportedControls: Object.keys(hwControls),
    ptzRanges,
    controlRanges,
    capabilities: resolveCapabilities(camIdx),
  });
});

// Get / set the mechanical-capability overrides (PTZ, autofocus) for a camera.
//
// GET returns each feature's resolved state plus what detection thinks, so the UI
// can explain the Auto choice. POST stores the operator's decision in the camera
// source file, where it survives restarts and stays tied to the slot the camera
// is plugged into.
// NOTE: deliberately NOT /api/camera/capabilities — that path is already taken
// by the resolution/framerate query above, which the stream-settings menus use.
app.get("/api/camera/features", requireAuth, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  // Detect on first ask so a fresh boot doesn't report "not yet detected".
  if (!Object.keys(_detection[camIdx]).length && getActiveSource(camIdx).type === "usb") {
    await refreshAllDetection(camIdx);
  }
  res.json({ success: true, capabilities: resolveCapabilities(camIdx) });
});

app.post("/api/camera/features", requireAuth, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const { feature, mode } = req.body || {};
  if (!CAPABILITIES[feature]) {
    return res.status(400).json({ success: false, error: `feature must be one of: ${Object.keys(CAPABILITIES).join(", ")}` });
  }
  if (!["auto", "on", "off"].includes(mode)) {
    return res.status(400).json({ success: false, error: "mode must be auto, on or off" });
  }
  const source = getActiveSource(camIdx);
  source[CAPABILITIES[feature].key] = mode;
  saveCameraSource(source, camIdx);
  // Returning to "auto" means detection decides again — make sure there is a
  // current verdict rather than whatever was cached before the override.
  if (mode === "auto") await refreshDetection(camIdx, feature);
  const capabilities = resolveCapabilities(camIdx);
  const resolved = capabilities[feature];
  console.log(`${CAPABILITIES[feature].icon} [Cam${camIdx}] ${CAPABILITIES[feature].label} mode set to "${mode}" ` +
              `→ ${resolved.supported ? "shown" : "hidden"} (${resolved.reason})`);
  // Broadcast so every open tab re-gates immediately.
  io.emit("cameraCapabilities", { cameraIndex: camIdx, capabilities });
  res.json({ success: true, capabilities });
});

// ============ STREAMING API ENDPOINTS ============

// Get stream status
app.get("/api/stream/status", (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  res.json(getSC(camIdx).getStatus());
});

// Start stream — blocked unless the device is registered AND its DigitalPool
// account holds a subscription
app.post("/api/stream/start", requireActiveStream, async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const config = req.body;
  const result = await getSC(camIdx).startStream(config, { skipEntitlementCheck: true });
  res.json(result);
});

// Stop stream
app.post("/api/stream/stop", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const result = await getSC(camIdx).stopStream();
  res.json(result);
});

// Update stream configuration
// Settings baked into the media pipeline when it is built, and therefore only
// in effect after a restart.
//
// The old A/V Offset control was the case that exposed this: it became
// ffmpeg's `-itsoffset` at spawn time, so changing it mid-stream wrote the new
// value to stream-config.json and left the running ffmpeg with the offset it
// started with — the control appeared to do nothing however far it was moved.
// That setting is gone (video now carries its capture time and the two streams
// align themselves), but everything below has the same property: it is read
// when the pipeline is built and nowhere else.
//
// The audio device, source and filter belong here because each decides how the
// ffmpeg audio input is constructed in _buildPNGOverlayPipeline().
const PIPELINE_REBUILD_KEYS = [
  "flipHorizontal", "flipVertical",
  "audioEnabled", "audioSource", "audioDevice",
  "audioFilter", "audioFilterStrength",
];

app.post("/api/stream/config", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const sc = getSC(camIdx);
  const config = req.body;
  // Capture pipeline-affecting state before the update so we can tell what changed
  const before = {};
  for (const k of PIPELINE_REBUILD_KEYS) before[k] = sc.streamConfig[k];
  const prevFlipH = before.flipHorizontal;
  const prevFlipV = before.flipVertical;
  const result = sc.updateConfig(config);
  // Restart idle preview immediately when flip orientation changes
  const flipChanged =
    (config.flipHorizontal !== undefined && config.flipHorizontal !== prevFlipH) ||
    (config.flipVertical   !== undefined && config.flipVertical   !== prevFlipV);
  const rebuildKeysChanged = PIPELINE_REBUILD_KEYS.filter(
    (k) => config[k] !== undefined && config[k] !== before[k]
  );
  if (flipChanged) {
    if (sc.isStreaming) {
      console.log(`🔄 [Cam${camIdx}] Flip setting changed while streaming — client will restart stream`);
    } else {
      console.log(`🔄 [Cam${camIdx}] Flip setting changed — restarting idle preview`);
      try {
        await startPersistentIdlePreview(camIdx);
        io.emit("refreshIdlePreview", { cameraIndex: camIdx });
      } catch (err) {
        console.error(`⚠️  [Cam${camIdx}] Failed to restart idle preview after flip change:`, err.message);
      }
    }
  }
  // Re-arm on the new interval so a changed setting takes effect now rather
  // than after the next PTZ command (and a 0 disarms a pending countdown).
  if (config.autoHomeMinutes !== undefined) armAutoHome(camIdx, "setting changed");

  // Tell the client whether it needs to restart the active stream itself.
  // The client already has an atomic restart path for this; it just was never
  // being asked for anything but a flip.
  const restartStreamNeeded = rebuildKeysChanged.length > 0 && sc.isStreaming;
  if (restartStreamNeeded) {
    console.log(
      `🔄 [Cam${camIdx}] Pipeline setting(s) changed while streaming ` +
      `(${rebuildKeysChanged.join(", ")}) — client will restart stream`
    );
  }
  res.json({ ...result, restartStreamNeeded, rebuildKeysChanged });
});

// Test GStreamer availability
app.get("/api/stream/test", async (req, res) => {
  const result = await StreamController.testGStreamer();
  res.json(result);
});

// ── MediaMTX Control API helpers ─────────────────────────────────────────────
// Thin wrappers around http.get / http.request for talking to MediaMTX on
// localhost:9997.  Both return a Promise that resolves to the parsed JSON body.
function mediamtxGet(apiPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: "127.0.0.1", port: 9997, auth: MEDIAMTX_AUTH, path: apiPath, timeout: 2000 },
      (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => {
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("MediaMTX timeout")); });
  });
}

function mediamtxPost(apiPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: 9997, auth: MEDIAMTX_AUTH, path: apiPath, method: "POST", timeout: 2000 },
      (res) => {
        res.resume(); // drain body
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error(`MediaMTX returned HTTP ${res.statusCode}`));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("MediaMTX timeout")); });
    req.end();
  });
}

// ── Banned-IP persistence ────────────────────────────────────────────────────
// bannedIPs is an array of IP strings (no port).  It survives restarts via
// banned-ips.json.
//
// Enforcement has two layers:
//   1. MediaMTX auth hook (POST /api/mediamtx/auth) — rejects the connection
//      before it is established, requires authMethod: http in mediamtx.yml.
//   2. Auto-kick on each viewer poll — fallback if the auth hook isn't configured.
const BANNED_IPS_FILE = path.join(__dirname, "banned-ips.json");
let bannedIPs = [];

function loadBannedIPs() {
  try {
    if (fsSync.existsSync(BANNED_IPS_FILE))
      bannedIPs = JSON.parse(fsSync.readFileSync(BANNED_IPS_FILE, "utf8"));
  } catch (_) { bannedIPs = []; }
}

function saveBannedIPs() {
  fsSync.writeFileSync(BANNED_IPS_FILE, JSON.stringify(bannedIPs, null, 2));
}

loadBannedIPs();

// ── Viewer connection persistence ─────────────────────────────────────────────
// Tracks when each client IP first connected, keyed by IP address.
// Survives page reloads and server restarts so the "Connected for" duration
// in the UI is accurate even after refreshing the browser.
//
// Schema (one entry per IP):
//   connectedAt {number}  — epoch ms when the continuous connection started
//   lastSeen    {number}  — epoch ms of the most recent poll that saw this IP
//
// Grace window: if the same IP reappears within VIEWER_RECONNECT_GRACE_MS of
// its lastSeen timestamp we treat it as still-connected (handles brief TCP
// reconnects / RTSP keepalive blips that change the session ID).
const VIEWER_CONN_FILE          = path.join(__dirname, "viewer-connections.json");
const VIEWER_RECONNECT_GRACE_MS = 90_000;   // 90 s — blips shorter than this keep the original connectedAt
let   viewerConnectedAt         = {};        // IP → { connectedAt, lastSeen }

function loadViewerConnections() {
  try {
    if (fsSync.existsSync(VIEWER_CONN_FILE))
      viewerConnectedAt = JSON.parse(fsSync.readFileSync(VIEWER_CONN_FILE, "utf8"));
  } catch (_) { viewerConnectedAt = {}; }
}

function saveViewerConnections() {
  try {
    fsSync.writeFileSync(VIEWER_CONN_FILE, JSON.stringify(viewerConnectedAt, null, 2));
  } catch (e) {
    console.error("⚠️  Could not save viewer-connections.json:", e.message);
  }
}

loadViewerConnections();

// Extract just the IP address from a "host:port" remoteAddr string.
// Handles both IPv4 ("1.2.3.4:5678") and IPv6 ("[::1]:5678").
function isLoopback(ip) {
  if (!ip) return false;
  const bare = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return bare === "::1" || bare.startsWith("127.");
}

function extractIp(remoteAddr) {
  if (!remoteAddr) return null;
  const ipv6 = remoteAddr.match(/^\[(.+)\]:\d+$/);
  if (ipv6) return ipv6[1];
  const colon = remoteAddr.lastIndexOf(":");
  return colon >= 0 ? remoteAddr.slice(0, colon) : remoteAddr;
}

// Protocol definitions — each entry describes one MediaMTX connection type,
// the list endpoint to query, and the kick endpoint to call.
// All four share the same JSON schema (id, remoteAddr, path, state,
// bytesSent, bytesReceived), so a single code path handles them all.
const MEDIAMTX_PROTOCOLS = [
  { type: "RTSP",   listPath: "/v3/rtspsessions/list", kickBase: "/v3/rtspsessions/kick" },
  { type: "SRT",    listPath: "/v3/srtconns/list",     kickBase: "/v3/srtconns/kick"     },
  { type: "RTMP",   listPath: "/v3/rtmpconns/list",    kickBase: "/v3/rtmpconns/kick"    },
  { type: "WebRTC", listPath: "/v3/webrtcsessions/list", kickBase: "/v3/webrtcsessions/kick" },
];

// Per-client bytesSent tracking for rate calculation.
// Each entry: { bytes, time, mbps, kickBase }
//   bytes / time — last sample used for delta calculation
//   mbps         — last successfully computed rate (returned as-is when the
//                  interval between requests is too short to recalculate)
//   kickBase     — the protocol-specific kick URL prefix (e.g. /v3/srtconns/kick)
const viewerBytesHistory = {};

// GET /api/stream/viewers — list all reading clients on the "live" path across
// every supported protocol, compute per-client data rate, auto-kick banned IPs,
// and return the full bannedIPs list for permanent display in the UI.
app.get("/api/stream/viewers", requireAdmin, async (req, res) => {
  try {
    const now = Date.now();
    const bannedSet = new Set(bannedIPs);

    // Query all protocol endpoints in parallel; tolerate individual failures
    // (e.g. a protocol is disabled in mediamtx.yml) via allSettled.
    const results = await Promise.allSettled(
      MEDIAMTX_PROTOCOLS.map((p) => mediamtxGet(p.listPath).then((d) => ({ ...p, items: d.items || [] })))
    );

    // Flatten all sessions from every protocol into one array, tagged with type.
    // Only include sessions in "read" state — this excludes "publish" (the local
    // GStreamer/ffmpeg source) and "idle" (RTSP sessions that are mid-handshake or
    // lingering after a client disconnect without a proper TEARDOWN).
    const allSessions = results.flatMap((r) =>
      r.status === "fulfilled"
        ? r.value.items
            .filter((s) => s.path === "live" && s.state === "read")
            // The local recorder reads rtsp://127.0.0.1:8554/live, so once a
            // recording is running it would otherwise show up here as a viewer
            // that nobody can account for — and one that kick/ban cannot
            // meaningfully act on. Nothing else on this box reads RTSP over
            // loopback, so the pairing of RTSP + loopback identifies it.
            .filter((s) => !(r.value.type === "RTSP" && isLoopback(extractIp(s.remoteAddr))))
            .map((s) => ({ ...s, _type: r.value.type, _kickBase: r.value.kickBase }))
        : []
    );

    const viewers = [];
    for (const s of allSessions) {
      const ip = extractIp(s.remoteAddr);

      // Auto-kick banned IPs silently — fire-and-forget
      if (ip && bannedSet.has(ip)) {
        mediamtxPost(`${s._kickBase}/${s.id}`).catch(() => {});
        delete viewerBytesHistory[s.id];
        continue;
      }

      // ── Resolve connectedAt (persistent, keyed by IP) ──────────────────────
      // Priority:
      //   1. viewerBytesHistory already has it for this session ID (same session, normal poll)
      //   2. viewerConnectedAt[ip] exists and lastSeen is within the grace window
      //      → same client, brief blip / session-ID change — keep original time
      //   3. Otherwise → new continuous connection; record now
      let connectedAt;
      const prev = viewerBytesHistory[s.id];
      if (prev) {
        connectedAt = prev.connectedAt;
      } else if (ip && viewerConnectedAt[ip] &&
                 (now - viewerConnectedAt[ip].lastSeen) <= VIEWER_RECONNECT_GRACE_MS) {
        connectedAt = viewerConnectedAt[ip].connectedAt;
      } else {
        connectedAt = now;
      }

      // Always update the persistent IP record so lastSeen stays current
      if (ip) {
        viewerConnectedAt[ip] = { connectedAt, lastSeen: now };
      }

      // Per-session bytes/rate history (session-ID scoped, shorter lifetime)
      let mbps = prev ? prev.mbps : null;
      if (prev && s.bytesSent >= prev.bytes && (now - prev.time) >= 800) {
        const elapsed = (now - prev.time) / 1000;
        mbps = parseFloat(((s.bytesSent - prev.bytes) * 8 / elapsed / 1_000_000).toFixed(2));
        viewerBytesHistory[s.id] = { bytes: s.bytesSent, time: now, mbps, kickBase: s._kickBase, ip, connectedAt };
      } else if (!prev) {
        viewerBytesHistory[s.id] = { bytes: s.bytesSent, time: now, mbps: null, kickBase: s._kickBase, ip, connectedAt };
      }

      viewers.push({
        id: s.id, remoteAddr: s.remoteAddr, ip,
        type: s._type, state: s.state, bytesSent: s.bytesSent, mbps,
        connectedAt,
      });
    }

    // Clean up session history for sessions that are no longer active.
    // For IPs that fully disconnected (not in activeIds), update lastSeen in the
    // persistent map so the grace window is measured from their actual disconnect time.
    const activeIds  = new Set(viewers.map((v) => v.id));
    const activeIPs  = new Set(viewers.map((v) => v.ip).filter(Boolean));
    let   connChanged = false;
    for (const id of Object.keys(viewerBytesHistory)) {
      if (!activeIds.has(id)) {
        const deadIp = viewerBytesHistory[id].ip;
        // If the IP is no longer active at all, stamp lastSeen = now so the
        // grace-window clock starts from the moment of disconnect.
        if (deadIp && !activeIPs.has(deadIp) && viewerConnectedAt[deadIp]) {
          viewerConnectedAt[deadIp].lastSeen = now;
          connChanged = true;
        }
        delete viewerBytesHistory[id];
      }
    }
    if (connChanged || viewers.length > 0) saveViewerConnections();

    res.json({ success: true, viewers, bannedIPs });
  } catch (_) {
    res.json({ success: true, viewers: [], bannedIPs });
  }
});

// POST /api/stream/kick/:id — disconnect a client.
// Uses the kickBase stored in viewerBytesHistory to pick the right protocol endpoint.
app.post("/api/stream/kick/:id", requireAdmin, async (req, res) => {
  try {
    const entry   = viewerBytesHistory[req.params.id];
    const kickBase = entry?.kickBase || "/v3/rtspsessions/kick";
    await mediamtxPost(`${kickBase}/${req.params.id}`);
    // Clear both session and persistent IP records so the connection timer
    // resets if this client reconnects.
    if (entry?.ip) {
      delete viewerConnectedAt[entry.ip];
      saveViewerConnections();
    }
    delete viewerBytesHistory[req.params.id];
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/stream/ban/:id — kick the session AND permanently ban the IP.
// Looks the session up across all protocol lists to extract the IP and kickBase.
app.post("/api/stream/ban/:id", requireAdmin, async (req, res) => {
  try {
    // Try to get kickBase + IP from cached history first (fastest path)
    let kickBase = viewerBytesHistory[req.params.id]?.kickBase;
    let ip = viewerBytesHistory[req.params.id]?.ip || null;

    // If not fully cached, search all protocol lists for this session ID
    if (!kickBase || !ip) {
      const results = await Promise.allSettled(
        MEDIAMTX_PROTOCOLS.map((p) => mediamtxGet(p.listPath).then((d) => ({ ...p, items: d.items || [] })))
      );
      for (const r of results) {
        if (r.status !== "fulfilled") continue;
        const found = r.value.items.find((s) => s.id === req.params.id);
        if (found) { kickBase = r.value.kickBase; ip = extractIp(found.remoteAddr); break; }
      }
    }

    if (!ip) ip = req.body?.ip || null; // last resort: caller can supply it
    if (!ip) return res.status(400).json({ success: false, error: "Session not found" });

    if (!bannedIPs.includes(ip)) { bannedIPs.push(ip); saveBannedIPs(); }

    await mediamtxPost(`${kickBase}/${req.params.id}`);
    // Clear connection timestamp so the timer resets if they somehow reconnect
    delete viewerConnectedAt[ip];
    saveViewerConnections();
    delete viewerBytesHistory[req.params.id];
    res.json({ success: true, ip });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/stream/unban — remove an IP from the ban list.
// Body: { ip: "1.2.3.4" }
app.post("/api/stream/unban", requireAdmin, express.json(), async (req, res) => {
  const ip = req.body?.ip;
  if (!ip) return res.status(400).json({ success: false, error: "ip required" });
  bannedIPs = bannedIPs.filter((b) => b !== ip);
  saveBannedIPs();
  res.json({ success: true, ip });
});

// ── Local match recording ────────────────────────────────────────────────────
// Recording is armed by a remote RTSP reader (Wowza) rather than by the
// publisher, because the publisher runs continuously — see recordingManager.js
// for why, and for the 2026-09-14 incident that prompted it.
//
// Auth split: operators need to fetch the footage they just recorded, so list
// and download take requireAuth. Anything that changes retention or destroys a
// file takes requireAdmin.

// ── HDMI output ───────────────────────────────────────────────────────────────
// GET: ports with monitor + source + state. POST {port, source}: source is
// "off", "1" or "2". Changes are live — no stream restart.
app.get("/api/hdmi", requireAuth, (req, res) => {
  res.json({ success: true, ...hdmiOutput.getStatus() });
});

app.post("/api/hdmi", requireAuth, express.json(), (req, res) => {
  try {
    const { port, source } = req.body || {};
    res.json({ success: true, ...hdmiOutput.setPort(port, source) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get("/api/recordings", requireAuth, async (req, res) => {
  try {
    // Report what this caller may do rather than leaving the UI to infer it
    // from a role string. Same predicate requireAdmin uses, so the delete
    // button and the delete endpoint cannot drift apart — a hidden button and
    // a 403 are both confusing, and they are the two ways that drift shows up.
    const canDelete = isHotspotRequest(req) || req.session?.user?.role === "admin";
    res.json({ success: true, canDelete, ...(await recordingManager.status()) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/recordings/config", requireAdmin, express.json(), (req, res) => {
  try {
    res.json({ success: true, config: recordingManager.saveConfig(req.body || {}) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// res.download() sets Content-Length and honours Range, so the browser shows
// real progress and can resume — which matters for multi-GB match files pulled
// over the hotspot.
app.get("/api/recordings/file/:name", requireAuth, (req, res) => {
  const name = req.params.name;
  if (!safeRecordingName(name))
    return res.status(400).json({ success: false, error: "bad recording name" });
  let p;
  try { p = recordingManager.pathFor(name); }
  catch (err) { return res.status(400).json({ success: false, error: err.message }); }
  if (!fsSync.existsSync(p))
    return res.status(404).json({ success: false, error: "not found" });
  // An in-progress fMP4 is playable, but a download would silently truncate at
  // whatever length Content-Length claimed, so make the operator wait.
  if (recordingManager.isRecording(name))
    return res.status(409).json({ success: false, error: "recording is still in progress" });
  res.download(p, name);
});

app.delete("/api/recordings/file/:name", requireAdmin, (req, res) => {
  try {
    recordingManager.remove(req.params.name);
    res.json({ success: true });
  } catch (err) {
    const code = /in progress/.test(err.message) ? 409
               : /bad recording/.test(err.message) ? 400
               : /not found/.test(err.message)     ? 404 : 500;
    res.status(code).json({ success: false, error: err.message });
  }
});

// Delete every stored recording. In-progress recordings are kept — see
// recordingManager.removeAll() — and named in the response so the UI can say
// why the list isn't empty afterwards.
app.delete("/api/recordings", requireAdmin, (req, res) => {
  try {
    const result = recordingManager.removeAll();
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Save the in-progress set and continue in new files — the operator's "next
// match" button. requireAuth, not requireAdmin: it destroys nothing, and the
// person running the match is the one who knows where it ends.
app.post("/api/recordings/split", requireAuth, async (req, res) => {
  try {
    res.json({ success: true, ...(await recordingManager.split()) });
  } catch (err) {
    const code = /nothing is recording|just started|busy/.test(err.message) ? 409 : 500;
    res.status(code).json({ success: false, error: err.message });
  }
});

// Manual retention run — the same sweep the 10-minute timer performs.
app.post("/api/recordings/sweep", requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await recordingManager.sweep()) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── MediaMTX external authentication hook ────────────────────────────────────
// MediaMTX calls this endpoint BEFORE accepting any connection, giving us the
// opportunity to reject banned IPs before they ever establish a session.
//
// Required additions to /etc/mediamtx.yml:
//   authMethod: http
//   authHTTPAddress: http://127.0.0.1:3000/api/mediamtx/auth
//   authHTTPExclude:
//     - action: publish
//
// MediaMTX POSTs JSON: { ip, user, password, action, path, protocol, id, query }
// Return HTTP 200 → connection allowed.  HTTP 4xx → connection rejected.
//
// This endpoint is intentionally unauthenticated — it is only reachable from
// localhost because MediaMTX is configured with authHTTPAddress: http://127.0.0.1:3000/...
// No IP check is performed here; the bind address is the security boundary.
// MediaMTX actions only the box itself may use: its control API can rewrite the
// config, including commands MediaMTX runs as root.
const MEDIAMTX_LOCAL_ONLY_ACTIONS = new Set(["api", "metrics", "pprof"]);
// Paths the box publishes itself (streamController rtspPath/previewPath, and the
// legacy /stream fallback). Nobody else may publish to them. Other paths stay
// open, so an external encoder can still push into an RTMP camera source.
const MEDIAMTX_BOX_PATHS = new Set(["live", "live2", "preview", "preview2", "stream"]);

app.post("/api/mediamtx/auth", express.json(), (req, res) => {
  try {
    const { ip, action, path: streamPath, protocol, password } = req.body || {};
    const local = !ip || ip === "127.0.0.1" || ip === "::1";

    // Hardening (2026-12-24). This hook used to allow everything, so anyone on
    // the venue LAN (or NetBird) could use MediaMTX's control API — which runs
    // as root and can set shell commands (runOnReady…) — and could publish over
    // the camera's own stream (overridePublisher kicks the box's encoder off).
    //
    // The API needs the app's token even from localhost: the overlay Chromium
    // runs arbitrary web pages on this box, and their requests arrive as local.
    if (MEDIAMTX_LOCAL_ONLY_ACTIONS.has(action)) {
      if (local && password === MEDIAMTX_API_TOKEN) return res.sendStatus(200);
      // MediaMTX first asks without credentials and retries with them after a
      // 401, so a credential-less local ask is routine, not worth a log line.
      if (!(local && !password)) console.log(`🚫 Auth hook: refused ${action} from ${ip || "local"}`);
      return res.sendStatus(401);
    }

    // Always allow the local GStreamer publisher and internal MediaMTX processes.
    // Do NOT log these — MediaMTX calls the hook for every internal operation
    // (HLS segment fetches, viewer list polls, etc.), flooding the journal.
    if (local) return res.sendStatus(200);

    if (action === "publish" && MEDIAMTX_BOX_PATHS.has(String(streamPath || "").replace(/^\/+/, ""))) {
      console.log(`🚫 Auth hook: refused ${protocol} publish to the box's own path "${streamPath}" from ${ip}`);
      return res.sendStatus(403);
    }

    // Block banned IPs — connection is rejected before it is established
    if (Array.isArray(bannedIPs) && bannedIPs.includes(ip)) {
      console.log(`🚫 Auth hook: BLOCKED ${protocol} ${action} from banned IP ${ip} on "${streamPath}"`);
      return res.sendStatus(403);
    }

    res.sendStatus(200);
  } catch (err) {
    // Never let an unexpected error reject a viewer — log and allow. The control
    // API is the exception: it fails closed.
    console.error("⚠️  Auth hook error:", err.message);
    res.sendStatus(MEDIAMTX_LOCAL_ONLY_ACTIONS.has(req.body?.action) ? 401 : 200);
  }
});

// Update overlay configuration
app.post("/api/stream/overlay", (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const overlayConfig = req.body;
  const result = getSC(camIdx).updateOverlay(overlayConfig);

  // Also update gameState with overlay configuration for node-graphics-stream.js
  if (overlayConfig.overlayFontSize !== undefined) {
    gameState.overlayFontSize = overlayConfig.overlayFontSize;
  }
  if (overlayConfig.overlayColor !== undefined) {
    gameState.overlayColor = overlayConfig.overlayColor;
  }
  if (overlayConfig.overlayBackground !== undefined) {
    gameState.overlayBackground = overlayConfig.overlayBackground;
  }

  // Write updated state to JSON file
  regenerateOverlay();

  res.json(result);
});

// ============ END STREAMING API ============

// Test endpoint to check TCP connection
app.get("/video/test", (req, res) => {
  const net = require("net");
  const client = net.connect({ port: 8555, host: "localhost" });

  let received = 0;
  const timeout = setTimeout(() => {
    client.destroy();
    res.json({
      success: received > 0,
      bytesReceived: received,
      message:
        received > 0
          ? "TCP stream is working"
          : "No data received from TCP stream",
    });
  }, 2000);

  client.on("data", (data) => {
    received += data.length;
  });

  client.on("error", (err) => {
    clearTimeout(timeout);
    res.json({ success: false, error: err.message });
  });
});

// ── Single-frame JPEG snapshot ────────────────────────────────────────────
// Connects to the GStreamer TCP server, reads until one complete JPEG is found
// (FF D8 … FF D9), then returns it and closes the connection immediately.
// Because every request is independent there is no frame queue — the client
// always gets the most recent frame regardless of network speed.
app.get("/video/snapshot", requireAuth, (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const net    = require("net");
  // Camera 2 uses port 8556 when streaming via SRT; camera 1 uses 8555.
  // For idle preview, route to the per-camera preview port.
  const port   = getSC(camIdx).isStreaming
    ? (camIdx === 2 ? 8556 : 8555)
    : (camIdx === 2 ? IDLE_PREVIEW_PORT_2 : IDLE_PREVIEW_PORT);

  let buffer    = Buffer.alloc(0);
  let responded = false;
  let client;

  const done = (jpeg) => {
    if (responded) return;
    responded = true;
    clearTimeout(timer);
    if (client) { try { client.destroy(); } catch (_) {} }
    if (jpeg) {
      res.setHeader("Content-Type",  "image/jpeg");
      res.setHeader("Cache-Control", "no-store");
      res.send(jpeg);
    } else {
      res.status(503).end();
    }
  };

  const timer = setTimeout(() => done(null), 5000);

  try {
    client = net.connect({ port, host: "127.0.0.1" });

    client.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      // Find JPEG start marker FF D8 FF
      let start = -1;
      for (let i = 0; i <= buffer.length - 3; i++) {
        if (buffer[i] === 0xFF && buffer[i + 1] === 0xD8 && buffer[i + 2] === 0xFF) {
          start = i; break;
        }
      }
      if (start < 0) return;

      // Find JPEG end marker FF D9 after the start
      for (let i = start + 2; i < buffer.length - 1; i++) {
        if (buffer[i] === 0xFF && buffer[i + 1] === 0xD9) {
          done(buffer.slice(start, i + 2));
          return;
        }
      }
    });

    client.on("error", () => done(null));
    client.on("close",  () => { if (!responded) done(null); });
    req.on("close",     () => { responded = true; clearTimeout(timer); if (client) client.destroy(); });
  } catch (e) {
    done(null);
  }
});

// ── MediaMTX HLS proxy (live stream preview) ──────────────────────────────
// Proxies MediaMTX's HLS output through the authenticated Express server so
// the browser can fetch the live stream via port 3000.
// MediaMTX serves HLS at http://localhost:8888/<path>/index.m3u8 + *.ts segments.
// Available whenever GStreamer is pushing RTMP to MediaMTX (not SRT-direct mode).
app.get("/video/hls-live/*file", requireAuth, (req, res) => {
  const file = req.params.file; // 'index.m3u8' or a segment like 'seg001.ts'
  const upstreamUrl = `http://127.0.0.1:8888/live/${file}`;

  const proxyReq = http.get(upstreamUrl, { timeout: 4000 }, (upRes) => {
    if (upRes.statusCode !== 200) {
      upRes.resume(); // drain so the socket can be reused
      return res.status(upRes.statusCode).end();
    }
    res.setHeader("Content-Type", upRes.headers["content-type"] || "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Access-Control-Allow-Origin", "*");
    upRes.pipe(res);
  });

  proxyReq.on("error", () => res.status(502).end());
  proxyReq.on("timeout", () => { proxyReq.destroy(); res.status(504).end(); });
  req.on("close", () => proxyReq.destroy()); // client disconnected — stop proxying
});

// ── MediaMTX WHEP proxy helpers ──────────────────────────────────────────────

/**
 * Strip m=audio sections from an SDP buffer before forwarding to MediaMTX.
 *
 * The preview path carries H264 video only — no audio track.  When a browser
 * (especially iOS Safari/WebKit) includes an m=audio section in its WHEP offer,
 * MediaMTX cannot satisfy the audio requirement and immediately RST's the TCP
 * connection without returning any HTTP response.  Stripping audio here makes
 * every client (desktop Chrome, iOS Safari, Firefox) work uniformly.
 *
 * The function also removes stripped audio MIDs from the session-level
 * a=group:BUNDLE line so the resulting SDP remains well-formed.
 *
 * @param {Buffer} buf  Raw SDP body buffer
 * @returns {Buffer}    Buffer with audio sections removed (unchanged if none)
 */
function stripAudioFromSdp(buf) {
  const sdp = buf.toString("utf8");

  // Detect line ending style used in this SDP (RFC 4566 mandates CRLF but
  // browsers often send bare LF).
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);

  // First pass — collect MIDs of audio m-sections so we can scrub them from
  // the session-level a=group:BUNDLE attribute.
  const audioMids = [];
  let inAudio = false;
  for (const line of lines) {
    if (line.startsWith("m=audio")) { inAudio = true;  continue; }
    if (line.startsWith("m="))      { inAudio = false; }
    if (inAudio && line.startsWith("a=mid:")) audioMids.push(line.slice(6).trim());
  }

  if (audioMids.length === 0) return buf; // nothing to strip

  // Second pass — rebuild SDP without audio sections; patch BUNDLE group.
  const out = [];
  inAudio = false;
  for (const line of lines) {
    if (line.startsWith("m=audio")) { inAudio = true;  continue; }
    if (line.startsWith("m="))      { inAudio = false; }
    if (inAudio) continue;

    if (line.startsWith("a=group:BUNDLE")) {
      // Remove audio MIDs: "a=group:BUNDLE 0 1" → "a=group:BUNDLE 1"
      const parts = line.split(" ");
      out.push(parts.filter(p => !audioMids.includes(p)).join(" "));
    } else {
      out.push(line);
    }
  }

  return Buffer.from(out.join(eol), "utf8");
}

// ── MediaMTX WHEP proxy (WebRTC preview) ─────────────────────────────────────
// Proxies WebRTC-HTTP Egress Protocol (WHEP) requests to MediaMTX on port 8889.
//
// Used when the browser cannot reach MediaMTX port 8889 directly — specifically
// when the admin UI is accessed via a reverse proxy
// (e.g. cameras.digitalpool.com/camera/home-1). In that case the page is served
// from an HTTPS origin different from the device IP, so direct cross-origin /
// mixed-content requests to the NetBird IP are blocked by the browser.
// The proxy routes signaling through the same authenticated Express connection
// the browser already has open. The actual media UDP still flows directly over
// NetBird using the ICE candidates advertised in the SDP answer.
//
// POST /api/whep/preview  →  POST http://127.0.0.1:8889/preview/whep
// PATCH/DELETE /api/whep/preview/<sessionId>  →  PATCH/DELETE http://127.0.0.1:8889/preview/whep/<sessionId>
//
// The Location header from MediaMTX is rewritten from the internal address
// (http://127.0.0.1:8889/…) to a path rooted at /api/whep so the browser's
// follow-up PATCH/DELETE requests stay on port 3000.
//
// X-Forwarded-For carries the real client IP so MediaMTX's auth hook and
// connection logging see the actual viewer, not the proxy's localhost address.
//
// express.raw({ type: '*/*' }) MUST be used here instead of req.on("data").
// The global express.json() middleware (and keep-alive connection reuse) can
// leave the readable stream in a state where req.on("data") never fires, so
// the proxy would forward an empty POST body and MediaMTX would hang up.
// express.raw() buffers the entire body into req.body before this handler runs.
app.all("/api/whep/*path", requireAuth, express.raw({ type: "*/*" }), (req, res) => {
  const subpath = req.params.path; // e.g. "preview" or "preview/abc123"
  const reqBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

  // POST /api/whep/preview → upstream POST http://127.0.0.1:8889/preview/whep
  // PATCH/DELETE /api/whep/preview/abc123 → upstream http://127.0.0.1:8889/preview/whep/abc123
  const upstreamPath = req.method === "POST"
    ? `/${subpath}/whep`
    : `/${subpath}`;

  // Real client IP — forwarded so MediaMTX sees the viewer, not localhost.
  // req.ip already respects any upstream X-Forwarded-For via Express trust proxy.
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";

  // For WHEP POST offers, strip any m=audio sections before forwarding.
  // iOS Safari/WebKit adds audio transceivers automatically even when only
  // video is requested; MediaMTX ECONNRESET's offers that include audio on
  // a video-only path (no logged error — it just closes the TCP connection).
  const upstreamBody = (req.method === "POST" && reqBody.length > 0)
    ? stripAudioFromSdp(reqBody)
    : reqBody;
  if (upstreamBody.length !== reqBody.length) {
    console.log(`🔇 WHEP proxy: stripped audio from SDP (${reqBody.length} → ${upstreamBody.length} bytes)`);
  }

  console.log(`🔀 WHEP proxy: ${req.method} ${upstreamPath} bodyLen=${upstreamBody.length} clientIp=${clientIp}`);

  const options = {
    hostname: "127.0.0.1",
    port: 8889,
    path: upstreamPath,
    method: req.method,
    headers: {
      "content-type": req.headers["content-type"] || "application/sdp",
    },
    timeout: 10000,
    agent: false,   // no keep-alive pooling — always a fresh TCP connection to MediaMTX
  };
  if (upstreamBody.length > 0) options.headers["content-length"] = upstreamBody.length;

  let proxyDone = false; // set true once mediamtx responds — prevents spurious destroy

  const proxyReq = http.request(options, (upRes) => {
    proxyDone = true;
    console.log(`✅ WHEP upstream response: HTTP ${upRes.statusCode} for ${upstreamPath}`);
    res.status(upRes.statusCode);

    // Forward headers, rewriting Location so the browser stays on port 3000
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (k.toLowerCase() === "location") {
        const rewritten = v.replace(/^https?:\/\/[^/]+/, "/api/whep");
        res.setHeader("Location", rewritten);
      } else if (!["transfer-encoding", "connection"].includes(k.toLowerCase())) {
        res.setHeader(k, v);
      }
    }

    upRes.pipe(res);
  });

  proxyReq.on("error", (err) => {
    console.error(`❌ WHEP proxy error (${upstreamPath}): ${err.message} [code=${err.code}] bodyLen=${reqBody.length}`);
    if (!res.headersSent) res.status(502).json({ error: "WHEP proxy failed" });
  });
  proxyReq.on("timeout", () => {
    console.error(`⏱️  WHEP proxy timeout for ${upstreamPath}`);
    proxyReq.destroy();
    if (!res.headersSent) res.status(504).end();
  });

  // Only abort the upstream request if the browser disconnects BEFORE mediamtx
  // has responded.  If mediamtx already replied (proxyDone=true) the pipe handles
  // cleanup; calling destroy() again would log a spurious ECONNRESET.
  req.on("close", () => {
    if (!proxyDone) {
      console.warn(`⚠️  WHEP proxy: browser closed connection early for ${upstreamPath} (mediamtx had not yet responded)`);
      try { proxyReq.destroy(); } catch (_) {}
    }
  });

  if (upstreamBody.length > 0) proxyReq.write(upstreamBody);
  proxyReq.end();
});

// Serve HLS playlist and segments for preview when streaming
app.get("/video/hls/playlist.m3u8", (req, res) => {
  const fs = require("fs");

  if (!streamController.isStreaming) {
    return res.status(404).send("Stream not active");
  }

  // Generate playlist dynamically from available segments
  try {
    const streamDir = "/tmp/stream";

    if (!fs.existsSync(streamDir)) {
      console.log("❌ /tmp/stream directory doesn't exist");
      return res.status(404).send("Stream directory not found");
    }

    // Get all .ts files and sort them numerically
    const files = fs.readdirSync(streamDir)
      .filter(f => f.endsWith('.ts'))
      .map(f => {
        const match = f.match(/segment(\d+)\.ts/);
        return match ? { name: f, num: parseInt(match[1]) } : null;
      })
      .filter(f => f !== null)
      .sort((a, b) => a.num - b.num);

    if (files.length === 0) {
      console.log("⚠️  No segments available yet");
      return res.status(404).send("No segments available yet");
    }

    // Get the sequence number from the oldest segment
    const mediaSequence = files[0].num;

    // Generate HLS playlist
    let playlist = "#EXTM3U\n";
    playlist += "#EXT-X-VERSION:3\n";
    playlist += "#EXT-X-TARGETDURATION:3\n";
    playlist += `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}\n`;

    // Add each segment
    for (const file of files) {
      playlist += "#EXTINF:2.0,\n";
      playlist += file.name + "\n";
    }



    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.send(playlist);
  } catch (error) {
    console.error("❌ Error generating playlist:", error);
    res.status(500).send("Error generating playlist");
  }
});

app.get("/video/hls/:segment", (req, res) => {
  const fs = require("fs");
  // A bare segment name only. Express decodes %2F inside a param, so this used
  // to read any file on the box (/video/hls/..%2F..%2Fhome%2Fdp%2F…%2F.env).
  const segment = req.params.segment;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(ts|m3u8)$/.test(segment) || segment.includes("..")) {
    return res.status(400).send("Bad segment name");
  }
  const segmentPath = `/tmp/stream/${segment}`;

  if (!fs.existsSync(segmentPath)) {
    return res.status(404).send("Segment not found");
  }


  res.setHeader("Content-Type", "video/mp2t");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Access-Control-Allow-Origin", "*");
  fs.createReadStream(segmentPath).pipe(res);
});

// TCP preview endpoint - proxies the GStreamer TCP server
app.get("/video/tcp-preview", (req, res) => {
  if (!streamController.isStreaming) {
    return res.redirect("/video/stream");
  }

  res.writeHead(200, {
    "Content-Type": "multipart/x-mixed-replace; boundary=--jpgboundary",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  const net = require("net");
  const client = net.connect({ port: 8555, host: "localhost" });

  let bytesReceived = 0;
  let firstDataReceived = false;

  client.on("connect", () => { /* connected */ });

  client.on("data", (data) => {
    bytesReceived += data.length;
    try {
      res.write(data);
    } catch (e) {
      client.destroy();
    }
  });

  client.on("error", (err) => {
    console.error("❌ TCP preview error:", err.message);
    res.end();
  });

  client.on("end", () => { res.end(); });

  req.on("close", () => { client.destroy(); });
});

// Track active idle preview processes — one per camera
let currentIdlePreviewProcess  = null;  // Camera 1
let currentIdlePreviewProcess2 = null;  // Camera 2
let idlePreviewRestartTimer  = null;
let idlePreviewRestartTimer2 = null;
// Cancels the previous overlay-switch's pending "updated" listener + timers when
// a newer switch supersedes it, so a superseded switch doesn't fire a spurious
// settle/fallback rebuild. Keyed by camera index.
const _overlaySettleCleanup = { 1: null, 2: null };
// Whether the currently-running idle preview pipeline contains the named
// "overlay" element. When true, the gst-idle-preview.py runner hot-reloads the
// overlay PNG in place, so switching overlays needs NO pipeline rebuild.
const _idlePreviewHasOverlay = { 1: false, 2: false };
// Guards the pipeline rebuild that an overlay switched on mid-stream can trigger,
// so a double-click cannot stop and start the stream twice over.
const _overlayRebuildInFlight = { 1: false, 2: false };
// 8554 is reserved for MediaMTX RTSP; 8553 & 8552 used for camera 1 & 2 idle preview
const IDLE_PREVIEW_PORT   = 8553;
const IDLE_PREVIEW_PORT_2 = 8552;

// Helper: convert color name to GStreamer integer format
const colorToInt = (colorName) => {
  const colors = {
    white: "0xFFFFFFFF",
    black: "0xFF000000",
    red: "0xFFFF0000",
    green: "0xFF00FF00",
    blue: "0xFF0000FF",
    yellow: "0xFFFFFF00",
    cyan: "0xFF00FFFF",
    magenta: "0xFFFF00FF",
  };
  return colors[colorName?.toLowerCase()] || colors.white;
};

/**
 * Build GStreamer args for the idle preview pipeline.
 * Encodes at 15 fps H.264 and pushes to rtmp://localhost:1935/preview[2] so MediaMTX
 * can serve it as WebRTC via WHEP at /api/whep/preview[2].
 * @param {number} [camIdx=1] Camera index (1 or 2)
 * @returns {string[]} Complete gst-launch-1.0 args
 */
// The streamConfig keys the idle preview bakes into its text/clock elements.
// A change to any of them needs a preview rebuild to show (see updateOverlay).
const TEXT_OVERLAY_KEYS = [
  "overlayEnabled", "overlayText", "titlePosition", "overlayPosition",
  "titleFontSize", "titleColor", "titleBackground",
  "overlayFontSize", "overlayColor", "overlayBackground",
  "showTimestamp", "timestampPosition", "timestampFormat",
  "timestampFontSize", "timestampColor", "timestampBackground",
  "logoPath",
];

function buildIdlePreviewGstArgs(camIdx = 1) {
  const sc = getSC(camIdx);
  const config = sc.streamConfig;
  const activeSource = getActiveSource(camIdx);
  const fs = require("fs");

  // ── Source-specific front-end of the pipeline ──
  // All paths produce normalised raw video (1280×720, 15 fps, any raw format)
  // after this block so the shared overlay section works identically for all sources.
  let gstArgs;

  if (activeSource.type === "ndi" && activeSource.ndiName) {
    console.log(`📡 [Cam${camIdx}] Building NDI idle preview pipeline for "${activeSource.ndiName}"`);
    gstArgs = [
      "ndisrc",
      `ndi-name="${activeSource.ndiName}"`,
      "connect-timeout=5000",
      // do-timestamp=true: GStreamer base class stamps each frame with the
      // pipeline's own running time the moment it is pushed out of ndisrc.
      // This avoids any clock skew between the NDI source's timecodes and the
      // gst-launch pipeline clock, which was causing videorate to stall frames
      // for 3+ seconds while waiting for timestamps to align.
      "do-timestamp=true",
      "!", "ndisrcdemux", "name=ndi_demux",
      "ndi_demux.video",
      "!",
      // 2-buffer leaky queue: just enough to decouple the demuxer thread from
      // videoconvert without accumulating latency.  leaky=downstream drops the
      // oldest buffer (head) when full, keeping the freshest frame in play.
      "queue", "max-size-buffers=2", "max-size-time=0", "max-size-bytes=0", "leaky=downstream",
      "!",
      "videoconvert",
      "!",
      // Downscale to the shared 1280×720 preview size. NDI sources arrive at
      // their native resolution (typically 1920×1080), and without this scale
      // the frame stays full-size while the overlay is composited at a fixed
      // 1280×720 — so the overlay only covers ~2/3 of the frame. Matching the
      // other sources here keeps the overlay filling the preview.
      "videoscale",
      "!",
      "video/x-raw,width=1280,height=720",
      "!",
      // 15 fps gives a smooth preview; drop-only=true means videorate only ever
      // discards excess frames from the 30-60 fps NDI source — it never duplicates.
      "videorate", "drop-only=true",
      "!",
      "video/x-raw,framerate=15/1",
      "!",
      "videoconvert",
      "!",
    ];
  } else if (activeSource.type === "rtsp" && activeSource.rtspUrl) {
    console.log(`📡 [Cam${camIdx}] Building RTSP idle preview pipeline for ${activeSource.rtspUrl}`);
    gstArgs = [
      // uridecodebin handles RTSP multi-stream (video+audio) gracefully:
      // the caps filter limits output pads to decoded video only, so no
      // dangling audio pad causes a NOT_LINKED fatal error.
      "uridecodebin", `uri=${activeSource.rtspUrl}`,
      "caps=video/x-raw",
      // videoconvert normalises the decoded caps (NV12, I420, BGR, etc.) to a
      // fixed raw format before videoscale and videorate.
      "!", "videoconvert",
      "!", "videoscale",
      "!", "video/x-raw,width=1280,height=720",
      "!", "videorate",
      "!", "video/x-raw,framerate=15/1",
      "!", "videoconvert",
      "!",
    ];
  } else if (activeSource.type === "rtmp" && activeSource.rtmpUrl) {
    console.log(`📡 [Cam${camIdx}] Building RTMP idle preview pipeline for ${activeSource.rtmpUrl}`);
    gstArgs = [
      // rtmpsrc pulls the RTMP/FLV stream; decodebin caps=video/x-raw restricts
      // its src pads to video-only so the unlinked audio decoded pad never causes
      // a NOT_LINKED fatal error.
      "rtmpsrc", `location=${activeSource.rtmpUrl}`,
      "!", "decodebin",
      "caps=video/x-raw",
      "!", "videoconvert",
      "!", "videoscale",
      "!", "video/x-raw,width=1280,height=720",
      "!", "videorate",
      "!", "video/x-raw,framerate=15/1",
      "!", "videoconvert",
      "!",
    ];
  } else {
    // ── USB source (default) ──
    const device = activeSource.device || (camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE);
    const fmt    = camIdx === 2 ? cameraFormat2 : cameraFormat;
    if (fmt === 'yuyv') {
      // YUYV-only camera: omit format=YUYV from caps — Rockchip's RGA-backed
      // videoconvert doesn't list YUYV in its static sink pad template, so an
      // explicit format=YUYV constraint fails at parse time.  Without it,
      // GStreamer negotiates the format at runtime and the link succeeds.
      // Capture at native 720p directly from the camera — no videoscale needed.
      // Many YUYV-only cameras (e.g. Minrray) have a true 720p sensor that is
      // upscaled to 1080p inside the camera firmware.  Requesting 1920×1080 and
      // then scaling back down in the pipeline causes double-scaling artifacts
      // and blurring.  Capturing at 1280×720 gives the cleanest possible output
      // from the sensor and matches the overlay/preview target resolution exactly.
      gstArgs = [
        "v4l2src",
        `device=${device}`,
        "do-timestamp=true",
        "!",
        // No framerate in the v4l2src caps — some YUYV cameras (e.g. Minrray10)
        // only deliver 1280x720 at 15 fps and a 30/1 request fails with
        // "not-negotiated (-4)".  Negotiate whatever rate the device offers
        // here; videorate below normalises to the 15 fps preview target.
        "video/x-raw,width=1280,height=720",
        "!",
        "videoconvert",        // YUYV → NV12
        "!",
        "video/x-raw,format=NV12",
        "!",
        "videorate",           // any camera rate → 15fps
        "!",
        "video/x-raw,framerate=15/1",
        "!",
        // No trailing videoconvert — tail's videoconvert→NV12 is a no-op here
        // since we're already NV12, which is what mpph264enc needs.
      ];
    } else {
      // MJPEG camera (default): JPEG decode → scale to 720p.
      // Use _getJpegDecoder() to select the right decoder:
      //   mppjpegdec  — Rockchip MPP hardware; requires jpegparse upstream
      //   vajpegdec   — Intel VA-API hardware (vah264enc systems); no jpegparse needed
      //   jpegdec     — software fallback
      // jpegparse is added only for mppjpegdec — jpegparse is too strict and rejects
      // JPEG streams with minor header quirks (e.g. "Duplicated or bad SOF marker") that
      // jpegdec/vajpegdec handle gracefully without it.
      const jpegDec = sc._getJpegDecoder(config.encoder);
      const jpegParseArgs = jpegDec === "mppjpegdec" ? ["jpegparse", "!"] : [];
      gstArgs = [
        "v4l2src",
        `device=${device}`,
        "do-timestamp=true",
        "!",
        // Cap capture framerate to 15fps at the source so the camera driver
        // delivers 15fps JPEG frames over USB.  Without this, v4l2src requests
        // the camera's highest framerate (e.g. 60fps), jpegdec decodes every
        // frame at full 1080p resolution, and videorate discards 45 of 60 frames
        // — paying full CPU cost for frames we immediately throw away.
        // Requesting 15/1 here cuts jpegdec work by 4x before any data enters
        // the pipeline.
        `image/jpeg,width=${config.width || 1920},height=${config.height || 1080},framerate=15/1`,
        "!",
        ...jpegParseArgs,
        jpegDec,               // Hardware (mppjpegdec) or software (jpegdec) JPEG decode
        "!",
        "videoscale",          // Decode resolution → 1280×720
        "!",
        "video/x-raw,width=1280,height=720",
        "!",
        "videorate",           // normalise to exactly 15fps (no-op if source already 15fps)
        "!",
        "video/x-raw,framerate=15/1",
        "!",
        "videoconvert",
        "!",
      ];
    }
  }

  // Insert videoflip element when camera is mounted in a non-standard orientation.
  // videoflip runs before overlays so text is always right-side-up regardless of flip.
  // GStreamer flip methods: 0=none, 2=rotate-180 (H+V), 4=horizontal-flip, 5=vertical-flip
  const flipH = config.flipHorizontal || false;
  const flipV = config.flipVertical   || false;
  let flipMethod = 0;
  if (flipH && flipV) flipMethod = 2;
  else if (flipH)     flipMethod = 4;
  else if (flipV)     flipMethod = 5;
  if (flipMethod !== 0) {
    gstArgs.push("videoflip", `method=${flipMethod}`, "!");
  }

  // Check if the remote overlay PNG exists and should be shown.
  // Each camera uses its own PNG so overlays don't overwrite each other.
  const pngOverlayPath = sc.pngOverlayPath;
  const _previewOverlay = effectiveOverlay(sc, config);
  const hasRemoteOverlay = _previewOverlay.enabled && !!_previewOverlay.url;
  let pngExists = false;
  if (hasRemoteOverlay) {
    try {
      const exists = fs.existsSync(pngOverlayPath);
      const size = exists ? fs.statSync(pngOverlayPath).size : 0;
      pngExists = exists && size > 100;
    } catch (e) {
      console.error(`❌ Remote overlay check error: ${e.message}`);
    }
  }

  const hasAnyOverlay = config.overlayEnabled || config.showTimestamp || (hasRemoteOverlay && pngExists);

  if (hasAnyOverlay) {
    // Remote overlay PNG — rendered FIRST so text/timestamp appear on top of it
    if (hasRemoteOverlay && pngExists) {
      gstArgs.push(
        "gdkpixbufoverlay",
        "name=overlay",   // named so gst-idle-preview.py can hot-reload its PNG
        `location=${pngOverlayPath}`,
        "overlay-width=1280",
        "overlay-height=720",
        "!"
      );
    }

    // Logo overlay
    if (config.logoPath) {
      gstArgs.push(
        "gdkpixbufoverlay",
        `location=${config.logoPath}`,
        "offset-x=20",
        "offset-y=20",
        "!"
      );
    }

    // Title overlay (renders on top of remote PNG)
    if (config.overlayEnabled && config.overlayText) {
      const position = config.titlePosition || config.overlayPosition || "bottom-left";
      const [vpos, hpos] = position.split("-");
      const valign = vpos === "bottom" ? "bottom" : vpos === "center" ? "center" : "top";
      const halign = hpos === "left" ? "left" : hpos === "right" ? "right" : "center";
      const titleFs = config.titleFontSize || config.overlayFontSize || 32;
      const scaledFontSize = Math.round(titleFs * 1.5);
      const titleClr = config.titleColor || config.overlayColor || "white";
      const textArgs = [
        "textoverlay",
        `text="${config.overlayText}"`,
        `valignment=${valign}`,
        `halignment=${halign}`,
        `font-desc=Sans Bold ${scaledFontSize}`,
        `color=${colorToInt(titleClr)}`,
      ];
      const titleBg = config.titleBackground || config.overlayBackground || "transparent";
      if (titleBg !== "transparent") {
        textArgs.push("shaded-background=true");
      }
      textArgs.push("xpad=20", "ypad=0", "!");
      gstArgs.push(...textArgs);
    }

    // Timestamp overlay (renders on top of remote PNG)
    if (config.showTimestamp) {
      const tsPosition = config.timestampPosition || "bottom-right";
      const [vpos, hpos] = tsPosition.split("-");
      const valign = vpos === "bottom" ? "bottom" : vpos === "center" ? "center" : "top";
      const halign = hpos === "left" ? "left" : hpos === "right" ? "right" : "center";
      const tsFontSize = config.timestampFontSize || Math.round((config.overlayFontSize || 32) * 0.75);
      const scaledFontSize = Math.round(tsFontSize * 1.5);
      const tsColor = config.timestampColor || config.overlayColor || "white";
      const timestampArgs = [
        "clockoverlay",
        `valignment=${valign}`,
        `halignment=${halign}`,
        `font-desc=Sans Bold ${scaledFontSize}`,
        `color=${colorToInt(tsColor)}`,
        `time-format="${config.timestampFormat || '%Y-%m-%d %H:%M:%S'}"`,
      ];
      const tsBg = config.timestampBackground || config.overlayBackground || "transparent";
      if (tsBg !== "transparent") {
        timestampArgs.push("shaded-background=true");
      }
      timestampArgs.push("xpad=20", "ypad=0", "!");
      gstArgs.push(...timestampArgs);
    }

    // Custom text 2
    if (config.customText2) {
      const valign = config.overlayPosition === "bottom" ? "bottom" : "center";
      const scaledFontSize = Math.floor((config.overlayFontSize || 32) * 1.5 * 0.75);
      gstArgs.push(
        "textoverlay",
        `text="${config.customText2}"`,
        `valignment=${valign}`,
        "halignment=center",
        `font-desc=Sans ${scaledFontSize}`,
        `color=${colorToInt(config.overlayColor)}`,
        "shaded-background=true",
        "!"
      );
    }
  }

  // H.264 encode and push to MediaMTX for WebRTC delivery.
  // Encoder is selected dynamically to match the hardware on this machine:
  //   Rockchip (mpph264enc): needs NV12 input, bitrate in bps
  //   Intel VA-API (vaapih264enc): accepts any raw format, bitrate in kbps
  //   Software / other (x264enc): needs I420 input, bitrate in kbps
  // config-interval=-1 on h264parse embeds SPS/PPS before every IDR so MediaMTX can
  // start a new WebRTC session mid-stream without waiting for the next keyframe.
  // async=false on rtmpsink lets the pipeline reach PLAYING before RTMP connects.
  const idleEncoder = config.encoder || "mpph264enc";
  // Idle preview runs alone (no main stream competing for VA-API), so hardware encoders
  // are safe here without contention.
  // omxh264videoenc (Allwinner OMX) has a multi-second cold-start delay that causes
  // librtmp to drop the RTMP connection before the first frame arrives — fall back to x264enc.
  // VA-API (vah264enc / vaapih264enc): use x264enc for idle previews.
  // Both cameras run idle previews concurrently. The N97 cannot sustain two
  // simultaneous vah264enc sessions — the second session's VA-API pool negotiation
  // kills the first process. x264enc at ultrafast/720p/15fps uses ~5% CPU and
  // lets both previews coexist without VA-API contention.
  // Rockchip mpph264enc and Allwinner omxh264videoenc use x264enc for their own reasons
  // (MPP is fine with two sessions but idle is low-priority; OMX has cold-start delays).
  const idleEncArgs = idleEncoder === "mpph264enc"
    ? ["videoconvert", "!", "video/x-raw,format=NV12", "!", "mpph264enc", "bps=2000000", "header-mode=each-idr", "gop=15", "!"]
    : ["videoconvert", "!", "video/x-raw,format=I420", "!", "x264enc", "bitrate=2000", "speed-preset=ultrafast", "tune=zerolatency", "key-int-max=15", "!"];

  // Tee before the encoder: the second branch (appended below) feeds the HDMI
  // ports while this camera is not streaming — same tap, same socket and same
  // fixed NV12 1080p format as gst-overlay-pipeline.py's, so hdmi-output.py
  // cannot tell the two apart. The stream and the idle preview never run at once.
  gstArgs.push(
    "tee", "name=t",
    "!", "queue", "max-size-buffers=2", "max-size-time=0", "max-size-bytes=0", "leaky=downstream",
    "!",
    ...idleEncArgs,
    "h264parse", "config-interval=-1",
    "!",
    "video/x-h264,stream-format=avc,alignment=au",
    "!",
    "queue", "max-size-buffers=0", "max-size-time=500000000", "max-size-bytes=0", "leaky=downstream",
    "!",
    "flvmux", "streamable=true",
    "!",
    "rtmpsink", `location=rtmp://localhost:1935${getSC(camIdx).previewPath}`, "sync=false", "async=false",
  );

  // HDMI tap — shut by its valve until an HDMI port shows this camera
  // (gst-idle-preview.py opens it; see "HDMI tap" in gst-overlay-pipeline.py).
  gstArgs.push(
    "t.", "!", "queue", "name=hdmi_q", "max-size-buffers=2", "max-size-time=0", "max-size-bytes=0", "leaky=downstream",
    "!", "valve", "name=hdmi_valve", "drop=true",
    "!", "videoconvert", "name=hdmi_convert", "!", "videoscale", "name=hdmi_scale",
    "!", "video/x-raw,format=NV12,width=1920,height=1080,pixel-aspect-ratio=1/1",
    "!", "shmsink", "name=hdmi_sink", `socket-path=${hdmiTapSocket(camIdx)}`, "shm-size=20000000",
    "wait-for-connection=false", "sync=false", "async=false",
  );

  // NDI sources carry an audio pad that this video-only preview never links.
  // ndisrcdemux pushes an audio buffer as soon as it appears; with no sink it
  // returns NOT_LINKED, which propagates back through ndisrc as a fatal
  // "Internal data stream error" and kills the preview.  Give the pad a
  // fakesink so it has somewhere to go.  (The live pipeline handles the same
  // hazard with a DROP probe in gst-overlay-pipeline.py.)  async=false keeps a
  // late-appearing audio pad from stalling the pipeline's preroll.
  if (activeSource.type === "ndi" && activeSource.ndiName) {
    gstArgs.push(
      "ndi_demux.audio",
      "!", "queue", "max-size-buffers=2", "max-size-time=0", "max-size-bytes=0", "leaky=downstream",
      "!", "fakesink", "sync=false", "async=false",
    );
  }

  return gstArgs;
}

/**
 * Start (or restart) the persistent idle preview GStreamer process.
 * Encodes at 15 fps H.264 and pushes to rtmp://localhost:1935/preview[2] so MediaMTX
 * can serve it as WebRTC (WHEP) at /api/whep/preview[2].
 * Protected by per-camera mutexes to prevent concurrent calls from racing.
 * @param {number} [camIdx=1] Camera index (1 or 2)
 */
// Per-camera mutex state
let _idlePreviewStarting  = false; // Camera 1
let _idlePreviewStarting2 = false; // Camera 2
let _idlePreviewStartQueue  = null;
let _idlePreviewStartQueue2 = null;

// Backoff state for idle preview auto-restart (per camera).
let _lastIdlePreviewSpawnTime  = 0;  // Camera 1 last spawn ms
let _lastIdlePreviewSpawnTime2 = 0;  // Camera 2 last spawn ms
let _idlePreviewFailStreak     = 0;  // Camera 1 quick-exit count
let _idlePreviewFailStreak2    = 0;  // Camera 2 quick-exit count
// Cooldown schedule (ms) indexed by fail streak — capped at 60 s.
const _IDLE_BACKOFF_MS = [0, 3000, 5000, 10000, 20000, 30000, 60000];

/**
 * Kill idle-preview processes for this camera that the app has no handle on.
 *
 * A preview is identified by its rtmpsink destination, which is exactly
 * "/preview" or "/preview2" — compared as a whole argument so the first does not
 * match the second. That works whatever the source type or overlay state, unlike
 * the camera device (absent for NDI) or the overlay PNG path (empty when there
 * is no overlay).
 *
 * This is cleanup after a bug that has already happened, so it does not trust a
 * SIGTERM to land: a GStreamer pipeline wedged on a USB camera can ignore one,
 * and the whole problem is a process that will not let go of the device.
 */
async function sweepStrayIdlePreviews(camIdx, keepPid = null) {
  const marker = `location=rtmp://localhost:1935${getSC(camIdx).previewPath}`;
  const strays = [];
  try {
    for (const entry of fsSync.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid || pid === keepPid) continue;
      let argv;
      try { argv = fsSync.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { continue; }
      if (!argv.some((a) => a.endsWith("gst-idle-preview.py"))) continue;
      if (!argv.includes(marker)) continue;
      strays.push(pid);
    }
  } catch { return 0; }   // not Linux, or /proc unreadable
  if (!strays.length) return 0;

  console.log(`🧹 [Cam${camIdx}] ${strays.length} stray idle preview(s) still on ${marker.split("1935")[1]}: ${strays.join(", ")}`);
  for (const pid of strays) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
  await new Promise((r) => setTimeout(r, 600));
  for (const pid of strays) {
    try {
      process.kill(pid, 0);          // throws when the process is gone
      process.kill(pid, "SIGKILL");
      console.log(`🧹 [Cam${camIdx}] stray ${pid} ignored SIGTERM — killed`);
    } catch { /* exited on the TERM, as it should */ }
  }
  return strays.length;
}

async function startPersistentIdlePreview(camIdx = 1) {
  const sc = getSC(camIdx);
  const activeSource = getActiveSource(camIdx);
  const isStarting   = camIdx === 2 ? _idlePreviewStarting2 : _idlePreviewStarting;
  const startQueue   = camIdx === 2 ? _idlePreviewStartQueue2 : _idlePreviewStartQueue;
  const failStreak   = camIdx === 2 ? _idlePreviewFailStreak2 : _idlePreviewFailStreak;

  // "No Camera" — this slot is intentionally empty; nothing to preview and the
  // physical device must stay released so the other slot can claim it.  Guarding
  // here covers every caller (boot restore, /video/stream, gst-close auto-restart).
  if (activeSource.type === "none") {
    console.log(`⚪ [Cam${camIdx}] Idle preview skipped — source is "No Camera"`);
    return;
  }

  // Don't start if this camera's stream is active
  if (sc.isStreaming) {
    console.log(`⚠️  [Cam${camIdx}] Not starting idle preview — stream is active`);
    return;
  }

  // If another call is already in progress for this camera, wait for it to finish
  if (isStarting) {
    console.log(`⏳ [Cam${camIdx}] Idle preview start already in progress — waiting...`);
    if (startQueue) await startQueue;
    return;
  }

  // Claim the mutex BEFORE anything that yields.
  //
  // It used to be claimed after the backoff sleep below, which left a window as
  // wide as the backoff where a second call saw `isStarting` false and walked in
  // behind the first. Both then spawned, and whichever lost the race to
  // currentIdlePreviewProcess was orphaned — still holding the camera, still
  // rendering, and now unkillable because nothing had a handle on it. The new
  // spawns could not open the busy device, died inside 8s, grew the failure
  // streak, lengthened the backoff and widened the window that caused it.
  //
  // Seen on dp-stream-1 on 2026-10-29: a preview from 14:14:11 still painting
  // the old title ten minutes and seven "restarts" later, with fresh processes
  // appearing and dying every ~15s. The overlay title looked stuck because the
  // process drawing it was never the one being restarted.
  let _resolveQueue, _resolveQueue2;
  if (camIdx === 2) { _idlePreviewStarting2 = true; _idlePreviewStartQueue2 = new Promise((r) => { _resolveQueue2 = r; }); }
  else              { _idlePreviewStarting  = true; _idlePreviewStartQueue  = new Promise((r) => { _resolveQueue  = r; }); }

  try {
    // ── Backoff cooldown ───────────────────────────────────────────────────
    const backoffMs = _IDLE_BACKOFF_MS[Math.min(failStreak, _IDLE_BACKOFF_MS.length - 1)];
    if (backoffMs > 0) {
      console.log(`⏳ [Cam${camIdx}] Idle preview backoff (streak=${failStreak}) — waiting ${backoffMs}ms...`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
    if (sc.isStreaming || isRestartInProgress[camIdx]) {
      console.log(`⚠️  [Cam${camIdx}] Not starting idle preview — stream active or restart in progress`);
      return;
    }

    // Read the handle NOW rather than at function entry: the awaits above mean
    // the process that was current then may not be the one running now.
    const curProc = camIdx === 2 ? currentIdlePreviewProcess2 : currentIdlePreviewProcess;
    // Kill existing idle preview process for this camera
    if (curProc && !curProc.killed) {
      console.log(`🔄 [Cam${camIdx}] Killing previous idle preview`);
      // Mark this as a deliberate kill (we're rebuilding, e.g. for an overlay
      // change) so its "close" handler doesn't miscount the short lifetime as a
      // crash and trigger the failure-streak backoff on the rebuild.
      curProc._intentionalKill = true;
      curProc.kill("SIGTERM");
      if (camIdx === 2) currentIdlePreviewProcess2 = null;
      else              currentIdlePreviewProcess  = null;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }

    // Anything else still on this camera's preview path is an orphan from an
    // earlier race, and it holds the camera against the process about to start.
    await sweepStrayIdlePreviews(camIdx);

    const gstArgs = buildIdlePreviewGstArgs(camIdx);
    const previewPath = sc.previewPath;
    // Track whether this build includes the hot-swappable overlay element, so the
    // socket handler knows a later overlay switch can skip the rebuild.
    _idlePreviewHasOverlay[camIdx] = gstArgs.includes("name=overlay");
    console.log(`📹 [Cam${camIdx}] Starting idle preview → rtmp://localhost:1935${previewPath} (source: ${activeSource.type}${_idlePreviewHasOverlay[camIdx] ? ", overlay hot-swap" : ""})`);

    // Run via gst-idle-preview.py (Gst.parse_launchv → identical pipeline to
    // gst-launch-1.0) so the overlay PNG can be hot-reloaded at runtime instead
    // of requiring a pipeline rebuild. arg 1 is the overlay PNG to watch.
    const idlePreviewScript = path.join(__dirname, "gst-idle-preview.py");
    const gst = spawn("python3", [idlePreviewScript, sc.pngOverlayPath || "", ...gstArgs]);
    if (camIdx === 2) currentIdlePreviewProcess2 = gst;
    else              currentIdlePreviewProcess  = gst;
    const spawnTime = Date.now();
    if (camIdx === 2) _lastIdlePreviewSpawnTime2 = spawnTime;
    else              _lastIdlePreviewSpawnTime  = spawnTime;

    gst.stdout.on("data", () => {});
    gst.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg && /error|warning|failed|cannot|unable/i.test(msg)) {
        console.error(`GStreamer idle [Cam${camIdx}]: ${msg}`);
      }
    });

    gst.on("close", (code) => {
      const lifetime = Date.now() - spawnTime;
      console.log(`GStreamer idle preview [Cam${camIdx}] exited with code ${code} (ran ${lifetime}ms)`);
      if (camIdx === 2) { if (currentIdlePreviewProcess2 === gst) currentIdlePreviewProcess2 = null; }
      else              { if (currentIdlePreviewProcess  === gst) currentIdlePreviewProcess  = null; }

      if (lifetime < 8000 && !gst._intentionalKill) {
        if (camIdx === 2) _idlePreviewFailStreak2 = Math.min(_idlePreviewFailStreak2 + 1, _IDLE_BACKOFF_MS.length - 1);
        else              _idlePreviewFailStreak  = Math.min(_idlePreviewFailStreak  + 1, _IDLE_BACKOFF_MS.length - 1);
        console.log(`⚠️  [Cam${camIdx}] Idle preview died quickly`);
      } else {
        if (camIdx === 2) _idlePreviewFailStreak2 = 0;
        else              _idlePreviewFailStreak  = 0;
      }

      // A deliberate kill (overlay rebuild, source switch) is followed by a fresh
      // spawn from the same call — nothing to restart here.
      if (gst._intentionalKill) return;

      // Re-arm the retry AFTER any in-flight start has released the mutex.
      //
      // This used to read _idlePreviewStarting synchronously and bail when it was
      // set.  But the invocation that spawned THIS process holds that flag until
      // 800ms past spawn, so a preview dying inside that window read as "another
      // start is already running" and silently cancelled the retry chain — no
      // further attempt was ever scheduled.  A camera that has dropped off the USB
      // bus fails to reach PLAYING in ~180ms, i.e. always inside the window, so the
      // one failure mode that most needs retrying was the one that disabled it.
      // Observed in the wild: a camera re-enumerated 12s after dropping and the
      // stream stayed down indefinitely because the single retry fired 6s too early.
      const inFlight = camIdx === 2 ? _idlePreviewStartQueue2 : _idlePreviewStartQueue;
      Promise.resolve(inFlight)
        .then(() => {
          // Re-check on the far side of the wait — the world may have moved on.
          if (sc.isStreaming || isRestartInProgress[camIdx] || !bootComplete) return;
          const liveProc = camIdx === 2 ? currentIdlePreviewProcess2 : currentIdlePreviewProcess;
          if (liveProc && !liveProc.killed) return; // something already brought one back
          console.log(`📹 [Cam${camIdx}] Idle preview died — scheduling auto-restart...`);
          return startPersistentIdlePreview(camIdx)
            .then(() => { io.emit("refreshIdlePreview", { cameraIndex: camIdx }); });
        })
        .catch((err) => { console.error(`⚠️  [Cam${camIdx}] Idle preview auto-restart failed:`, err.message); });
    });

    gst.on("error", (err) => {
      console.error(`Failed to start GStreamer idle preview [Cam${camIdx}]:`, err);
      if (camIdx === 2) { if (currentIdlePreviewProcess2 === gst) currentIdlePreviewProcess2 = null; }
      else              { if (currentIdlePreviewProcess  === gst) currentIdlePreviewProcess  = null; }
    });

    await new Promise((resolve) => setTimeout(resolve, 800));
  } finally {
    if (camIdx === 2) { _idlePreviewStarting2 = false; if (_resolveQueue2) _resolveQueue2(); _idlePreviewStartQueue2 = null; }
    else              { _idlePreviewStarting  = false; if (_resolveQueue)  _resolveQueue();  _idlePreviewStartQueue  = null; }
  }
}

// Video stream endpoint using MJPEG — proxies the persistent idle preview TCP server
// Supports ?cam=1 (default) or ?cam=2 for the second camera.
app.get("/video/stream", async (req, res) => {
  const camIdx = parseInt(req.query.cam) === 2 ? 2 : 1;
  const sc = getSC(camIdx);
  const activeSource = getActiveSource(camIdx);
  const previewPort = camIdx === 2 ? IDLE_PREVIEW_PORT_2 : IDLE_PREVIEW_PORT;
  const curProc     = camIdx === 2 ? currentIdlePreviewProcess2 : currentIdlePreviewProcess;

  // If streaming is active, don't try to access camera for idle preview
  if (sc.isStreaming) {
    res.status(503).send("Stream active - use WebRTC preview");
    return;
  }

  if (!bootComplete) {
    console.log(`⏳ [Cam${camIdx}] Boot still in progress — waiting for idle preview`);
  } else if (!curProc || curProc.killed) {
    console.log(`📹 [Cam${camIdx}] No idle preview running — starting (source: ${activeSource.type})...`);
    await startPersistentIdlePreview(camIdx);
  }

  res.writeHead(200, {
    "Content-Type": "multipart/x-mixed-replace; boundary=frame",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  const net = require("net");
  let retries = 0;
  const maxRetries = bootComplete ? 15 : 30;
  let currentClient = null;
  let reqClosed = false;

  req.on("close", () => {
    reqClosed = true;
    if (currentClient) currentClient.destroy();
  });

  function connectToPreview() {
    if (reqClosed) return;
    const client = net.connect({ port: previewPort, host: "localhost" });
    currentClient = client;

    client.on("connect", () => { /* connected */ });
    client.on("data", (data) => {
      try { res.write(data); } catch (err) { client.destroy(); }
    });
    client.on("error", (err) => {
      if (reqClosed) return;
      if (retries < maxRetries) { retries++; setTimeout(connectToPreview, 1000); }
      else { console.error(`❌ [Cam${camIdx}] Could not connect to idle preview after ${maxRetries} attempts`); try { res.end(); } catch (e) {} }
    });
    client.on("close", () => { if (reqClosed) return; try { res.end(); } catch (e) {} });
  }

  connectToPreview();
});

// ── Socket.IO auth guard ──────────────────────────────────────────────────────
// The session middleware was already wired into io.use() at startup so that
// socket.request.session is populated.  Now enforce the auth check.
io.use((socket, next) => {
  if (isHotspotRequest(socket.request)) return next();  // hotspot bypass (same rule as HTTP)
  if (socket.request.session?.user) return next();     // authenticated session
  next(new Error("Unauthorized"));                     // reject the connection
});

// Socket.IO for real-time camera control
io.on("connection", (socket) => {
  const who = socket.request.session?.user?.username || "hotspot";
  console.log(`Client connected: ${socket.id} (${who})`);

  // Handle camera control commands
  // All camera socket events accept an optional `cameraIndex` (1 or 2) in the payload.
  socket.on("setControl", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const { control, value } = data;
    console.log(`📡 Client ${socket.id} sent setControl [Cam${camIdx}]: ${control} = ${value}`);

    // Ignore commands if camera is still initializing
    const initialized = camIdx === 2 ? cameraInitialized2 : cameraInitialized;
    if (!initialized) {
      console.log(`⚠️  [Cam${camIdx}] Ignoring command - camera still initializing`);
      return;
    }

    const result = await getCam(camIdx).setControl(control, value);
    // A raw pan/tilt/zoom write counts as camera movement too — restart the
    // auto-home countdown so it measures time since the camera last moved.
    if (control === "pan_absolute" || control === "tilt_absolute" || control === "zoom_absolute") {
      armAutoHome(camIdx, `setControl ${control}`);
    }
    socket.emit("controlResult", result);
  });

  socket.on("getControl", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const { control } = data;
    const result = await getCam(camIdx).getControl(control);
    socket.emit("controlResult", result);
  });

  socket.on("pan", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const { steps } = data;
    // `unit`: hardware units per step, sent by a UI using fineStep (see buildPtzRanges).
    const unit = Number(data?.unit) > 0 ? Number(data.unit) : null;
    // Respect panInverted flag — some cameras (e.g. Minrray) have the pan
    // motor wired opposite to the OBSBot convention used by the UI buttons.
    const panInverted = getSC(camIdx).streamConfig?.panInverted || false;
    const effectiveSteps = panInverted ? -steps : steps;
    console.log(`📡 Client ${socket.id} sent pan [Cam${camIdx}]: ${steps} steps${panInverted ? ' (inverted → ' + effectiveSteps + ')' : ''}`);
    const result = await getCam(camIdx).pan(effectiveSteps, unit);
    armAutoHome(camIdx, "pan");
    socket.emit("controlResult", result);
  });

  socket.on("tilt", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const { steps } = data;
    const unit = Number(data?.unit) > 0 ? Number(data.unit) : null;
    // Respect tiltInverted — for a camera mounted upside down (pair it with
    // Invert Pan and the flips).
    const tiltInverted = getSC(camIdx).streamConfig?.tiltInverted || false;
    const effectiveTilt = tiltInverted ? -steps : steps;
    console.log(`📡 Client ${socket.id} sent tilt [Cam${camIdx}]: ${steps} steps${tiltInverted ? ' (inverted → ' + effectiveTilt + ')' : ''}`);
    const result = await getCam(camIdx).tilt(effectiveTilt, unit);
    armAutoHome(camIdx, "tilt");
    socket.emit("controlResult", result);
  });

  socket.on("zoom", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const { level } = data;
    const result = await getCam(camIdx).zoom(level);
    armAutoHome(camIdx, "zoom");
    socket.emit("controlResult", result);
  });

  socket.on("resetPosition", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    // Already going home — nothing for the countdown to return.
    cancelAutoHome(camIdx);
    const result = await getCam(camIdx).resetPosition();
    socket.emit("controlResult", result);
    // Tell the UI the home position it landed on so it can sync its sliders
    // (the zoom slider in particular) — broadcast so every open client updates.
    if (result && result.success && result.position) {
      io.emit("positionReset", { cameraIndex: camIdx, position: result.position });
    }
  });

  socket.on("getCameraConfig", (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const cam = getCam(camIdx);
    // Include the list of controls this camera actually supports so the UI
    // can dim controls that don't exist on the attached camera.
    const hwControls = cam.discoveredControls || cam.controls;

    // Send the actual hardware min/max/step for pan and tilt so the client can
    // compute step sizes that match this camera's range and minimum motor step.
    const ptzRanges = buildPtzRanges(hwControls, cam);
    const controlRanges = buildControlRanges(hwControls);

    // Determine whether the camera hardware is actually present so the UI can
    // show "No Camera" instead of "Connected" when no device is plugged in.
    const activeSource = getActiveSource(camIdx);
    let cameraPresent = false;
    if (activeSource.type === "usb") {
      const dev = activeSource.device || (camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE);
      cameraPresent = fsSync.existsSync(dev);
    } else if (activeSource.type === "rtsp") {
      cameraPresent = !!(activeSource.rtspUrl);
    } else if (activeSource.type === "rtmp") {
      cameraPresent = !!(activeSource.rtmpUrl);
    } else if (activeSource.type === "ndi") {
      cameraPresent = !!(activeSource.ndiName);
    }

    socket.emit("cameraConfig", {
      cameraIndex: camIdx,
      success: true,
      config: cam.config,
      supportedControls: Object.keys(hwControls),
      ptzRanges,
      controlRanges,
      capabilities: resolveCapabilities(camIdx),
      cameraPresent,
      // { obsbot, model, usbId, supported, status: { aiMode, autoSleepSecs, ... } }
      // or null before the camera has been checked.
      obsbot: cam.obsbot,
    });
  });

  socket.on("setStartupPosition", (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    // Home is now wherever the camera is pointing, so there is nothing to
    // return it to until it moves again.
    cancelAutoHome(camIdx);
    const result = getCam(camIdx).saveStartupPosition();
    socket.emit("startupPositionSet", { ...result, cameraIndex: camIdx });
  });

  socket.on("getStartupPosition", (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const position = getCam(camIdx).loadStartupPosition();
    // cameraIndex so the client can tell whose answer this is: a null position
    // is a real answer ("no home saved"), and without the index the browser
    // can't distinguish it from a reply about the other camera.
    socket.emit("startupPosition", { position, cameraIndex: camIdx });
  });

  socket.on("resetCameraSettings", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const cam = getCam(camIdx);
    const results = await cam.resetToDefaults();
    // resetToDefaults re-runs discoverControls — include the fresh hardware
    // control set and PTZ ranges so the UI refreshes its dim state too.
    const hwControls = cam.discoveredControls || cam.controls;
    const ptzRanges = buildPtzRanges(hwControls, cam);
    const controlRanges = buildControlRanges(hwControls);
    // Broadcast to all clients so other tabs/devices viewing the same camera
    // pick up the refreshed capabilities, mirroring the source-switch handler.
    io.emit("cameraConfigReset", {
      cameraIndex: camIdx,
      success: true,
      results: results,
      config: cam.config,
      supportedControls: Object.keys(hwControls),
      ptzRanges,
      controlRanges,
      capabilities: resolveCapabilities(camIdx),
    });
  });

  // ── WHEP signaling relay over Socket.IO ────────────────────────────────────
  // When the browser reaches us through a reverse proxy (NetBird),
  // the HTTP WHEP proxy (/api/whep/*) times out because the proxy layer closes
  // idle HTTP connections before MediaMTX finishes SDP negotiation.
  // Relaying over the existing Socket.IO WebSocket avoids this — the WS
  // connection is already stable and long-lived through the reverse proxy.
  socket.on("whep-offer", async ({ streamPath, sdp: offerSdp }) => {
    if (!streamPath || !offerSdp) {
      socket.emit("whep-answer", { error: "missing streamPath or sdp" });
      return;
    }
    console.log(`🔀 WHEP socket relay: ${socket.id} → /${streamPath}/whep`);

    const bodyBuf = stripAudioFromSdp(Buffer.from(offerSdp, "utf8"));
    if (bodyBuf.length < Buffer.byteLength(offerSdp, "utf8")) {
      console.log(`🔇 WHEP socket: stripped audio (${Buffer.byteLength(offerSdp)} → ${bodyBuf.length} bytes)`);
    }

    const result = await new Promise((resolve) => {
      const reqOptions = {
        hostname: "127.0.0.1",
        port: 8889,
        path: `/${streamPath}/whep`,
        method: "POST",
        headers: {
          "content-type": "application/sdp",
          "content-length": bodyBuf.length,
        },
        timeout: 15000,
        agent: false,
      };
      const relayReq = http.request(reqOptions, (upRes) => {
        let raw = "";
        upRes.setEncoding("utf8");
        upRes.on("data", (chunk) => { raw += chunk; });
        upRes.on("end", () => {
          let location = upRes.headers["location"] || null;
          if (location) {
            // Rewrite http://127.0.0.1:8889/... → /api/whep/... so any
            // follow-up PATCH/DELETE from the browser stay on the proxy path.
            location = location.replace(/^https?:\/\/[^/]+/, "/api/whep");
          }
          resolve({ status: upRes.statusCode, sdp: raw, location });
        });
      });
      relayReq.on("error", (err) => {
        console.error(`❌ WHEP socket relay error: ${err.message}`);
        resolve({ error: err.message });
      });
      relayReq.on("timeout", () => {
        relayReq.destroy();
        resolve({ error: "mediamtx timeout" });
      });
      relayReq.write(bodyBuf);
      relayReq.end();
    });

    if (result.error) {
      console.error(`❌ WHEP socket relay failed: ${result.error} (${socket.id})`);
    } else {
      console.log(`✅ WHEP socket relay: HTTP ${result.status} → ${socket.id}`);
    }
    socket.emit("whep-answer", result);
  });

  // ============ STREAMING SOCKET EVENTS ============
  // All streaming events accept an optional `cameraIndex` (1 or 2) in the payload.

  socket.on("startStream", async (config) => {
    // Registration + subscription + package gate — dpadmin bypasses for support
    const camIdx = parseInt(config?.cameraIndex) === 2 ? 2 : 1;
    const sc = getSC(camIdx);
    const refusal = streamStartGate(socket.request.session?.user?.username, config, sc);
    if (refusal) {
      socket.emit("streamResult", { success: false, ...refusal });
      return;
    }
    // Guard: prevent the idle preview's 'close' event from auto-restarting a new
    // preview process while we're still in the startStream sequence.  Without this,
    // _killCameraProcesses() inside startStream kills the idle preview, the close
    // handler fires (sc.isStreaming is still false), a fresh idle preview grabs the
    // camera, and the main pipeline immediately fails with "Device busy".
    isRestartInProgress[camIdx] = true;
    await _killIdlePreviewForCamera(camIdx);
    io.emit("streamStatus", { ...sc.getStatus(), status: "starting", cameraIndex: camIdx });
    const result = await sc.startStream(config, { skipEntitlementCheck: true });
    if (!result.success) {
      // Stream failed to start — clear the guard and restore the idle preview so
      // the user still has a live WebRTC preview.
      isRestartInProgress[camIdx] = false;
      startPersistentIdlePreview(camIdx)
        .then(() => io.emit("refreshIdlePreview", { cameraIndex: camIdx }))
        .catch(() => {});
    }
    // On success, isRestartInProgress[camIdx] is cleared by the "started" event handler.
    socket.emit("streamResult", result);
  });

  socket.on("stopStream", async (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    const sc = getSC(camIdx);
    io.emit("streamStatus", { ...sc.getStatus(), status: "stopping", cameraIndex: camIdx });
    const result = await sc.stopStream();
    socket.emit("streamResult", result);
  });

  // Atomic restart: stop → start without showing the idle preview in between.
  socket.on("restartStream", async (config) => {
    // Registration + subscription + package gate — dpadmin bypasses for support
    const camIdx = parseInt(config?.cameraIndex) === 2 ? 2 : 1;
    const sc = getSC(camIdx);
    const refusal = streamStartGate(socket.request.session?.user?.username, config, sc);
    if (refusal) {
      socket.emit("streamResult", { success: false, ...refusal });
      return;
    }
    console.log(`🔄 [Cam${camIdx}] Restarting stream...`);
    isRestartInProgress[camIdx] = true;
    try {
      io.emit("streamStatus", { ...sc.getStatus(), status: "restarting", cameraIndex: camIdx });

      if (sc.isStreaming) {
        io.emit("streamStatus", { ...sc.getStatus(), status: "stopping", cameraIndex: camIdx });
        await sc.stopStream();
      }

      isRestartInProgress[camIdx] = false;
      io.emit("streamStatus", { ...sc.getStatus(), status: "starting", cameraIndex: camIdx });
      const result = await sc.startStream(config, { skipEntitlementCheck: true });
      socket.emit("streamResult", result);
    } catch (err) {
      console.error(`⚠️  [Cam${camIdx}] restartStream error:`, err.message);
      isRestartInProgress[camIdx] = false;
      socket.emit("streamResult", { success: false, error: err.message });
      startPersistentIdlePreview(camIdx)
        .then(() => io.emit("refreshIdlePreview", { cameraIndex: camIdx }))
        .catch(() => {});
    }
  });

  socket.on("getStreamStatus", (data) => {
    const camIdx = parseInt(data?.cameraIndex) === 2 ? 2 : 1;
    socket.emit("streamStatus", { ...getSC(camIdx).getStatus(), cameraIndex: camIdx });
  });

  socket.on("updateStreamConfig", (config) => {
    const camIdx = parseInt(config?.cameraIndex) === 2 ? 2 : 1;
    const result = getSC(camIdx).updateConfig(config);
    socket.emit("streamResult", result);
  });

  socket.on("updateOverlay", async (overlayConfig) => {
    const camIdx = parseInt(overlayConfig?.cameraIndex) === 2 ? 2 : 1;
    const sc = getSC(camIdx);
    const textBefore = Object.fromEntries(TEXT_OVERLAY_KEYS.map((k) => [k, sc.streamConfig[k]]));
    const result = sc.updateOverlay(overlayConfig);

    // Also update gameState with overlay configuration for node-graphics-stream.js
    if (overlayConfig.overlayFontSize !== undefined) {
      gameState.overlayFontSize = overlayConfig.overlayFontSize;
    }
    if (overlayConfig.overlayColor !== undefined) {
      gameState.overlayColor = overlayConfig.overlayColor;
    }
    if (overlayConfig.overlayBackground !== undefined) {
      gameState.overlayBackground = overlayConfig.overlayBackground;
    }

    // Handle remote overlay enable/disable (create PuppeteerOverlay if needed)
    // Use the per-camera Puppeteer instance so each camera has an independent renderer.
    // What the venue asked for, after entitlements — a base-tier account keeps
    // the branded overlay no matter what it sets here.
    const effOverlay = effectiveOverlay(sc, { ...sc.streamConfig, ...overlayConfig });
    const wantsRemote = effOverlay.enabled && !!effOverlay.url;
    let camPuppeteer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;
    if (wantsRemote) {
      if (!camPuppeteer && PuppeteerOverlay) {
        camPuppeteer = new PuppeteerOverlay();
        if (camIdx === 2) puppeteerOverlay2 = camPuppeteer;
        else puppeteerOverlay = camPuppeteer;
      }
      if (camPuppeteer) {
        if (!camPuppeteer.isRunning) {
          await camPuppeteer.initialize(PORT, sc.pngOverlayPath);
        }
        camPuppeteer.setOverlayUrl(effOverlay.url, {
          zoom: effOverlay.zoom,
          ...(effOverlay.refreshMs ? { refreshInterval: effOverlay.refreshMs } : {}),
        });
        camPuppeteer.startPeriodicRefresh();

        if (!sc.isStreaming && _idlePreviewHasOverlay[camIdx]) {
          // The running idle preview already has the hot-swappable overlay
          // element. gst-idle-preview.py reloads the PNG on mtime, so switching
          // to a different overlay needs NO pipeline rebuild — the new overlay
          // appears within ~2s of its screenshot landing, with no blink and no
          // settle/stale-frame juggling. Cancel any leftover settle from a prior
          // enable and do nothing else here.
          if (_overlaySettleCleanup[camIdx]) _overlaySettleCleanup[camIdx]();
          console.log(`♻️  [Cam${camIdx}] Overlay switch — hot-swapping PNG in place (no rebuild)`);
        } else if (!sc.isStreaming) {
          const restartTimer = camIdx === 2 ? idlePreviewRestartTimer2 : idlePreviewRestartTimer;
          clearTimeout(restartTimer);
          const restartForOverlay = async (reason) => {
            console.log(`📸 [Cam${camIdx}] ${reason} — restarting idle preview to show overlay`);
            // Drain any in-flight idle-preview start first. startPersistentIdlePreview
            // silently no-ops while another start is running, so calling it during
            // one (boot, source setup, auto-restart, /video/stream) would drop our
            // rebuild — leaving a pipeline with no gdkpixbufoverlay and the overlay
            // permanently invisible. Waiting for the queue to clear guarantees our
            // rebuild actually runs and picks up the now-present overlay PNG.
            let q = camIdx === 2 ? _idlePreviewStartQueue2 : _idlePreviewStartQueue;
            while (q) {
              try { await q; } catch (_) { /* ignore */ }
              q = camIdx === 2 ? _idlePreviewStartQueue2 : _idlePreviewStartQueue;
            }
            await startPersistentIdlePreview(camIdx);
            // Emit only after the rebuild has spawned + settled so the browser
            // reconnects to the pipeline that actually composites the overlay.
            io.emit("refreshIdlePreview", { cameraIndex: camIdx });
          };
          // The idle preview is a plain gst-launch pipeline built once; it only
          // includes gdkpixbufoverlay if the PNG already exists (>100 bytes) at
          // build time. So we must restart the preview on the first *real*
          // screenshot ("updated" only fires on real captures in URL mode — never
          // the placeholder). Remote pages can be slow to load (30s+), so do NOT
          // remove this listener when the safety timeout fires: if we only got the
          // fallback restart, the PNG was still the placeholder and the pipeline
          // has no overlay element — the late screenshot must trigger one more
          // restart that actually composites the overlay.
          // The idle preview is a gst-launch pipeline that bakes the PNG in at
          // build time and can't hot-reload it — so it freezes on whatever PNG
          // exists at rebuild time. Two hazards to avoid:
          //   1) A screenshot of the *previous* overlay (an in-flight render that
          //      completes right after the switch) must NOT trigger the rebuild —
          //      it would freeze the old/stale frame before the new one loads. So
          //      only act on a screenshot tagged with THIS overlay's URL.
          //   2) The first new-overlay screenshot is often captured before the
          //      page finished rendering its data. So after the first matching
          //      screenshot, wait a short settle window (Puppeteer keeps writing a
          //      fresher PNG every 2s) and rebuild once with the complete frame.
          // The previous overlay stays visible until the rebuild.
          // Supersede any pending settle from an earlier, now-outdated switch.
          if (_overlaySettleCleanup[camIdx]) _overlaySettleCleanup[camIdx]();

          const targetOverlayUrl = overlayConfig.overlayUrl.trim();
          let settleTimer = null;
          const onUpdated = (_pngPath, loadedUrl) => {
            if (loadedUrl !== targetOverlayUrl) return; // stale frame of a prior overlay — ignore
            clearTimeout(fallback);
            if (settleTimer) return; // settle already scheduled by the first matching screenshot
            camPuppeteer.off("updated", onUpdated); // got our target overlay; stop listening
            settleTimer = setTimeout(() => {
              restartForOverlay("Overlay settled");
            }, 4000);
          };
          // Safety net only: if Puppeteer never produces a screenshot (site down,
          // etc.) the running preview keeps showing plain video. Restart once so
          // the UI reflects the attempt, but keep listening for a late screenshot.
          const fallback = setTimeout(() => {
            console.log(`⏱️ [Cam${camIdx}] Timeout waiting for remote screenshot — restarting preview anyway (overlay will appear once a screenshot lands)`);
            camPuppeteer.off("updated", onUpdated);
            restartForOverlay("Overlay timeout");
          }, 30000);
          camPuppeteer.on("updated", onUpdated);
          // Record how to cancel this switch's pending work if a newer switch arrives.
          _overlaySettleCleanup[camIdx] = () => {
            camPuppeteer.off("updated", onUpdated);
            clearTimeout(fallback);
            if (settleTimer) clearTimeout(settleTimer);
            _overlaySettleCleanup[camIdx] = null;
          };
        } else if (sc.isStreaming && !sc.pipelineHasOverlayElement) {
          rebuildStreamForOverlay(camIdx, "Overlay enabled from the web UI");
        }
      }
    } else if (camPuppeteer && !effOverlay.branded) {
      // There is nothing to render. That is either because the box was
      // unchecked, or because it is still checked with the overlay set to None —
      // and both have to take what is already on screen away. Stopping the
      // producer deletes the overlay files, and the pipeline notices they are
      // gone on its next poll and clears the composition.
      await stopOverlayProducer(
        camIdx,
        overlayConfig.remoteOverlayEnabled === false ? "Remote overlay disabled" : "No overlay selected"
      );
    }

    // Broadcast state and write JSON (never render local scoreboard HTML)
    io.emit("scoreUpdated", gameState);
    try {
      const fs = require('fs');
      fs.writeFileSync('/tmp/graphics-overlay-state.json', JSON.stringify(gameState, null, 2));
    } catch (err) { /* ignore */ }

    // Debounced idle preview rebuild when the title or timestamp changes.
    //
    // The idle preview bakes its textoverlay/clockoverlay elements in at build
    // time — only the web overlay's PNG hot-swaps — so a change to the title,
    // timestamp or their formatting shows nothing until the preview is rebuilt.
    // This used to be skipped whenever a web overlay was selected (i.e. on
    // nearly every box), and it called startPersistentIdlePreview() directly,
    // which no-ops while another start is in flight. rebuildIdlePreview()
    // drains that queue first so the rebuild cannot be dropped.
    const textChanged = TEXT_OVERLAY_KEYS.some(
      (k) => JSON.stringify(textBefore[k]) !== JSON.stringify(sc.streamConfig[k])
    );
    if (!sc.isStreaming && (textChanged || !wantsRemote)) {
      if (camIdx === 2) clearTimeout(idlePreviewRestartTimer2);
      else clearTimeout(idlePreviewRestartTimer);
      const t = setTimeout(() => {
        if (sc.isStreaming) return;   // a stream took over; its pipeline draws the text
        rebuildIdlePreview(camIdx, "Title/timestamp settings changed").catch((e) =>
          console.error(`⚠️  [Cam${camIdx}] Idle preview rebuild failed:`, e.message)
        );
      }, 800);
      if (camIdx === 2) idlePreviewRestartTimer2 = t;
      else idlePreviewRestartTimer = t;
    }

    socket.emit("overlayResult", result);
  });

  // ============ SCOREBOARD SOCKET EVENTS ============

  socket.on("updateScore", (data) => {
    console.log(`📊 Updating scoreboard:`, data);

    // Update game state
    if (data.player1Name !== undefined) gameState.player1Name = data.player1Name;
    if (data.player2Name !== undefined) gameState.player2Name = data.player2Name;
    if (data.player1Score !== undefined) gameState.player1Score = data.player1Score;
    if (data.player2Score !== undefined) gameState.player2Score = data.player2Score;
    if (data.matchTitle !== undefined) gameState.matchTitle = data.matchTitle;

    // Regenerate the PNG overlay
    regenerateOverlay();

    // Broadcast to all clients
    io.emit("scoreUpdated", gameState);
    socket.emit("scoreResult", { success: true, gameState });
  });

  socket.on("getScore", () => {
    socket.emit("scoreResult", { success: true, gameState });
  });

  // ============ END SCOREBOARD SOCKET EVENTS ============

  // ============ END STREAMING SOCKET EVENTS ============

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

// ── HTTPS captive portal server (port 3443) ───────────────────────────────
// iOS 14+ probes https://captive.apple.com/hotspot-detect.html (port 443)
// in addition to the HTTP probe.  iptables redirects port 443 → 3443.
// iOS captive portal probes intentionally skip TLS cert validation, so a
// self-signed cert is sufficient.
// Generate the cert once on the device:
//   sudo mkdir -p /etc/ssl/digitalpool
//   sudo openssl req -x509 -newkey rsa:2048 \
//     -keyout /etc/ssl/digitalpool/key.pem \
//     -out    /etc/ssl/digitalpool/cert.pem \
//     -days 3650 -nodes -subj '/CN=captive.apple.com'
(function startHttpsCaptivePortal() {
  const HTTPS_PORT  = 3443;
  const KEY_PATH    = '/etc/ssl/digitalpool/key.pem';
  const CERT_PATH   = '/etc/ssl/digitalpool/cert.pem';
  try {
    const httpsOptions = {
      key:  fsSync.readFileSync(KEY_PATH),
      cert: fsSync.readFileSync(CERT_PATH),
    };
    require('https').createServer(httpsOptions, app).listen(HTTPS_PORT, () => {
      console.log(`🔒 HTTPS captive portal listening on port ${HTTPS_PORT} (iOS 14+ port-443 probes)`);
    });
  } catch (e) {
    console.warn(`⚠️  HTTPS captive portal not started — cert missing at ${CERT_PATH}`);
    console.warn(`   Generate it with: sudo openssl req -x509 -newkey rsa:2048 -keyout ${KEY_PATH} -out ${CERT_PATH} -days 3650 -nodes -subj '/CN=captive.apple.com'`);
  }
})();

server.listen(PORT, async () => {
  console.log(`Camera control server running on port ${PORT}`);

  // A default overlay still owed from a registration this process did not
  // live to finish (the update-after-register restart, a power cut). After the
  // cameras and previews have had time to come up.
  if (loadRemoteConfig().defaultOverlayPending) {
    setTimeout(() => setDefaultOverlays("registration (resumed after a restart)"), 20000).unref?.();
  }
  // A box with no plan learns its DUOCAST Scoreboard URL fresh (a camera may
  // have moved table) once the cameras are up
  if (subscriptionManager.defaultOverlayRequired()) {
    setTimeout(() => enforceDefaultOverlay("start-up"), 25000).unref?.();
  }

  // Alert here, not at the end of the boot sequence. The point of a restart
  // alert is to say the device restarted, and the boot sequence below activates
  // cameras, waits on idle previews and sleeps for seconds at a time — a device
  // whose camera init hangs is exactly the one worth hearing about, and it would
  // never have reached an alert placed after all that.
  console.log(alerts.describe());
  alerts.sendAlert({
    eventClass: "service",
    subject: "Camera service started",
    detail: `The camera software started — a reboot, a software update, or a crash restart.\n` +
            `Version: ${_runningVersion()}`,
    key: "service-started",
    // A restart is the event; two restarts ten minutes apart is itself the news,
    // so this one is never swallowed by the cooldown.
    force: true,
  });

  // ── Local match recording ──
  // First, not last: everything below this awaits camera activation, idle
  // preview startup and several seconds of sleeps, while Express is already
  // answering requests. Recording depends on none of that, and starting it
  // late left /api/recordings reporting an unchecked "not writable" for the
  // whole warm-up.
  //
  // Relay state to every connected client so the card reflects a recording that
  // started because Wowza connected, not because someone pressed a button here.
  hdmiOutput.on("status", (st) => {
    io.emit("hdmiStatus", st);
    // Same change to every connected phone (§6.19). Transitions only — the
    // manager emits nothing while a port's state holds still.
    if (bleBridge) bleBridge.broadcast("hdmi.state", bleHdmiStatus());
  });
  hdmiOutput.start();

  recordingManager.on("state",   (st)  => io.emit("recordingState", st));
  recordingManager.on("started", (rec) => io.emit("recordingStarted", rec));
  recordingManager.on("stopped", (rec) => {
    io.emit("recordingStopped", rec);
    // "all readers disconnected" / "reader disconnected" / "shutdown" are how a
    // recording is SUPPOSED to end. Anything else ended it against our wishes —
    // ffmpeg dying mid-match, or the disk filling up.
    //
    // A split ("split at 60 min", "split manually") is also one of ours: the
    // recorder closes the file on purpose and opens the next in the same
    // breath, so there is nothing to tell anyone about.
    const expected = /readers? disconnected|shutdown|disabled|manual|^split\b/i.test(rec.reason || "");
    if (expected) return;
    const gb = (rec.bytes / 1073741824).toFixed(2);
    alerts.sendAlert({
      eventClass: "recording",
      subject: `Recording on ${rec.label} ended unexpectedly`,
      detail: `${rec.name} stopped after ${gb} GB — reason: ${rec.reason}.\n` +
              `If a reader is still connected the recorder will start a NEW file, ` +
              `so the match is now split across two.`,
      key: `recording-stopped-${rec.label}`,
    });
  });

  recordingManager.on("failed", (rec) => {
    alerts.sendAlert({
      eventClass: "recording",
      subject: `Recording on ${rec.label} is failing to start`,
      detail: `ffmpeg produced no usable data (${rec.reason}); the file was discarded. ` +
              `This is failure ${rec.failCount}, retrying in ${rec.retryInSec}s.`,
      key: `recording-failed-${rec.label}`,
    });
  });
  recordingManager.start().catch((err) =>
    console.error("⚠️  Failed to start recording manager:", err.message)
  );
  streamAudience.start();
  // Recurring subscription verification (first attempt ~90 s after boot).
  subscriptionManager.start();
  // Stream Destinations are on DigitalPool now: delete the box's old sign-ins, if any
  removeLegacyAccounts();
  console.log(`Camera device: ${CAMERA_DEVICE}`);
  console.log(`Access the interface at http://localhost:${PORT}`);

  // Clean up any processes using the camera before starting
  console.log("\n🧹 Cleaning up camera resources...");
  try {
    const { execSync } = require("child_process");

    // Kill any GStreamer processes first
    try {
      console.log("Checking for GStreamer processes...");
      // Match both the legacy gst-launch idle preview and the current
      // python3 gst-idle-preview.py runner so a stale one from a crashed prior
      // run can't keep holding the camera / NDI source / preview port.
      const gstProcesses = execSync('pgrep -f "gst-launch|gst-idle-preview"', {
        encoding: "utf-8",
      }).trim();

      if (gstProcesses) {
        const pids = gstProcesses.split("\n").filter((p) => p);
        for (const pid of pids) {
          console.log(`Killing GStreamer process ${pid}...`);
          try {
            execSync(`kill -9 ${pid}`);
          } catch (e) {
            // Process might already be dead
          }
        }
        console.log("✅ GStreamer processes killed");
      }
    } catch (e) {
      // No GStreamer processes found
      console.log("✅ No GStreamer processes found");
    }

    // Kill any FFmpeg processes using the camera
    try {
      console.log("Checking for FFmpeg processes...");
      const ffmpegProcesses = execSync(
        `ps aux | grep ffmpeg | grep ${CAMERA_DEVICE} | grep -v grep | awk '{print $2}'`,
        { encoding: "utf-8" },
      ).trim();

      if (ffmpegProcesses) {
        const pids = ffmpegProcesses.split("\n").filter((p) => p);
        for (const pid of pids) {
          console.log(`Killing FFmpeg process ${pid}...`);
          try {
            execSync(`kill -9 ${pid}`);
          } catch (e) {
            // Process might already be dead
          }
        }
        console.log("✅ FFmpeg processes killed");
      }
    } catch (e) {
      // No FFmpeg processes found
      console.log("✅ No FFmpeg processes found");
    }

    // Final check: kill any remaining processes using the camera device
    try {
      const fuserOutput = execSync(`fuser ${CAMERA_DEVICE} 2>&1`, {
        encoding: "utf-8",
      });
      console.log("fuser output:", fuserOutput);

      if (fuserOutput.includes(":")) {
        const pids = fuserOutput
          .split(":")[1]
          .trim()
          .split(/\s+/)
          .map((p) => p.replace(/\D/g, ""))
          .filter((p) => p);

        for (const pid of pids) {
          console.log(`Killing process ${pid} using camera...`);
          try {
            execSync(`kill -9 ${pid}`);
          } catch (e) {
            // Process might already be dead
          }
        }
      }
    } catch (e) {
      // No processes using camera
    }

    // Also free the idle preview TCP port
    try {
      execSync(`fuser -k ${IDLE_PREVIEW_PORT}/tcp 2>/dev/null || true`);
    } catch (e) { /* ignore */ }

    // Wait for device to be released
    await new Promise((resolve) => setTimeout(resolve, 1000));
    console.log("✅ Camera resources cleaned up");
  } catch (error) {
    console.log("⚠️  Error during cleanup:", error.message);
  }

  // Restore the camera source that was active before the last restart.
  // This must happen before startPersistentIdlePreview() so that
  // buildIdlePreviewGstArgs() uses the correct source (RTSP or USB).
  if (_savedSource) {
    console.log(`📷 Restoring camera source: ${_savedSource.type}${_savedSource.type === "rtsp" ? " → " + _savedSource.rtspUrl : " → " + _savedSource.device}`);
    streamController.setInputSource(activeCameraSource);
    if (activeCameraSource.type === "usb" && activeCameraSource.device) {
      camera.device = activeCameraSource.device;
    }
  }

  // If Camera 1 is intentionally cleared ("No Camera"), leave the device released:
  // skip stream init (auto-start would grab the default device).  Idle preview and
  // activation are already no-ops for a "none" source.
  const cam1Empty = activeCameraSource.type === "none";
  if (cam1Empty) console.log('📷 [Cam1] Saved source is "No Camera" — slot left empty, device released');

  // Step 1 — Detect format so the idle preview (and any auto-start stream)
  // use the right pipeline from the very first frame.
  console.log("\n🚀 Activating camera and detecting capture format...");
  try {
    await camera.activateCamera();
    cameraFormat = await camera.detectCaptureFormat(CAMERA_DEVICE);
    streamController.captureFormat = cameraFormat;
    console.log(`📹 Camera capture format detected: ${cameraFormat.toUpperCase()}`);
    // Runs after activateCamera() because the heuristic reads discoveredControls.
    await refreshAllDetection(1);
  } catch (error) {
    console.error("❌ Error detecting camera format:", error.message);
    cameraFormat = "mjpeg"; // safe fallback
    streamController.captureFormat = cameraFormat;
  }

  // Step 2 — Start the idle preview BEFORE initialize() so the camera has
  // time to fully initialize its v4l2 driver state.  Some USB cameras
  // (e.g. Minrray) return EBUSY from VIDIOC_S_FMT for a few seconds after
  // first power-on.  Running the idle preview for ~3 s warms the camera up
  // so that when autoStart kills the preview and opens a stream, the driver
  // is ready and VIDIOC_S_FMT succeeds on the first attempt.
  console.log("📹 Starting idle preview for camera warm-up...");
  try {
    await startPersistentIdlePreview(1);
    console.log("✅ Idle preview started — camera is active");
  } catch (error) {
    console.error("❌ Error starting idle preview:", error.message);
  }

  // Step 3 — Wait for the idle preview to be stable before autoStart fires.
  // 3 s is enough for the camera firmware to settle into streaming mode.
  await new Promise((resolve) => setTimeout(resolve, 3000));

  // Step 4 — Initialize stream controller (auto-start if configured).
  // At this point the camera has been streaming for ~3 s so VIDIOC_S_FMT
  // will succeed immediately after _killCameraProcesses() releases the device.
  if (!cam1Empty) {
    try {
      await streamController.initialize();
    } catch (error) {
      console.error("❌ Error initializing stream controller:", error.message);
    }
  }

  // Boot is complete — allow /video/stream to auto-start idle preview if needed
  // Signal clients IMMEDIATELY so they can start showing video
  bootComplete = true;
  console.log("🏁 Boot sequence complete — idle preview is live");
  startCameraPresenceMonitor();
  camera.startObsbotWatch();
  camera2.startObsbotWatch();
  // Fine pan/tilt (OBSBOT SDK) comes up a few seconds after the camera does;
  // hand an open page the finer step when it does.
  for (const [idx, cam] of [[1, camera], [2, camera2]]) {
    cam.onFinePtzReady = () => io.emit("ptzRanges", {
      cameraIndex: idx, ptzRanges: buildPtzRanges(cam.discoveredControls || cam.controls, cam),
    });
  }
  io.emit("refreshIdlePreview");

  // Apply camera config and PTZ in the background — doesn't block video
  // (v4l2-ctl commands work fine while GStreamer has the camera open)
  try {
    console.log("📸 Applying camera configuration...");
    await camera.applyConfig();

    const usedStartup = await camera.applyStartupPosition();
    if (usedStartup) {
      console.log("📌 Applied startup position (overrides last known PTZ position)");
    } else {
      console.log("📌 No startup position set, using last saved PTZ position from config");
    }

    // Brief wait for camera to finish moving, then sync position
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await camera.syncPosition();

    cameraInitialized = true;
    console.log("✅ Camera initialized successfully\n");
  } catch (error) {
    console.error("❌ Error initializing camera:", error.message);
    alerts.sendAlert({
      eventClass: "camera",
      subject: "Camera 1 failed to initialize at startup",
      detail: `The camera did not come up cleanly: ${error.message}`,
      key: "camera-init-1",
      camera: 1,
    });
    cameraInitialized = true; // Allow commands even if init failed
  } finally {
    // Arm auto-home from boot as well as from operator movement: if the camera
    // was still running its own self-home when applyStartupPosition() gave up,
    // it is parked off-target right now and no PTZ command is coming to start
    // the countdown.  One unattended retry fixes it.
    //
    // In the finally, not the try: a camera that threw its way through init is
    // the one MOST likely to be parked wrong, and arming is the whole point.
    armAutoHome(1, "boot");
  }

  // ── Camera 2 boot sequence (async — does not block Camera 1) ───────────────
  // Runs in the background after Camera 1 is live so the admin UI is
  // immediately responsive even if Camera 2 is slow to enumerate.
  (async () => {
    try {
      console.log("\n📹 [Cam2] Starting Camera 2 boot sequence...");

      // Restore saved source for Camera 2.
      if (_savedSource2) {
        streamController2.setInputSource(activeCameraSource2);
        if (activeCameraSource2.type === "usb" && activeCameraSource2.device) {
          camera2.device = activeCameraSource2.device;
        }
      }

      // If Camera 2 is intentionally cleared ("No Camera"), skip the full init
      // sequence so the device stays released for the other slot.
      if (activeCameraSource2.type === "none") {
        console.log('ℹ️  [Cam2] Saved source is "No Camera" — slot left empty, device released.');
        cameraInitialized2 = true;
        return;
      }

      // If Camera 2 is configured as a USB source but the device file does not
      // exist on this machine, skip the full init sequence.  This prevents a
      // flood of "Cannot open device" errors on single-camera setups where the
      // second device (default /dev/video2) is simply not present.
      // Non-USB sources (RTSP, NDI) are network streams and always proceed.
      const cam2UsbDevice = activeCameraSource2.type === "usb"
        ? (activeCameraSource2.device || CAMERA_DEVICE_2)
        : null;
      if (cam2UsbDevice && !fsSync.existsSync(cam2UsbDevice)) {
        console.log(`ℹ️  [Cam2] Device ${cam2UsbDevice} not present — skipping Camera 2 init.`);
        console.log(`ℹ️  [Cam2] Connect a second camera and restart the service to activate Camera 2.`);
        cameraInitialized2 = true;
        return;
      }

      // Activate Camera 2 and discover its real hardware controls (mirrors
      // Camera 1's activateCamera call).  Without this, camera2.discoveredControls
      // stays null and the server falls back to the static OBSBOT-based control
      // map for every Camera 2 query (getCameraConfig, setControl scaling,
      // supportedControls list), giving the UI wrong capabilities and ranges.
      try {
        await camera2.activateCamera();
      } catch (e) {
        console.error("⚠️  [Cam2] Activation failed:", e.message);
      }

      // Detect Camera 2 capture format.
      try {
        cameraFormat2 = await camera2.detectCaptureFormat(camera2.device || CAMERA_DEVICE_2);
        streamController2.captureFormat = cameraFormat2;
        console.log(`📹 [Cam2] Capture format: ${cameraFormat2.toUpperCase()}`);
        await refreshAllDetection(2);
      } catch (e) {
        console.error("⚠️  [Cam2] Format detection failed:", e.message);
        cameraFormat2 = "mjpeg";
        streamController2.captureFormat = cameraFormat2;
      }

      // Start Camera 2 idle preview.
      try {
        await startPersistentIdlePreview(2);
        console.log("✅ [Cam2] Idle preview started");
        io.emit("refreshIdlePreview", { cameraIndex: 2 });
      } catch (e) {
        console.error("⚠️  [Cam2] Idle preview failed:", e.message);
      }

      // Wait for preview to stabilise, then auto-start Camera 2 stream if configured.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      try {
        await streamController2.initialize();
      } catch (e) {
        console.error("❌ [Cam2] Stream controller init failed:", e.message);
      }

      // Apply PTZ config in the background.
      try {
        await camera2.applyConfig();
        const usedStartup2 = await camera2.applyStartupPosition();
        if (usedStartup2) {
          console.log("📌 [Cam2] Applied startup position");
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await camera2.syncPosition();
        cameraInitialized2 = true;
        console.log("✅ [Cam2] Camera 2 initialized successfully\n");
      } catch (e) {
        console.error("❌ [Cam2] Camera init error:", e.message);
        alerts.sendAlert({
          eventClass: "camera",
          subject: "Camera 2 failed to initialize at startup",
          detail: `The camera did not come up cleanly: ${e.message}`,
          key: "camera-init-2",
          camera: 2,
        });
        cameraInitialized2 = true; // allow commands even if PTZ init failed
      } finally {
        armAutoHome(2, "boot");
      }
    } catch (err) {
      console.error("❌ [Cam2] Boot sequence error:", err.message);
      cameraInitialized2 = true;
    }
  })();

  // Start Puppeteer overlay ASYNCHRONOUSLY — don't block the preview
  // When the first screenshot arrives, restart the preview with the overlay
  const bootOverlay = effectiveOverlay(streamController);
  const hasRemoteOnBoot = bootOverlay.enabled && !!bootOverlay.url;
  if (hasRemoteOnBoot && PuppeteerOverlay) {
    // Fire and forget — this runs in the background
    (async () => {
      try {
        console.log("🌍 Remote overlay configured — starting Puppeteer in background...");
        if (!puppeteerOverlay) {
          puppeteerOverlay = new PuppeteerOverlay();
        }
        await puppeteerOverlay.initialize(PORT, streamController.pngOverlayPath);
        puppeteerOverlay.setOverlayUrl(bootOverlay.url, {
          zoom: bootOverlay.zoom,
          ...(bootOverlay.refreshMs ? { refreshInterval: bootOverlay.refreshMs } : {}),
        });
        puppeteerOverlay.startPeriodicRefresh();
        syncOverlayStreamLive(1);
        console.log("✅ Remote overlay started — will restart preview when first screenshot is ready...");
        // Wait for the first screenshot, then restart preview with overlay
        await new Promise((resolve) => {
          const fallback = setTimeout(() => {
            puppeteerOverlay.removeListener("updated", onReady);
            console.log("⏱️ Timeout waiting for first screenshot — preview continues without overlay");
            resolve();
          }, 30000);
          const onReady = () => {
            clearTimeout(fallback);
            console.log("📸 First screenshot ready — restarting preview with overlay");
            resolve();
          };
          puppeteerOverlay.once("updated", onReady);
        });
        // Only restart if we're not currently streaming
        if (!streamController.isStreaming) {
          await startPersistentIdlePreview(1);
          io.emit("refreshIdlePreview", { cameraIndex: 1 });
        }
      } catch (err) {
        console.error("⚠️  Failed to start remote overlay on boot:", err.message);
      }
    })();
  }
});

// Proxy routes for digitalpool.com (MUST be last to not interfere with our API routes)

// No blanket CORS (removed 2026-12-24). It answered every preflight with
// `Access-Control-Allow-Origin: *`, so any web page a hotspot client opened could
// send JSON POSTs to the API. Everything the UI needs is same-origin.

app.use("/fonts", (req, res) => {
  proxyUrl(`https://digitalpool.com${req.originalUrl}`, res, req);
});

app.use("/static", (req, res) => {
  proxyUrl(`https://digitalpool.com${req.originalUrl}`, res, req);
});

app.use("/tournaments", (req, res) => {
  proxyUrl(`https://digitalpool.com${req.originalUrl}`, res, req);
});

app.get("/version.json", (req, res) => {
  proxyUrl("https://digitalpool.com/version.json", res, req);
});

app.get("/favicon.ico", (req, res) => {
  proxyUrl("https://digitalpool.com/favicon.ico", res, req);
});

app.use("/graphql", (req, res) => {
  proxyUrl("https://api-prod.digitalpool.com/v1/graphql", res, req);
});

// ============================================================================
// Graphics Overlay Integration
// ============================================================================

// Helper: kill idle preview for a given camera before streaming starts
async function _killIdlePreviewForCamera(camIdx) {
  const proc = camIdx === 2 ? currentIdlePreviewProcess2 : currentIdlePreviewProcess;
  if (proc && !proc.killed) {
    console.log(`🛑 [Cam${camIdx}] Killing idle preview before starting stream...`);
    const dyingProcess = proc;
    if (camIdx === 2) currentIdlePreviewProcess2 = null; else currentIdlePreviewProcess = null;
    await new Promise((resolve) => {
      dyingProcess.once("close", resolve);
      dyingProcess.kill("SIGTERM");
      setTimeout(() => { try { dyingProcess.kill("SIGKILL"); } catch (_) {} }, 2000);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  // Force-kill any orphan processes still holding the camera device.
  // The tracked process reference can be null if the idle preview died on its own
  // (e.g. VA-API contention, quick exit) but a stale gst-launch or python3 child
  // still has the V4L2 fd open.  fuser -k ensures the device is free before GStreamer
  // tries to open it, preventing the "Device or resource busy" VIDIOC_S_FMT error.
  const activeSource = getActiveSource(camIdx);
  if (activeSource.type === "usb") {
    const dev = activeSource.device || (camIdx === 2 ? CAMERA_DEVICE_2 : CAMERA_DEVICE);
    try {
      execSync(`fuser -k "${dev}" 2>/dev/null || true`);
      console.log(`🔓 [Cam${camIdx}] fuser -k ${dev} complete`);
      // Brief wait for the kernel to fully release the V4L2 device fd
      await new Promise((resolve) => setTimeout(resolve, 500));
    } catch (_) { /* fuser not installed or device already free — ignore */ }
  }
  console.log(`✅ [Cam${camIdx}] Idle preview killed — camera device free`);
}

// Start Puppeteer overlay BEFORE GStreamer starts (during "preparing" phase)
// This ensures the PNG file exists when gdkpixbufoverlay tries to load it
streamController.on("preparing", async () => {
  try {
    isRestartInProgress[1] = true;
    // Tell cam1's audio cleanup to spare cam2's active ffmpeg PID (if any).
    // This is set synchronously (before any await) so it is guaranteed to be
    // visible when _killAudioDeviceProcesses() runs after the 1500ms wait.
    streamController.protectedAudioPid = streamController2.ffmpegProcess?.pid ?? null;
    await _killIdlePreviewForCamera(1);

    const startOverlay = effectiveOverlay(streamController);
    const hasUrlOverlay = startOverlay.enabled && !!startOverlay.url;
    const needsGraphicsOverlay = startOverlay.enabled;

    if (needsGraphicsOverlay) {
      console.log(`🎨 [Cam1] Preparing overlay (HTML → PNG)...`);
      const pngPath = streamController.pngOverlayPath;
      const pngMissing = !fsSync.existsSync(pngPath) || fsSync.statSync(pngPath).size < 100;
      if (pngMissing) {
        try {
          const { execSync } = require("child_process");
          execSync(`convert -size 1920x1080 xc:transparent "${pngPath}"`, { timeout: 5000 });
          console.log("🖼️  Placeholder transparent PNG created — Puppeteer will update it shortly");
        } catch (e) {
          console.error("⚠️  Could not create placeholder PNG:", e.message);
        }
      }
      try {
        if (!puppeteerOverlay) puppeteerOverlay = new PuppeteerOverlay();
        if (!puppeteerOverlay.isRunning) await puppeteerOverlay.initialize(PORT, streamController.pngOverlayPath);
        if (startOverlay.url) {
          console.log(`🌍 [Cam1] Using ${startOverlay.branded ? "BRANDED" : "remote"} overlay URL: `
                    + `${startOverlay.url} (zoom: ${startOverlay.zoom}%)`);
          puppeteerOverlay.setOverlayUrl(startOverlay.url, {
            zoom: startOverlay.zoom,
            ...(startOverlay.refreshMs ? { refreshInterval: startOverlay.refreshMs } : {}),
          });
          puppeteerOverlay.startPeriodicRefresh();
          syncOverlayStreamLive(1);
        }
        console.log("✅ [Cam1] Overlay PNG ready for GStreamer");
      } catch (err) {
        console.error("❌ [Cam1] Failed to prepare overlay:", err.message);
      }
    }
  } catch (err) {
    console.error("⚠️  Error in stream 'preparing' handler [Cam1] — service continuing:", err.message);
  }
});

// Camera 2 "preparing" handler — mirrors Camera 1's handler
streamController2.on("preparing", async () => {
  try {
    isRestartInProgress[2] = true;
    // Tell cam2's audio cleanup to spare cam1's active ffmpeg PID (if any).
    streamController2.protectedAudioPid = streamController.ffmpegProcess?.pid ?? null;
    await _killIdlePreviewForCamera(2);

    const startOverlay2 = effectiveOverlay(streamController2);
    const hasUrlOverlay = startOverlay2.enabled && !!startOverlay2.url;
    const needsGraphicsOverlay = startOverlay2.enabled;

    if (needsGraphicsOverlay) {
      console.log(`🎨 [Cam2] Preparing overlay (HTML → PNG)...`);
      const pngPath = streamController2.pngOverlayPath;
      const pngMissing = !fsSync.existsSync(pngPath) || fsSync.statSync(pngPath).size < 100;
      if (pngMissing) {
        try {
          const { execSync } = require("child_process");
          execSync(`convert -size 1920x1080 xc:transparent "${pngPath}"`, { timeout: 5000 });
          console.log(`🖼️  [Cam2] Placeholder transparent PNG created at ${pngPath}`);
        } catch (e) {
          console.error("⚠️  [Cam2] Could not create placeholder PNG:", e.message);
        }
      }
      try {
        if (!puppeteerOverlay2) puppeteerOverlay2 = new PuppeteerOverlay();
        if (!puppeteerOverlay2.isRunning) await puppeteerOverlay2.initialize(PORT, pngPath);
        if (startOverlay2.url) {
          console.log(`🌍 [Cam2] Using ${startOverlay2.branded ? "BRANDED" : "remote"} overlay URL: `
                    + `${startOverlay2.url} (zoom: ${startOverlay2.zoom}%)`);
          puppeteerOverlay2.setOverlayUrl(startOverlay2.url, {
            zoom: startOverlay2.zoom,
            ...(startOverlay2.refreshMs ? { refreshInterval: startOverlay2.refreshMs } : {}),
          });
          puppeteerOverlay2.startPeriodicRefresh();
          syncOverlayStreamLive(2);
        }
        console.log("✅ [Cam2] Overlay PNG ready for GStreamer");
      } catch (err) {
        console.error("❌ [Cam2] Failed to prepare overlay:", err.message);
      }
    } else {
      console.log(`✅ [Cam2] Ready for streaming`);
    }
  } catch (err) {
    console.error("⚠️  Error in stream 'preparing' handler [Cam2] — service continuing:", err.message);
  }
});

// ── Stream auto-resume after an unexpected source loss ──────────────────────
// Backoff schedule for resume attempts (ms).  Deliberately bounded: the observed
// failure is a camera that drops off the USB bus and re-enumerates ~12s later, so
// ~2 minutes of trying covers it with wide margin.  Beyond that the outage is
// something a person is dealing with, and silently resurrecting a stream long
// afterwards would be surprising rather than helpful.
const _RESUME_BACKOFF_MS = [5000, 10000, 15000, 30000, 30000, 30000];
const _streamResumeActive = { 1: false, 2: false };

/**
 * Wait until a stream is actually live, not merely spawned.
 *
 * startStream() resolves as soon as the child processes are running.  In hybrid
 * ffmpeg mode isStreaming only flips ~2s later, when ffmpeg reports a connection
 * — and a start that dies in between (bad ALSA rate, camera grabbed by something
 * else) resolves `success: true` and then exits.  Treating that as a win made the
 * auto-resume loop declare success, release its guard, and let the death event
 * start a brand-new loop at attempt 1: the bounded 6-attempt backoff reset
 * forever, restarting every ~15s instead of giving up and alerting.
 *
 * @param {number} camIdx Camera index (1 or 2)
 * @param {number} timeoutMs How long to give the stream to report itself live
 * @returns {Promise<boolean>} true once sc.isStreaming, false on timeout/death
 */
async function _waitForStreamLive(camIdx, timeoutMs = 15000) {
  const sc = getSC(camIdx);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (sc.isStreaming) return true;
    // A deliberate stop or a source switch landing mid-wait means this attempt is
    // no longer ours to judge — bail out and let the caller's own guards decide.
    if (sc._stopRequested) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return sc.isStreaming;
}

/**
 * Wait out a resume backoff — but no longer than it takes an absent camera to return.
 *
 * The backoff schedule is a guess at how long a re-enumerating camera needs; the
 * device node reappearing is the real signal that a restart can succeed.  Sleeping
 * the window blind lands the restart up to a full step late (5s in the observed
 * drop), so when the node is missing we poll for it and go the moment it is back.
 *
 * Only the absent case is accelerated.  If the device is already there the failure
 * was the pipeline, not the bus, and the full spacing is kept — otherwise a
 * pipeline that dies on contact would burn all six attempts in seconds instead of
 * over ~2 minutes, and give up long before a person could notice.
 *
 * @param {number} camIdx Camera index (1 or 2)
 * @param {number} backoffMs Longest time to wait
 */
async function _awaitResumeBackoff(camIdx, backoffMs) {
  const source = getActiveSource(camIdx);
  const dev = source.type === "usb" ? (source.device || getSC(camIdx).cameraDevice) : null;

  // No node to watch (non-USB source), or the camera never left — wait it out.
  if (!dev || fsSync.existsSync(dev)) {
    await new Promise((r) => setTimeout(r, backoffMs));
    return;
  }

  const deadline = Date.now() + backoffMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(250, deadline - Date.now())));
    if (fsSync.existsSync(dev)) return;   // back early — stop waiting
  }
}

/**
 * Attempt to bring a stream back after it died on its own (camera dropped off the
 * bus, encoder crash) rather than being stopped deliberately.
 *
 * Mirrors the guard sequence in the socket "startStream" handler: hold
 * isRestartInProgress so the idle preview's close handler doesn't race us for the
 * camera, tear the preview down, start, and restore the preview if the start fails.
 * @param {number} camIdx Camera index (1 or 2)
 */
async function _attemptStreamAutoResume(camIdx) {
  const sc = getSC(camIdx);
  if (_streamResumeActive[camIdx]) return;      // one loop per camera
  _streamResumeActive[camIdx] = true;

  try {
    for (let attempt = 0; attempt < _RESUME_BACKOFF_MS.length; attempt++) {
      await _awaitResumeBackoff(camIdx, _RESUME_BACKOFF_MS[attempt]);

      // Bail on anything that means we no longer own this decision: the operator
      // started or stopped it themselves, a source switch is running, or the slot
      // was cleared.  Re-read every iteration — these change under us.
      const source = getActiveSource(camIdx);
      if (sc.isStreaming || sc._stopRequested || isRestartInProgress[camIdx] || source.type === "none") {
        console.log(`ℹ️  [Cam${camIdx}] Auto-resume abandoned — stream state changed`);
        return;
      }

      // For a USB source, don't burn an attempt while the device node is still
      // absent — startStream() would fail slowly and kill the idle preview for
      // nothing.  A re-enumerating camera reappears within seconds.
      if (source.type === "usb") {
        const dev = source.device || sc.cameraDevice;
        if (dev && !fsSync.existsSync(dev)) {
          console.log(`⏳ [Cam${camIdx}] Auto-resume attempt ${attempt + 1}/${_RESUME_BACKOFF_MS.length} — ${dev} not back yet`);
          continue;
        }
      }

      console.log(`🔁 [Cam${camIdx}] Auto-resume attempt ${attempt + 1}/${_RESUME_BACKOFF_MS.length} — restarting stream after unexpected stop`);
      isRestartInProgress[camIdx] = true;
      let started = false;
      try {
        await _killIdlePreviewForCamera(camIdx);
        io.emit("streamStatus", { ...sc.getStatus(), status: "starting", cameraIndex: camIdx });
        const result = await sc.startStream();
        started = result.success && await _waitForStreamLive(camIdx);
        if (!started) {
          console.warn(
            `⚠️  [Cam${camIdx}] Auto-resume attempt failed: ` +
            (result.success ? "spawned but never went live" : result.error)
          );
        }
      } catch (err) {
        console.warn(`⚠️  [Cam${camIdx}] Auto-resume attempt threw: ${err.message}`);
      }

      if (started) {
        // Release the guard from the "started" event, NOT from here: in hybrid
        // ffmpeg mode startStream() resolves before sc.isStreaming flips (it is
        // set ~2s later, when ffmpeg reports a connection), so clearing on this
        // side would let the idle preview grab the camera mid-handshake — the
        // exact race the guard exists to prevent.
        console.log(`✅ [Cam${camIdx}] Auto-resume succeeded`);
        alerts.sendAlert({
          eventClass: "stream",
          subject: `Camera ${camIdx} stream is back`,
          detail: `Auto-resume restarted the stream on attempt ${attempt + 1}.`,
          key: `stream-resumed-${camIdx}`,
          camera: camIdx,
        });
        return;
      }

      isRestartInProgress[camIdx] = false;
      // Put the preview back so the operator still sees the camera between tries.
      startPersistentIdlePreview(camIdx)
        .then(() => io.emit("refreshIdlePreview", { cameraIndex: camIdx }))
        .catch(() => {});
    }
    console.warn(`❌ [Cam${camIdx}] Auto-resume gave up after ${_RESUME_BACKOFF_MS.length} attempts — manual start required`);
    // force: this one is worth a mail even if the cooldown would eat it — it is
    // the point at which the device stops trying and needs a person.
    alerts.sendAlert({
      eventClass: "stream",
      subject: `Camera ${camIdx} stream is DOWN — needs attention`,
      detail: `Auto-resume tried ${_RESUME_BACKOFF_MS.length} times over ~2 minutes and gave up. ` +
              `The stream will stay down until someone starts it.`,
      key: `stream-gaveup-${camIdx}`,
      camera: camIdx,
      force: true,
    });
  } catch (err) {
    console.error(`⚠️  [Cam${camIdx}] Auto-resume error:`, err.message);
  } finally {
    _streamResumeActive[camIdx] = false;
  }
}

// Helper: restart idle preview after stream stops (shared by both cameras)
async function _handleStreamStopped(camIdx) {
  const sc = getSC(camIdx);
  const activeSource = getActiveSource(camIdx);
  const previewPathName = sc.previewPath.replace(/^\//, "");

  const _stoppedOverlay = effectiveOverlay(sc);
  const hasRemote = _stoppedOverlay.enabled && !!_stoppedOverlay.url;
  const camPuppeteer = camIdx === 2 ? puppeteerOverlay2 : puppeteerOverlay;
  if (camPuppeteer && !hasRemote) {
    camPuppeteer._stopPeriodicRefresh();
    console.log(`ℹ️  [Cam${camIdx}] Stream stopped, no remote overlay — pausing refresh`);
  } else if (camPuppeteer && hasRemote) {
    console.log(`ℹ️  [Cam${camIdx}] Stream stopped, remote overlay active — keeping refresh`);
  }

  // The stream died without anyone asking it to — the camera dropped off the bus
  // or the pipeline crashed.  Go straight at the restart and skip the idle preview
  // below: it wants the very camera we are about to reclaim, and while the device
  // is absent every step of it is guaranteed to fail — the settle delay, a preview
  // that cannot open a missing node, then a 5s wait for an RTMP publisher that
  // never appears.  That sequence ran to completion before the first resume attempt
  // and put ~13s on the critical path: long enough to hide a camera that had
  // already come back, so recovery took ~21s no matter how fast it returned.  The
  // resume loop restores the preview itself between attempts and after it gives
  // up, so leaving it out here loses nothing.
  //
  // Deliberate stops (_stopRequested) keep the old path: there the preview IS the
  // intended end state, and its delay exists to outlast stopStream()'s own 2000ms
  // + _killCameraProcesses() + 500ms, which races this handler.  That race belongs
  // to that path alone — on an unexpected stop the GStreamer 'close' handler has
  // already awaited its cleanup before emitting 'stopped'.
  //
  // Not awaited: the resume loop runs for up to ~2 minutes and must not block.
  if (!sc._stopRequested) {
    console.warn(`⚠️  [Cam${camIdx}] Stream stopped unexpectedly — attempting auto-resume`);
    alerts.sendAlert({
      eventClass: "stream",
      subject: `Camera ${camIdx} stream stopped unexpectedly`,
      detail: "Nobody asked it to stop — the pipeline died on its own. Auto-resume is " +
              "trying to bring it back; a follow-up will say whether it worked.",
      key: `stream-unexpected-${camIdx}`,
      camera: camIdx,
    });
    _attemptStreamAutoResume(camIdx);
    return;
  }

  console.log(`📹 [Cam${camIdx}] Stream stopped — restarting persistent idle preview...`);
  // USB cameras need 3500ms: stopStream() calls _killCameraProcesses() ~2000ms after
  // the GStreamer close event fires _handleStreamStopped(). Without enough delay the
  // idle preview starts and is immediately killed by the cleanup sequence.
  const releaseDelay = (activeSource.type === "rtsp" || activeSource.type === "rtmp" || activeSource.type === "ndi") ? 2500 : 3500;
  console.log(`⏳ [Cam${camIdx}] Waiting ${releaseDelay}ms for source to release (${activeSource.type})...`);
  await new Promise((resolve) => setTimeout(resolve, releaseDelay));
  await startPersistentIdlePreview(camIdx);

  const idleTimeoutMs = (activeSource.type === "rtsp" || activeSource.type === "rtmp" || activeSource.type === "ndi") ? 12000 : 5000;
  const idleReady = await waitForRtmpPublisher(previewPathName, idleTimeoutMs);
  if (!idleReady) {
    console.warn(`⚠️  [Cam${camIdx}] Idle preview RTMP publisher not ready after ${idleTimeoutMs / 1000}s — clients will retry`);
  }
  io.emit("refreshIdlePreview", { cameraIndex: camIdx });
}

// When stream stops, restart the persistent idle preview and manage Puppeteer refresh
streamController.on("stopped", async () => {
  try {
    if (isRestartInProgress[1]) {
      console.log("🔄 [Cam1] Restart in progress — skipping idle preview restart");
      return;
    }
    await _handleStreamStopped(1);
  } catch (err) {
    console.error("⚠️  Error in stream 'stopped' handler [Cam1] — service continuing:", err.message);
    try { io.emit("refreshIdlePreview", { cameraIndex: 1 }); } catch (_) {}
  }
});

// Camera 2 "stopped" handler
streamController2.on("stopped", async () => {
  try {
    if (isRestartInProgress[2]) {
      console.log("🔄 [Cam2] Restart in progress — skipping idle preview restart");
      return;
    }
    await _handleStreamStopped(2);
  } catch (err) {
    console.error("⚠️  Error in stream 'stopped' handler [Cam2] — service continuing:", err.message);
    try { io.emit("refreshIdlePreview", { cameraIndex: 2 }); } catch (_) {}
  }
});


// ── System stats polling ─────────────────────────────────────────────────────
// Reads CPU temperature (x86_pkg_temp zone), RAM, and Intel RAPL package power.
// All reads use synchronous fs on /sys and /proc — no child_process overhead.
// Broadcasts "systemStats" via Socket.IO every 3 seconds to all connected clients.
{
  const _statsOs = require("os");
  const _statsFs = require("fs");
  const RAPL_ENERGY_PATH = "/sys/class/powercap/intel-rapl/intel-rapl:0/energy_uj";

  // Find the thermal zone of type "x86_pkg_temp" once at startup and cache it.
  let _cpuThermalPath = null;
  function _findCpuThermalPath() {
    if (_cpuThermalPath) return _cpuThermalPath;
    try {
      const thermalDir = "/sys/class/thermal";
      const zones = _statsFs.readdirSync(thermalDir).filter(d => /^thermal_zone\d+$/.test(d));
      for (const zone of zones) {
        try {
          const type = _statsFs.readFileSync(`${thermalDir}/${zone}/type`, "utf8").trim();
          if (type === "x86_pkg_temp") {
            _cpuThermalPath = `${thermalDir}/${zone}/temp`;
            console.log(`🌡️  System stats: CPU thermal zone = ${zone} (${type})`);
            return _cpuThermalPath;
          }
        } catch (_) {}
      }
    } catch (_) {}
    _cpuThermalPath = "/sys/class/thermal/thermal_zone0/temp"; // fallback
    return _cpuThermalPath;
  }

  // Retain previous RAPL energy reading so we can compute Watts = ΔEnergy / ΔTime.
  let _raplPrevUj   = null;
  let _raplPrevTime = null;

  // eslint-disable-next-line no-inner-declarations
  function _readSystemStats() {
    // CPU temperature (millidegrees → °C)
    let cpuTempC = null;
    try {
      cpuTempC = Math.round(
        parseInt(_statsFs.readFileSync(_findCpuThermalPath(), "utf8").trim(), 10) / 1000
      );
    } catch (_) {}

    // RAM (bytes → GB, 1 decimal place)
    const total = _statsOs.totalmem();
    const free  = _statsOs.freemem();
    const ramUsedGb  = parseFloat(((total - free) / 1_073_741_824).toFixed(1));
    const ramTotalGb = parseFloat((total            / 1_073_741_824).toFixed(1));

    // RAPL power (µJ counter delta → Watts)
    let powerW = null;
    try {
      const uj  = parseInt(_statsFs.readFileSync(RAPL_ENERGY_PATH, "utf8").trim(), 10);
      const now = Date.now();
      if (_raplPrevUj !== null && uj >= _raplPrevUj) {
        const deltaSec = (now - _raplPrevTime) / 1000;
        powerW = Math.round((uj - _raplPrevUj) / 1_000_000 / deltaSec);
      }
      _raplPrevUj   = uj;
      _raplPrevTime = now;
    } catch (_) {}

    return { cpuTempC, ramUsedGb, ramTotalGb, powerW };
  }

  // Make _readSystemStats available to the /api/system/stats REST endpoint above.
  global._readSystemStats = _readSystemStats;

  // Prime RAPL state now; first broadcast (3 s later) will have a valid power figure.
  _readSystemStats();
  setInterval(() => { io.emit("systemStats", _readSystemStats()); }, 3000);
}

// ── Global error safety net ───────────────────────────────────────────────
// In Node.js v15+ an unhandled Promise rejection crashes the process.
// Async event handlers (e.g. streamController.on("stopped", async () => {...}))
// can throw even when they have inner try-catches — wrapping each one is
// defence-in-depth, but this global handler is the last resort so a single
// async exception can never take down the whole service.
process.on("unhandledRejection", (reason) => {
  console.error("⚠️  Unhandled Promise Rejection (service continuing):",
    reason?.stack || reason?.message || reason);
  // Do NOT call process.exit() — let systemd restart only on true crashes.
});

process.on("uncaughtException", (err) => {
  console.error("⚠️  Uncaught Exception (service continuing):", err.stack || err.message);
  // Do NOT exit — the watchdog will restart if the service truly hangs.
});

// Graceful shutdown — kill all child processes and exit within a hard deadline.
//
// systemd sends SIGTERM, waits TimeoutStopSec, then SIGKILLs everything.
// We must exit() before that deadline.  The strategy:
//   1. SIGKILL idle preview GStreamer children synchronously (they are the
//      heaviest processes and don't need graceful teardown).
//   2. Ask Puppeteer/Chrome to close gracefully (best-effort, 3 s budget).
//   3. pkill any surviving Chrome processes as a nuclear fallback.
//   4. Hard deadline: force process.exit(0) after 7 s regardless of what
//      async operations are still pending.  TimeoutStopSec=10 in the service
//      file gives us a 3 s margin before systemd's SIGKILL.
async function _gracefulShutdown() {
  console.log("🛑 Shutting down — killing child processes...");
  // Queued, not awaited: the shutdown budget is 7s and belongs to the media
  // processes. The send either makes it out or it doesn't.
  alerts.sendAlert({
    eventClass: "service",
    subject: "Camera service stopping",
    detail: "The service received a shutdown signal (restart, update, reboot or power down).",
    key: "service-stopping",
    force: true,
  });

  // ── Step 1: kill idle preview GStreamer processes immediately ──
  // These are gst-launch-1.0 children spawned by startPersistentIdlePreview().
  // They hold V4L2 and RTMP resources and must die before the process exits.
  for (const proc of [currentIdlePreviewProcess, currentIdlePreviewProcess2]) {
    if (proc && !proc.killed) {
      try { process.kill(-proc.pid, "SIGKILL"); } catch (_) {}  // process group
      try { proc.kill("SIGKILL"); }               catch (_) {}  // direct
    }
  }

  // HDMI output daemon: SIGTERM makes it let go of the display.
  hdmiOutput.stop();

  // ── Step 2: finalize recordings + stop Puppeteer (concurrent, 3 s budget) ──
  // These are independent, and the two must share one budget rather than take
  // 3 s each: step 3's pkill needs 2 s and the hard deadline below is 7 s, so
  // running them in series would overshoot and force the exit(1) path.
  //
  // allSettled, not all: a Chrome teardown that rejects must not abandon the
  // recording finalize (or vice versa). recordingManager caps its own wait at
  // 2.5 s, and its output is fragmented MP4, so even losing this race costs the
  // final fragment rather than the file.
  try {
    await Promise.race([
      Promise.allSettled([
        recordingManager.shutdown(),
        (async () => {
          if (puppeteerOverlay)  await puppeteerOverlay.stop();
          if (puppeteerOverlay2) await puppeteerOverlay2.stop();
        })(),
      ]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch (_) { /* ignore — we're shutting down */ }

  // ── Step 3: nuclear pkill for any surviving Chrome/Chromium children ──
  try {
    execSync(
      'pkill -SIGKILL -f "chromium-browser/chrome" 2>/dev/null; ' +
      'pkill -SIGKILL -f chromium 2>/dev/null; true',
      { shell: true, timeout: 2000 }
    );
  } catch (_) { /* pkill not found or no processes */ }

  console.log("✅ Shutdown complete");
  process.exit(0);
}

// Hard deadline: if _gracefulShutdown() somehow hangs past 7 s, exit anyway.
// TimeoutStopSec=10 in the service file gives us a 3 s buffer before systemd
// SIGKILLs the entire cgroup.
function _startShutdown() {
  // Close the BLE socket first and synchronously: the daemon notices straight
  // away, starts answering UNAVAILABLE, and a phone sees an honest error
  // instead of a request that never comes back.
  try { if (bleBridge) bleBridge.stop(); } catch (_) { /* shutting down */ }
  setTimeout(() => {
    console.error("⚠️  Shutdown deadline exceeded — forcing exit");
    process.exit(1);
  }, 7000).unref();   // .unref() so the timer doesn't prevent a clean exit
  _gracefulShutdown().catch(() => process.exit(1));
}

process.on("SIGINT",  _startShutdown);
process.on("SIGTERM", _startShutdown);