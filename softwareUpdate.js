/**
 * softwareUpdate.js — installing a newer version of this software, and doing
 * it by itself once a box has been registered.
 *
 * A box ships with whatever the golden image held, which can be months old by
 * the time a venue sets it up. Registering is the first moment the box is
 * known to have internet and an owner, so a successful registration marks an
 * update as pending, and the box then installs the latest version:
 *
 *   - From the app (1.4.2 on): the app reads `update` in `info`, tells the
 *     person the box is restarting to update, and sends `update.start` over
 *     Bluetooth. The box installs and restarts straight away; the app waits
 *     and reconnects.
 *   - From an older app, or registered from the web page: nobody can be told,
 *     so nobody is cut off either. The box waits until no phone has been
 *     connected over Bluetooth for a minute and no camera is recording a
 *     match, then installs.
 *
 * Either way the pending flag is kept on disk until an install succeeds (or
 * there turns out to be nothing to install), so a box that lost its network,
 * or was unplugged, tries again after it starts up.
 *
 * What gets installed: origin/main, the same as the dpadmin "Update" button.
 * An update only ever moves a box forward: a box already ahead of main (a
 * bench box running something newer) is left alone.
 *
 * The install itself is the same as the dpadmin "Update" button
 * (POST /api/update): git fetch, git reset --hard, the root migration runner,
 * then a restart. It cannot do anything that button cannot.
 */

const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const { promisify } = require("util");

const execAsync = promisify(exec);

const REPO_DIR = __dirname;
const STATE_FILE = path.join(REPO_DIR, ".software-update.json");
const RUN_LOG = "/var/lib/digitalpool-camera/last-run.log";

/** A box waits this long with no phone connected before updating on its own. */
const QUIET_MS = 60 * 1000;
/** How often the pending update is looked at. */
const TICK_MS = 30 * 1000;
/** A failed fetch is retried this often (and at every start-up). */
const RETRY_MS = 60 * 60 * 1000;
/** A check this recent is reused rather than fetched again. */
const CHECK_FRESH_MS = 5 * 60 * 1000;
/** Time for a reply (HTTP or Bluetooth) to go out before the restart. */
const RESTART_DELAY_MS = 1500;

/** git, in the repo, trimmed. Throws on a non-zero exit. */
async function git(args, opts = {}) {
  const { stdout } = await execAsync(`git ${args}`, { cwd: REPO_DIR, timeout: 120000, ...opts });
  return stdout.trim();
}

/**
 * The change installing `target` would make, from what is checked out now.
 * `direction` is "forward", "rollback" (target is older; `commits` are what
 * would be removed) or "same". Run before any reset, while HEAD is still the
 * running version. Never throws.
 */
async function describeUpdate(target) {
  const result = { from: "", to: "", direction: "same", commits: [] };
  try {
    result.from = await git("rev-parse --short HEAD");
    result.to = await git(`rev-parse --short ${target}`);
    if (result.from === result.to) return result;

    // \x1f (unit separator) can't appear in a commit subject, unlike every
    // punctuation character a subject might legitimately contain.
    const parse = (raw) =>
      raw.split("\n").filter(Boolean).map((line) => {
        const [hash, date, subject] = line.split("\x1f");
        return { hash, date, subject };
      });

    const ahead = await git(`log --pretty=format:%h%x1f%ad%x1f%s --date=short HEAD..${target}`);
    if (ahead) {
      result.direction = "forward";
      result.commits = parse(ahead);
      return result;
    }
    const behind = await git(`log --pretty=format:%h%x1f%ad%x1f%s --date=short ${target}..HEAD`);
    if (behind) {
      result.direction = "rollback";
      result.commits = parse(behind);
    }
  } catch (e) {
    console.warn("⚠️  Could not describe update:", e.message);
  }
  return result;
}

/**
 * git fetch, reset --hard to `target`, then the root migration runner. Does
 * NOT restart: the caller answers whoever asked first. Returns
 * { output, migrations, update }; throws if the fetch or the reset fails (the
 * working tree is then unchanged).
 */
