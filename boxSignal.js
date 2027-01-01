// "Something is waiting for you" — so a change made on digitalpool.com reaches the
// box in a second or two instead of at its next heartbeat.
//
// DigitalPool writes a number (a time) to duocastBoxSignal/<mac> in its Realtime
// Database whenever it leaves a command for this box. This holds that one value open
// as a server-sent event stream, plain HTTPS with no SDK, and calls onSignal when it
// changes. The number is all that is there: the command itself is signed and comes
// back with the heartbeat this sets off.
//
// Never load-bearing. A box that can't hold the stream still collects the command
// with its next ordinary heartbeat, so failures here only ever back off.

const https = require("https");
const http = require("http");

const DEFAULT_DATABASE = "https://digital-pool.firebaseio.com";
const FIRST_DELAY_MS = 10 * 1000;         // server.js starts this while it is still loading
const RETRY_MIN_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const REFUSED_RETRY_MS = 60 * 60 * 1000;  // not readable: nothing will change soon
const SILENT_MS = 90 * 1000;              // the server sends a keep-alive every 30 s
const MAX_LINE = 4096;

class BoxSignal {
  /**
   * @param {object} deps
   * @param {() => string} deps.getMac
   * @param {() => void} deps.onSignal
   */
  constructor({ getMac, onSignal, base = process.env.DIGITALPOOL_DATABASE_URL || DEFAULT_DATABASE, firstDelayMs = FIRST_DELAY_MS }) {
    this.getMac = getMac;
    this.onSignal = onSignal;
    this.firstDelayMs = firstDelayMs;
    this.base = base.replace(/\/$/, "");
    this.last = undefined;
    this.attempt = 0;
    this.req = null;
    this.timer = null;
    this.stopped = true;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this._retry(this.firstDelayMs);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.req) this.req.destroy();
    this.req = null;
  }

  _retry(ms) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._connect(), ms);
    if (this.timer.unref) this.timer.unref();
  }

  _connect(url, redirects = 0) {
    if (this.stopped) return;
    const mac = String(this.getMac() || "").toLowerCase().replace(/[^0-9a-f]/g, "");
    if (mac.length !== 12) return this._retry(RETRY_MAX_MS);

    const target = url || `${this.base}/duocastBoxSignal/${mac}.json`;
    let over = false;
    const end = (ms) => {
      if (over) return;
      over = true;
      if (this.req === req) this.req = null;
      req.destroy();
      if (ms !== undefined) return this._retry(ms);
      // Jitter, so a venue's boxes don't all come back at once
      const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.attempt++);
      this._retry(wait / 2 + Math.random() * (wait / 2));
    };

    const req = (target.startsWith("http:") ? http : https).get(target, { headers: { Accept: "text/event-stream" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 3) {
        over = true;
        req.destroy();
        return this._connect(new URL(res.headers.location, target).href, redirects + 1);
      }
      if (res.statusCode !== 200) {
        return end(res.statusCode === 401 || res.statusCode === 403 ? REFUSED_RETRY_MS : undefined);
      }
      let buffer = "";
      let event = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        if (buffer.length > MAX_LINE) return end();
        for (const line of lines) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) {
            if (event === "cancel") return end(REFUSED_RETRY_MS);
            if (event === "auth_revoked") return end();
            this.attempt = 0;
            if (event === "put" || event === "patch") this._value(line.slice(5));
          }
        }
      });
      res.on("end", () => end());
      res.on("error", () => end());
      res.on("aborted", () => end());
    });
    this.req = req;
    req.setTimeout(SILENT_MS, () => end());
    req.on("error", () => end());
  }

  _value(json) {
    let value;
    try { value = JSON.parse(json).data; } catch { return; }
    if (value === null || value === undefined || value === this.last) return;
    this.last = value;
    this.onSignal();
  }
}

module.exports = { BoxSignal };
