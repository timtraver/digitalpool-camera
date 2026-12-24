/**
 * hdmiOutput.js — maps the box's HDMI ports to cameras.
 *
 * Each HDMI port can show one camera's stream as it leaves the overlay stage
 * (overlays drawn, before encoding). The frames come from the "HDMI tap" branch
 * in gst-overlay-pipeline.py; hdmi-output.py reads them and drives the ports.
 * This module persists the port → camera map (hdmi-config.json), supervises that
 * one Python process, and reports status for the UI.
 *
 * The daemon runs only while at least one port is set to a camera: once every
 * port is off it exits, the kernel gets the display back and the text console
 * reappears. While idle, connector status is read from sysfs here so the UI can
 * still say whether a monitor is plugged in.
 *
 * Both the streaming pipeline and the idle preview publish the tap, so a port
 * shows the stream while the camera streams and the (720p) preview otherwise.
 * With neither running (camera unplugged, or mid-switch) it shows a slate.
 */

const { spawn } = require("child_process");
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");

const RUN_DIR = process.env.DP_RUN_DIR || "/run/digitalpool-camera";
const DRM_DIR = "/sys/class/drm";
const SOURCES = ["off", "1", "2"];

/** Unix socket the camera pipeline publishes raw frames on (see gst-overlay-pipeline.py). */
function hdmiTapSocket(streamId) {
  return path.join(RUN_DIR, `hdmi-cam${streamId === 2 ? 2 : 1}.sock`);
}

/** HDMI connectors from sysfs: [{ port, connector, connected, size }] */
function readConnectors() {
  let entries;
  try { entries = fs.readdirSync(DRM_DIR); } catch (_) { return []; }
  const card = entries.find((e) => /^card\d+$/.test(e) && entries.some((c) => c.startsWith(`${e}-HDMI-A-`)));
  if (!card) return [];
  return entries
    .filter((e) => e.startsWith(`${card}-HDMI-A-`))
    .map((e) => {
      const dir = path.join(DRM_DIR, e);
      const read = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch (_) { return ""; } };
      const modes = read("modes").split("\n").filter(Boolean);
      const connected = read("status").trim() === "connected";
      return {
        port: parseInt(e.split("-").pop(), 10),
        connector: e.slice(card.length + 1),
        connected,
        size: connected ? (modes.includes("1920x1080") ? "1920x1080" : modes[0] || null) : null,
      };
    })
    .sort((a, b) => a.port - b.port);
}

class HdmiOutput extends EventEmitter {
  constructor() {
    super();
    this.configFile = path.join(__dirname, "hdmi-config.json");
    this.config = this._loadConfig();
    this.proc = null;
    this.draining = null;          // a daemon told to exit that still holds the card
    this.daemonPorts = null;       // last status from hdmi-output.py
    this.restartDelay = 2000;
    this.restartTimer = null;
    this.pollTimer = null;
    this.lastEmitted = "";
    this.stopping = false;
  }

  _loadConfig() {
    try {
      const c = JSON.parse(fs.readFileSync(this.configFile, "utf8"));
      return { ports: { ...(c.ports || {}) } };
    } catch (_) {
      return { ports: {} };
    }
  }

  _saveConfig() {
    try {
      fs.writeFileSync(this.configFile, JSON.stringify(this.config, null, 2));
    } catch (err) {
      console.error("⚠️  HDMI: could not save hdmi-config.json:", err.message);
    }
  }

  _wanted() {
    return Object.values(this.config.ports).some((s) => s && s !== "off");
  }

  start() {
    // Connector status while the daemon is idle (it reports its own when running).
    this.pollTimer = setInterval(() => this._emitIfChanged(), 5000);
    this.pollTimer.unref();
    if (this._wanted()) this._spawn();
    this._emitIfChanged();
  }

  /** Set one port's source: "off", "1" or "2". */
  setPort(port, source) {
    port = String(parseInt(port, 10));
    source = String(source);
    if (!SOURCES.includes(source)) throw new Error(`source must be one of ${SOURCES.join(", ")}`);
    if (!readConnectors().some((c) => String(c.port) === port)) throw new Error(`no HDMI port ${port} on this box`);
    this.config.ports[port] = source;
    this._saveConfig();
    console.log(`🖥️  HDMI ${port} → ${source === "off" ? "off" : `camera ${source}`}`);

    if (this.proc) {
      this._send({ ports: { [port]: source } });
      if (!this._wanted()) this._stopDaemon();      // every port off → give the console back
    } else if (this._wanted()) {
      this.restartDelay = 2000;
      this._spawn();
    }
    this._emitIfChanged();
    return this.getStatus();
  }