async function install(target) {
  await git("fetch origin");
  const update = await describeUpdate(target);

  const { stdout, stderr } = await execAsync(`git reset --hard ${target}`, { cwd: REPO_DIR });
  const output = (stdout || "").trim() || (stderr || "").trim() || "No output";
  console.log(`🔄 Deploying ${target}: ${output}`);
  if (update.commits.length) {
    console.log(`🔄 ${update.direction === "rollback" ? "Rolling back past" : "Installing"} ` +
                `${update.commits.length} commit(s): ${update.commits.map((c) => c.hash).join(", ")}`);
  }

  // Host-config migrations that arrived with this update (packages, systemd
  // units, /etc changes — things git alone can't do because we run as the
  // unprivileged `dp` user). The migration service is a root oneshot that
  // blocks until finished; `systemctl start` returns non-zero if it failed.
  // See migrations/README.md. A box not yet bootstrapped just errors here and
  // the update still restarts into the new code.
  let migrations = "";
  try {
    await execAsync("sudo /usr/bin/systemctl start digitalpool-migrations.service",
                    { cwd: REPO_DIR, timeout: 600000 });
    migrations = "Migrations applied.";
  } catch (mErr) {
    migrations = `Migration run reported an error: ${mErr.message}`;
    console.error("⚠️  Migration run failed:", mErr.message);
  }
  // last-run.log is truncated at the start of every migration run, so this
  // shows ONLY what this update executed — not the cumulative history.
  try {
    const runLog = fs.readFileSync(RUN_LOG, "utf8");
    if (runLog.trim()) migrations += "\n\n" + runLog.trim();
  } catch { /* file may not exist yet on un-bootstrapped boxes */ }

  return { output, migrations, update };
}

