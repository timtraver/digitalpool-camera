// Box heartbeat — tells DigitalPool every couple of minutes that this box is alive,
// so /admin/duocast-boxes can show which boxes are up and which are down.
//
// Nothing can reach a box from a web page (the admin page's own probe is blocked on
// https), so the box reports in instead: a small POST of action `heartbeat` to the
// registerCameraDevice function, authorised server-side by this box's MAC (its
// registered venue_devices rows, or the record of it being shipped). The function
// keeps the last report per box in the Realtime Database beside `duocastBoxes/seen`.
// A box is "offline" when its reports stop, so the absence of a call IS the signal —
// nothing here retries quickly or reports failures anywhere but the log.
//
// The report (all fields optional to the server, which sanitises and caps them):
//   hostname, commit, boot_at, uptime_s, interval_s, rescued_by_watchdog,
//   cameras: [{ camera, streaming, readers, overlay }], temp_c, load1, netbird_ip, local_ip,
//   commands: the names of the commands this box understands (boxCommands.js)
//
// The answer can also carry `commands`: settings changed on digitalpool.com, signed,
// for this box to carry out. What came of them goes back as `results` in a report sent
// straight after. boxSignal.js calls nudge() when something is waiting, so a change
// doesn't sit until the next report. See BOX_COMMANDS.md.
//
// `rescued_by_watchdog` is true when this boot followed a hardware-watchdog reset —
// the box froze and dp-oc-watchdog (migration 0035) brought it back. It is read once
// from the current boot's journal, where the daemon logs it.
//
// The server answers with the interval it wants (interval_s); until it does — or when
// it says it does not know the action, or does not know this box — we back off to
// once an hour so an old backend or a made-up MAC is not called every two minutes.

const os = require("os");
const fs = require("fs");
const { execFile } = require("child_process");

const DEFAULT_INTERVAL_S = 120;
const BACKOFF_S = 3600;
const FIRST_DELAY_S = 45;   // let NetworkManager/NetBird settle after boot
const FOLLOW_UP_S = 1;      // a command was carried out: say how it went
const NUDGE_GAP_S = 2;      // never closer together than this, however often we are nudged
const MIN_S = 30;
const MAX_S = 3600;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function run(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => resolve(err ? "" : String(stdout)));
  });
}

/** Highest CPU package/zone temperature in °C, or null where the kernel exposes none. */
function readTempC() {
  let best = null;
  let zones = [];
  try { zones = fs.readdirSync("/sys/class/thermal").filter((z) => z.startsWith("thermal_zone")); } catch { return null; }
  for (const z of zones) {
    try {
      const milli = parseInt(fs.readFileSync(`/sys/class/thermal/${z}/temp`, "utf8"), 10);
      if (Number.isFinite(milli) && milli > 0 && milli < 150000) best = Math.max(best ?? 0, milli / 1000);
    } catch { /* zone without a readable temp */ }
  }
  return best === null ? null : Math.round(best * 10) / 10;
}

class BoxHeartbeat {
  /**
   * @param {object} deps
   * @param {() => object} deps.getIdentity   { registered, macAddress, venueId, deviceId, netbirdIp }
   * @param {() => Promise<object[]>} deps.getCameras  [{ camera, streaming, readers }]
   * @param {() => Promise<string|null>} deps.getLocalIp
   * @param {(payload: object) => Promise<{statusCode:number, body:object}>} deps.call
   * @param {string} deps.repoDir
   * @param {import("./boxCommands").BoxCommands} [deps.commands]
   */
  constructor({ getIdentity, getCameras, getLocalIp, call, repoDir, commands = null }) {
    this.getIdentity = getIdentity;
    this.getCameras = getCameras;
    this.getLocalIp = getLocalIp;
    this.call = call;
    this.repoDir = repoDir;
    this.commands = commands;
    this.results = [];      // what came of commands, until a report has delivered it
    this.beating = false;
    this.nudged = false;
    this.lastBeatAt = 0;
    this.intervalS = DEFAULT_INTERVAL_S;
    this.timer = null;
    this.commit = null;
    this.rescued = null;
    this.lastOutcome = null;
    this.lastOkAt = null;
  }