  getStatus() {
    const conns = readConnectors();
    const fromDaemon = new Map((this.daemonPorts || []).map((p) => [p.port, p]));
    return {
      available: conns.length > 0,
      running: !!this.proc,
      ports: conns.map((c) => {
        const source = this.config.ports[String(c.port)] || "off";
        const d = this.proc ? fromDaemon.get(c.port) : null;
        let state = d ? d.state : (source === "off" ? "off" : c.connected ? "starting" : "no-monitor");
        if (source === "off") state = "off";
        return {
          port: c.port,
          connector: c.connector,
          connected: c.connected,
          size: c.size,
          source,
          state,                         // off | no-monitor | starting | slate | live | error
          detail: d ? d.detail : "",
        };
      }),
    };
  }

  _emitIfChanged() {
    const s = this.getStatus();
    const key = JSON.stringify(s);
    if (key !== this.lastEmitted) {
      this.lastEmitted = key;
      this.emit("status", s);
    }
  }

  _send(obj) {
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  _spawn() {
    // Never overlap two daemons: the old one may still hold the display, and
    // the new one's first pipeline would be refused. Spawned on its exit instead.
    if (this.proc || this.stopping || this.draining) return;
    clearTimeout(this.restartTimer);
    const script = path.join(__dirname, "hdmi-output.py");
    const proc = spawn("python3", [script], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, DP_RUN_DIR: RUN_DIR },
    });
    this.proc = proc;
    this.daemonPorts = null;
    console.log(`🖥️  HDMI output started (pid ${proc.pid})`);

    let buf = "";
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === "status") {
            this.daemonPorts = msg.ports || [];
            if (this.daemonPorts.some((p) => p.state === "live")) this.restartDelay = 2000;
            this._emitIfChanged();
          }
        } catch (_) {
          console.log(`[hdmi] ${line}`);
        }
      }
    });
    proc.stderr.on("data", (chunk) => {
      for (const l of chunk.toString().split("\n")) if (l.trim()) console.log(`[hdmi] ${l}`);
    });
    proc.stdin.on("error", () => {});   // daemon died mid-write; exit handler restarts it

    proc.on("exit", (code, signal) => {
      if (this.proc === proc) this.proc = null;
      this.daemonPorts = null;
      console.log(`🖥️  HDMI output exited (code ${code}${signal ? `, ${signal}` : ""})`);
      this._emitIfChanged();
      if (this.draining === proc) return;      // asked to exit; _stopDaemon handles what's next
      if (this._wanted() && !this.stopping) {
        console.log(`🖥️  HDMI output restarting in ${this.restartDelay / 1000}s`);
        this.restartTimer = setTimeout(() => this._spawn(), this.restartDelay);
        this.restartDelay = Math.min(this.restartDelay * 2, 60000);
      }
    });

    // Send the full map once the process is up.
    const ports = {};
    for (const c of readConnectors()) ports[c.port] = this.config.ports[String(c.port)] || "off";
    this._send({ ports });
  }

  /** Ask the daemon to let go of the display (closing stdin makes it exit cleanly). */
  _stopDaemon() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.draining = proc;
    proc.once("exit", () => {
      if (this.draining === proc) this.draining = null;
      if (this._wanted() && !this.stopping) this._spawn();
    });
    try { proc.stdin.end(); } catch (_) {}
    setTimeout(() => { if (proc.exitCode === null && !proc.killed) proc.kill("SIGTERM"); }, 2000).unref();
    setTimeout(() => { if (proc.exitCode === null) proc.kill("SIGKILL"); }, 4000).unref();
  }

  /** Service shutdown: synchronous, the 7 s budget belongs to the media processes. */
  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    clearInterval(this.pollTimer);
    if (this.proc) {
      try { this.proc.kill("SIGTERM"); } catch (_) {}
      this.proc = null;
    }
  }
}

module.exports = { HdmiOutput, hdmiTapSocket };
