const { spawn, exec } = require("child_process");
const { promisify } = require("util");
const execAsync = promisify(exec);
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const tsTimestamps = require("./tsTimestamps");
const audioFilter = require("./audioFilter");
const { hdmiTapSocket } = require("./hdmiOutput");
const { MEDIAMTX_AUTH } = require("./mediamtxApi");

// Audio level meter (web UI). astats measures each audio frame (~21 ms at
// 48 kHz) and ametadata prints the result to fd 3, a pipe _spawnAudioFfmpeg()
// opens and reads. Peak and RMS per channel only — the full astats set is
// dozens of values per frame. Both filters only read, so the audio that
// reaches the encoder is untouched.
const AUDIO_METER_FILTER =
  "astats=metadata=1:reset=1:measure_perchannel=Peak_level+RMS_level:measure_overall=none," +
  // pipe:3, not /dev/fd/3: Node hands a child a socket pair, not a pipe, and
  // open("/dev/fd/3") on a socket fails (ENXIO), while ffmpeg's pipe: writes the fd
  // directly. The colon is escaped TWICE (two backslashes at runtime): -af is
  // unescaped by the graph parser and again by the option parser, and with one
  // backslash ffmpeg wrote to a file named "pipe" in the working directory.
  // direct=1 flushes every frame: without it ffmpeg buffers 32 KB and the
  // meter arrived in bursts 3-4 s apart (measured).
  "ametadata=mode=print:direct=1:file=pipe\\\\:3";
// ~15 updates a second: smooth enough to bounce, and the browser animates in
// between. Each update carries the LOUDEST values since the last one, so a
// transient between updates is never lost.
const AUDIO_METER_INTERVAL_MS = 66;

// ── Stream keys ──────────────────────────────────────────────────────────────
/**
 * A push destination with its stream key masked: the scheme, host and
 * application stay (they are what a connection error is usually about), the
 * last path segment does not.
 *
 * For YouTube, Facebook or a restreamer, that last segment IS the credential —
 * anyone holding it can broadcast to the venue's channel. It has no place in a
 * message that gets shown, copied into a support ticket or pasted into a chat.
 */
function redactStreamKey(destination) {
  const dest = String(destination || "").trim();
  if (!dest) return "(none set)";
  const m = dest.match(/^(\w+:\/\/[^/]+)(\/.*)?$/);
  if (!m) return dest;
  const segments = (m[2] || "").split("/").filter(Boolean);
  if (segments.length < 2) return dest;          // no key to hide
  const key = segments[segments.length - 1];
  const shown = key.length > 4 ? `${key.slice(0, 2)}${"•".repeat(6)}` : "••••••";
  return `${m[1]}/${segments.slice(0, -1).join("/")}/${shown}`;
}

// ── MPEG-TS PTS extractor ────────────────────────────────────────────────────
// Scans a raw MPEG-TS buffer and returns the first PTS value found in any PES
// packet, converted from 90 kHz ticks to seconds. Returns null if no PTS is
// found (e.g. the chunk contains only PAT/PMT/adaptation-only packets).
//
// Available for diagnostics / future use (e.g. logging the GStreamer running_time
// at ffmpeg spawn time).  Not used in the main sync path — both audio and video
// use -use_wallclock_as_timestamps 1 (av_gettime) for rate alignment.
function extractMpegtsPts(buf) {
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) continue;                    // MPEG-TS sync byte

    const payloadStart = (buf[i + 1] >> 6) & 1;       // payload_unit_start_indicator
    if (!payloadStart) continue;

    const adaptCtrl = (buf[i + 3] >> 4) & 0x3;
    if ((adaptCtrl & 1) === 0) continue;               // no payload in this packet

    // Skip adaptation field if present (adaptation_field_length at byte [i+4])
    let pOff = i + 4;
    if (adaptCtrl & 2) pOff += 1 + buf[i + 4];

    // Verify PES start code: 0x000001
    if (buf[pOff] !== 0x00 || buf[pOff + 1] !== 0x00 || buf[pOff + 2] !== 0x01) continue;

    // PTS_DTS_flags are in byte 7 of the PES header (bits 7-6)
    if (pOff + 13 >= buf.length) continue;
    const ptsDtsFlags = (buf[pOff + 7] >> 6) & 0x3;
    if (ptsDtsFlags < 2) continue;                     // no PTS field

    // PTS is encoded across bytes [pOff+9 … pOff+13] in 5-byte MPEG-TS notation
    const p = pOff + 9;
    const pts =
      ((buf[p]     & 0x0E) >>> 1) * 0x40000000 +      // PTS[32:30] × 2³⁰
       (buf[p + 1]        ) * 0x400000    +            // PTS[29:22] × 2²²
      ((buf[p + 2] & 0xFE) >>> 1) * 0x8000   +        // PTS[21:15] × 2¹⁵
       (buf[p + 3]        ) * 0x80         +           // PTS[14: 7] × 2⁷
      ((buf[p + 4] & 0xFE) >>> 1);                     // PTS[ 6: 0]

    return pts / 90000; // 90 kHz → seconds
  }
  return null;
}

class StreamController extends EventEmitter {
  constructor(cameraDevice = "/dev/video0", options = {}) {
    super();
    this.cameraDevice = cameraDevice;
    // Stream identity — 1 or 2.  Drives config file names, MediaMTX paths, and ports.
    this.streamId = options.streamId || 1;
    // PID of the sibling camera's active ffmpegProcess that must NOT be killed
    // during audio device cleanup.  Set by server.js in the "preparing" handler
    // before _killAudioDeviceProcesses() runs, so we never tear down the other
    // camera's hybrid-audio process when both cameras are streaming concurrently.
    this.protectedAudioPid = null;

    // Derived per-stream paths / ports based on streamId
    // Camera 1: /live, /preview, SRT :8891
    // Camera 2: /live2, /preview2, SRT :8892
    this.rtspPath       = this.streamId === 2 ? "/live2"    : "/live";
    this.previewPath    = this.streamId === 2 ? "/preview2" : "/preview";
    this.srtDefaultPort = this.streamId === 2 ? 8892       : 8891;
    // Per-camera overlay PNG so both cameras can have independent graphics overlays.
    // Overlay PNGs live on /dev/shm (RAM tmpfs), NOT /tmp — on these appliances
    // /tmp is on the eMMC/SSD, so writing a full-res PNG every few seconds
    // (Chromium screenshot) and re-reading it in the GStreamer pipeline shows up
    // as steady iowait + periodic CPU spikes. /dev/shm keeps the whole hand-off
    // in memory with zero disk I/O.
    this.pngOverlayPath = this.streamId === 2
      ? "/dev/shm/graphics-overlay-2.png"
      : "/dev/shm/graphics-overlay.png";

    // Active input source — updated via setInputSource() when the user switches in the UI.
    this.inputSource = { type: "usb", device: cameraDevice, rtspUrl: "", rtmpUrl: "", ndiName: "" };
    // Detected at startup by cameraController.detectCaptureFormat().
    // 'mjpeg' → image/jpeg ! jpegparse ! <decoder> (mppjpegdec on Rockchip, jpegdec elsewhere)
    // 'yuyv'  → video/x-raw,format=YUYV ! videoconvert (software convert, YUYV-only cameras)
    this.captureFormat = 'mjpeg';
    this.gstProcess = null;
    // Wall-clock capture time of the muxer's first frame, announced by the
    // GStreamer pipeline. Half of the A/V alignment; the other half is read
    // from the video pipe itself. Reset on every start.
    this._avsyncEpochNs = null;
    // PTS the muxer gave that same frame, in seconds on the MPEG-TS timeline.
    this._avsyncVideoStartSec = 0;
    // How far the audio filter holds sound back, when one is in the chain.
    this._audioFilterLatencySec = 0;
    this.ffmpegProcess = null; // Separate ffmpeg process for SRT+audio hybrid
    this.isStreaming = false;
    // Intent flag: true only while an explicit stopStream() is in flight.  The
    // GStreamer 'close' handler emits 'stopped' for BOTH a deliberate stop and a
    // pipeline that died on its own (camera dropped off the USB bus, encoder
    // crash), and the two are otherwise indistinguishable to listeners.  Set
    // here rather than inferred from streamConfig.autoStart because stopStream()
    // only clears autoStart ~2.5s after the close event has already fired.
    this._stopRequested = false;
    this._fpsInterval = null;
    this.captureFramerate = null;   // set per start by _clampFramerateToCamera()
    this._bitrateInterval = null;
    // Separate config file per stream so each camera persists its own settings.
    this.configFile = path.join(__dirname, this.streamId === 2 ? "stream-config-2.json" : "stream-config.json");

    // Default configuration
    const defaultConfig = {
      protocol: "rtsp", // 'rtsp' (RTSP server via MediaMTX), 'srt', or 'rtmp'
      destination: "",
      width: 1920,
      height: 1080,
      framerate: 30,
      bitrate: 2000000, // 2 Mbps — the fleet default (2026-12-24): delivery is a pull over the venue's uplink
      encoder: "mpph264enc", // Rockchip MPP hardware encoder (Orange Pi 5 / RK3588)
      codec: "h264", // 'h264' or 'h265' — h265 not supported with RTMP
      // Keyframe (IDR) interval in SECONDS — converted to a frame count against the
      // configured framerate at pipeline-build time. Trade-off: shorter means a new
      // RTSP/SRT reader gets its first picture sooner, longer means more of the
      // bitrate goes to detail instead of re-sending whole frames.
      keyframeInterval: 1,
      autoStart: false, // Auto-start streaming on server startup
      // Overlay settings
      overlayEnabled: true,
      overlayType: "text", // 'text' or 'url'
      overlayText: "DigitalPool",
      showTimestamp: true,
      overlayUrl: "",
      overlayZoom: 100, // Zoom level for remote overlay page (50-200%)
      remoteOverlayEnabled: false, // Enable remote overlay (Puppeteer screenshot)
      timestampPosition: "bottom-right",
      titlePosition: "bottom-left",
      overlayFontSize: 12, // Default font size for overlays
      overlayColor: "white",
      overlayBackground: "transparent",
      overlayBackgroundOpacity: 70,
      // Per-element formatting
      titleFontSize: 12,
      titleColor: "white",
      titleBackground: "transparent",
      timestampFontSize: 6,
      timestampColor: "white",
      timestampBackground: "transparent",
      // Legacy fields
      timestampFormat: "%Y-%m-%d %H:%M:%S",
      logoPath: "", // Path to logo image overlay
      // Audio settings
      audioEnabled: true,      // Include audio in stream
      audioSource: "video",    // "video" = use embedded source audio; "external" = ALSA device
      audioDevice: "", // ALSA device used when audioSource === "external"; "" = auto-detect at start
      // Background-music suppression (see audioFilter.js). A/V sync is NOT a
      // setting: video now carries its capture time, so the two streams line up
      // on their own — see _avsyncAlignment().
      audioFilter: true,       // Remove sustained sound (music) and keep the room's transients
      audioFilterStrength: 1.0, // 0 = bypass (dry), 1 = the full separation
      // Skia graphics overlay
      skiaGraphicsEnabled: false, // Enable Skia graphics overlay
      skiaGraphicsPort: 8556, // Port where Skia graphics server is running
      skiaGraphicsAlpha: 1.0, // Opacity of graphics overlay (0.0-1.0)
      // Video orientation (for upside-down or mirrored camera mounting)
      flipHorizontal: false, // Mirror video left-to-right
      flipVertical: false,   // Flip video upside-down
      panInverted: false,    // Invert pan direction (some cameras have reversed motor polarity)
      // Minutes of PTZ inactivity after which the camera returns to its saved
      // home position; 0 disables it. Enforced in server.js (armAutoHome), which
      // also requires a saved home position and a PTZ-capable USB camera.
      autoHomeMinutes: 2,
      // Seconds without published data before the watchdog tears the pipeline
      // down and lets auto-resume rebuild it; 0 disables the check.
      stallTimeoutSeconds: 45,
      // YouTube Live settings
      youtubeStreamKey: "", // YouTube stream key (stored locally, used to build RTMP destination)
    };

    // Load config from file, merging with defaults to fill in any missing fields
    const savedConfig = this.loadConfig();
    if (savedConfig) {
      this.streamConfig = { ...defaultConfig, ...savedConfig };
    } else {
      this.streamConfig = defaultConfig;
      // Save defaults so a config file always exists
      this.saveConfig();
    }
  }

  /**
   * Update the active input source used by all pipeline builders.
   * Call this whenever the user switches from USB to RTSP (or back) in the UI.
   */
  setInputSource(source) {
    this.inputSource = { ...source };
    if (source.type === "usb" && source.device) {
      this.cameraDevice = source.device;
    }
    let sourceDetail = "";
    if (source.type === "rtsp") sourceDetail = " → " + source.rtspUrl;
    else if (source.type === "rtmp") sourceDetail = " → " + source.rtmpUrl;
    else if (source.type === "ndi") sourceDetail = " → " + (source.ndiName || "(no name)");
    else sourceDetail = " → " + this.cameraDevice;
    console.log(`📷 StreamController input source updated: ${source.type}${sourceDetail}`);
  }

  /**
   * Initialize and auto-start if configured
   */
  async initialize() {
    // Auto-detect encoder: if the configured encoder is not available on this
    // hardware, switch to the best available one and persist the change.
    // This lets the same codebase run on RK3588 (mpph264enc) and Intel N97
    // (vaapih264enc) without any manual config editing.
    await this._autoDetectEncoder();

    if (this.streamConfig.autoStart) {
      console.log("🚀 Auto-starting stream on server startup...");
      // Wait a moment for the system to be ready
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const result = await this.startStream();
      if (result.success) {
        console.log("✅ Auto-start successful");
      } else {
        console.error("❌ Auto-start failed:", result.error);
      }
    }
  }

  /**
   * Check whether the configured encoder plugin is present on this machine.
   * If it is missing, run full encoder detection and update streamConfig.encoder
   * to the best available option, then persist the change.
   *
   * Rockchip RK3588      → mpph264enc      (Rockchip MPP GStreamer plugin)
   * Intel N97 / iGPU    → vaapih264enc    (gstreamer1.0-vaapi)
   * Software             → x264enc
   */
  async _autoDetectEncoder() {
    const configured = this.streamConfig.encoder || "mpph264enc";

    const available = await new Promise((resolve) => {
      const check = spawn("gst-inspect-1.0", [configured]);
      check.on("close", (code) => resolve(code === 0));
      check.on("error", () => resolve(false));
    });

    if (available) {
      console.log(`✅ Encoder "${configured}" confirmed available on this hardware`);
      return;
    }

    console.log(`⚠️  Configured encoder "${configured}" not found — running hardware detection…`);
    const result = await StreamController.testGStreamer();

    if (result.success && result.encoder !== configured) {
      console.log(`🔧 Auto-switching encoder: ${configured} → ${result.encoder} (${result.message})`);
      this.streamConfig.encoder = result.encoder;
      this.saveConfig();
    } else if (!result.success) {
      console.error("❌ No GStreamer encoder found — streaming will fail:", result.error);
    }
  }

  /**
   * Return the GStreamer JPEG decoder element name appropriate for the
   * active encoder family.
   *
   * Rockchip (mpph264enc / mpph265enc) → mppjpegdec (MPP hardware JPEG decode)
   * Intel VA-API (vah264enc / vah265enc) → vajpegdec (Intel VA-API hardware JPEG decode)
   *   Same gstreamer1.0-plugins-bad va plugin as vah264enc; no jpegparse needed.
   *   Hardware decode cuts CPU by ~4x vs software jpegdec at 1080p@60fps.
   * Everything else (vaapih264enc legacy, x264enc) → jpegdec (software)
   *
   * @param {string} [encoder] - encoder name; falls back to this.streamConfig.encoder
   * @returns {string} GStreamer element name
   */
  _getJpegDecoder(encoder) {
    const enc = encoder || this.streamConfig.encoder || "mpph264enc";
    if (enc.startsWith("mpp")) return "mppjpegdec";
    if (enc === "vah264enc" || enc === "vah265enc") return "vajpegdec";
    return "jpegdec";
  }

  /**
   * Load configuration from JSON file
   */
  loadConfig() {
    try {
      if (fs.existsSync(this.configFile)) {
        const data = fs.readFileSync(this.configFile, "utf8");
        const config = JSON.parse(data);
        console.log("✅ Loaded stream config from file:", this.configFile);
        return config;
      }
    } catch (error) {
      console.error("❌ Error loading config file:", error.message);
    }
    return null;
  }

  /**
   * Save configuration to JSON file
   */
  saveConfig() {
    try {
      fs.writeFileSync(
        this.configFile,
        JSON.stringify(this.streamConfig, null, 2),
        "utf8",
      );
      console.log("✅ Saved stream config to file:", this.configFile);
      return true;
    } catch (error) {
      console.error("❌ Error saving config file:", error.message);
      return false;
    }
  }

