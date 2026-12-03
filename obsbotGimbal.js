/**
 * Fine pan/tilt for OBSBOT cameras through the vendor SDK.
 *
 * V4L2 cannot move an OBSBOT less than 1 degree (pan/tilt step 3600 arc-
 * seconds; finer values snap to it). The SDK's gimbal call moves in ~0.1
 * degree increments, but opening the SDK takes ~3.5 s, so one
 * `obsbot-ctl serve <device>` stays running per camera and takes commands on
 * stdin (see tools/obsbot/obsbot-ctl.cpp).
 *
 * Units: everything here is in V4L2 pan_absolute/tilt_absolute units (arc-
 * seconds) so the rest of cameraController does not care which path moved
 * the camera. Measured on a Tiny 2 Lite:
 *   SDK yaw   (deg) =  pan_absolute  / 3600
 *   SDK pitch (deg) = -tilt_absolute / 3600
 *
 * Once the SDK has moved the gimbal, V4L2's pan/tilt read-back is stale (it
 * reports the last value V4L2 itself set), so position must be read here too.
 */
const { spawn } = require("child_process");

const ARCSEC_PER_DEG = 3600;
const REQUEST_TIMEOUT_MS = 4000;
const START_TIMEOUT_MS = 15000;

class ObsbotGimbal {
  constructor(tool, device, tag = "") {
    this.tool = tool;
    this.device = device;
    this.tag = tag;
    this.proc = null;
    this.ready = false;
    this._buf = "";
    this._waiting = [];     // FIFO of { resolve, reject, timer } — one reply per command
    this._starting = null;
  }

  /** Start the server if it is not running. Resolves true once it has the camera. */
  start() {
    if (this.ready) return Promise.resolve(true);
    if (this._starting) return this._starting;
    this._starting = new Promise((resolve) => {
      let settled = false;
      const done = (ok) => { if (!settled) { settled = true; this._starting = null; resolve(ok); } };
      const proc = spawn(this.tool, ["serve", this.device], { stdio: ["pipe", "pipe", "ignore"] });
      this.proc = proc;
      const timer = setTimeout(() => { console.warn(`⚠️  ${this.tag} OBSBOT gimbal server did not start`); this.stop(); done(false); }, START_TIMEOUT_MS);
      this._onReady = (msg) => {
        clearTimeout(timer);
        this.ready = !!msg.ready;
        if (this.ready) console.log(`🎯 ${this.tag} Fine pan/tilt ready (${msg.model}, via OBSBOT SDK)`);
        else this.stop();
        done(this.ready);
      };
      proc.stdout.on("data", (chunk) => this._onData(chunk));
      proc.on("exit", (code) => {
        clearTimeout(timer);
        if (this.proc === proc) {
          if (this.ready) console.log(`🎯 ${this.tag} Fine pan/tilt stopped (exit ${code}) — back to 1° steps until it restarts`);
          this.proc = null;
          this.ready = false;
          for (const w of this._waiting.splice(0)) { clearTimeout(w.timer); w.reject(new Error("gimbal server exited")); }
        }
        done(false);
      });
      proc.on("error", () => done(false));
      proc.stdin.on("error", () => {});
    });
    return this._starting;
  }

  stop() {
    const p = this.proc;
    this.proc = null;
    this.ready = false;
    if (p) { try { p.stdin.end("quit\n"); } catch (_) {} setTimeout(() => { try { p.kill("SIGKILL"); } catch (_) {} }, 2000).unref(); }
  }

  _onData(chunk) {
    this._buf += chunk.toString();
    let nl;
    while ((nl = this._buf.indexOf("\n")) >= 0) {
      const line = this._buf.slice(0, nl);
      this._buf = this._buf.slice(nl + 1);
      if (!line.startsWith("OBSBOT_JSON ")) continue;     // SDK debug chatter
      let msg;
      try { msg = JSON.parse(line.slice(12)); } catch (_) { continue; }
      if ("ready" in msg && this._onReady) { const f = this._onReady; this._onReady = null; f(msg); continue; }
      const w = this._waiting.shift();
      if (w) { clearTimeout(w.timer); w.resolve(msg); }
    }
  }

  _request(line) {
    if (!this.ready || !this.proc) return Promise.reject(new Error("gimbal server not ready"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this._waiting.findIndex((w) => w.timer === timer);
        if (i >= 0) this._waiting.splice(i, 1);
        // A reply that never came leaves the FIFO out of step; start over.
        this.stop();
        reject(new Error(`gimbal server timed out on "${line}"`));
      }, REQUEST_TIMEOUT_MS);
      this._waiting.push({ resolve, reject, timer });
      this.proc.stdin.write(line + "\n");
    });
  }

  /** Current position in V4L2 units: { pan, tilt }. */
  async position() {
    const r = await this._request("state");
    if (!r.ok) throw new Error("gimbal state unavailable");
    return { pan: Math.round(r.yaw * ARCSEC_PER_DEG), tilt: Math.round(-r.pitch * ARCSEC_PER_DEG) };
  }

  /** Move to an absolute position in V4L2 units. */
  async moveTo(pan, tilt) {
    const yaw = (pan / ARCSEC_PER_DEG).toFixed(2);
    const pitch = (-tilt / ARCSEC_PER_DEG).toFixed(2);
    const r = await this._request(`angle ${yaw} ${pitch}`);
    if (!r.ok) throw new Error(`camera refused gimbal move to yaw ${yaw} pitch ${pitch}`);
    return true;
  }
}

ObsbotGimbal.FINE_STEP = 360;   // 0.1 degree, in V4L2 units

module.exports = ObsbotGimbal;