  start() {
    if (this.timer) return;
    this._schedule(FIRST_DELAY_S);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  status() {
    return { interval_s: this.intervalS, last_ok_at: this.lastOkAt, last_outcome: this.lastOutcome };
  }

  /** Something is waiting at DigitalPool: report now rather than at the next interval. */
  nudge() {
    if (this.beating) { this.nudged = true; return; }
    // Not started, stopped, or still starting up: the first report collects it anyway,
    // once the cameras have had time to come up.
    if (!this.timer || !this.lastBeatAt) return;
    const since = (Date.now() - this.lastBeatAt) / 1000;
    this._schedule(Math.max(0, NUDGE_GAP_S - since));
  }

  _schedule(seconds) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this._tick(), seconds * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  async _tick() {
    let next = this.intervalS;
    this.beating = true;
    this.nudged = false;
    this.lastBeatAt = Date.now();
    try {
      next = await this.beat();
    } catch (err) {
      this._note(`failed: ${err.message}`);
    }
    this.beating = false;
    if (!this.timer) return;  // stopped meanwhile
    this._schedule(this.nudged ? Math.min(next, NUDGE_GAP_S) : next);
  }

  /** Send one report. Resolves to the number of seconds until the next one. */
  async beat() {
    const id = this.getIdentity() || {};
    if (!id.macAddress) {
      this._note("no MAC address yet");
      return BACKOFF_S;
    }
    const sent = this.results;
    const payload = {
      action: "heartbeat",
      macAddress: id.macAddress,
      ...(id.registered && id.venueId ? { venueId: id.venueId } : {}),
      ...(id.registered && id.deviceId ? { deviceId: id.deviceId } : {}),
      heartbeat: await this.collect(id),
      ...(sent.length ? { results: sent } : {}),
    };

    let res;
    try {
      res = await this.call(payload);
    } catch (err) {
      // Could not reach DigitalPool at all: keep the normal cadence, it is our signal.
      this._note(`unreachable (${err.message})`);
      return this.intervalS;
    }
    const { statusCode, body = {} } = res || {};
    if (statusCode === 200 && body.ok !== false) {
      const asked = Number(body.interval_s);
      if (Number.isFinite(asked)) this.intervalS = clamp(Math.round(asked), MIN_S, MAX_S);
      this.lastOkAt = new Date().toISOString();
      this._note("ok");
      this.results = this.results.filter((r) => !sent.includes(r));
      if (this.commands && Array.isArray(body.commands) && body.commands.length) {
        const done = await this.commands.run(body.commands);
        this.results = done.map(({ fresh, ...result }) => result);
        // Only a new outcome is worth a report of its own. Repeating an old one waits
        // its turn, so a server that keeps handing back the same command can't make
        // this box report every second.
        if (done.some((r) => r.fresh)) return FOLLOW_UP_S;
      }
      return this.intervalS;
    }
    // 4xx: an older backend without the action, or a box it does not know. Back off.
    if (statusCode >= 400 && statusCode < 500) {
      this._note(`refused (${statusCode}: ${body.error || body.message || "no reason"}) — retrying hourly`);
      return BACKOFF_S;
    }
    this._note(`server error ${statusCode}`);
    return this.intervalS;
  }

  async collect(id) {
    if (this.commit === null) {
      this.commit = (await run("git", ["-C", this.repoDir, "rev-parse", "--short", "HEAD"])).trim() || "";
    }
    if (this.rescued === null) {
      const log = await run("journalctl", ["-u", "dp-oc-watchdog", "-b", "0", "-o", "cat", "--no-pager"]);
      this.rescued = /PREVIOUS BOOT ENDED IN A WATCHDOG RESET/.test(log);
    }
    const uptime = Math.round(os.uptime());
    let cameras = [];
    try { cameras = (await this.getCameras()) || []; } catch { /* report without cameras */ }
    let localIp = null;
    try { localIp = (await this.getLocalIp()) || null; } catch { /* leave it out */ }
    return {
      hostname: os.hostname(),
      commit: this.commit || null,
      boot_at: new Date(Date.now() - uptime * 1000).toISOString(),
      uptime_s: uptime,
      interval_s: this.intervalS,
      rescued_by_watchdog: this.rescued,
      cameras,
      temp_c: readTempC(),
      load1: Math.round(os.loadavg()[0] * 100) / 100,
      netbird_ip: id.netbirdIp || null,
      local_ip: localIp,
      ...(this.commands ? { commands: this.commands.names() } : {}),
    };
  }

  // Log only when the outcome changes, so a healthy box does not log every 2 minutes.
  _note(outcome) {
    const kind = outcome.split(" ")[0];
    if (kind !== this.lastOutcome) console.log(`💓 Heartbeat ${outcome}`);
    this.lastOutcome = kind;
  }
}

module.exports = { BoxHeartbeat, DEFAULT_INTERVAL_S, BACKOFF_S };