  /**
   * Card index → card id ("Lite", "SE", "Device_1") from /proc/asound/cards.
   * @returns {Map<number, string>}
   */
  static alsaCardIds() {
    const ids = new Map();
    try {
      const text = fs.readFileSync("/proc/asound/cards", "utf8");
      for (const m of text.matchAll(/^\s*(\d+)\s+\[([^\]\s]+)\s*\]/gm)) ids.set(Number(m[1]), m[2]);
    } catch (_) { /* no ALSA */ }
    return ids;
  }

  /**
   * The audio device setting, in the form that follows the device.
   *
   * ALSA numbers USB sound cards in the order they appear, so "plughw:2,0" is
   * whatever card happened to come up third — after a reboot or a re-plug it
   * can be another device or nothing. The card's id ("Lite" for an OBSBOT
   * Tiny 2 Lite, "SE" for a Tiny SE, "Device" for a C-Media dongle) stays with
   * the device, so a setting saved as "plughw:CARD=Lite,DEV=0" keeps meaning
   * that mic. Two cards of the same model get "Lite" and "Lite_1" in the order
   * they appear, so between identical models it can still swap.
   *
   *   "plughw:2,0"            → "plughw:CARD=Lite,DEV=0"  (card 2 present now)
   *   "plughw:9,0"            → "plughw:9,0"              (no card 9: left as is)
   *   "plughw:CARD=Lite,DEV=0"→ unchanged
   *   ""                      → ""                        (auto-detect at start)
   *   anything else           → null                      (not a device name we use)
   *
   * Validating here matters: the setting reaches arecord, ffmpeg and the
   * GStreamer script's argument list.
   *
   * @param {string} device
   * @returns {string|null}
   */
  static normaliseAlsaDevice(device) {
    if (device === undefined || device === null || device === "") return "";
    const s = String(device).trim();
    const num = s.match(/^(plug)?hw:(\d+)(?:,(\d+))?$/);
    if (num) {
      const id = StreamController.alsaCardIds().get(Number(num[2]));
      return id ? `${num[1] || ""}hw:CARD=${id},DEV=${num[3] || 0}` : s;
    }
    if (/^(plug)?hw:CARD=[A-Za-z0-9_-]+(,DEV=\d+)?$/.test(s)) return s;
    return null;
  }

  /** "plughw:CARD=<id>,DEV=<dev>" for card number N, or plughw:N,dev if it has no id. */
  static alsaDeviceForCard(card, dev = 0) {
    return StreamController.normaliseAlsaDevice(`plughw:${card},${dev}`) || `plughw:${card},${dev}`;
  }

  /** Card index of an ALSA device string (by number or by id), or null. */
  static alsaCardIndex(device) {
    if (!device) return null;
    const byNum = String(device).match(/^(?:plug)?hw:(\d+)/);
    if (byNum) return Number(byNum[1]);
    const byName = String(device).match(/CARD=([^,\s]+)/);
    if (!byName) return null;
    for (const [idx, id] of StreamController.alsaCardIds()) if (id === byName[1]) return idx;
    return null;
  }

  /**
   * Probe ALSA for capture devices and return the first valid plughw string,
   * or null if none are found.  Used to auto-correct a bad audioDevice setting.
   */
  async _detectAlsaCaptureDevice() {
    return new Promise((resolve) => {
      const proc = spawn("aplay", ["-l"], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      proc.stdout.on("data", (d) => { out += d.toString(); });
      proc.on("close", () => {
        // "aplay -l" lists playback cards; we need capture → use "arecord -l"
        resolve(null); // placeholder; real logic below uses arecord
      });
      proc.on("error", () => resolve(null));
    }).then(() => new Promise((resolve) => {
      const proc = spawn("arecord", ["-l"], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      proc.stdout.on("data", (d) => { out += d.toString(); });
      proc.on("close", () => {
        // Example line: "card 2: Device [USB PnP Sound Device], device 0: ..."
        const m = out.match(/card\s+(\d+):.*device\s+(\d+):/i);
        if (m) {
          resolve(StreamController.alsaDeviceForCard(m[1], m[2]));
        } else {
          resolve(null);
        }
      });
      proc.on("error", () => resolve(null));
    }));
  }

  /**
   * Resolve an ALSA capture device string ("plughw:0,0", "hw:CARD=Device,DEV=0")
   * to the sample rate and channel count ffmpeg should ask for.
   *
   * Why this is not a constant: the rate ffmpeg requests must be one the hardware
   * actually offers.  ALSA's plug plugin resamples between *supported* rates, but
   * `snd_pcm_hw_params` still returns EINVAL when the requested rate is outside
   * the endpoint's advertised set — ffmpeg then reports
   *   "cannot set parameters (Invalid argument)" → "Error opening input" → exit 251
   * and, in hybrid mode, takes the whole stream down with it.  A hardcoded 32 kHz
   * (the OBSBOT Tiny SE's native rate) does exactly that on a C-Media USB PnP
   * dongle, which offers only 48000/44100.
   *
   * Reads /proc/asound/card<N>/stream0 — present for USB-Audio cards, which is
   * what every mic on these builds is.  Returns null when the card is not a USB
   * card or the file cannot be parsed; the caller then omits -ar/-ac and lets
   * ffmpeg negotiate with the device.
   *
   * @param {string} device ALSA device string from streamConfig.audioDevice
   * @returns {{rate: number, channels: number}|null}
   */
  _detectAlsaCaptureParams(device) {
    try {
      if (!device) return null;

      // Card index: "plughw:0,0" / "hw:1" give it directly; "hw:CARD=Device"
      // needs a name lookup in /proc/asound/cards ("  0 [Device         ]: ...").
      const cardIdx = StreamController.alsaCardIndex(device);
      if (cardIdx === null) return null;

      const streamFile = `/proc/asound/card${cardIdx}/stream0`;
      if (!fs.existsSync(streamFile)) return null;

      // The file lists Playback: and Capture: sections, each with one block per
      // USB altsetting.  Take the Capture section only — a headset's playback
      // endpoint often supports rates its mic does not.
      const text = fs.readFileSync(streamFile, "utf8");
      const capture = text.split(/^Capture:$/m)[1];
      if (!capture) return null;
      const section = capture.split(/^Playback:$/m)[0];

      const rates = new Set();
      for (const line of section.split("\n")) {
        const m = line.match(/^\s*Rates:\s*(.+)$/);
        if (!m) continue;
        // "48000, 44100" (discrete) or "8000 - 48000" (continuous range)
        const range = m[1].match(/^(\d+)\s*-\s*(\d+)$/);
        if (range) {
          // Continuous: anything in [lo, hi] is legal, so keep our preference.
          const [lo, hi] = [Number(range[1]), Number(range[2])];
          for (const r of [48000, 44100, 32000]) if (r >= lo && r <= hi) rates.add(r);
          rates.add(hi);
        } else {
          for (const r of m[1].split(/[,\s]+/)) if (/^\d+$/.test(r)) rates.add(Number(r));
        }
      }
      let channels = 0;
      for (const line of section.split("\n")) {
        const m = line.match(/^\s*Channels:\s*(\d+)/);
        if (m) channels = Math.max(channels, Number(m[1]));
      }
      const formats = [];
      for (const line of section.split("\n")) {
        const m = line.match(/^\s*Format:\s*(\S+)/);
        if (m && !formats.includes(m[1])) formats.push(m[1]);
      }
      if (rates.size === 0) return null;

      // 48 kHz first: it is what the AAC encoder resamples to anyway
      // (-af aresample=48000), so picking it avoids a conversion entirely.
      const rate = [48000, 44100, 32000].find((r) => rates.has(r))
        || Math.max(...rates);

      // A "plughw:" device converts channel counts for us (mono mic → stereo,
      // or a downmix), so asking for 2 is always safe there and gives every
      // destination the stereo track it expects.  A raw "hw:" device does no
      // conversion and must be asked for exactly what it has.
      const isPlug = /^plug/.test(device);
      const devMatch = device.match(/^(?:plug)?hw:\d+,(\d+)/) || device.match(/DEV=(\d+)/);
      return {
        rate,
        channels: isPlug ? 2 : (channels || 2),
        // What the hardware itself has — for the shared input, which opens the
        // card raw and must ask for exactly this. See _sharedAlsaDevice().
        card: Number(cardIdx),
        dev: devMatch ? Number(devMatch[1]) : 0,
        hwChannels: channels || 2,
        format: formats.includes("S16_LE") ? "S16_LE" : (formats[0] || "S16_LE"),
      };
    } catch (_) {
      return null;
    }
  }

  /**
   * The name to open a USB sound card by so BOTH cameras can record from it.
   *
   * A sound card can be opened by one program at a time, so the second camera
   * on a shared mic used to find it busy and stream silence. ALSA's dsnoop
   * plugin opens the card once and hands the same samples to every program
   * that opens it through the plugin. `dpshare` (audio/60-dp-share.conf,
   * installed by migrations/0042) is dsnoop under a plug, so each reader still
   * gets the rate and channel count it asks for.
   *
   * The card is opened at its own format, rate and channel count (dsnoop does
   * no conversion; the plug above it does), and each card gets its own
   * shared-memory key: ALSA's built-in dsnoop uses ONE key for every card, so
   * Cam1 on one card and Cam2 on another would join each other's audio.
   *
   * Both cameras must end up with the same name for the same card, which they
   * do: everything in it comes from the card itself, not from the camera.
   *
   * Returns null — open the device as configured, unshared, as before — when
   * the plugin is not installed (box without 0042), the card is not a USB card
   * we could read, or DP_ALSA_SHARE=0.
   *
   * @param {string} device ALSA device string from streamConfig.audioDevice
   * @param {object} [params] _detectAlsaCaptureParams(device), if already read
   * @returns {string|null}
   */
  _sharedAlsaDevice(device, params) {
    if (process.env.DP_ALSA_SHARE === "0") return null;
    if (!fs.existsSync(StreamController.ALSA_SHARE_CONF)) return null;
    const p = params || this._detectAlsaCaptureParams(device);
    if (!p || !Number.isInteger(p.card) || !/^[A-Z0-9_]+$/.test(p.format)) return null;
    const ipc = StreamController.ALSA_SHARE_IPC_BASE + p.card * 32 + p.dev;
    return `dpshare:CARD=${p.card},DEV=${p.dev},FORMAT=${p.format},` +
      `RATE=${p.rate},CHANNELS=${p.hwChannels},IPC=${ipc}`;
  }

  /**
   * Given a V4L2 video device path (e.g. /dev/video0), locate the ALSA capture
   * device that shares the same USB bus port and return its plughw: string.
   *
   * Strategy: udevadm resolves each device to a sysfs path like
   *   /devices/platform/fc880000.usb/usb3/3-1/3-1:1.0/video4linux/video0
   * The USB device (port 3-1) is the ancestor two levels above the interface
   * (3-1:1.0).  Any ALSA card whose sysfs path starts with that same USB device
   * path belongs to the same physical USB device — i.e., this camera's mic.
   *
   * Returns null if udevadm is unavailable, the device path is unexpected, or
   * no matching audio card is found.
   */
  async _detectAlsaForVideoDevice(videoDevice) {
    try {
      // Get the sysfs path for the V4L2 device
      const { stdout: raw } = await execAsync(
        `udevadm info --query=path --name=${videoDevice} 2>/dev/null`,
        { timeout: 3000 }
      );
      const videoSysPath = raw.trim();

      // Extract the USB device path (strip the interface suffix and below).
      // e.g., /devices/.../usb3/3-1/3-1:1.0/video4linux/video0
      //   USB device path → /devices/.../usb3/3-1
      const m = videoSysPath.match(/^(.*\/usb\d+\/\d+-[\d.]+)\//);
      if (!m) return null;
      const usbDevPath = m[1];

      // Scan /sys/class/sound/cardN entries for one on the same USB device
      const { stdout: sndList } = await execAsync(
        "ls /sys/class/sound/ 2>/dev/null", { timeout: 2000 }
      );
      const cardDirs = sndList.trim().split("\n").filter((d) => /^card\d+$/.test(d));

      for (const cardDir of cardDirs) {
        const cardNum = cardDir.replace("card", "");
        try {
          const { stdout: cardRaw } = await execAsync(
            `udevadm info --query=path /sys/class/sound/${cardDir} 2>/dev/null`,
            { timeout: 2000 }
          );
          if (cardRaw.trim().startsWith(usbDevPath)) {
            return StreamController.alsaDeviceForCard(cardNum, 0);
          }
        } catch { /* card may not expose a udevadm path — skip */ }
      }
      return null;
    } catch {
      return null; // udevadm not installed or device not yet enumerated
    }
  }

  /**
   * Start streaming with current configuration
   */
  /**
   * @param {object} config  stream settings to merge before starting
   * @param {object} [opts]
   * @param {boolean} [opts.skipEntitlementCheck]  the caller already ran the
   *   user-facing gate (which knows about the dpadmin support bypass), so do not
   *   re-run it here.  Everything else — autoStart on boot, the USB-reset
   *   restore, the stall watchdog's auto-resume — has no user behind it and IS
   *   checked, so a lapsed subscription cannot come back through a side door.
   */
  async startStream(config = {}, opts = {}) {
    if (this.isStreaming) {
      return { success: false, error: "Stream already running" };
    }

    if (!opts.skipEntitlementCheck && typeof this.startGate === "function") {
      // The protocol being requested matters, so check against the merged view
      // rather than what is currently saved.
      let refusal = null;
      try { refusal = this.startGate({ ...this.streamConfig, ...config }); }
      catch (e) { console.warn(`⚠️  [Cam${this.streamId}] entitlement gate failed open:`, e.message); }
      if (refusal) {
        console.log(`⛔ [Cam${this.streamId}] Start refused: ${refusal.error}`);
        return { success: false, ...refusal };
      }
    }

    // New run — any stop intent from the previous one is spent.
    this._stopRequested = false;

    // Merge config
    this.streamConfig = { ...this.streamConfig, ...config };

    // 'youtube' and 'facebook' are UI-only aliases — normalize to 'rtmp' so
    // every pipeline branch (protocol checks, ffmpeg hybrid, getStatus) works.
    if (this.streamConfig.protocol === "youtube" ||
        this.streamConfig.protocol === "facebook") {
      this.streamConfig.protocol = "rtmp";
    }

    // For RTMP, destination is optional (defaults to local MediaMTX)
    // For SRT server mode, destination is not needed (device acts as server)

    // Clamp the requested framerate to what the USB camera can actually deliver
    // at the configured resolution/format.  A stale saved config or an auto-start
    // (which runs before any UI capability check) could otherwise request e.g.
    // 60 fps on a 30-fps-only camera, and v4l2src fails the whole pipeline with
    // "not-negotiated (-4)".  Better to start at the closest supported rate.
    if (this.inputSource.type === "usb") {
      await this._clampFramerateToCamera();
    }

    try {
      // Emit "preparing" FIRST — before killing any processes.
      //
      // The "preparing" handler in server.js sets isRestartInProgress[camIdx] = true
      // synchronously (before its first await), then kills the idle preview via
      // _killIdlePreviewForCamera().  This ordering is critical:
      //
      //   OLD order (bug): _killCameraProcesses() → idle preview close event fires →
      //     isRestartInProgress still false → close handler restarts idle preview →
      //     new idle preview grabs /dev/videoN → GStreamer fails "Device busy".
      //
      //   NEW order (fix): emit("preparing") → isRestartInProgress = true (sync) →
      //     _killCameraProcesses() → idle preview close event fires →
      //     isRestartInProgress = true → close handler does NOT restart → ✓
      //
      // The 1500 ms window also lets the PNG overlay be generated before GStreamer starts.
      await new Promise((resolve) => {
        this.emit("preparing");
        // Give event handlers time to complete (idle preview kill + PNG generation)
        setTimeout(resolve, 1500);
      });

      // Kill any ffmpeg processes using the camera device
      console.log("Checking for processes using camera device...");
      await this._killCameraProcesses();

      // Kill any processes holding ALSA audio capture devices.
      // Required when audio is enabled: a stale ffmpeg from a previous hybrid-mode
      // run may still hold plughw:X,0 open.
      if (this.streamConfig.audioEnabled) {
        await this._killAudioDeviceProcesses();
      }

      // Kill any process using port 8555 (legacy TCP preview server — Camera 1 only).
      // Camera 2 does not use port 8555 so skipping this prevents interfering with
      // an unrelated process that happens to be on that port.
      if (this.streamId === 1) {
        console.log("🔍 [Cam1] Checking for processes using port 8555...");
        await this._killPortProcess(8555);
        console.log("✅ [Cam1] Port 8555 cleanup complete");
      }

      // Create HLS directory for preview stream
      const fs = require("fs");
      const hlsDir = "/tmp/stream";
      if (!fs.existsSync(hlsDir)) {
        fs.mkdirSync(hlsDir, { recursive: true });
        console.log("📁 Created HLS directory:", hlsDir);
      } else {
        // Clean old segments
        const files = fs.readdirSync(hlsDir);
        files.forEach((file) => {
          fs.unlinkSync(`${hlsDir}/${file}`);
        });
        console.log("🧹 Cleaned old HLS segments");
      }

      // Short buffer after _killCameraProcesses() confirms the device is free.
      // The poll loop inside _killCameraProcesses() already waits for the kernel
      // to release the v4l2 device, so only a small grace period is needed here.
      console.log("⏳ Waiting for resources to be released...");
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Auto-detect the ALSA capture device for USB cameras when using the
      // camera's built-in mic (audioSource !== "external").  This correlates
      // the V4L2 video device to its onboard audio card via the shared USB bus
      // path reported by udevadm.  The result is written to streamConfig so
      // both _buildGStreamerPipeline() and the ffmpeg hybrid audio section
      // below pick it up without needing separate detection calls.
      // When detection fails (udevadm unavailable, unexpected sysfs layout),
      // the previously configured audioDevice is used as a fallback.
      //
      // Only when no device has been chosen.  For a USB input the UI hides the
      // "Audio From" selector (audioSource stays "video") and offers the ALSA
      // device picker instead — so the picker IS the user's choice, and
      // re-detecting over it would discard it on every start.  An explicitly
      // configured device is therefore left alone; "" keeps its documented
      // meaning of "auto-detect at start".  A device that has gone stale (card
      // renumbered, dongle unplugged) is still repaired downstream by the
      // pre-spawn ALSA probe, which rescans on "No such file"/"Invalid card".
      if (
        this.streamConfig.audioEnabled &&
        this.streamConfig.audioSource !== "external" &&
        this.inputSource.type === "usb" &&
        !this.streamConfig.audioDevice
      ) {
        const detected = await this._detectAlsaForVideoDevice(this.cameraDevice);
        if (detected) {
          console.log(
            `🎤 [Cam${this.streamId}] Auto-matched audio: ${this.cameraDevice} → ${detected}`
          );
          this.streamConfig.audioDevice = detected;
        } else {
          // USB-bus correlation failed — typically because the camera has no
          // on-board mic (e.g. Minrray PTZ).  Fall through to a generic ALSA
          // capture scan so we still pick up *some* present device rather than
          // leaving the configured (potentially non-existent) value in place.
          const fallback = await this._detectAlsaCaptureDevice();
          if (fallback) {
            console.log(
              `🎤 [Cam${this.streamId}] No mic on ${this.cameraDevice} — falling back to first ALSA capture device: ${fallback}`
            );
            this.streamConfig.audioDevice = fallback;
          } else {
            console.log(
              `🎤 [Cam${this.streamId}] USB audio auto-detect failed and no ALSA capture device present — ` +
              `using configured: "${this.streamConfig.audioDevice || ""}"`
            );
          }
        }
      }

      const gstArgs = this._buildGStreamerPipeline();

      // ── Pre-spawn ALSA probe ─────────────────────────────────────────────────
      // Run the arecord existence/busy check BEFORE spawning GStreamer so the
      // probe never holds the device open at the same time as alsasrc.
      // --nonblock causes arecord to fail immediately (EBUSY) if the device is
      // already held; if the device is free arecord opens it and we SIGKILL it
      // after 200 ms so the device is released well before GStreamer enters PAUSED.
      //
      // This block is intentionally placed here — BEFORE the gstProcess spawn —
      // to close the race that caused "Device is being used by another application":
      // previously the probe ran inside `if (useFfmpegAudio)` AFTER the GStreamer
      // Python script had already been spawned, so GStreamer's alsasrc lost the race.
      // A setting saved by card number ("plughw:2,0", everything before
      // 2026-12-29) is rewritten by card id while that card is present, so
      // from here on it follows the device. See normaliseAlsaDevice().
      if (this.streamConfig.audioDevice) {
        const byId = StreamController.normaliseAlsaDevice(this.streamConfig.audioDevice);
        if (byId && byId !== this.streamConfig.audioDevice) {
          console.log(`🎤 [Cam${this.streamId}] Audio device "${this.streamConfig.audioDevice}" saved as "${byId}" so it follows the device`);
          this.streamConfig.audioDevice = byId;
          this.saveConfig();
        }
      }
      let _preProbeAudioDevice = this.streamConfig.audioDevice || "plughw:2,0";
      let _preProbeAudioDeviceBusy = false;
      // Sample rate / channel count ffmpeg will ask this device for — discovered,
      // never assumed.  See _detectAlsaCaptureParams(); null means "let ffmpeg
      // negotiate" (non-USB card, or /proc layout we do not recognise).
      let _preProbeAudioParams = null;
      // RTSP-protocol streams ALSO use the ffmpeg hybrid path when audioSource
      // is "video" on a USB cam (see useFfmpegAudio below), so the probe must
      // run for them too — otherwise a missing audioDevice goes straight to
      // ffmpeg's alsasrc which crashes the whole pipeline with EBADF/ENOENT.
      if (
        this.streamConfig.audioEnabled &&
        this.inputSource.type !== "rtsp" &&
        this.inputSource.type !== "rtmp" &&
        this.inputSource.type !== "ndi"
      ) {
        // Probe the card the way ffmpeg will open it. Through the shared input
        // the other camera already recording from this card is not "busy" —
        // only a program holding the card directly still is.
        const probeDevice = this._sharedAlsaDevice(_preProbeAudioDevice) || _preProbeAudioDevice;
        await new Promise((resolve) => {
          const check = spawn("arecord", ["-D", probeDevice, "--nonblock"], {
            stdio: ["ignore", "ignore", "pipe"],
          });
          // Kill the probe after 200 ms — enough time to detect EBUSY on a busy
          // device, but short enough that the device is free before GStreamer starts.
          const probeTimeout = setTimeout(() => {
            try { check.kill("SIGKILL"); } catch (_) {}
          }, 200);
          let checkErr = "";
          check.stderr.on("data", (d) => { checkErr += d.toString(); });
          check.on("close", async (chkCode) => {
            clearTimeout(probeTimeout);
            // chkCode === null means we killed it (SIGKILL) → device was accessible
            const killedByUs = chkCode === null;
            console.log(`🎤 [Cam${this.streamId}] pre-spawn ALSA probe "${probeDevice}" → exit ${chkCode}${checkErr ? " stderr: " + checkErr.trim() : ""}`);
            if (!killedByUs && chkCode !== 0) {
              const isBusy = checkErr.includes("Device or resource busy") || checkErr.includes("resource busy");
              // A card named by id that is not plugged in says "No such device"
              // ("Cannot get card index for <id>") rather than "No such file".
              const isMissing = checkErr.includes("No such file") || checkErr.includes("Invalid card") ||
                                checkErr.includes("No such device") || checkErr.includes("Cannot get card index");
              if (isBusy) {
                console.warn(`⚠️  [Cam${this.streamId}] Audio device "${_preProbeAudioDevice}" is busy — using silent audio fallback.`);
                _preProbeAudioDeviceBusy = true;
              } else if (isMissing) {
                console.warn(`⚠️  [Cam${this.streamId}] Audio device "${_preProbeAudioDevice}" not found — scanning for a valid capture device…`);
                const detected = await this._detectAlsaCaptureDevice();
                if (detected) {
                  console.log(`🎤 [Cam${this.streamId}] Fallback ALSA capture device: ${detected}`);
                  _preProbeAudioDevice = detected;
                  this.streamConfig.audioDevice = detected;
                }
              }
            }
            // Read the final device's real capabilities — this runs for the
            // fallback device too, so the rate always matches the card we ended
            // up with rather than the one that was configured.
            _preProbeAudioParams = this._detectAlsaCaptureParams(_preProbeAudioDevice);
            if (_preProbeAudioParams) {
              console.log(
                `🎤 [Cam${this.streamId}] ALSA capture params for "${_preProbeAudioDevice}": ` +
                `${_preProbeAudioParams.rate} Hz, ${_preProbeAudioParams.channels} ch`
              );
            } else {
              console.log(
                `🎤 [Cam${this.streamId}] Could not read capture params for "${_preProbeAudioDevice}" — ` +
                `letting ffmpeg negotiate the rate`
              );
            }
            resolve();
          });
          check.on("error", () => resolve()); // arecord not installed — skip
        });
      }

      // What ffmpeg actually opens: the card through the shared input when it
      // can be (so the other camera may record from it too), otherwise the
      // device as configured. streamConfig.audioDevice keeps the card's own
      // name — that is what the UI shows and saves.
      let _preProbeAudioInput = _preProbeAudioDevice;
      if (this.streamConfig.audioEnabled && !_preProbeAudioDeviceBusy) {
        const shared = this._sharedAlsaDevice(_preProbeAudioDevice, _preProbeAudioParams || undefined);
        if (shared) {
          _preProbeAudioInput = shared;
          console.log(`🎤 [Cam${this.streamId}] Opening "${_preProbeAudioDevice}" shared (both cameras may use it): ${shared}`);
        }
      }

      // Hybrid A/V sync strategy (audio-enabled SRT/RTMP):
      //   GStreamer (Python pipeline) outputs VIDEO-ONLY MPEG-TS to stdout, and a
      //   separate ffmpeg process captures ALSA audio and muxes both streams.
      //
      // Clock alignment — the root fix for long-term A/V drift:
      //   Both audio and video use -use_wallclock_as_timestamps 1 so ffmpeg stamps
      //   every packet with av_gettime() (CLOCK_REALTIME, NTP-adjusted).  Both streams
      //   therefore advance at exactly the same wall-clock rate — no drift can accumulate
      //   regardless of session length.
      //
      // Why -use_wallclock_as_timestamps 1 on the VIDEO pipe too?
      //   v4l2src sets buffer PTS from the kernel capture timestamp, which uses
      //   CLOCK_MONOTONIC (raw hardware oscillator).  Even with the GStreamer pipeline
      //   clock forced to CLOCK_REALTIME, the PTS embedded in mpegtsmux output still
      //   advance at the MONOTONIC rate.  On the Orange Pi 5 (RK3588), MONOTONIC runs
      //   slightly slower than NTP-adjusted REALTIME, so a -itsoffset-only approach
      //   causes audio to gradually overtake video (seen as audio starting a few seconds
      //   behind, slowly catching up, then passing — growing worse over hours).
      //   Replacing the MPEG-TS PTS with av_gettime() on the video pipe side eliminates
      //   this rate mismatch at the source.
      //
      // The duplicate-DTS problem and its accumulation-free fix:
      //   A single pipe read() often returns a burst of N frames that all get the SAME
      //   av_gettime() millisecond.  For SRT, +genpts regenerates sequential PTS from
      //   the frame duration and no further patching is needed.  For RTMP/FLV, DTS must
      //   also be strictly monotonic; the setts BSF assigns each frame an absolute DTS:
      //     DTS = STARTDTS + frame_number × frameTicks
      //   Because STARTDTS is set once from the first frame's wall-clock timestamp and
      //   frame_number (setts variable N) is an exact counter, every frame gets an
      //   independent, correctly-spaced DTS — no relative bumping, no accumulation.
      // When gstArgs uses the compositor script the encoder is always scriptArgs[28]
      // arg 29 (0-indexed) is the encoder passed to gst-overlay-pipeline.py — see _buildPNGOverlayPipeline().
      const _gstEncoder = (gstArgs.useCompositorScript && gstArgs.scriptArgs && gstArgs.scriptArgs.length > 29)
        ? (gstArgs.scriptArgs[29] || this.streamConfig.encoder || "mpph264enc")
        : (this.streamConfig.encoder || "mpph264enc");

      console.log(`🔧 [Cam${this.streamId}] useFfmpegAudio check: protocol=${this.streamConfig.protocol}, encoder(gst)=${_gstEncoder}, audioEnabled=${this.streamConfig.audioEnabled}, audioSource=${this.streamConfig.audioSource}, inputType=${this.inputSource.type}`);

      const useFfmpegAudio =
        (this.streamConfig.protocol === "srt" || this.streamConfig.protocol === "rtmp" || this.streamConfig.protocol === "rtsp") &&
        this.streamConfig.audioEnabled &&
        // When audioSource === "external" the user has chosen a plugged-in ALSA
        // device regardless of what the video input type is — enable the hybrid
        // ffmpeg audio path for all input types in that case.
        // When audioSource === "video", RTSP/NDI sources carry embedded audio that
        // GStreamer handles internally; the ffmpeg ALSA hybrid is not needed.
        (this.streamConfig.audioSource === "external" ||
          (this.inputSource.type !== "rtsp" && this.inputSource.type !== "rtmp" && this.inputSource.type !== "ndi"));

      // Check if we're using the compositor helper script
      if (gstArgs.useCompositorScript) {
        console.log("Starting GStreamer with compositor script...");
        console.log("Script args:", gstArgs.scriptArgs.join(" "));

        // In SRT+audio mode the Python script writes a full audio+video MPEG-TS
        // to stdout (fdsink fd=1). Always pipe stdout so ffmpeg can read it;
        // all Python diagnostics go to stderr (captured by the stderr handler below).
        // The music filter is passed in the environment rather than as more
        // positional arguments: the argument order is a contract between this
        // file and gst-overlay-pipeline.py that has to be edited in two places
        // at once, and this setting has no business joining it. The pipeline
        // only acts on these when IT handles the audio (an NDI or RTSP source
        // with embedded sound); on the USB path ffmpeg applies the filter and
        // the pipeline carries video alone.
        const compositorOpts = {
          stdio: ["ignore", "pipe", "pipe"], // always pipe — diagnostics on stderr
          env: {
            ...process.env,
            DP_AUDIO_FILTER: this.streamConfig.audioFilter !== false ? "1" : "0",
            DP_AUDIO_FILTER_STRENGTH: String(
              this.streamConfig.audioFilterStrength == null ? 1 : this.streamConfig.audioFilterStrength
            ),
            // Raw composited frames for the HDMI ports (hdmi-output.py). The
            // branch stays shut until an HDMI port is set to this camera.
            HDMI_TAP_SOCKET: hdmiTapSocket(this.streamId),
          },
        };

        // Check if scriptPath is a Python script, Node script, or bash script
        if (gstArgs.scriptPath === 'python3' || gstArgs.scriptPath === 'node') {
          // For Python/Node scripts, spawn the interpreter directly with script as first arg
          this.gstProcess = spawn(gstArgs.scriptPath, gstArgs.scriptArgs, compositorOpts);
        } else {
          // For bash scripts, spawn bash with script path
          this.gstProcess = spawn("bash", [gstArgs.scriptPath, ...gstArgs.scriptArgs], compositorOpts);
        }
      } else {
        console.log("Starting GStreamer with pipeline:", gstArgs.join(" "));
        // Always pipe stdout and stderr so we can capture diagnostics regardless
        // of whether ffmpeg audio is used. In ffmpeg-audio mode stdout carries
        // binary MPEG-TS; in native mode it carries text diagnostics. Either way
        // the descriptor must be a pipe (not inherited) or gstProcess.stdout is null.
        this.gstProcess = spawn("gst-launch-1.0", gstArgs, {
          stdio: ["ignore", "pipe", "pipe"],
        });
      }

      if (!useFfmpegAudio) {
        // Native GStreamer path — stdout carries text diagnostics (not binary MPEG-TS).
        // Attach a text listener so log lines reach the UI.
        if (this.gstProcess && this.gstProcess.stdout) {
          this.gstProcess.stdout.on("data", (data) => {
            console.log(`GStreamer stdout: ${data}`);
            this.emit("log", data.toString());
          });
        }
      }

      if (this.gstProcess && this.gstProcess.stderr) this.gstProcess.stderr.on("data", (data) => {
        const message = data.toString();

        // Suppress high-frequency operational messages that add no debugging value.
        // "Overlay PNG reloaded" fires every time Puppeteer updates the screenshot
        // (every ~5s) — logging it every time floods the console and stream log.
        if (message.includes("Overlay PNG reloaded")) {
          return; // silently discard
        }

        console.error(`GStreamer stderr: ${message}`);

        // Parse drift check line and emit the primary (running-time) ppm to the UI.
        // Format: "🕒 Drift check — Wall: 60.056s  rt=59.800s Δ-0.256s (-4265.3 ppm)  pos=... [clock≈wall ✅]"
        // The regex grabs the first (N ppm) group, which is always the rt= running-time
        // drift — the accurate clock-based measurement.  The secondary pos= group (which
        // on audio pipelines reflects alsasrc USB-oscillator sample counting, not real
        // drift) appears later in the line and is intentionally ignored here.
        const driftMatch = message.match(/\((-?[\d.]+)\s*ppm\)/);
        if (driftMatch) {
          this.emit("drift", parseFloat(driftMatch[1]));
        }

        // A/V sync: the wall-clock instant the muxer's first frame was captured.
        // Printed once, by _announce_first_mux_frame() in gst-overlay-pipeline.py,
        // before any frame can have reached this process — so it is always here
        // by the time the first PES packet is parsed out of the video pipe.
        const epochMatch = message.match(/AVSYNC_FIRST_FRAME_EPOCH_NS=(\d+)/);
        if (epochMatch) {
          this._avsyncEpochNs = Number(epochMatch[1]);
        }

        // Only emit as error if it's an actual error (contains ERROR, WARNING, or CRITICAL)
        // Ignore informational messages like NVMEDIA, NvMMLite, H264 profile info
        if (
          message.includes("ERROR") ||
          message.includes("WARNING") ||
          message.includes("CRITICAL") ||
          message.includes("failed") ||
          message.includes("Failed")
        ) {
          this.emit("error", message);
        } else {
          // Treat as informational log
          this.emit("log", message);
        }
      });

      this.gstProcess.on("close", async (code) => {
        console.log(`GStreamer process exited with code ${code}`);
        this.isStreaming = false;
        this.gstProcess = null;
        this._stopFpsMonitoring();
        this._stopBitrateMonitoring();
        this._stopStallWatchdog();

        // When GStreamer exits its stdout pipe closes, which causes ffmpeg to see EOF
        // on stdin and exit naturally. Kill explicitly in case it hangs.
        if (this.ffmpegProcess) {
          try { this.ffmpegProcess.kill("SIGINT"); } catch (_) {}
          this.ffmpegProcess = null;
        }

        // If GStreamer failed (non-zero exit code), ensure camera is released
        if (code !== 0 && code !== null && !this._stopRequested) {
          console.error(`❌ GStreamer failed with exit code ${code}`);
          console.error("💡 Common causes:");
          console.error("   - Missing plugin (e.g., srtsink for SRT)");
          console.error("   - Invalid pipeline syntax");
          console.error("   - Camera device busy");
          console.error("💡 Run 'gst-inspect-1.0 srtsink' to check if SRT plugin is installed");
          console.log("⚠️  GStreamer failed, cleaning up camera resources...");
          await this._killCameraProcesses();
        }

        this.emit("stopped", code);
      });

      // Spawn ffmpeg for hybrid A/V mux: reads video-only MPEG-TS from GStreamer's
      // stdout and muxes it with ALSA audio capture.
      //
      // Timestamp strategy — "wall-clock timestamps on both streams":
      //
      //  Audio  → -use_wallclock_as_timestamps 1 replaces USB-oscillator-derived PTS
      //            with av_gettime() (CLOCK_REALTIME), eliminating USB drift entirely.
      //
      //  Video  → -use_wallclock_as_timestamps 1 replaces GStreamer's MONOTONIC-rate PTS
      //            (v4l2src uses kernel capture timestamps via CLOCK_MONOTONIC regardless
      //            of the pipeline clock setting) with av_gettime() (CLOCK_REALTIME).
      //            Both streams now advance at the same NTP-adjusted wall-clock rate.
      //            +genpts regenerates sequential PTS for frames that arrive in a burst
      //            (multiple frames per pipe read() — all stamped with the same ms).
      //            For RTMP/FLV, DTS must also be strictly monotonic: the setts BSF
      //            assigns each frame an ABSOLUTE DTS = STARTDTS + N × frameTicks.
      //            N is setts' built-in frame counter (0-based, never resets), so each
      //            frame gets an independent, evenly-spaced DTS — no relative bumping,
      //            no error accumulation regardless of how many bursts occur.
      //
      // Applies to both SRT (→ mpegts) and RTMP (→ flv) when audio is enabled.
      if (useFfmpegAudio) {
        const protocol = this.streamConfig.protocol;

        console.log(`📡 Hybrid mode — ffmpeg muxing ALSA audio + GStreamer video → ${protocol.toUpperCase()}`);

        // Re-use results from the pre-spawn ALSA probe that ran before GStreamer
        // was started.  The probe already verified the device exists and is free,
        // updated this.streamConfig.audioDevice on device-not-found, and set the
        // busy flag so we can fall back to anullsrc without opening the device again.
        let audioDevice = _preProbeAudioInput;
        let audioDeviceBusy = _preProbeAudioDeviceBusy;

        // ── Part 1: Audio input args ────────────────────────────────────────
        // Built as a function because the alignment they carry is only known
        // once the video pipe has produced its first packet.
        //
        // When the audio device is busy (held by the other camera), use lavfi
        // anullsrc to generate a silent audio track so the stream still starts.
        // ── A/V alignment, measured rather than configured ──────────────
        // `alignSec` is what has to be ADDED to the ALSA input's own timestamps
        // (which are the sound card's capture times, in epoch seconds) to put
        // them on the video pipe's MPEG-TS timeline. It is not a tuning value
        // and there is no UI for it: both halves are read from the running
        // pipeline — see _avsyncAlignment() — and a venue never sees a number.
        //
        // null means the alignment could not be established, in which case the
        // old stamp-at-read behaviour is used and the two streams are as
        // aligned as they ever were.
        const buildAudioArgs = (alignSec) => audioDeviceBusy
          ? [
            "-loglevel", "warning",
            // Silence still has to start where the video timeline starts, or
            // the muxer pads the gap and every timestamp afterwards is shifted.
            ...(alignSec !== null ? ["-copyts", "-itsoffset", this._avsyncVideoStartSec.toFixed(6)] : []),
            "-f", "lavfi",
            "-i", "anullsrc=sample_rate=48000:channel_layout=stereo",
          ]
          : [
            "-loglevel", "warning",
            // Do NOT use -use_wallclock_as_timestamps for the ALSA input.
            //
            // USB ASYNC audio endpoints (like the OBSBOT Tiny SE) have their own
            // internal crystal and derive timestamps via USB SOF feedback packets.
            // ALSA surfaces these as accurate POSIX timestamps (seconds since epoch).
            //
            // Overriding them with av_gettime() (wall clock stamped AFTER read()
            // returns) introduces OS scheduling jitter of ±5–15 ms per packet.
            // The AAC encoder sees packets arriving "early" and "late" relative to
            // their nominal cadence → audible choppiness from the very first frame.
            //
            // ALSA's POSIX timestamps are absolute (same epoch as the system wall
            // clock) so they naturally align with the wall-clock video stream.
            // aresample=async=10000 below handles any residual USB clock rate drift.
            // -copyts keeps ALSA's absolute capture timestamps instead of
            // rebasing them to zero, so the shift below means something.
            ...(alignSec !== null ? ["-copyts", "-itsoffset", alignSec.toFixed(6)] : []),
            "-f", "alsa",
            // Capture at the rate the card actually advertises, discovered by the
            // pre-spawn probe.  Do NOT hardcode one here: ALSA rejects an
            // unsupported rate outright (EINVAL) even through plughw, ffmpeg exits
            // 251, and in hybrid mode that kills the whole stream.  The OBSBOT
            // Tiny SE runs at 32 kHz; a C-Media USB PnP dongle offers only
            // 48000/44100 and dies on 32 kHz.  When the probe could not read the
            // card, omit both flags and let ffmpeg negotiate with the device.
            ...(_preProbeAudioParams
              ? ["-ar", String(_preProbeAudioParams.rate),
                 "-ac", String(_preProbeAudioParams.channels)]
              : []),
            // Large input queue: ALSA delivers audio in potentially uneven bursts
            // (especially after long runtimes when the USB oscillator has drifted).
            // A deep queue prevents ffmpeg from stalling its read thread while the
            // demuxer/decoder is busy, which would cause glitchy reads downstream.
            "-thread_queue_size", "32768",
            "-i", audioDevice,
          ];

        // ── The audio filter chain ──────────────────────────────────────────
        // Resample first: the filter's frame sizes are tuned for 48 kHz (and
        // AAC wants it anyway), so a 32 kHz card is brought up to rate before
        // anything looks at it.
        //
        // Then, when the venue has it on, the background-music filter — see
        // audioFilter.js. It holds sound back by its look-ahead, which is
        // added to the A/V alignment rather than left for anyone to notice:
        // _avsyncAlignment() subtracts it from the shift applied to the input.
        // Asked once per process; both cameras share the answer.
        await audioFilter.verify();
        // Nothing to separate in generated silence. This matters because the
        // second camera falls back to anullsrc whenever the first is holding
        // the only USB sound card, and filtering that costs a real 7% of a
        // core to produce silence at the other end.
        const musicFilter = audioDeviceBusy ? null : audioFilter.ffmpegFilter(
          this.streamConfig.audioFilter !== false,
          this.streamConfig.audioFilterStrength == null ? 1 : this.streamConfig.audioFilterStrength
        );
        // Fold to mono before the filter when it is on. ffmpeg instantiates a
        // LADSPA plugin PER CHANNEL, so stereo means running the whole
        // separation twice — measured at 12% of a core on an N97, against 6%
        // for one channel. A pool hall mic is not a stereo recording and the
        // image is worth less than the CPU on a box that already runs at its
        // thermal limit. It also matches the GStreamer path, which has no
        // choice: its LADSPA element is whatever the plugin is, and this
        // plugin is mono.
        const audioChain = [
          "aresample=48000:async=10000",
          musicFilter ? "aformat=channel_layouts=mono" : null,
          musicFilter,
          // Level meter for the web UI — LAST, so it measures what viewers
          // hear (after the music filter, which makes it mono). See
          // _spawnAudioFfmpeg(): the numbers leave on fd 3.
          AUDIO_METER_FILTER,
        ].filter(Boolean).join(",");
        this._audioFilterLatencySec = musicFilter ? audioFilter.LATENCY_SEC : 0;
        console.log(`🎚️  [Cam${this.streamId}] ${audioDeviceBusy
          ? "background-music filter skipped — this camera is on generated silence"
          : audioFilter.describe(
              this.streamConfig.audioFilter !== false,
              this.streamConfig.audioFilterStrength == null ? 1 : this.streamConfig.audioFilterStrength
            )}`);

        // ── Part 2: Output args (built now) ─────────────────────────────────
        // RTSP publish transport is chosen by codec — see the matching comment in
        // _buildPNGOverlayPipeline().  h264 keeps the RTMP/FLV publish; h265 needs
        // the RTSP/RTP publish because FLV cannot carry HEVC.
        const rtspPublishesHevc =
          protocol === "rtsp" && this.streamConfig.codec === "h265";
        const ffmpegOutputArgs = [
          "-map", "1:v",         // video from GStreamer (input 1)
          "-map", "0:a",         // audio from ALSA     (input 0)
          "-c:v", "copy",        // pass the encoded video through unchanged (H.264 or H.265)
          // RTMP+audio hybrid: two BSFs chained with a comma:
          //
          //  1. filter_units=remove_types=7-8
          //     Strip inline SPS/PPS (NAL types 7 & 8) from the H.264 byte-stream
          //     BEFORE ffmpeg's internal h264_annexb_to_mp4 BSF runs.
          //     With header-mode=each-idr the encoder prepends SPS+PPS before every IDR.
          //     When ffmpeg converts Annex B → AVCC for FLV it sees those inline headers
          //     and emits a new AVC sequence header tag + IDR tag with the SAME DTS —
          //     MediaMTX drops the connection: "DTS is not monotonically increasing".
          //     filter_units strips them so the annexb→mp4 BSF only sees the IDR NALU;
          //     the sequence header is written once at startup from the MPEG-TS PMT
          //     extradata and DTS always strictly advances.
          //     SRT does not use filter_units — inline SPS/PPS help OBS resync mid-stream.
          //     SRT does use setts to suppress the "Non-monotonic DTS" warnings that the
          //     mpegts muxer emits when burst-read frames all receive the same av_gettime()
          //     millisecond.  mpegts auto-bumps duplicate DTS by 1 tick rather than dropping
          //     the frame, so the stream still works — but the journal fills with noise.
          //
          //  2. setts — enforce strict DTS monotonicity without fixed-rate assumptions.
          //     -use_wallclock_as_timestamps 1 stamps every packet with av_gettime().
          //     A single pipe read() often returns a burst of N frames — all getting the
          //     SAME millisecond timestamp → duplicate DTS → MediaMTX drops the connection
          //     (RTMP) or mpegts warns (SRT).
          //     The formula max(DTS, PREV_OUTDTS+100) bumps any duplicate by 100 ticks
          //     (~1.1 ms at 90 kHz).  This is NOT a continuous accumulator: as soon as the
          //     next non-duplicate frame arrives its av_gettime() value resets the baseline,
          //     so the 100-tick bump is absorbed in the ~33 ms gap to the next real frame.
          //     No N×frameTicks formula is used because that assumes a perfectly uniform
          //     frame rate — any deviation from the configured FPS would immediately skew
          //     all subsequent DTS values away from audio, causing severe A/V delay.
          //     Uses the identity max(a,b) = (a+b+|a-b|)/2 to avoid commas inside the
          //     BSF option string (ffmpeg's BSF parser treats commas as chain delimiters).
          //  NOTE: filter_units=remove_types=7-8 is H.264-specific — NAL types 7 and 8
          //  are SPS and PPS in H.264, but mean something entirely different in HEVC
          //  (where the parameter sets are types 32/33/34).  Applying it to an H.265
          //  stream would strip the wrong NAL units, so the HEVC publish uses the
          //  same setts-only filter as SRT.  RTP carries parameter sets in the SDP
          //  and inline, so nothing needs stripping there anyway.
          ...(protocol === "rtmp" || (protocol === "rtsp" && !rtspPublishesHevc)
            ? ["-bsf:v",
               "filter_units=remove_types=7-8,setts=" +
               "dts=(DTS+PREV_OUTDTS+100+abs(DTS-PREV_OUTDTS-100))/2:" +
               "pts=(PTS+PREV_OUTPTS+100+abs(PTS-PREV_OUTPTS-100))/2"]
            : protocol === "srt" || rtspPublishesHevc
            ? ["-bsf:v",
               "setts=" +
               "dts=(DTS+PREV_OUTDTS+100+abs(DTS-PREV_OUTDTS-100))/2:" +
               "pts=(PTS+PREV_OUTPTS+100+abs(PTS-PREV_OUTPTS-100))/2"]
            : []),
          "-c:a", "aac",
          "-b:a", "128k",
          // The chain built above: resampling, then the music filter if the
          // venue has it on. The resampling is also what keeps long sessions
          // stable:
          //
          // aresample=48000:async=10000
          //    Resample 32 kHz → 48 kHz for AAC.  The USB audio oscillator runs at
          //    a slightly different rate than the system clock (typically ±0.01–0.1%).
          //    Over 13+ hours this accumulates ~65 ms of drift (-1.3 ppm measured).
          //    Nothing upstream slows the USB oscillator down — the ALSA buffer
          //    still fills up over time whatever the timestamps say.
          //    async=10000 allows the resampler to correct up to 10 000 samples/sec
          //    (vs the old 1000), so large accumulated drift is absorbed gradually
          //    and inaudibly rather than in abrupt glitches.
          "-af", audioChain,
          // max_interleave_delta: both streams share the same wall-clock epoch, so
          // the interleave delta stays near zero. 1 s cap is a safety margin.
          // muxdelay=0 removes mux buffering.
          "-max_interleave_delta", "1000000",
          "-muxdelay", "0",
          // flush_packets=1 (RTMP/RTSP only): force ffmpeg to flush each encoded packet to
          // the TCP socket immediately. Without this the FLV muxer may hold packets in
          // its write cache waiting for a full block — over a long session that cache
          // can grow and become another source of creeping latency.
          ...(protocol === "rtmp" || protocol === "rtsp" ? ["-flush_packets", "1"] : []),
          ...(protocol === "srt"
            ? ["-f", "mpegts", `srt://0.0.0.0:${this.srtDefaultPort}?mode=listener&latency=200000`]
            : protocol === "rtsp"
            // HEVC publishes over RTSP (ANNOUNCE/RECORD) because FLV cannot carry it.
            // The publish is over loopback, so interleaved TCP costs nothing and
            // removes any chance of local UDP socket-buffer loss before MediaMTX.
            ? (rtspPublishesHevc
                ? ["-rtsp_transport", "tcp", "-f", "rtsp", `rtsp://localhost:8554${this.rtspPath}`]
                : ["-f", "flv", `rtmp://localhost:1935${this.rtspPath}`])
            : ["-f", "flv", (
                this.streamConfig.destination && this.streamConfig.destination.trim() !== ""
                  ? this.streamConfig.destination.trim()
                  : `rtmp://localhost:1935${this.rtspPath}`
              )]),
        ];

        // ── Deferred ffmpeg spawn ────────────────────────────────────────────
        // GStreamer's MPP hardware encoder takes 1-2 s to produce its first
        // frame, so the spawn waits for the pipe to produce something. It now
        // waits for one thing more: enough of the stream to read the PTS the
        // muxer gave that first frame. Together with the capture instant the
        // pipeline announced on stderr, that is the whole A/V alignment, and
        // waiting the few extra milliseconds for it is what removes the manual
        // offset. _collectAlignment() gives up quickly if either half does not
        // arrive, and the stream starts the way it always did.
        //
        // NOTE: do NOT call gstStdout.pause() before attaching the listener.
        // pause() sets _readableState.flowing = false; a subsequent "data"
        // listener checks `if (flowing !== false) resume()` and skips resume,
        // leaving the stream permanently paused → once() never fires → ffmpeg
        // never spawns → SRT port never opens.
        const gstStdout = this.gstProcess.stdout;

        this._collectAlignment(gstStdout, (firstChunk, alignSec) => {
          // ── Timestamps on the video pipe ─────────────────────────────────
          // Aligned (the normal case): -copyts keeps the timestamps GStreamer
          // wrote, which are the camera's CAPTURE times — the pipeline anchors
          // them to CLOCK_REALTIME per frame, so they neither lag by the encode
          // time nor drift at the kernel oscillator's rate. The ALSA input is
          // shifted onto that same timeline, and the result needs no offset
          // from anybody. No +genpts either: these PTS are real and distinct,
          // where stamp-at-read gave a whole burst of frames the same
          // millisecond and needed them regenerated.
          //
          // Legacy: -use_wallclock_as_timestamps 1 replaces the MPEG-TS
          // timestamps with av_gettime() at the moment the read returns, which
          // is what made the video timeline late by the pipeline's own latency
          // and left a venue to type the difference into "A/V Offset (ms)".
          const aligned = alignSec !== null;
          if (aligned) {
            console.log(
              `🕒 [Cam${this.streamId}] A/V sync (${protocol.toUpperCase()}) — ` +
              `audio placed on the video's capture timeline (shift ${alignSec.toFixed(3)}s, no configured offset)`
            );
          } else {
            console.log(
              `🕒 [Cam${this.streamId}] A/V sync (${protocol.toUpperCase()}) — ` +
              `alignment unavailable, falling back to wall-clock stamping`
            );
          }

          const ffmpegVideoArgs = [
            ...(aligned ? ["-copyts"] : ["-use_wallclock_as_timestamps", "1"]),
            // +nobuffer: don't accumulate an internal demux buffer (latency guard).
            // +discardcorrupt (SRT only): drop garbled MPEG-TS packets.
            // +genpts (legacy only): regenerate PTS for burst-read frames that
            // all landed on the same av_gettime() millisecond.
            // low_delay: minimise internal buffering at every stage.
            ...(protocol === "rtmp" || protocol === "rtsp"
              ? ["-fflags", `${aligned ? "" : "+genpts"}+nobuffer`, "-flags", "low_delay"]
              : ["-fflags", `${aligned ? "" : "+genpts"}+nobuffer+discardcorrupt`, "-flags", "low_delay"]),
            ...(protocol === "rtmp" || protocol === "rtsp"
              ? ["-probesize", "1048576", "-analyzeduration", "500000"]
              : ["-probesize", "32", "-analyzeduration", "0"]),
            "-thread_queue_size", "4096",
            "-f", "mpegts",
            "-i", "pipe:0",
          ];

          const ffmpegArgs = [...buildAudioArgs(alignSec), ...ffmpegVideoArgs, ...ffmpegOutputArgs];

          console.log("Starting ffmpeg with args:", ffmpegArgs.join(" "));
          // Spawn ffmpeg via `nice -n -5` to give the A/V mux process slightly
          // higher scheduling priority than the default.  GStreamer's Python overlay
          // pipeline runs at 100%+ CPU continuously; without a priority bump the OS
          // scheduler can preempt ffmpeg's ALSA capture thread long enough to cause
          // a buffer underrun → audible choppiness that worsens over many hours.
          // nice -n -5 keeps ffmpeg competitive without requiring root/SCHED_FIFO.
          this.ffmpegProcess = this._spawnAudioFfmpeg(ffmpegArgs);

          // Write the first chunk manually, then hand off to pipe().
          this.ffmpegProcess.stdin.write(firstChunk);
          gstStdout.pipe(this.ffmpegProcess.stdin);

          // Accumulate ffmpeg stderr so the close handler can surface a
          // human-readable reason when ffmpeg exits before the stream starts.
          let ffmpegStderrBuf = "";
          this.ffmpegProcess.stderr.on("data", (data) => {
            const msg = data.toString();
            ffmpegStderrBuf += msg;
            // Keep only the last 4 KB — enough to catch startup errors.
            if (ffmpegStderrBuf.length > 4096) {
              ffmpegStderrBuf = ffmpegStderrBuf.slice(-4096);
            }
            console.log(`ffmpeg: ${msg}`);
            this.emit("log", msg);
          });

          this.ffmpegProcess.stdin.on("error", (err) => {
            if (err.code !== "EPIPE") console.error(`ffmpeg stdin error: ${err.message}`);
          });

          this.ffmpegProcess.on("close", (code) => {
            console.log(`ffmpeg exited with code ${code}`);
            this.ffmpegProcess = null;

            // A stop we asked for is not a failure. ffmpeg exits 255 when it is
            // signalled, which is exactly what stopStream() does to it, so
            // every deliberate stop — from the app, the web UI or an
            // auto-stop — was being reported as "ffmpeg exited with code 255"
            // and pushed to the phone as a stream.state error AFTER the app
            // had already cleared it locally. _stopRequested is set before the
            // kill for precisely this reason and was simply not consulted here.
            if (this._stopRequested) {
              console.log(`🛑 [Cam${this.streamId}] ffmpeg exited (${code}) after a requested stop`);
              return;
            }

            if (code !== 0 && code !== null) {
              const isBusy = ffmpegStderrBuf.includes("Device or resource busy") ||
                             ffmpegStderrBuf.includes("resource busy");
              const isAudioErr = ffmpegStderrBuf.includes("cannot open audio device") ||
                                 ffmpegStderrBuf.includes("No such file or directory") ||
                                 ffmpegStderrBuf.includes("Error opening input");

              // ── Auto-retry with silent audio when the ALSA device is busy ──
              // The other camera is holding the only USB audio card. Unpipe
              // GStreamer's stdout, respawn ffmpeg using lavfi anullsrc (silent
              // generated audio) so the video stream still starts.
              if (isBusy && isAudioErr && !this.isStreaming) {
                console.warn(`⚠️  [Cam${this.streamId}] Audio device busy — auto-retrying with silent audio (anullsrc)…`);
                gstStdout.unpipe();

                const silentAudioArgs = [
                  "-loglevel", "warning",
                  // Start the silence where the video timeline starts, for the
                  // same reason the first attempt did.
                  ...(alignSec !== null ? ["-copyts", "-itsoffset", this._avsyncVideoStartSec.toFixed(6)] : []),
                  "-f", "lavfi",
                  "-i", "anullsrc=sample_rate=48000:channel_layout=stereo",
                ];
                const retryArgs = [...silentAudioArgs, ...ffmpegVideoArgs, ...ffmpegOutputArgs];
                console.log("🔄 Retrying ffmpeg with silent audio:", retryArgs.join(" "));

                this.ffmpegProcess = this._spawnAudioFfmpeg(retryArgs);
                gstStdout.pipe(this.ffmpegProcess.stdin);

                let retryStderrBuf = "";
                this.ffmpegProcess.stderr.on("data", (data) => {
                  const msg = data.toString();
                  retryStderrBuf += msg;
                  if (retryStderrBuf.length > 4096) retryStderrBuf = retryStderrBuf.slice(-4096);
                  console.log(`ffmpeg (silent retry): ${msg}`);
                  this.emit("log", msg);
                });
                this.ffmpegProcess.stdin.on("error", (err) => {
                  if (err.code !== "EPIPE") console.error(`ffmpeg retry stdin error: ${err.message}`);
                });
                this.ffmpegProcess.on("close", (retryCode) => {
                  console.log(`ffmpeg (silent retry) exited with code ${retryCode}`);
                  this.ffmpegProcess = null;
                  if (retryCode !== 0 && retryCode !== null) {
                    const msg = `ffmpeg retry failed (code ${retryCode}): ${retryStderrBuf.slice(-512)}`;
                    console.error(`❌ ${msg}`);
                    this.emit("error", msg);
                    if (!this.isStreaming && this.gstProcess) {
                      try { this.gstProcess.kill("SIGINT"); } catch (_) {}
                    }
                  }
                });
                setTimeout(() => {
                  if (this.ffmpegProcess && !this.isStreaming) {
                    console.log(`🟢 [Cam${this.streamId}] ffmpeg (silent audio) connected — emitting 'started'`);
                    this.isStreaming = true;
                    this.emit("started");
                    this._startFpsMonitoring();
                    this._startBitrateMonitoring();
                    this._startStallWatchdog();
                  }
                }, 2000);
                return; // do NOT kill GStreamer or emit error
              }

              // Build a human-readable reason from the buffered stderr.
              let reason = `ffmpeg exited with code ${code}`;

              // ── A destination that refused us said WHY; pass it on ──────────
              // ffmpeg's exit code for a failed output open is just a number,
              // and the one thing that explains it — the streaming server's own
              // words — is already in the stderr we buffer. It was being thrown
              // away, so a venue that got the application name or the stream key
              // wrong saw "ffmpeg exited with code 171" and nothing else, while
              // the server had told us exactly what was wrong. Seen 2026-11-15
              // pushing to a Wowza with no "restream" application:
              //   [rtmp] Server error: Connection failed: Application folder
              //          ([install-location]/applications/restream) is missing.
              const isOutputErr = /Error opening output|Could not write header|Unknown connect error|Connection refused|Connection timed out|No route to host|Name or service not known/i.test(ffmpegStderrBuf);
              if (isOutputErr && !isAudioErr) {
                const said =
                  (ffmpegStderrBuf.match(/Server error:\s*([^\n\r]+)/i) || [])[1]
                  || (ffmpegStderrBuf.match(/Unknown connect error\s*\(([^)\n]*)\)/i) || [])[1]
                  || (ffmpegStderrBuf.match(/\b(Connection refused|Connection timed out|No route to host|Name or service not known)\b/i) || [])[1];
                const lines = [
                  "❌ The streaming destination refused the connection.",
                  said ? `The server said: ${said.trim()}` : null,
                  `Destination: ${redactStreamKey(this.streamConfig.destination)}`,
                  "Check the Server URL and Stream Key in Stream Settings → Output.",
                ];
                reason = lines.filter(Boolean).join("\n");
              }

              if (isAudioErr) {
                const devMatch = ffmpegStderrBuf.match(/cannot open audio device (\S+)/);
                // Name the card as the venue picked it, not the shared-input
                // string ffmpeg was given.
                const badDev = devMatch && !devMatch[1].startsWith("dpshare:")
                  ? devMatch[1] : (this.streamConfig.audioDevice || "plughw:2,0");
                if (isBusy) {
                  reason =
                    `❌ Audio device "${badDev}" is in use by another stream.\n` +
                    `Go to Stream Settings → Audio and either:\n` +
                    `  • Disable audio for this camera, or\n` +
                    `  • Connect a second USB audio device and select it here`;
                } else {
                  reason =
                    `❌ Audio device "${badDev}" not found.\n` +
                    `Go to Stream Settings → Audio and either:\n` +
                    `  • Disable audio, or\n` +
                    `  • Enter the correct ALSA device (run "aplay -l" on the device to list cards)`;
                }
              }

              console.error(`❌ ffmpeg failed: ${reason}`);
              this.emit("error", reason);

              // If the stream never became live, kill GStreamer too so the
              // camera is released and the UI gets a clean 'stopped' event.
              if (!this.isStreaming) {
                if (this.gstProcess) {
                  try { this.gstProcess.kill("SIGINT"); } catch (_) {}
                  // gstProcess close handler will emit 'stopped'.
                }
              }
            }
          });

          // In hybrid mode (ffmpeg muxer), the stream is only truly live once
          // ffmpeg has connected to its destination (MediaMTX RTMP/SRT).
          // Wait 2 s after ffmpeg spawns so the upstream has data before clients
          // (OBS, VLC, browser) are told to connect — prevents a race where OBS
          // connects to MediaMTX before the first frames arrive and gives up.
          if (!this.isStreaming) {
            setTimeout(() => {
              if (this.ffmpegProcess && !this.isStreaming) {
                console.log("🟢 ffmpeg connected — emitting 'started'");
                this.isStreaming = true;
                this.emit("started");
                this._startFpsMonitoring();
                this._startBitrateMonitoring();
                this._startStallWatchdog();
              }
            }, 2000);
          }
        });
      }

      if (!useFfmpegAudio) {
        // Non-hybrid path: GStreamer handles the sink directly — declare live immediately.
        this.isStreaming = true;
        this.emit("started");
        this._startFpsMonitoring();
        this._startBitrateMonitoring();
        this._startStallWatchdog();
      }

      // Enable auto-start and save config
      this.streamConfig.autoStart = true;
      this.saveConfig();

      return { success: true, message: "Stream started" };
    } catch (error) {
      // Ensure camera is released on error
      console.log("⚠️  Stream start failed, cleaning up camera resources...");
      await this._killCameraProcesses();
      this.isStreaming = false;
      this.gstProcess = null;

      return { success: false, error: error.message };
    }
  }

  /**
   * Spawn the audio/mux ffmpeg with a 4th pipe for the level meter, and read it.
   *
   * fd 3 MUST be drained for as long as ffmpeg runs: if its pipe filled,
   * ffmpeg would block writing the meter and the audio — and the stream with
   * it — would stall. So the reader never pauses and never throws.
   *
   * Emits "audioLevel" { peak: [dBFS…], rms: [dBFS…] } (one entry per channel,
   * -120 for silence) about 15 times a second, and null when ffmpeg exits.
   */
  _spawnAudioFfmpeg(args) {
    const proc = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe", "pipe"] });
    const meter = proc.stdio[3];
    if (!meter) return proc;
    meter.setEncoding("utf8");
    let buf = "";
    let frame = null;          // levels of the audio frame being read
    let win = null;            // loudest values since the last emit
    let lastEmit = 0;
    const commit = () => {
      if (!frame || !frame.peak.length) return;
      if (!win) win = { peak: [], rms: [] };
      frame.peak.forEach((v, i) => { win.peak[i] = Math.max(win.peak[i] ?? -120, v); });
      frame.rms.forEach((v, i) => { win.rms[i] = Math.max(win.rms[i] ?? -120, v); });
      const now = Date.now();
      if (now - lastEmit >= AUDIO_METER_INTERVAL_MS) {
        lastEmit = now;
        const round = (a) => Array.from(a, (v) => Math.round((v ?? -120) * 10) / 10);
        this.emit("audioLevel", { peak: round(win.peak), rms: round(win.rms) });
        win = null;
      }
    };
    meter.on("data", (chunk) => {
      try {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.startsWith("frame:")) {
            commit();
            frame = { peak: [], rms: [] };
            continue;
          }
          const m = /^lavfi\.astats\.(\d+)\.(Peak_level|RMS_level)=(.*)$/.exec(line);
          if (!m || !frame) continue;
          const v = parseFloat(m[3]);
          const db = Number.isFinite(v) ? Math.max(-120, v) : -120;   // "-inf" = silence
          (m[2] === "Peak_level" ? frame.peak : frame.rms)[Number(m[1]) - 1] = db;
        }
        if (buf.length > 65536) buf = "";     // never let a malformed stream grow it
      } catch (_) { buf = ""; }
    });
    meter.on("error", () => {});
    proc.on("close", () => this.emit("audioLevel", null));
    return proc;
  }

  /**
   * Stop the current stream
   */
  async stopStream() {
    if (!this.isStreaming || !this.gstProcess) {
      return { success: false, error: "No stream running" };
    }

    // Mark BEFORE killing: the kill below makes GStreamer's 'close' handler fire
    // (and emit 'stopped') while this function is still in its 2s settle wait, so
    // the flag must already be set when listeners read it.
    this._stopRequested = true;

    try {
      this.gstProcess.kill("SIGINT");

      // In hybrid mode, killing GStreamer closes the pipe → ffmpeg sees EOF → exits.
      // Kill explicitly here too in case it doesn't exit on its own.
      if (this.ffmpegProcess) {
        try { this.ffmpegProcess.kill("SIGINT"); } catch (_) {}
        this.ffmpegProcess = null;
      }

      this.isStreaming = false;
      this._stopFpsMonitoring();
      this._stopBitrateMonitoring();
      this._stopStallWatchdog();

      // Wait for process to fully exit and release the camera device
      // V4L2 devices need time to be released by the kernel after the process exits
      await new Promise((resolve) => setTimeout(resolve, 2000));

      // Ensure camera is fully released
      await this._killCameraProcesses();

      // Additional wait for kernel to fully release the V4L2 device
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Disable auto-start and save config
      this.streamConfig.autoStart = false;
      this.saveConfig();

      return { success: true, message: "Stream stopped" };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  /**
   * Get current stream status
   */
  getStatus() {
    const localIP = this._getLocalIP();
    const protocol = this.streamConfig.protocol;
    let connectionUrl = null;
    if (protocol === "rtsp") {
      connectionUrl = `rtsp://${localIP}:8554${this.rtspPath}`;
    } else if (protocol === "srt") {
      connectionUrl = `srt://${localIP}:${this.srtDefaultPort}`;
    }
    return {
      isStreaming: this.isStreaming,
      config: this.streamConfig,
      connectionUrl,
      localIP,
      streamId:    this.streamId,
      rtspPath:    this.rtspPath,
      previewPath: this.previewPath,
    };
  }

  /**
   * Update stream configuration (requires restart)
   */
  /**
   * Is a PNG graphics overlay composited into this stream?
   *
   * Sources, in order: the Skia overlay (legacy checkbox), or the remote overlay
   * checkbox with a URL set.  server.js injects `resolveOverlay` so the answer
   * also accounts for the account's package — an account without the Advanced
   * Streaming package carries the DigitalPool branded overlay in place of its
   * own, which still means "yes, composite a PNG".  Without the injection (unit
   * use, or a build where entitlements are not wired) it falls back to the
   * config alone.
   */
  _needsGraphicsOverlay() {
    if (typeof this.resolveOverlay === "function") {
      try { return !!this.resolveOverlay().enabled; }
      catch (e) { console.warn(`⚠️  [Cam${this.streamId}] overlay entitlement check failed:`, e.message); }
    }
    return !!(this.streamConfig.skiaGraphicsEnabled ||
      (this.streamConfig.remoteOverlayEnabled &&
        this.streamConfig.overlayUrl && this.streamConfig.overlayUrl.trim()));
  }

  updateConfig(config) {
    if (config && Object.prototype.hasOwnProperty.call(config, "audioDevice")) {
      const dev = StreamController.normaliseAlsaDevice(config.audioDevice);
      config = { ...config };
      if (dev === null) {
        console.warn(`⚠️  [Cam${this.streamId}] Ignoring audio device "${String(config.audioDevice).slice(0, 80)}" — not an ALSA card name`);
        delete config.audioDevice;
      } else {
        config.audioDevice = dev;
      }
    }
    this.streamConfig = { ...this.streamConfig, ...config };
    this.saveConfig(); // Save to file
    return { success: true, config: this.streamConfig };
  }

  /**
   * Locate (and optionally SIGKILL) the processes holding a device node open.
   *
   * `fuser` comes from **psmisc, which is not installed on every device** — and a
   * missing binary must never read as "nothing holds the device", because that is
   * exactly the false "free" that turns a stale pipeline into an unexplained
   * "Device '/dev/video0' is busy". So availability is probed explicitly and
   * reported, rather than inferred from empty output.
   *
   * Two passes, because neither alone sees everything:
   *   - **unprivileged** — `fuser` walks /proc/&ast;/fd, and as `dp` it can only see
   *     `dp`'s own processes.  That covers every holder we create (all GStreamer /
   *     ffmpeg children run as `dp`), so this pass does the real work.
   *   - **`sudo -n`** — catches a root-owned holder.  `-n` is essential: without
   *     it sudo tries to prompt, there is no tty, and PAM logs
   *     "auth could not identify password for [dp]" once per call.  Needs the
   *     grant from `migrations/0009-fuser-sudoers.sh`; absent that, this pass is
   *     skipped.  Its stderr is deliberately NOT redirected — "sudo: fuser:
   *     command not found" and "sudo: a password is required" are how we tell a
   *     failed pass from a pass that ran and found nothing.
   *
   * @param {string} target  device path, e.g. /dev/video0
   * @param {boolean} kill   pass -k, so fuser SIGKILLs the holders it finds
   * @returns {Promise<{pids: string[], available: boolean, privileged: boolean}>}
   *   An empty `pids` only means "nothing holds the device" when `available` is
   *   true; `privileged` says whether root-owned holders were in scope too.
   */
  async _fuser(rawTarget, kill = false) {
    let target = rawTarget;
    const { exec } = require("child_process");
    const util = require("util");
    const execPromise = util.promisify(exec);
    const flag = kill ? "-k " : "";
    const pids = new Set();
    let privileged = false;

    // Resolve to the real /dev/videoN. The camera device is now a stable
    // /dev/v4l/by-id/... symlink, and the sudoers grant deliberately lists fixed
    // device-node patterns rather than a wildcard (a sudoers `*` matches `/`, so
    // `/dev/v4l/by-id/*` would permit `by-id/../../..` and let any path be passed
    // to `fuser -k`). Resolving here in Node keeps the grant narrow and matching.
    // fuser follows the symlink to the same node either way, so this changes only
    // whether the privileged pass is permitted.
    try {
      target = require("fs").realpathSync(target);
    } catch (_) { /* device absent — fuser will report nothing, honestly */ }

    // Probe once per process — psmisc can't appear or vanish under us at runtime.
    if (StreamController._fuserAvailable === undefined) {
      try {
        await execPromise("command -v fuser");
        StreamController._fuserAvailable = true;
      } catch (_) {
        StreamController._fuserAvailable = false;
        console.error(
          "❌ `fuser` (psmisc) is not installed — cannot detect which process holds " +
          "a camera or audio device. Install it with `sudo apt-get install -y psmisc` " +
          "or run migrations/0009-fuser-sudoers.sh."
        );
      }
    }
    if (!StreamController._fuserAvailable) {
      return { pids: [], available: false, privileged: false };
    }

    // fuser prints PIDs on stdout, its "target:" label on stderr, and exits 1
    // when it finds nothing — so a non-zero exit here is normal, not an error.
    try {
      const { stdout } = await execPromise(`fuser ${flag}${target}`);
      for (const p of stdout.trim().split(/\s+/)) if (/^\d+$/.test(p)) pids.add(p);
    } catch (err) {
      for (const p of String(err.stdout || "").trim().split(/\s+/)) {
        if (/^\d+$/.test(p)) pids.add(p);
      }
    }

    try {
      const { stdout } = await execPromise(`sudo -n fuser ${flag}${target}`);
      privileged = true;
      for (const p of stdout.trim().split(/\s+/)) if (/^\d+$/.test(p)) pids.add(p);
    } catch (err) {
      // Distinguish "fuser ran as root and found nothing" (exit 1, stderr holds
      // only fuser's own label) from "sudo refused" (stderr starts with "sudo:").
      const stderr = String(err.stderr || "");
      if (/^\s*sudo:/m.test(stderr)) {
        privileged = false;
      } else {
        privileged = true;
        for (const p of String(err.stdout || "").trim().split(/\s+/)) {
          if (/^\d+$/.test(p)) pids.add(p);
        }
      }
    }

    return { pids: [...pids], available: true, privileged };
  }

  /**
   * Kill any processes holding the camera device open, then poll until the
   * kernel confirms the device is free.
   *
   * Strategy:
   *   1. `fuser -k` sends SIGKILL to every process that has the device open.
   *      SIGKILL is immediate — no graceful-shutdown delay — which is what we
   *      need to avoid the "S_FMT busy" error that SIGTERM causes on Rockchip.
   *   2. Poll `fuser` every 300 ms (up to 3 s) to confirm the device is free
   *      before returning.  This replaces the old fixed 2-second sleep.
   *
   * Returns true if the device was confirmed free, false if it is still held (or
   * could not be checked).  A false return means v4l2src is about to fail with
   * "Device or resource busy" — a wedged USB camera whose fd the kernel will not
   * release needs `usb-reset.sh`, not another kill.
   */
  async _killCameraProcesses() {
    const { exec } = require("child_process");
    const util = require("util");
    const execPromise = util.promisify(exec);

    try {
      // SIGKILL every process that currently has the camera device open.
      console.log(`🔪 Killing all processes using ${this.cameraDevice}...`);
      const killed = await this._fuser(this.cameraDevice, true);
      if (killed.pids.length) {
        console.log(`🔪 SIGKILLed camera holders: ${killed.pids.join(", ")}`);
      }

      // Fallback: also kill any gst-launch / python3 (overlay script) processes
      // that reference THIS camera device but may not have it open yet (still starting).
      // IMPORTANT: grep for the specific device path so we never kill processes
      // belonging to a different camera controller instance.
      // Plain `kill` (no sudo): these are our own children, so dp owns them.
      try {
        await execPromise(
          `ps aux | grep -E '(gst-launch|gst-overlay-pipeline|png-overlay-helper|gst-idle-preview)' | grep '${this.cameraDevice}' | grep -v grep | awk '{print $2}' | xargs -r kill -9 2>/dev/null || true`
        );
      } catch (_) { /* ignore */ }

      // Poll until fuser reports no PIDs using the device (max 3 s, 300 ms steps).
      const deadline = Date.now() + 3000;
      let last = killed;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        last = await this._fuser(this.cameraDevice);
        if (!last.available) {
          // No way to check. Say so instead of reporting a clean device — the
          // caller's log line is the only clue an operator gets when v4l2src
          // then fails with "Device or resource busy".
          console.warn(
            "⚠️  Cannot confirm the camera is free (fuser not installed) — " +
            "proceeding blind; a stale holder will surface as VIDIOC_S_FMT busy."
          );
          return false;
        }
        if (last.pids.length === 0) {
          if (last.privileged) {
            console.log("✅ Camera device is free");
          } else {
            // Don't claim the device is free on the strength of a check that can
            // only see dp's processes — that false "free" is what turns a wedged
            // camera into an unexplained "Device '/dev/video0' is busy".
            console.warn(
              "⚠️  No dp-owned process holds the camera, but the privileged check " +
              "could not run (missing sudoers grant — see migrations/0009-fuser-sudoers.sh). " +
              "A root-owned holder would be invisible here."
            );
          }
          return true;
        }
        console.log(`⏳ Waiting for camera device to be released (still held by: ${last.pids.join(", ")})`);
      }

      // If we reach here the device is still busy; last-ditch SIGKILL + short wait.
      console.log("⚠️  Camera still busy after 3 s — forcing release");
      await this._fuser(this.cameraDevice, true);
      await new Promise((resolve) => setTimeout(resolve, 500));

      const after = await this._fuser(this.cameraDevice);
      if (after.pids.length === 0) {
        console.log("✅ Camera resources cleaned up (forced)");
        return true;
      }

      // SIGKILL cannot be refused, so a holder that survives it is stuck in the
      // kernel — typically a UVC camera that dropped off the USB bus (EPROTO -71)
      // with an in-flight ioctl, which keeps the fd open until the port is reset.
      console.error(
        `❌ ${this.cameraDevice} is STILL held by ${after.pids.join(", ")} after SIGKILL — ` +
        `the device is wedged in the kernel, not held by a live process. ` +
        `Check 'journalctl -k | grep -i uvcvideo' and reset the port with usb-reset.sh.`
      );
      return false;
    } catch (error) {
      console.log("Error cleaning up camera processes:", error.message);
      return false;
    }
  }

  /**
   * Kill any processes holding ALSA audio capture devices open.
   *
   * A stale ffmpeg from a previous hybrid-mode run may still hold plughw:X,0 open.
   *
   * Strategy:
   *   1. pkill ffmpeg — the most common holder; exits immediately on SIGKILL.
   *   2. fuser -k on all ALSA capture PCM devices — catches any other process.
   *   3. 400 ms settle time for the ALSA kernel driver to release the device.
   */
  async _killAudioDeviceProcesses() {
    const { exec } = require("child_process");
    const util = require("util");
    const execPromise = util.promisify(exec);
    try {
      console.log(`🎤 [Cam${this.streamId}] Releasing ALSA audio capture device...`);

      // Derive the /dev/snd/pcm* path from the configured audio device —
      // by number (plughw:X,Y) or by card id (plughw:CARD=Lite,DEV=0).
      const audioDevice = this.streamConfig.audioDevice || "";
      const cardIdx = StreamController.alsaCardIndex(audioDevice);
      const devMatch = audioDevice.match(/^(?:plug)?hw:\d+,(\d+)/) || audioDevice.match(/DEV=(\d+)/);
      if (cardIdx === null) {
        // audioDevice not yet set, unrecognised, or its card is not plugged in
        // — skip rather than kill anything on a guess.
        console.warn(`⚠️  [Cam${this.streamId}] Audio device "${audioDevice}" is not a present card — skipping audio cleanup`);
        return;
      }

      const pcmPath = `/dev/snd/pcmC${cardIdx}D${devMatch ? devMatch[1] : 0}c`;
      console.log(`🎤 [Cam${this.streamId}] Checking ${pcmPath} (${audioDevice})...`);

      // Identify which PIDs are holding this PCM device.
      const { pids, available, privileged } = await this._fuser(pcmPath);

      if (!available) {
        console.warn(
          `⚠️  [Cam${this.streamId}] Cannot check ${pcmPath} (fuser not installed) — ` +
          `a stale ffmpeg would surface as an ALSA "Device or resource busy"`
        );
        return;
      }

      if (pids.length === 0) {
        if (privileged) {
          console.log(`✅ [Cam${this.streamId}] Audio device already free`);
        } else {
          console.warn(
            `⚠️  [Cam${this.streamId}] No dp-owned process holds ${pcmPath}, but the ` +
            `privileged check could not run (see migrations/0009-fuser-sudoers.sh)`
          );
        }
        return;
      }

      for (const pidStr of pids) {
        const pid = parseInt(pidStr, 10);
        if (!pid) continue;

        // Never kill the sibling camera's active ffmpeg (set by server.js in the
        // "preparing" handler so that starting cam2 cannot tear down cam1's stream).
        if (this.protectedAudioPid && pid === this.protectedAudioPid) {
          console.log(`🛡️  [Cam${this.streamId}] Sparing PID ${pid} (sibling camera's active ffmpeg)`);
          continue;
        }

        console.log(`🔪 [Cam${this.streamId}] Killing stale audio holder PID ${pid}...`);
        // Plain `kill` (no sudo): the holder is one of our own ffmpeg children,
        // so dp owns it, and `sudo kill` has no NOPASSWD grant.
        try { await execPromise(`kill -9 ${pid} 2>/dev/null || true`); } catch (_) {}
      }

      // Let the ALSA kernel driver fully release the device before GStreamer opens it.
      await new Promise((resolve) => setTimeout(resolve, 400));
      console.log(`✅ [Cam${this.streamId}] ALSA audio device released`);
    } catch (error) {
      console.log(`⚠️  [Cam${this.streamId}] Audio device cleanup warning: ${error.message}`);
    }
  }

  /**
   * Kill any process using a specific port
   */
  async _killPortProcess(port) {
    const { exec } = require("child_process");
    const util = require("util");
    const execPromise = util.promisify(exec);

    try {
      let pids = [];

      // Method 1: Try lsof first
      try {
        const { stdout: lsofOut } = await execPromise(
          `lsof -ti:${port} 2>/dev/null || true`,
        );
        if (lsofOut.trim()) {
          pids = lsofOut
            .trim()
            .split("\n")
            .filter((p) => p && !isNaN(p));
          console.log(`lsof found PIDs using port ${port}:`, pids);
        }
      } catch (err) {
        console.log("lsof not available or failed");
      }

      // Method 2: Try fuser as fallback
      if (pids.length === 0) {
        try {
          const { stdout: fuserOut } = await execPromise(
            `fuser ${port}/tcp 2>/dev/null || true`,
          );
          if (fuserOut.trim()) {
            pids = fuserOut
              .trim()
              .split(/\s+/)
              .filter((p) => p && !isNaN(p));
            console.log(`fuser found PIDs using port ${port}:`, pids);
          }
        } catch (err) {
          console.log("fuser not available or failed");
        }
      }

      // Method 3: Try netstat/ss as last resort
      if (pids.length === 0) {
        try {
          const { stdout: netstatOut } = await execPromise(
            `netstat -tlnp 2>/dev/null | grep :${port} || ss -tlnp 2>/dev/null | grep :${port} || true`,
          );
          if (netstatOut.trim()) {
            console.log(`netstat/ss output:`, netstatOut);
            // Extract PID from output like "tcp 0 0 0.0.0.0:8554 0.0.0.0:* LISTEN 12345/gst-launch-1"
            const match = netstatOut.match(/(\d+)\//);
            if (match) {
              pids.push(match[1]);
              console.log(`netstat/ss found PID using port ${port}:`, pids);
            }
          }
        } catch (err) {
          console.log("netstat/ss not available or failed");
        }
      }

      // Kill all found PIDs
      if (pids.length > 0) {
        for (const pid of pids) {
          if (pid && !isNaN(pid)) {
            console.log(`Killing process ${pid} using port ${port}...`);
            try {
              process.kill(parseInt(pid), "SIGTERM");
              console.log(`Sent SIGTERM to ${pid}`);
            } catch (err) {
              console.log(`Could not send SIGTERM to ${pid}:`, err.message);
            }
          }
        }

        // Wait for graceful shutdown
        await new Promise((resolve) => setTimeout(resolve, 1000));

        // Force kill if still running
        for (const pid of pids) {
          if (pid && !isNaN(pid)) {
            try {
              process.kill(parseInt(pid), "SIGKILL");
              console.log(`Sent SIGKILL to ${pid}`);
            } catch (err) {
              // Process already dead, that's fine
              console.log(`Process ${pid} already terminated`);
            }
          }
        }

        // Wait a bit more for port to be released
        await new Promise((resolve) => setTimeout(resolve, 500));
      } else {
        console.log(`No process found using port ${port}`);
      }
    } catch (error) {
      console.log(`Error checking port ${port}:`, error.message);
    }
  }

  /**
   * Build PNG overlay pipeline with graphics overlay
   * Uses gdkpixbufoverlay to overlay a dynamically updated PNG file
   * This is MUCH simpler and more reliable than the compositor approach
   */
  _buildPNGOverlayPipeline() {
    const {
      destination,
      width,
      height,
      framerate,
      bitrate,
      overlayText,
    } = this.streamConfig;

    // Check whether a real graphics overlay (PNG) is actually needed.
    // When called purely for CLOCK_REALTIME (audio-enabled SRT/RTMP without
    // graphics), we pass an empty pngPath so gst-overlay-pipeline.py skips
    // the gdkpixbufoverlay element entirely while still applying CLOCK_REALTIME.
    const needsGraphicsOverlay = this._needsGraphicsOverlay();

    if (needsGraphicsOverlay) {
      console.log("🎨 Graphics overlay enabled - using PNG overlay (gdkpixbufoverlay)");
    } else {
      console.log("🕒 Routing through Python pipeline to apply CLOCK_REALTIME (A/V sync fix)");
    }

    const protocol = this.streamConfig.protocol || "srt";

    // RTSP mode publishes into the local MediaMTX, which re-serves the stream as
    // RTSP to every consumer (remote Wowza pull, local OBS, HLS). There are two
    // publish transports and the CODEC picks between them:
    //
    //   h264 → RTMP/FLV on :1935  — the long-standing, proven path, unchanged.
    //   h265 → RTSP/RTP on :8554  — FLV cannot carry HEVC, RTP can (RFC 7798).
    //
    // Before this split there was only the RTMP transport, so choosing H.265 on
    // RTSP was silently downgraded to H.264 with no indication to the user.
    // Keeping H.264 on RTMP means selecting H.265 is the only thing that changes
    // behaviour — if the RTSP publish misbehaves, switching the codec back is a
    // complete rollback.
    const rtspPublishesHevc =
      protocol === "rtsp" && this.streamConfig.codec === "h265";
    const scriptProtocol =
      protocol === "rtsp" ? (rtspPublishesHevc ? "rtsp" : "rtmp") : protocol;

    // Build the full destination URL based on protocol
    let effectiveDestination = destination || "";
    if (protocol === "rtsp") {
      effectiveDestination = rtspPublishesHevc
        ? `rtsp://localhost:8554${this.rtspPath}`
        : `rtmp://localhost:1935${this.rtspPath}`;
    } else if (!effectiveDestination) {
      if (protocol === "srt") {
        effectiveDestination = `srt://:${this.srtDefaultPort}`;
      } else if (protocol === "rtmp") {
        effectiveDestination = "rtmp://localhost:1935/stream";
      }
    }
    // Which path to hand the pipeline, and therefore whether it builds an
    // overlay element at all.
    //
    // Passing it only when an overlay is already on meant turning one on later
    // did nothing: the running pipeline had no element to draw into, so the
    // overlay could not appear until the stream was restarted by hand. Passing
    // it always would be wrong too — above 1080p the pipeline downscales before
    // compositing so the 1920x1080 overlay lines up with the frame, and forcing
    // that on a 4K stream with no overlay would quietly halve its output.
    //
    // So: always when the frame is already within the overlay's own resolution
    // (the element is then free and the overlay can be switched on live), and
    // otherwise only when an overlay is actually active. gst-overlay-pipeline.py
    // decides from there whether an element is worth building — see its
    // overlay_path_given handling.
    const fitsOverlayResolution =
      (this.streamConfig.width || 0) <= 1920 && (this.streamConfig.height || 0) <= 1080;
    const pngPath = (needsGraphicsOverlay || fitsOverlayResolution) ? this.pngOverlayPath : "";
    // Recorded so server.js can tell whether a running pipeline could show an
    // overlay at all, and rebuild only when it genuinely has to.
    this.pipelineHasOverlayElement = !!pngPath;

    // Per-element formatting (fall back to legacy shared values)
    const titleFs = this.streamConfig.titleFontSize || this.streamConfig.overlayFontSize || 32;
    const titleColor = this._colorToInt(this.streamConfig.titleColor || this.streamConfig.overlayColor || "white");
    const titleBackground = this.streamConfig.titleBackground || this.streamConfig.overlayBackground || "transparent";
    const tsFs = this.streamConfig.timestampFontSize || Math.round((this.streamConfig.overlayFontSize || 32) * 0.75);
    const tsColor = this._colorToInt(this.streamConfig.timestampColor || this.streamConfig.overlayColor || "white");
    const tsBackground = this.streamConfig.timestampBackground || this.streamConfig.overlayBackground || "transparent";

    // Scale font sizes the same way the text-only pipeline does (1.5x for 1080p)
    const scaledTitleFontSize = Math.round(titleFs * 1.5);
    const scaledTsFontSize = Math.round(tsFs * 1.5);

    console.log(`🎨 PNG overlay formatting — Title: size=${titleFs}→${scaledTitleFontSize}, color=${titleColor}, bg=${titleBackground}`);
    console.log(`🎨 PNG overlay formatting — Timestamp: size=${tsFs}→${scaledTsFontSize}, color=${tsColor}, bg=${tsBackground}`);
    console.log(`🎨 Raw config values — titleFontSize=${this.streamConfig.titleFontSize}, timestampFontSize=${this.streamConfig.timestampFontSize}, overlayFontSize=${this.streamConfig.overlayFontSize}`);

    const timestampFormat = this.streamConfig.timestampFormat || "%Y-%m-%d %H:%M:%S";
    const titlePosition = this.streamConfig.titlePosition || "top-left";
    const timestampPosition = this.streamConfig.timestampPosition || "bottom-right";

    // Use the PNG overlay helper script
    const scriptPath = path.join(__dirname, 'png-overlay-helper.sh');

    // Only pass overlay text if the Title checkbox is enabled
    const effectiveOverlayText = this.streamConfig.overlayEnabled ? (overlayText || "") : "";
    // Only pass timestamp if the Timestamp checkbox is enabled
    const effectiveShowTimestamp = this.streamConfig.showTimestamp ? "true" : "false";

    // Resolve the audio device string passed to gst-overlay-pipeline.py:
    //
    //   audioSource === "external"  → always use the ALSA device string.
    //     The Python script detects a non-sentinel value and switches to the
    //     fdsink hybrid output so ffmpeg can mux the ALSA audio in.
    //
    //   audioSource === "video" + RTSP input  → sentinel "rtsp".
    //     gst-overlay-pipeline.py installs a pad-added handler on decodebin
    //     to tap the embedded RTSP audio track.
    //
    //   audioSource === "video" + NDI input   → sentinel "ndi".
    //     gst-overlay-pipeline.py wires the ndisrcdemux audio pad into an
    //     audiomixer → avenc_aac chain in the static pipeline string.
    //
    //   audioSource === "video" + USB input   → ALSA device (camera mic).
    const audioDevice = this.streamConfig.audioEnabled
      ? (this.streamConfig.audioSource === "external"
          ? (this.streamConfig.audioDevice || "plughw:2,0")
          : (this.inputSource.type === "rtsp"
              ? "rtsp"
              : this.inputSource.type === "rtmp"
                ? "rtmp"
                : this.inputSource.type === "ndi"
                  ? "ndi"
                  : (this.streamConfig.audioDevice || "plughw:2,0")))
      : "";

    // H.265 is incompatible with RTMP (FLV container only supports H.264). It is
    // fine on SRT (MPEG-TS) and on the RTSP publish transport (RTP) — scriptProtocol
    // is already 'rtsp' rather than 'rtmp' in that case, per rtspPublishesHevc above.
    const scriptCodec = (this.streamConfig.codec === "h265" && scriptProtocol !== "rtmp") ? "h265" : "h264";

    const scriptArgs = [
      this.cameraDevice,
      width.toString(),
      height.toString(),
      framerate.toString(),
      bitrate.toString(),
      scriptProtocol,   // 'rtsp' translated to 'rtmp' for the shell/Python scripts
      effectiveDestination,
      pngPath,
      effectiveOverlayText,
      effectiveShowTimestamp,
      scaledTitleFontSize.toString(),
      titleColor.toString(),
      titleBackground,
      timestampFormat,
      titlePosition,
      timestampPosition,
      audioDevice,
      // Per-element timestamp formatting (new args)
      scaledTsFontSize.toString(),
      tsColor.toString(),
      tsBackground,
      scriptCodec,
      // Input source type, stream URL (RTSP or RTMP), and NDI source name (args 22-24)
      this.inputSource.type || "usb",
      this.inputSource.rtspUrl || this.inputSource.rtmpUrl || "",  // arg 23 — URL for rtsp/rtmp
      this.inputSource.ndiName || "",   // arg 24 — empty for USB, RTSP, and RTMP sources
      // Video orientation (args 25-26)
      (this.streamConfig.flipHorizontal || false).toString(),  // arg 25
      (this.streamConfig.flipVertical   || false).toString(),  // arg 26
      // Camera capture format (arg 27) — 'mjpeg' or 'yuyv'
      this.captureFormat || "mjpeg",                           // arg 27
      // Preview RTMP path for MediaMTX (arg 28) — /preview or /preview2
      `rtmp://localhost:1935${this.previewPath}`,              // arg 28
      // Active encoder (arg 29) — e.g. mpph264enc, vaapih264enc, x264enc
      // Lets gst-overlay-pipeline.py select the right encoder and JPEG decoder
      this.streamConfig.encoder || "mpph264enc",              // arg 29
      // Keyframe interval in seconds (arg 30) — the script converts it to a frame
      // count using arg 4 (framerate). Optional; the script defaults to 1s.
      (this.streamConfig.keyframeInterval || 1).toString(),   // arg 30
      // Rate the camera captures at (arg 31). Differs from arg 4 when the camera
      // cannot capture at the output rate — see _clampFramerateToCamera().
      String(this._captureRate()),                              // arg 31
    ];

    return {
      useCompositorScript: true,
      scriptPath: scriptPath,
      scriptArgs: scriptArgs,
    };
  }

  /**
   * Build GStreamer pipeline based on configuration
   */
  /**
   * Wait until the A/V alignment can be worked out, then start the mux.
   *
   * Two numbers make the alignment, and neither is a setting:
   *   • the wall-clock instant the muxer's first frame was CAPTURED, announced
   *     by the GStreamer pipeline on stderr;
   *   • the PTS that muxer wrote for it, read out of the video pipe here.
   * Their difference converts any wall-clock instant into a position on the
   * MPEG-TS timeline — which is exactly what the ALSA input needs, since its
   * timestamps are the sound card's capture times in the same wall clock.
   *
   * `onReady(bufferedStart, alignSec)` is called once. Nothing read from the
   * pipe is consumed: every byte is handed over to be written to ffmpeg first.
   * alignSec is null when the alignment could not be established, which is the
   * caller's signal to fall back to stamp-at-read.
   */
  _collectAlignment(stream, onReady) {
    // Both ends read the same variable: the pipeline skips the announcement,
    // this skips the wait, and the stream behaves exactly as it did before.
    const legacy = process.env.AVSYNC_LEGACY === "1";
    // The announcement is printed when the first frame reaches the muxer, so
    // it is already on its way when these bytes arrive; this only covers the
    // two pipes being read in a different order.
    const WAIT_MS = 1000;
    // A video PES header turns up within a packet or two. This much without
    // one means the stream is not what we think it is.
    const MAX_BYTES = 2 * 1024 * 1024;

    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;

    const finish = (alignSec) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stream.removeListener("data", onData);
      onReady(Buffer.concat(chunks), alignSec);
    };

    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (legacy) return finish(null);
      if (timer === null) timer = setTimeout(() => finish(null), WAIT_MS);
      if (this._avsyncEpochNs == null) {
        if (total > MAX_BYTES) finish(null);
        return;
      }
      const pts = tsTimestamps.firstVideoPtsSeconds(Buffer.concat(chunks));
      if (pts === null) {
        if (total > MAX_BYTES) finish(null);
        return;
      }
      this._avsyncVideoStartSec = pts;
      finish(this._avsyncAlignment(pts));
    };

    stream.on("data", onData);
  }

  /**
   * What to add to the ALSA input's own timestamps to put them on the video
   * timeline, or null if that cannot be worked out.
   */
  _avsyncAlignment(videoStartSec) {
    if (this._avsyncEpochNs == null) return null;
    const captureEpochSec = this._avsyncEpochNs / 1e9;
    // Audio timestamp T (wall clock) belongs at videoStart + (T - captureEpoch)
    // on the muxer's timeline, so everything is shifted by the difference.
    let shift = videoStartSec - captureEpochSec;
    // A filter that looks ahead emits each sample later than the timestamp it
    // carries, so the input is advanced by exactly that much. This is why the
    // filter's latency never reaches a human either.
    shift -= this._audioFilterLatencySec || 0;
    return Number.isFinite(shift) ? shift : null;
  }

  /**
   * Choose the rate the CAMERA captures at, for the configured output rate.
   *
   * The output rate (streamConfig.framerate) is what the stream and the
   * recording carry, and it is never changed here: some countries require
   * broadcasts and recordings at 25 fps, and a camera that only does 15/20/30
   * must still be able to produce that. So when the camera does not advertise
   * the requested rate at the configured width×height (in the active capture
   * format), it captures at the closest rate ABOVE it and the pipeline's
   * videorate drops frames down to the output rate (30 → 25 drops one frame in
   * six). Only when the camera has nothing at or above the request does it
   * capture at its fastest rate, and videorate repeats frames to fill.
   *
   * Without this, v4l2src would be asked for a rate the camera does not offer
   * and fail the pipeline with "not-negotiated (-4)" — which is why this used
   * to lower the output rate instead.
   *
   * Sets this.captureFramerate. Fails open: any parse/exec error captures at the
   * output rate, as before.
   */
  async _clampFramerateToCamera() {
    const { width, height, framerate } = this.streamConfig;
    this.captureFramerate = framerate;
    const wantFmt = (this.captureFormat || "mjpeg").toLowerCase() === "yuyv" ? "YUYV" : "MJPG";
    const targetSize = `${width}x${height}`;
    try {
      const { stdout } = await execAsync(
        `sudo v4l2-ctl -d ${this.cameraDevice} --list-formats-ext 2>/dev/null || true`,
        { timeout: 4000 },
      );
      const rates = [];
      let curFmt = null, curSize = null;
      for (const line of stdout.split("\n")) {
        const fmtM = line.match(/\[\d+\]:\s*'(\w+)'/);
        if (fmtM) { curFmt = fmtM[1]; curSize = null; continue; }
        const sizeM = line.match(/Size: Discrete (\d+)x(\d+)/);
        if (sizeM) { curSize = `${sizeM[1]}x${sizeM[2]}`; continue; }
        const fpsM = line.match(/\(([\d.]+)\s*fps\)/);
        if (fpsM && curFmt === wantFmt && curSize === targetSize) {
          const fps = Math.round(parseFloat(fpsM[1]));
          if (!rates.includes(fps)) rates.push(fps);
        }
      }
      if (rates.length === 0 || rates.includes(framerate)) return; // native or unknown → capture as configured
      rates.sort((a, b) => a - b);
      const above = rates.filter((r) => r > framerate);
      const capture = above.length ? above[0] : rates[rates.length - 1];
      this.captureFramerate = capture;
      console.log(`🎞️  [Cam${this.streamId}] Camera has no ${framerate}fps at ${targetSize} (${wantFmt}; offers ${rates.join(", ")}) — ` +
                  `capturing at ${capture}fps and converting to ${framerate}fps`);
    } catch (e) {
      console.warn(`⚠️  [Cam${this.streamId}] Framerate capability check failed (${e.message}) — capturing at ${framerate}fps`);
    }
  }

  /** The rate v4l2src asks the camera for; see _clampFramerateToCamera(). */
  _captureRate() {
    return this.captureFramerate || this.streamConfig.framerate;
  }

  _buildGStreamerPipeline() {
    const {
      protocol,
      destination,
      width,
      height,
      framerate,
      bitrate,
      encoder,
    } = this.streamConfig;

    // H.265 is incompatible with RTMP (FLV container only supports H.264)
    const codec = (this.streamConfig.codec === "h265" && protocol !== "rtmp") ? "h265" : "h264";

    // Keyframe (IDR) interval derived from the configured framerate — see the matching
    // block in gst-overlay-pipeline.py. Previously hard-coded to 15 frames (mpp: 5),
    // values chosen for a 30fps target; at 60fps they produced 4 (resp. 12) IDRs per
    // second, burning most of the bitrate on full frames instead of detail.
    const keyframeSecs = parseFloat(this.streamConfig.keyframeInterval) || 1;
    const gopFrames = Math.max(1, Math.round(framerate * keyframeSecs));

    // VBR target as a percentage of the bitrate ceiling for the VA-API encoders.
    // The va plugin defaults to CBR, which wastes bitrate on a static table and then
    // has nothing left for the break — see the matching note in gst-overlay-pipeline.py.
    const vaTargetPct = parseInt(process.env.VA_TARGET_PERCENTAGE || "80", 10);

    // Check if graphics overlay is needed (see _needsGraphicsOverlay).
    const needsGraphicsOverlay = this._needsGraphicsOverlay();

    // Route through the Python GStreamer script when:
    //   1. Graphics overlay is needed (gdkpixbufoverlay), OR
    //   2. Audio is enabled on SRT/RTMP — the Python script forces the pipeline
    //      clock to CLOCK_REALTIME, which matches the time base used by ffmpeg's
    //      -use_wallclock_as_timestamps flag on the ALSA audio input. Without
    //      this, GStreamer defaults to CLOCK_MONOTONIC (raw hardware oscillator),
    //      which drifts ~764 µs/s relative to CLOCK_REALTIME — accumulating
    //      ~22 seconds of A/V offset after 8 hours.
    const needsPythonForClock =
      (protocol === "srt" || protocol === "rtmp" || protocol === "rtsp") &&
      this.streamConfig.audioEnabled;

    if (needsGraphicsOverlay || needsPythonForClock) {
      return this._buildPNGOverlayPipeline();
    }

    let pipeline;
    if (this.inputSource.type === "ndi" && this.inputSource.ndiName) {
      // NDI source: ndisrc outputs application/x-ndi; ndisrcdemux splits it into
      // separate "video" (video/x-raw) and "audio" (audio/x-raw) dynamic pads.
      pipeline = [
        "ndisrc",
        `ndi-name="${this.inputSource.ndiName}"`,
        "connect-timeout=5000",
        "!", "ndisrcdemux", "name=ndi_demux",
        "ndi_demux.video",
        "!",
        "queue", "max-size-buffers=3", "max-size-time=0", "max-size-bytes=0", "leaky=downstream",
        "!",
        "videoconvert",
        "!",
        "videoscale",
        "!",
        `video/x-raw,width=${width},height=${height}`,
        "!",
        "videorate",
        "!",
        `video/x-raw,framerate=${framerate}/1`,
        "!",
      ];
    } else if (this.inputSource.type === "rtmp" && this.inputSource.rtmpUrl) {
      // RTMP source: pull from an RTMP server, decode the FLV stream, normalise
      // resolution/rate, then re-encode with overlays.
      // caps=video/x-raw restricts decodebin to video-only src pads — prevents
      // the unlinked decoded audio pad from returning NOT_LINKED and killing the pipeline.
      pipeline = [
        "rtmpsrc", `location=${this.inputSource.rtmpUrl}`,
        "!", "decodebin",
        "caps=video/x-raw",
        "!", "videoconvert",
        "!", "videoscale",
        "!", `video/x-raw,width=${width},height=${height}`,
        "!", "videorate", "!", `video/x-raw,framerate=${framerate}/1`,
        "!",
      ];
    } else if (this.inputSource.type === "rtsp" && this.inputSource.rtspUrl) {
      // RTSP source: decode the incoming stream, normalise resolution/rate, then
      // re-encode with overlays.  videoconvert is required immediately after
      // decodebin because decodebin emits dynamic caps (NV12, I420, BGRx, etc.)
      // that downstream fixed-caps elements (videoscale caps filter, videorate)
      // cannot negotiate without an explicit conversion step.
      pipeline = [
        "rtspsrc", `location=${this.inputSource.rtspUrl}`, "latency=200", "protocols=tcp",
        "!", "decodebin",
        "!", "videoconvert",
        "!", "videoscale",
        "!", `video/x-raw,width=${width},height=${height}`,
        "!", "videorate",
        "!", `video/x-raw,framerate=${framerate}/1`,
        "!",
      ];
    } else if (this.captureFormat === 'yuyv') {
      // YUYV-only cameras (e.g. Minrray/Cypress): no MJPEG support.
      // Omit format=YUYV from caps — Rockchip's RGA-backed videoconvert doesn't
      // list YUYV in its static sink pad template, causing a parse-time link
      // failure when format=YUYV is explicitly constrained.  Without it,
      // GStreamer negotiates YUYV at runtime and videoconvert outputs NV12.
      // Also omit framerate from the v4l2src caps — some YUYV cameras (e.g.
      // Minrray10) only deliver 1280x720 at 15 fps, so a 30/1 request fails
      // with "not-negotiated (-4)".  videorate below normalises whatever the
      // camera delivers to the requested stream framerate.
      pipeline = [
        "v4l2src",
        `device=${this.cameraDevice}`,
        "do-timestamp=true",
        "!",
        `video/x-raw,width=${width},height=${height}`,
        "!",
        "videoconvert",
        "!",
        "video/x-raw,format=NV12",
        "!",
        "videorate",
        "!",
        `video/x-raw,framerate=${framerate}/1`,
        "!",
      ];
    } else {
      // jpegparse is required before mppjpegdec (Rockchip hardware decoder needs parsed
      // frames), but omitted for software jpegdec — jpegparse is too strict and rejects
      // JPEG streams with minor header quirks (e.g. "Duplicated or bad SOF marker") that
      // jpegdec handles gracefully on its own.
      const _jpegDec = this._getJpegDecoder(encoder);
      const _jpegParseElems = _jpegDec === "mppjpegdec" ? ["jpegparse", "!"] : [];
      pipeline = [
        // USB camera: MJPEG capture → hardware or software JPEG decode → rate control
        // Decoder is chosen by _getJpegDecoder(): mppjpegdec on Rockchip, jpegdec elsewhere.
        "v4l2src",
        `device=${this.cameraDevice}`,
        "do-timestamp=true",
        "!",
        `image/jpeg,width=${width},height=${height},framerate=${this._captureRate()}/1`,
        "!",
        ..._jpegParseElems,
        _jpegDec,
        "!",
        "videorate",
        "!",
        `video/x-raw,framerate=${framerate}/1`,
        "!",
      ];
    }

    // Insert videoflip before overlays so text stays right-side-up.
    // Methods: 0=none, 2=rotate-180 (H+V), 4=horizontal-flip, 5=vertical-flip
    const flipH = this.streamConfig.flipHorizontal || false;
    const flipV = this.streamConfig.flipVertical   || false;
    let flipMethod = 0;
    if (flipH && flipV) flipMethod = 2;
    else if (flipH)     flipMethod = 4;
    else if (flipV)     flipMethod = 5;
    if (flipMethod !== 0) {
      pipeline.push("videoflip", `method=${flipMethod}`, "!");
    }

    // Add overlays if any individual overlay is enabled
    const hasAnyOverlay = this.streamConfig.overlayEnabled || this.streamConfig.showTimestamp;
    if (hasAnyOverlay) {
      // Convert to format suitable for textoverlay
      pipeline.push("videoconvert", "!");

      // Add timestamp overlay if enabled (per-element formatting)
      if (this.streamConfig.showTimestamp) {
        const tsPosition =
          this.streamConfig.timestampPosition || "bottom-right";
        const [vpos, hpos] = tsPosition.split("-");
        const valign =
          vpos === "bottom" ? "bottom" : vpos === "center" ? "center" : "top";
        const halign =
          hpos === "left" ? "left" : hpos === "right" ? "right" : "center";

        // Per-element font size (fall back to legacy shared value)
        const tsFs = this.streamConfig.timestampFontSize || Math.round((this.streamConfig.overlayFontSize || 32) * 0.75);
        const scaledFontSize = Math.round(tsFs * 1.5);
        const tsColor = this.streamConfig.timestampColor || this.streamConfig.overlayColor || "white";
        const tsBg = this.streamConfig.timestampBackground || this.streamConfig.overlayBackground || "transparent";
        console.log(`🎨 Text-only pipeline — Timestamp: size=${tsFs}→${scaledFontSize}, color=${tsColor}, bg=${tsBg}`);

        const timestampArgs = [
          "clockoverlay",
          `valignment=${valign}`,
          `halignment=${halign}`,
          `font-desc=Sans Bold ${scaledFontSize}`,
          `color=${this._colorToInt(tsColor)}`,
          `time-format="${this.streamConfig.timestampFormat || '%Y-%m-%d %H:%M:%S'}"`,
        ];

        if (tsBg !== "transparent") {
          timestampArgs.push("shaded-background=true");
        }

        timestampArgs.push("xpad=20", "ypad=0", "!");
        pipeline.push(...timestampArgs);
      }

      // Add custom text overlay 1 (main title) - only if Title checkbox is enabled
      if (this.streamConfig.overlayEnabled && (this.streamConfig.overlayText || this.streamConfig.customText1)) {
        const text =
          this.streamConfig.overlayText || this.streamConfig.customText1;

        const position =
          this.streamConfig.titlePosition ||
          this.streamConfig.overlayPosition ||
          "bottom-left";
        const [vpos, hpos] = position.split("-");
        const valign =
          vpos === "bottom" ? "bottom" : vpos === "center" ? "center" : "top";
        const halign =
          hpos === "left" ? "left" : hpos === "right" ? "right" : "center";

        // Per-element font size (fall back to legacy shared value)
        const titleFs = this.streamConfig.titleFontSize || this.streamConfig.overlayFontSize || 32;
        const scaledFontSize = Math.round(titleFs * 1.5);
        const titleClr = this.streamConfig.titleColor || this.streamConfig.overlayColor || "white";
        const titleBg = this.streamConfig.titleBackground || this.streamConfig.overlayBackground || "transparent";

        const textArgs = [
          "textoverlay",
          `text="${text}"`,
          `valignment=${valign}`,
          `halignment=${halign}`,
          `font-desc=Sans Bold ${scaledFontSize}`,
          `color=${this._colorToInt(titleClr)}`,
        ];

        if (titleBg !== "transparent") {
          textArgs.push("shaded-background=true");
        }

        textArgs.push("xpad=20", "ypad=0", "!");
        pipeline.push(...textArgs);
      }

      // Add custom text overlay 2 (subtitle/secondary text)
      if (this.streamConfig.customText2) {
        const valign =
          this.streamConfig.overlayPosition === "bottom" ? "bottom" : "center";
        pipeline.push(
          "textoverlay",
          `text="${this.streamConfig.customText2}"`,
          `valignment=${valign}`,
          "halignment=center",
          `font-desc=Sans ${Math.floor(this.streamConfig.overlayFontSize * 0.75)}`,
          `color=${this._colorToInt(this.streamConfig.overlayColor)}`,
          "shaded-background=true",
          "!",
        );
      }

      // Add logo overlay if path provided
      if (this.streamConfig.logoPath) {
        // Note: gdkpixbufoverlay requires the image file to exist
        pipeline.push(
          "gdkpixbufoverlay",
          `location=${this.streamConfig.logoPath}`,
          "offset-x=20",
          "offset-y=20",
          "!",
        );
      }
    }

    // Graphics overlay compositing is disabled for now
    // The compositor requires a complex multi-source pipeline that doesn't work
    // well with our linear pipeline building approach
    //
    // TODO: Implement proper compositor using gst-launch-1.0 with multiple sources

    // For now, just use the normal pipeline
    // When using MPP hardware path without overlays, mppjpegdec outputs NV12 directly
    // so we can skip videoconvert before the tee to save CPU
    // Both mpph264enc and mpph265enc receive NV12 from mppjpegdec directly
    if ((encoder === "mpph264enc" || codec === "h265") && !hasAnyOverlay) {
      pipeline.push("video/x-raw,format=NV12", "!", "tee", "name=t");
    } else {
      pipeline.push("videoconvert", "!", "tee", "name=t");
    }

    // Branch 1: Encoding pipeline for streaming
    // IMPORTANT: must be limited + leaky. Default queue (200 buf / 10 MB, non-leaky) blocks the
    // entire capture chain when the encoder is momentarily slow (e.g. thermal throttle), which
    // causes kernel V4L2 buffer overflows and frame drops at the driver level.
    pipeline.push(
      "t.", "!",
      "queue",
      "max-size-buffers=2",   // Only 2 raw NV12 frames — encoder must keep up
      "max-size-time=0",      // Disable time limit (use buffer count only)
      "max-size-bytes=0",     // Disable byte limit (use buffer count only)
      "leaky=downstream",     // Drop oldest raw frame on overflow rather than blocking capture
      "!",
    );

    // Encoding pipeline
    if (codec === "h265") {
      // H.265 (HEVC) — incompatible with RTMP (FLV only supports H.264);
      // only reached for SRT / RTSP.  Encoder chosen by hardware family.
      if (encoder === "vah264enc") {
        // Intel VA-API H.265 — modern VA plugin (vah265enc, gstreamer1.0-plugins-bad)
        const bitrate_kbps = Math.round(bitrate / 1000);
        pipeline.push(
          "videoconvert", "!", "video/x-raw,format=NV12", "!",
          "vah265enc",
          `bitrate=${bitrate_kbps}`,
          `key-int-max=${gopFrames}`,
          "rate-control=vbr",              // see gst-overlay-pipeline.py for why not CBR
          `target-percentage=${vaTargetPct}`,
          "!",
          "video/x-h265,stream-format=byte-stream",
          "!",
          "h265parse",
          "config-interval=-1",
          "!",
        );
      } else if (encoder === "vaapih264enc") {
        // Intel VA-API H.265 — legacy gst-vaapi plugin
        const bitrate_kbps = Math.round(bitrate / 1000);
        pipeline.push(
          "videoconvert",
          "!",
          "vaapih265enc",
          `bitrate=${bitrate_kbps}`,
          "rate-control=vbr",
          `keyframe-period=${gopFrames}`,
          "!",
          "video/x-h265,stream-format=byte-stream",
          "!",
          "h265parse",
          "config-interval=-1",
          "!",
        );
      } else {
        // Rockchip MPP H.265 hardware encoder (Orange Pi 5 / RK3588)
        if (hasAnyOverlay) {
          pipeline.push("videoconvert", "!", "video/x-raw,format=NV12", "!");
        }
        pipeline.push(
          "mpph265enc",
          `bps=${bitrate}`,
          `bps-max=${Math.round(bitrate * 1.6)}`,
          "rc-mode=vbr",
          `gop=${gopFrames}`,
          "header-mode=each-idr", // VPS/SPS/PPS prepended to every IDR in the bitstream
          "!",
          "video/x-h265,stream-format=byte-stream",
          "!",
          "h265parse",
          "config-interval=-1",   // Inline parameter sets; RTMP not supported with H.265
          "!",
        );
      }
    } else if (encoder === "vah264enc") {
      // Intel VA-API H.264 encoder — modern VA plugin (gstreamer1.0-plugins-bad, Ubuntu 22+).
      // Requires NV12 input; videoconvert handles the I420→NV12 conversion from jpegdec.
      // bitrate in kbps, key-int-max sets IDR interval.
      const bitrate_kbps = Math.round(bitrate / 1000);
      pipeline.push(
        "videoconvert", "!", "video/x-raw,format=NV12", "!",
        "vah264enc",
        `bitrate=${bitrate_kbps}`,
        `key-int-max=${gopFrames}`,
        "rate-control=vbr",                // see gst-overlay-pipeline.py for why not CBR
        `target-percentage=${vaTargetPct}`,
        "!",
        "video/x-h264,stream-format=byte-stream",
        "!",
        "h264parse",
        `config-interval=${protocol === "rtmp" && this.streamConfig.audioEnabled ? "0" : "-1"}`,
        "!",
      );
    } else if (encoder === "vaapih264enc") {
      // Intel VA-API H.264 hardware encoder — legacy gst-vaapi plugin.
      // vaapih264enc accepts most raw formats via VA-API; videoconvert normalises.
      // bitrate is in kbps (not bps like mpph264enc).
      const bitrate_kbps = Math.round(bitrate / 1000);
      pipeline.push(
        "videoconvert",
        "!",
        "vaapih264enc",
        `bitrate=${bitrate_kbps}`,
        "rate-control=vbr",
        `keyframe-period=${gopFrames}`,
        "!",
        "video/x-h264,stream-format=byte-stream",
        "!",
        "h264parse",
        `config-interval=${protocol === "rtmp" && this.streamConfig.audioEnabled ? "0" : "-1"}`,
        "!",
      );
    } else if (encoder === "mpph264enc") {
      // Rockchip MPP H.264 hardware encoder (Orange Pi 5 / RK3588)
      // When no overlay, NV12 comes directly from mppjpegdec — no videoconvert needed
      if (hasAnyOverlay) {
        pipeline.push("videoconvert", "!", "video/x-raw,format=NV12", "!");
      }
      pipeline.push(
        "mpph264enc",
        `bps=${bitrate}`,
        // Allow bursts up to 1.6x target for motion headroom. Pure CBR (bps-max=bps) forces
        // the encoder to raise quantizer on high-motion frames (fast pool shots) causing
        // pixelation. SRT latency=500ms absorbs short bursts; average stays at target bps.
        `bps-max=${Math.round(bitrate * 1.6)}`,
        "rc-mode=vbr",          // VBR with bps-max cap = constrained VBR — best quality/stability tradeoff
        `gop=${gopFrames}`,
        "header-mode=each-idr", // SPS/PPS prepended to every IDR in the bitstream
        "profile=baseline", // No B-frames — required for RTMP/FLV and better for low-latency
        "!",
        "video/x-h264,stream-format=byte-stream",
        "!",
        "h264parse",
        // RTMP+audio hybrid: config-interval=0 — SPS/PPS go only into the MPEG-TS PMT.
        // ffmpeg reads them once from the PMT and emits ONE AVC sequence header in the FLV.
        // With config-interval=-1 ffmpeg sees inline SPS/PPS before EVERY IDR and emits a
        // new sequence header + IDR NALU with the same DTS → MediaMTX drops the connection.
        // All other paths use -1 so OBS/players can resync after packet loss.
        `config-interval=${protocol === "rtmp" && this.streamConfig.audioEnabled ? "0" : "-1"}`,
        "!",
      );
    } else if (encoder === "x264enc") {
      // Software encoder (fallback)
      const bitrate_kbps = Math.round(bitrate / 1000);
      pipeline.push(
        "videoconvert",
        "!",
        "video/x-raw,format=I420",
        "!",
        "x264enc",
        `speed-preset=ultrafast`,
        `tune=zerolatency`,
        `bitrate=${bitrate_kbps}`,
        `key-int-max=${gopFrames}`,
        "threads=0",
        "sliced-threads=true",
        "!",
        "video/x-h264,stream-format=byte-stream",
        "!",
        "h264parse",
        `config-interval=${protocol === "rtmp" && this.streamConfig.audioEnabled ? "0" : "-1"}`,
        "!",
      );
    }

    // Add another tee after encoding to split H.264 for output and preview
    pipeline.push("tee", "name=t2");

    // Branch 2a: Output stream (SRT or RTMP) - from t2 (H.264)
    if (protocol === "srt") {
      // SRT streaming - low latency with error correction
      // Use srtsink as listener - device acts as server, OBS connects as client
      // Port 8891 (8890 is used by MediaMTX)

      console.log(
        `📡 SRT server mode - OBS should connect to: srt://${this._getLocalIP()}:${this.srtDefaultPort}`,
      );

      pipeline.push(
        "t2.",
        "!",
        "queue",
        "max-size-buffers=0", // Use time-based buffering
        "max-size-time=500000000", // 500 ms buffer — enough to absorb encoding spikes without adding latency
        "max-size-bytes=0",
        "leaky=downstream", // Drop old frames if queue is full
        "!",
        "mpegtsmux",
        "name=mux",
        "alignment=7", // Align packets for better compatibility
        "!",
      );

      if (this.streamConfig.audioEnabled) {
        // Hybrid mode: GStreamer outputs VIDEO-ONLY MPEG-TS to stdout.
        // ffmpeg captures audio from ALSA and muxes it with the incoming video,
        // then forwards everything to the SRT listener.
        //
        // Why video-only in the GStreamer mux:
        // mpegtsmux is a SYNCHRONIZING muxer. When audio is one of its inputs,
        // even a brief USB mic stall (ALSA underrun, USB clock drift) causes it
        // to freeze video output while waiting for the next audio timestamp to
        // align — producing pixelation. With a single video-only input, mpegtsmux
        // never has to wait for anything and video flows without interruption.
        //
        // A/V sync is maintained by:
        //   1. Deferred ffmpeg spawn: ALSA starts the instant GStreamer's first
        //      video chunk arrives, so both streams begin at ~t=0.
        //   2. aresample=async=1000: ffmpeg continuously resamples audio to
        //      match video timestamps, correcting USB clock drift on an ongoing
        //      basis without any accumulated offset.
        console.log(`🎤 Audio via ffmpeg ALSA (hybrid mode — video-only GStreamer mux)`);

        pipeline.push(
          "fdsink",
          "fd=1",      // stdout — video-only MPEG-TS piped to ffmpeg by Node.js
          "sync=false",
          "async=false",
        );
      } else {
        // No audio — GStreamer handles SRT directly (known stable path)
        pipeline.push(
          "srtsink",
          `uri=srt://:${this.srtDefaultPort}`,
          "wait-for-connection=false",
          "latency=500",
          "sync=false",
          "async=false",
        );
      }
    } else if (protocol === "rtmp" || protocol === "rtsp") {
      // RTSP mode: always push to local MediaMTX, which serves the stream as RTSP.
      // RTMP mode: push to the configured destination (or local MediaMTX as fallback).
      // Publish transport for RTSP mode is chosen by codec — h264 over RTMP/FLV
      // (proven path), h265 over RTSP/RTP because FLV cannot carry HEVC.
      const rtspPublishesHevc = protocol === "rtsp" && codec === "h265";
      const rtmpUrl =
        protocol === "rtsp"
          ? `rtmp://localhost:1935${this.rtspPath}`
          : (destination && destination.trim() !== ""
              ? destination
              : "rtmp://localhost:1935/stream");

      if (protocol === "rtsp") {
        console.log(`📡 RTSP server mode — MediaMTX serving: rtsp://${this._getLocalIP()}:8554${this.rtspPath}`);
        console.log(`   Also available as HLS: http://${this._getLocalIP()}:8888${this.rtspPath}`);
      } else {
        console.log(`📡 RTMP destination: ${rtmpUrl}`);
      }

      if (this.streamConfig.audioEnabled) {
        // ── RTMP hybrid mode ──────────────────────────────────────────────────
        // GStreamer outputs VIDEO-ONLY MPEG-TS to stdout (fdsink fd=1).
        // ffmpeg (spawned by Node.js) captures ALSA audio and muxes it with the
        // video before pushing the FLV stream to the RTMP server.
        //
        // This is identical in principle to the SRT hybrid path and fixes the
        // exact same root cause: the USB mic oscillator runs ~0.12% faster than
        // the system clock. In GStreamer's flvmux path that drift accumulates
        // over hours (causing the 1-hour delay). ffmpeg's wall-clock timestamps
        // on both inputs anchors them to the same reference so no accumulation
        // is possible, and aresample=async=1000 corrects residual jitter.
        console.log(`🎤 Audio via ffmpeg ALSA (${protocol.toUpperCase()} hybrid mode — video-only GStreamer mux)`);

        pipeline.push(
          "t2.", "!",
          "queue",
          "max-size-buffers=0",
          "max-size-time=500000000", // 500 ms — matches SRT hybrid; mpegtsmux is video-only so leaky is safe
          "max-size-bytes=0",
          "leaky=downstream",        // leaky is fine with a single-stream mux (no A/V wait)
          "!",
          "mpegtsmux",
          "name=mux",
          "alignment=7",             // Align TS packets for clean handoff to ffmpeg
          "!",
          "fdsink",
          "fd=1",                    // stdout — video-only MPEG-TS piped to ffmpeg by Node.js
          "sync=false",
          "async=false",
        );
        // No GStreamer audio branch — ffmpeg handles ALSA capture and muxing
      } else {
        // ── RTMP no-audio mode ────────────────────────────────────────────────
        // No USB clock drift to worry about (no audio clock). GStreamer handles
        // RTMP directly via flvmux. Note: do NOT add a second h264parse here —
        // the upstream h264parse config-interval=-1 negotiates stream-format=avc,
        // alignment=au directly with flvmux through the queue. A second parse
        // re-splits SPS+PPS+IDR into buffers with identical DTS values, causing
        // MediaMTX to drop readers with "DTS not monotonically increasing".
        if (rtspPublishesHevc) {
          // HEVC publish: rtspclientsink does its own RTP payloading, so the
          // stream goes to it directly with no mux and no avc caps filter.
          // protocols=tcp — publish is over loopback, interleaved TCP is free
          // and rules out local UDP socket-buffer loss before MediaMTX.
          console.log(`📡 RTSP publish (HEVC) — rtspclientsink → rtsp://localhost:8554${this.rtspPath}`);
          pipeline.push(
            "t2.", "!",
            "queue",
            "max-size-buffers=0",
            "max-size-time=2000000000", // 2 s, non-leaky — see note below
            "max-size-bytes=0",
            "!",
            "rtspclientsink",
            `location=rtsp://localhost:8554${this.rtspPath}`,
            "protocols=tcp",
            "latency=0",
          );
        } else {
        pipeline.push(
          "t2.", "!",
          "queue",
          "max-size-buffers=0",
          "max-size-time=2000000000", // 2 s — absorbs encoding spikes without audio latency concern
          "max-size-bytes=0",
          // No leaky — dropping encoded H264 frames causes DTS duplicates/gaps in flvmux
          "!",
          "video/x-h264,stream-format=avc,alignment=au",
          "!",
          "flvmux",
          "name=mux",
          "streamable=true",
          "!",
          "rtmpsink",
          `location=${rtmpUrl}`,
          "sync=false",
        );
        }
      }
    } else {
      throw new Error(`Unsupported protocol: ${protocol}`);
    }

    // Branch 2b: Preview stream — H.264 push to MediaMTX for WebRTC admin preview.
    // Taps raw video from tee t, scales to 720p/15fps, and pushes to rtmp://localhost:1935/preview.
    //
    // IMPORTANT: videoscale MUST come before the queue.
    // vah264enc/vaapih264enc propagate their VA-API surface pool upstream through the tee.
    // A queue before videoscale holds up to 10 full-res 1080p VA-API surfaces, exhausting
    // the pool — the main encoder then encodes from corrupted/recycled surfaces.
    // Scaling first creates a 720p system-memory buffer and immediately releases the VA surface.
    //
    // Preview encoder: always x264enc for VA-API main encoders (vah264enc / vaapih264enc).
    // Two concurrent VA-API sessions share the v4l2src buffer pool; the preview branch's
    // pool re-negotiation (720p vs 1080p) races with the main encoder and corrupts the main
    // stream AND spikes CPU ~30% extra on the N97. x264enc at ultrafast/720p/15fps uses
    // ~5-8% CPU and eliminates contention. Rockchip mpph264enc has no shared VA-API pool
    // and keeps hardware encoding for the preview.
    pipeline.push(
      "t.",
      "!",
      "videoscale",                      // scale BEFORE queue — releases VA surface immediately
      "!",
      "video/x-raw,width=1280,height=720",
      "!",
      "queue",
      "max-size-buffers=4",              // 720p system-memory frames, cheap to buffer
      "leaky=downstream",
      "!",
      "videorate",
      "!",
      "video/x-raw,framerate=15/1",
      "!",
      // Rockchip MPP: keep hardware encoding (no VA-API contention).
      // All VA-API variants + software: use x264enc to avoid pool contention.
      ...(encoder === "mpph264enc"
        ? [
            "videoconvert", "!", "video/x-raw,format=NV12", "!",
            "mpph264enc", "bps=2500000", "header-mode=each-idr", "gop=30", "!",
          ]
        : [
            "videoconvert", "!", "video/x-raw,format=I420", "!",
            "x264enc", "bitrate=2500", "speed-preset=ultrafast", "tune=zerolatency", "key-int-max=30", "!",
          ]
      ),
      "h264parse",
      "config-interval=-1",
      "!",
      "video/x-h264,stream-format=avc,alignment=au",
      "!",
      "queue",
      "max-size-buffers=0",
      "max-size-time=500000000",
      "max-size-bytes=0",
      "leaky=downstream",
      "!",
      "flvmux",
      "streamable=true",
      "!",
      "rtmpsink",
      `location=rtmp://localhost:1935${this.previewPath}`,
      "sync=false",
      "async=false",  // must not participate in preroll — the preview branch must never block PLAYING
    );

    // TODO: Compositor integration will be added in a future update
    // For now, graphics overlay is disabled in the pipeline

    return pipeline;
  }

  /**
   * Convert color name to GStreamer integer format
   * GStreamer uses 0xAARRGGBB format
   */
  _colorToInt(colorName) {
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
    return colors[colorName.toLowerCase()] || colors.white;
  }

  /**
   * Start polling v4l2-ctl for the actual negotiated camera frame rate and
   * emitting "fps" events so callers can forward them to connected clients.
   * Safe to call while GStreamer holds the V4L2 device open (VIDIOC_G_PARM
   * is a read-only ioctl that does not interfere with streaming).
   */
  _startFpsMonitoring() {
    this._stopFpsMonitoring(); // clear any leftover interval first

    // Emit configured framerate immediately so the UI is never blank
    const configuredFps = this.streamConfig.framerate || 30;
    this.emit("fps", configuredFps);

    // Query v4l2 once — the negotiated FPS is fixed for the lifetime of the
    // stream and only changes if the user swaps the input source and restarts.
    // Polling repeatedly just floods journalctl with sudo/PAM session entries.
    (async () => {
      try {
        const { stdout } = await execAsync(
          `v4l2-ctl -d ${this.cameraDevice} --get-parm`
        );
        // Example line: "  Frames per second: 30.000 (30/1)"
        const m = stdout.match(/Frames per second:\s+[\d.]+\s+\((\d+)\/(\d+)\)/);
        // The camera's rate is only the stream's rate when nothing converts it.
        // Capturing at 30 for a 25 fps output must still read 25.
        if (m && this._captureRate() === configuredFps) {
          const fps = Math.round(parseInt(m[1], 10) / parseInt(m[2], 10));
          this.emit("fps", fps);
        }
        // If no match, the initial configuredFps emit above already covers the UI.
      } catch (_) {
        // Device busy or v4l2-ctl unavailable — configured value is already shown.
      }
    })();
  }

  _stopFpsMonitoring() {
    if (this._fpsInterval) {
      clearInterval(this._fpsInterval);
      this._fpsInterval = null;
    }
    this.emit("fps", null); // signal "no data" to clients
  }

  /**
   * Monitor the encoded stream bitrate by polling the MediaMTX Control API.
   * Endpoint: GET http://127.0.0.1:9997/v3/paths/get/live
   *
   * `bytesReceived` = cumulative bytes GStreamer has pushed into MediaMTX on the
   * "live" path.  Computing the delta each second gives the exact encoded bitrate
   * — completely independent of the MJPEG preview, the admin web UI, or how many
   * RTSP viewers are currently connected.
   *
   * Falls back to null (shows "—" in the UI) when MediaMTX is not running or the
   * path is not yet active (e.g. stream just started and GStreamer hasn't published
   * its first bytes yet).
   *
   * Requires the MediaMTX API to be enabled in /etc/mediamtx.yml:
   *   api: yes   # default in MediaMTX v1.x — already on unless explicitly disabled
   */
  _startBitrateMonitoring() {
    this._stopBitrateMonitoring();
    const http = require("http");
    let prevBytes = null;
    let prevInBytes = null;
    let prevTime  = null;

    const poll = () => {
      const req = http.get(
        { hostname: "127.0.0.1", port: 9997, auth: MEDIAMTX_AUTH, path: `/v3/paths/get/${this.mediamtxPathName}`, timeout: 2000 },
        (res) => {
          let body = "";
          res.on("data", (d) => { body += d; });
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              // bytesSent = total bytes MediaMTX has delivered to ALL readers combined.
              // This scales with the number of connected viewers, which is what the
              // "Total Out" graph should reflect.  bytesReceived (encode rate) would
              // stay flat regardless of viewer count.
              const bytes = typeof data.bytesSent === "number" ? data.bytesSent : null;
              if (bytes === null) return;
              const now = Date.now();
              // bytesReceived is what this camera is PUBLISHING — the encode
              // rate — and does not move with the number of viewers. "bitrate"
              // (egress) is right for the web UI's Total Out graph and reads as
              // 0 on a healthy stream nobody is watching, which is the correct
              // answer to a question the phone is not asking. Both are emitted
              // so each caller can use the one it means.
              const inBytes = typeof data.bytesReceived === "number" ? data.bytesReceived : null;
              if (prevBytes !== null && bytes >= prevBytes) {
                const elapsed = (now - prevTime) / 1000;
                const mbps = (bytes - prevBytes) * 8 / elapsed / 1_000_000;
                this.emit("bitrate", parseFloat(mbps.toFixed(2)));
                if (inBytes !== null && prevInBytes !== null && inBytes >= prevInBytes) {
                  const inMbps = (inBytes - prevInBytes) * 8 / elapsed / 1_000_000;
                  this.emit("bitrateIn", parseFloat(inMbps.toFixed(2)));
                }
              }
              prevBytes = bytes;
              prevInBytes = inBytes;
              prevTime  = now;
            } catch (_) {
              // JSON parse error — skip tick
            }
          });
        }
      );
      req.on("error",   () => {}); // ECONNREFUSED etc. — MediaMTX not running
      req.on("timeout", () => req.destroy());
    };

    poll(); // first tick: primes prevBytes/prevTime, no emit yet
    this._bitrateInterval = setInterval(poll, 1000);
  }

  _stopBitrateMonitoring() {
    if (this._bitrateInterval) {
      clearInterval(this._bitrateInterval);
      this._bitrateInterval = null;
    }
    this.emit("bitrate", null);
    this.emit("bitrateIn", null);
  }

  /** This stream's MediaMTX path name, without the leading slash ("live", "live2"). */
  get mediamtxPathName() {
    return this.rtspPath.replace(/^\//, "");
  }

  /**
   * The path the stall watchdog watches: the low-fps preview ("preview",
   * "preview2"), NOT the main stream.
   *
   * The main path is only on local MediaMTX for the rtsp protocol. SRT serves
   * from the device and remote RTMP (YouTube) publishes straight out, so for
   * those there is no local path to read and "no bytes" would mean nothing was
   * ever going to be there — the watchdog would restart a perfectly healthy
   * stream every time it checked.
   *
   * The preview branch is published to local MediaMTX unconditionally, whatever
   * the output protocol, and it is fed from the same source tee as the encoder,
   * so a source that stops delivering freezes both. Measured on a live device:
   * a preview path with zero viewers still advances (~87 kbps gated), so this
   * does not depend on anyone watching.
   *
   * The gap this leaves is a failure confined to the main encoder branch while
   * the preview keeps running; the observed failures are all upstream of the
   * tee, which this sees.
   */
  get watchdogPathName() {
    return this.previewPath.replace(/^\//, "");
  }

  /**
   * Watch for a pipeline that is alive but no longer producing.
   *
   * The failure this exists for, observed on a device 2026-09-27: v4l2src stopped
   * getting frames from the camera and span at a full core instead of erroring.
   * The GStreamer process stayed up, so nothing died, no 'stopped' fired, and the
   * auto-resume that handles a crashed pipeline never ran. MediaMTX timed out the
   * RTMP publisher 33s later and destroyed the path; the app went on reporting
   * "streaming" for 20 hours while the UI showed no preview.
   *
   * Every signal needed to catch it was already being collected and discarded:
   * the drift line printed a frozen pipeline position once a minute, and this
   * same MediaMTX poll returned "path not found" once a second. So the test is
   * simply: while we believe we are streaming, are the bytes we publish still
   * going up?  bytesReceived (what the publisher pushed IN) is the right counter
   * — bytesSent depends on how many viewers happen to be connected, and would
   * read zero for a perfectly healthy stream nobody is watching.
   *
   * A missing path counts as no progress, because that is exactly what a torn
   * down publisher looks like. MediaMTX being down or unreachable counts too:
   * it is the RTMP target, so the stream really is off the air either way.
   */
  _startStallWatchdog() {
    this._stopStallWatchdog();

    const seconds = Number(
      this.streamConfig.stallTimeoutSeconds === undefined ? 45 : this.streamConfig.stallTimeoutSeconds
    );
    if (!Number.isFinite(seconds) || seconds <= 0) {
      console.log(`🩺 [Cam${this.streamId}] Stall watchdog disabled by config`);
      return;
    }

    this._stallTimeoutMs   = seconds * 1000;
    this._stallLastBytes   = null;
    this._stallLastMovedAt = Date.now();
    this._stallReported    = false;
    // Poll on its own 5s cadence rather than piggybacking the 1s bitrate tick:
    // this decides whether to tear a live stream down, and should not inherit
    // the bitrate monitor's lifecycle or its per-second failure modes.
    this._stallInterval = setInterval(() => this._checkForStall(), 5000);
    console.log(`🩺 [Cam${this.streamId}] Stall watchdog armed — restart if "${this.watchdogPathName}" ` +
                `publishes no data for ${seconds}s`);
  }

  _stopStallWatchdog() {
    if (this._stallInterval) {
      clearInterval(this._stallInterval);
      this._stallInterval = null;
    }
  }

  /** One watchdog tick. Never throws — a monitor must not take down the process. */
  async _checkForStall() {
    if (!this.isStreaming || this._stopRequested) return;

    let bytes = null;
    try {
      bytes = await this._readPublishedBytes();
    } catch (_) {
      bytes = null; // treated as no progress, deliberately
    }

    const now = Date.now();
    if (bytes !== null && (this._stallLastBytes === null || bytes > this._stallLastBytes)) {
      this._stallLastBytes   = bytes;
      this._stallLastMovedAt = now;
      this._stallReported    = false;
      return;
    }

    const stalledMs = now - this._stallLastMovedAt;
    if (stalledMs < this._stallTimeoutMs || this._stallReported) return;

    // Report once per stall: the listener tears the pipeline down and the
    // 'stopped' path takes over from there, so repeating would stack restarts.
    this._stallReported = true;
    const detail = bytes === null
      ? `MediaMTX path "${this.watchdogPathName}" is gone or unreachable`
      : `published bytes frozen at ${bytes}`;
    console.error(`🩺 [Cam${this.streamId}] Stream stalled — ${detail} for ${Math.round(stalledMs / 1000)}s ` +
                  `while the pipeline is still running`);
    this.emit("stalled", { seconds: Math.round(stalledMs / 1000), detail });
  }

  /** bytesReceived for the watchdog's MediaMTX path, or null if it isn't there. */
  _readPublishedBytes() {
    const http = require("http");
    return new Promise((resolve) => {
      const req = http.get(
        { hostname: "127.0.0.1", port: 9997, auth: MEDIAMTX_AUTH, path: `/v3/paths/get/${this.watchdogPathName}`, timeout: 2000 },
        (res) => {
          let body = "";
          res.on("data", (d) => { body += d; });
          res.on("end", () => {
            if (res.statusCode !== 200) return resolve(null); // 404 = path destroyed
            try {
              const data = JSON.parse(body);
              resolve(typeof data.bytesReceived === "number" ? data.bytesReceived : null);
            } catch (_) { resolve(null); }
          });
        }
      );
      req.on("error",   () => resolve(null));
      req.on("timeout", () => { req.destroy(); resolve(null); });
    });
  }

  /**
   * Kill the pipeline the way an unexpected death looks, so the existing
   * auto-resume in server.js picks it up: _stopRequested stays false, 'stopped'
   * fires, the idle preview is restored and the stream is brought back with
   * backoff. Deliberately NOT stopStream(), which marks the stop as intentional
   * and would leave the camera dark.
   */
  killForRecovery(reason) {
    console.warn(`🩺 [Cam${this.streamId}] Tearing down the pipeline for recovery — ${reason}`);
    this._stopStallWatchdog();
    try { if (this.gstProcess) this.gstProcess.kill("SIGKILL"); } catch (_) {}
    try { if (this.ffmpegProcess) this.ffmpegProcess.kill("SIGKILL"); } catch (_) {}
  }

  /**
   * Get local IP address for display purposes
   */
  _getLocalIP() {
    const os = require("os");
    const interfaces = os.networkInterfaces();

    // The always-on WiFi hotspot lives on this subnet. Clients (OBS, VLC, etc.)
    // must connect over Ethernet or client-WiFi, never the AP address, so we
    // deliberately skip the hotspot subnet when resolving the connect URL.
    const HOTSPOT_SUBNET = process.env.HOTSPOT_SUBNET || "192.168.50.";
    const isHotspot = (addr) => addr.startsWith(HOTSPOT_SUBNET);

    // Collect all usable (non-internal, non-hotspot) IPv4 addresses.
    const candidates = [];
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family !== "IPv4" || iface.internal) continue;
        if (isHotspot(iface.address)) continue;
        candidates.push({ name, address: iface.address });
      }
    }

    // Priority: 1) Ethernet (eth*/en*), 2) any other non-hotspot address.
    const eth = candidates.find((c) => /^e(th|n)/.test(c.name));
    if (eth) return eth.address;
    if (candidates.length > 0) return candidates[0].address;
    return "localhost";
  }

  /**
   * Update overlay text dynamically (requires stream restart)
   */
  updateOverlay(overlayConfig) {
    this.streamConfig = { ...this.streamConfig, ...overlayConfig };
    this.saveConfig(); // Save to file
    return {
      success: true,
      message: "Overlay updated and saved. Live pipeline reloads the overlay PNG automatically.",
      config: this.streamConfig,
    };
  }

  /**
   * Test if GStreamer and required plugins are available
   */
  static async testGStreamer() {
    return new Promise((resolve) => {
      // Try mpph264enc first (Rockchip MPP hardware encoder, Orange Pi 5 / RK3588)
      const test = spawn("gst-inspect-1.0", ["mpph264enc"]);
      test.on("close", (code) => {
        if (code === 0) {
          resolve({
            success: true,
            encoder: "mpph264enc",
            message: "Rockchip MPP hardware encoder available",
          });
        } else {
          // Try vah264enc first (Intel VA-API — modern plugin, gstreamer1.0-plugins-bad, Ubuntu 22+)
          const testVa = spawn("gst-inspect-1.0", ["vah264enc"]);
          testVa.on("close", (vaCode) => {
            if (vaCode === 0) {
              resolve({
                success: true,
                encoder: "vah264enc",
                message: "Intel VA-API hardware encoder available (vah264enc)",
              });
              return;
            }
            // Try vaapih264enc (legacy gst-vaapi plugin fallback)
            const testVaapi = spawn("gst-inspect-1.0", ["vaapih264enc"]);
            testVaapi.on("close", (vaapiCode) => {
              if (vaapiCode === 0) {
                resolve({
                  success: true,
                  encoder: "vaapih264enc",
                  message: "Intel VA-API hardware encoder available (vaapih264enc)",
                });
              } else {
                // Try x264enc (software fallback)
                const testX264 = spawn("gst-inspect-1.0", ["x264enc"]);
                testX264.on("close", (x264Code) => {
                  if (x264Code === 0) {
                    resolve({
                      success: true,
                      encoder: "x264enc",
                      message: "x264 software encoder available",
                    });
                  } else {
                    resolve({
                      success: false,
                      error: "No encoder found (tried mpph264enc, vah264enc, vaapih264enc, x264enc)",
                    });
                  }
                });
              }
            });
          });
        }
      });
    });
  }
}

// The shared-mic input (see _sharedAlsaDevice). The key base spells "DP" in
// its top bytes; card * 32 + device is added, so no two cards share one.
StreamController.ALSA_SHARE_CONF = "/etc/alsa/conf.d/60-dp-share.conf";
StreamController.ALSA_SHARE_IPC_BASE = 0x44500000;

module.exports = StreamController;
module.exports.redactStreamKey = redactStreamKey;