class SoftwareUpdater {
  /**
   * @param {object} deps
   * @param {() => number} deps.phonesConnected  Bluetooth links open right now
   * @param {() => boolean} deps.busy  a camera is recording a match
   * @param {() => void} deps.restart  exits so systemd starts the new code
   * @param {Function} [deps.log]
   */
  constructor(deps = {}) {
    this.phonesConnected = deps.phonesConnected || (() => 0);
    this.busy = deps.busy || (() => false);
    this.restart = deps.restart || (() => process.exit(0));
    this.log = deps.log || ((...a) => console.log("🔄 Update:", ...a));

    this.state = this._load();       // { pending, reason, since, lastAttempt, lastError }
    this.check = null;               // last check: { at, available, target, from, to, commits }
    this.checking = null;            // the check in flight
    this.installing = false;
    this.quietSince = Date.now();    // when the last phone went away (start-up counts)
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick().catch((e) => this.log(`tick failed: ${e.message}`)), TICK_MS);
    this.timer.unref?.();
    if (this.state.pending) this.log(`an update is pending since ${this.state.since} (${this.state.reason})`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ── what the rest of the app tells it ──────────────────────────────────

  /**
   * The box was just registered (or re-registered): install the latest
   * version, now if the app asks for it, else once nobody is using the box.
   * Starts the check straight away, so `info` has the answer by the time the
   * app reads it after registering.
   */
  markPending(reason) {
    this.state = { pending: true, reason, since: new Date().toISOString(), lastAttempt: null, lastError: null };
    this._save();
    this.log(`pending after ${reason}`);
    this.checkForUpdate({ fresh: true }).catch(() => {});
  }

  /** A phone connected or went away over Bluetooth. */
  noteBluetooth() {
    if (this.phonesConnected() === 0) this.quietSince = Date.now();
  }

  // ── checking ───────────────────────────────────────────────────────────

  /** Always main: there is one line of releases. */
  async target() {
    return "origin/main";
  }

  /**
   * Whether a newer version is available: { available, target, from, to,
   * commits, at }. Fetches, unless a check is fresh enough to reuse. Only a
   * forward move counts as available.
   */
  async checkForUpdate({ fresh = false } = {}) {
    if (!fresh && this.check && Date.now() - this.check.at < CHECK_FRESH_MS) return this.check;
    if (this.checking) return this.checking;
    this.checking = (async () => {
      try {
        await git("fetch origin");
        const target = await this.target();
        const d = await describeUpdate(target);
        this.check = {
          at: Date.now(), available: d.direction === "forward",
          target, from: d.from, to: d.to, commits: d.commits.length,
        };
        this.log(this.check.available
          ? `${d.commits.length} commit(s) to install: ${d.from} → ${d.to} (${target})`
          : `checked ${target}: nothing newer than ${d.from}`);
        return this.check;
      } finally {
        this.checking = null;
      }
    })();
    return this.checking;
  }

  /**
   * What `info` carries over Bluetooth, from the last check only (never
   * fetches: `info` has to answer at once). null when nothing is pending or
   * nothing has been checked yet.
   */
  status() {
    if (!this.state.pending && !this.installing) return null;
    const c = this.check;
    return {
      pending: Boolean(this.state.pending),
      checked: Boolean(c),
      available: Boolean(c && c.available),
      installing: this.installing,
      from: c ? c.from : null,
      to: c ? c.to : null,
    };
  }

  // ── installing ─────────────────────────────────────────────────────────

  /**
   * Installs the latest version and restarts. For `update.start`: the person
   * has been told. Resolves once it is sure there is something to install and
   * the install has begun — { from, to } — so the reply can say so before
   * the restart; the install and the restart carry on after it.
   */
  async startNow(reason) {
    if (this.installing) return { from: this.check?.from || null, to: this.check?.to || null, alreadyRunning: true };
    const check = await this.checkForUpdate({ fresh: true });
    if (!check.available) {
      this._clear();
      const err = new Error("This camera already has the latest software.");
      err.code = "UP_TO_DATE";
      throw err;
    }
    this._installAndRestart(check.target, reason);
    return { from: check.from, to: check.to };
  }

  /**
   * The admin page's "Install Update" (any admin, not just dpadmin): the
   * latest version and nothing else, and only as a forward move. Unlike
   * startNow it waits for the install, so the page can show what was
   * installed; it does NOT restart (the caller answers first, then exits).
   * Throws with code UP_TO_DATE, INSTALLING or CHECK_FAILED.
   */
  async installLatest(reason) {
    if (this.installing) {
      const err = new Error("An update is already being installed.");
      err.code = "INSTALLING";
      throw err;
    }
    let check;
    try {
      check = await this.checkForUpdate({ fresh: true });
    } catch (e) {
      const err = new Error("Could not reach the update server — is the camera online?");
      err.code = "CHECK_FAILED";
      throw err;
    }
    if (!check.available) {
      this._clear();
      const err = new Error("This camera already has the latest software.");
      err.code = "UP_TO_DATE";
      throw err;
    }
    this.installing = true;
    this.log(`installing ${check.target} (${reason})`);
    try {
      const result = await install(check.target);
      this._clear();
      return result;
    } catch (e) {
      this.installing = false;
      throw e;
    }
  }

  _installAndRestart(target, reason) {
    this.installing = true;
    this.state.lastAttempt = new Date().toISOString();
    this._save();
    this.log(`installing ${target} (${reason})`);
    install(target)
      .then(({ update }) => {
        this.log(`installed ${update.from} → ${update.to}; restarting`);
        this._clear();
        setTimeout(() => this.restart(), RESTART_DELAY_MS);
      })
      .catch((e) => {
        // Nothing was reset (the fetch or the reset itself failed): carry on
        // on the old version, still pending, and try again later.
        this.installing = false;
        this.state.lastError = e.message;
        this._save();
        this.log(`install failed, will retry: ${e.message}`);
      });
  }

  /** The pending update, done without the app: once the box is quiet. */
  async _tick() {
    if (!this.state.pending || this.installing) return;
    if (this.phonesConnected() > 0) return;
    if (Date.now() - this.quietSince < QUIET_MS) return;
    if (this.busy()) return;
    const last = this.state.lastAttempt ? Date.parse(this.state.lastAttempt) : 0;
    if (this.state.lastError && Date.now() - last < RETRY_MS) return;

    let check;
    try {
      check = await this.checkForUpdate();
    } catch (e) {
      this.state.lastAttempt = new Date().toISOString();
      this.state.lastError = `fetch failed: ${e.message}`;
      this._save();
      this.log(`could not check for an update, will retry: ${e.message}`);
      return;
    }
    if (!check.available) {
      this.log("already up to date — nothing to install");
      this._clear();
      return;
    }
    // Looked again just before installing: a phone may have connected while fetching
    if (this.phonesConnected() > 0 || this.busy()) return;
    this._installAndRestart(check.target, `${this.state.reason}, nobody connected`);
  }

  // ── state on disk ──────────────────────────────────────────────────────

  _load() {
    try {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return s && typeof s === "object" ? s : { pending: false };
    } catch {
      return { pending: false };
    }
  }

  _save() {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(this.state, null, 2));
    } catch (e) {
      this.log(`could not save ${STATE_FILE}: ${e.message}`);
    }
  }

  _clear() {
    this.state = { pending: false };
    try { fs.unlinkSync(STATE_FILE); } catch { /* not there */ }
  }
}

module.exports = { SoftwareUpdater, describeUpdate, install };
