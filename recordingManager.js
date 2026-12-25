"use strict";

/**
 * recordingManager.js — reader-gated local recording of the live stream(s).
 *
 * Why this exists
 * ---------------
 * Delivery is Wowza pulling RTSP from this box across the internet. On
 * 2026-09-14 that pull stalled mid-match: MediaMTX's write queue to Wowza
 * filled (`reader is too slow, discarding ~500 frames` a second, the full
 * 512-deep default queue), the 10 s writeTimeout expired, and the session was
 * destroyed with `write tcp …: i/o timeout`. Wowza reconnected 19 s later and
 * rolled to a new recording file, so a 1h23m match survived only as its last
 * 13m39s. The encoder never faltered — drift checks stayed at 0 ppm throughout.
 *
 * Nothing on this box can stop a venue uplink from degrading, so the fix is to
 * keep a copy locally that no WAN event can touch.
 *
 * How it decides to record
 * ------------------------
 * MediaMTX's own `record:` is publisher-gated, and the publisher here runs
 * 24/7 (the path had been up four days when the incident happened), so it
 * would record continuously — ~2.25 GB/hour, forever. Instead we watch the
 * MediaMTX API for *readers* and record only while a real consumer is pulling.
 *
 * A reader arms recording when it is an RTSP session in `read` state on a
 * watched path, from a non-local address. That deliberately excludes:
 *   - the WebRTC/WHEP admin preview (not RTSP), so opening the UI is free
 *   - this module's own ffmpeg, which reads from 127.0.0.1 — without the
 *     locality test it would arm itself and never stop
 *   - hotspot clients on the tablet used to run the match
 *
 * The grace window is the part that actually addresses the incident: when the
 * last qualifying reader disappears we keep writing for `graceSeconds`. Wowza's
 * 19-second reconnect therefore lands inside one continuous local file instead
 * of splitting it the way Wowza's own recording split.
 *
 * Crash tolerance
 * ---------------
 * Output is fragmented MP4 (`+frag_keyframe+empty_moov+default_base_moof`), so
 * a file left behind by an OOM kill, a power cut, or a SIGKILL at the end of
 * the service's 7 s shutdown budget is still playable up to its last fragment.
 * A plain MP4 truncated the same way is a total loss — it never gets its moov
 * atom. Given the MemoryMax=2500M cap on this service, that is not a
 * theoretical concern.
 */

const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn, exec } = require("child_process");
const { MEDIAMTX_AUTH } = require("./mediamtxApi");
const { promisify } = require("util");

const execAsync = promisify(exec);

// Kept off the repo directory on purpose: DEPLOY_GRAPHICS.md syncs the repo
// with rsync, and multi-GB match footage in the sync path would be copied,
// deleted, or both. migrations/0011 creates this owned by `dp`.
const RECORDINGS_DIR = process.env.RECORDINGS_DIR || "/var/lib/digitalpool-camera/recordings";
const CONFIG_FILE    = path.join(__dirname, "recording-config.json");

const POLL_MS  = 3000;            // reader poll — also the restart/space check
const SWEEP_MS = 10 * 60 * 1000;  // retention sweep
const GiB      = 1024 ** 3;

// Sized for the standard build: a 231 GB root volume with ~208 GB free after
// the OS. One 5 Mbps stream plus AAC is ~2.15 GiB/hour, so 120 GiB is roughly
// 56 hours of a single camera — or 28 hours when both cameras have a remote
// reader, which is the case worth planning for.
//
// The remaining ~88 GiB of headroom is not slack: /home/dp/system-images holds
// multi-GB capture tarballs and recovery ISOs, and /api/system/image/create
// already refuses to run below 4 GB free. Recordings must not be what pushes it
// there, hence a floor well above that check.
//
// Whichever of the two limits is hit first wins. At 7 days, age is usually the
// binding one — a venue running ~6 h/day on one camera reaches ~90 GiB in a
// week, just under the cap — and the cap is there to catch the heavier weeks
// and the dual-camera case before the disk notices.
const DEFAULT_CONFIG = {
  enabled:       false,  // opt-in; the UI switch owns this
  // Comfortably past the 19 s Wowza took to reconnect on 2026-09-14, without
  // holding a file open long after a reader has genuinely finished.
  graceSeconds:  30,
  // Start a new file this often (0 = never). See _maybeAutoSplit.
  splitMinutes:  60,
  retentionDays: 7,
  maxTotalGB:    120,
  minFreeGB:     20,

  // Readers from these networks never arm a recording.
  //
  // 192.168/16 covers
  // both the AP hotspot and the venue LAN: a laptop or tablet on the local
  // network opening a preview or leaving VLC pointed at the stream is not a
  // match being delivered, and should not cost 2.15 GiB/hour. 169.254/16 is
  // link-local.
  //
  // Deliberately NOT excluded: 172.16/12 and 10/8. Wowza reaches this box over
  // the VPN and presents as 172.16.0.71, indistinguishable from a LAN address
  // from here, so blanket-blocking RFC1918 would stop recording entirely.
  // Loopback and the AP hotspot are enforced in _isRemoteIp regardless of this
  // list, so they are deliberately absent: showing them here would suggest they
  // can be removed.
  ignoredNetworks: ["192.168.0.0/16", "169.254.0.0/16"],
};

// ── IPv4 CIDR matching ───────────────────────────────────────────────────────
// Used to decide which readers count as a real off-box consumer. Kept simple
// and dependency-free: IPv4 only, which is what every address in play here is.
function ipToInt(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function parseCidr(cidr) {
  const [base, bitsRaw] = String(cidr).trim().split("/");
  const addr = ipToInt(base);
  if (addr === null) return null;
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  return { addr, bits };
}

function inCidr(ip, cidr) {
  const net = parseCidr(cidr);
  const addr = ipToInt(ip);
  if (!net || addr === null) return false;
  if (net.bits === 0) return true;
  const mask = (0xFFFFFFFF << (32 - net.bits)) >>> 0;
  return (addr & mask) >>> 0 === (net.addr & mask) >>> 0;
}

// Path traversal guard for the download/delete endpoints. Only names this
// module generates are addressable.
const RECORDING_NAME_RE = /^dp-rec-cam[0-9]+-\d{8}-\d{6}\.mp4$/;
function safeRecordingName(name) {
  return typeof name === "string" && !name.includes("..") && RECORDING_NAME_RE.test(name);
}

// YYYYMMDD-HHMMSS in the device's configured timezone, matching localStamp() in
// server.js but with seconds — two recordings can legitimately start in the
// same minute when a reader flaps just outside the grace window.
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
         `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class RecordingManager extends EventEmitter {
  /**
   * @param {Array<{path:string,label:string,streamId:number}>} paths
   *        MediaMTX paths to watch. Camera 1 publishes to `live`, camera 2 to
   *        `live2` (streamController.js:67).
   */
  constructor(paths) {
    super();
    this.paths  = paths;
    this.config = { ...DEFAULT_CONFIG };
    // null = not yet checked. Deliberately not `false`: start() runs late in
    // server.listen's callback (behind camera activation and several seconds of
    // sleeps) while Express serves requests immediately, so a `false` default
    // gets reported to the UI as a fact for the whole startup window and shows
    // "not writable — run migration 0011" on a perfectly healthy device.
    this.dirOk  = null;

    // Per-path recording state, keyed by MediaMTX path name.
    this.state = new Map();
    for (const p of paths) {
      this.state.set(p.path, {
        ...p,
        proc: null, name: null, file: null, startedAt: null,
        readerIp: null, graceUntil: null, stopping: false, lastError: null,
        exited: null,      // set by ffmpeg's close handler; see _poll
        failCount: 0,      // consecutive too-short recordings
        retryAfter: 0,     // backoff deadline for a crash-looping ffmpeg
      });
    }

    this._pollTimer  = null;
    this._sweepTimer = null;
    this._polling    = false;   // re-entrancy guard; a stop can take 5 s
    this._groupGraceUntil = null;  // shared stop deadline; see _pollOnce
    this._autoSplitRetryAt = 0;    // backoff after a failed timed split
    this._ignoredSeen = new Set();  // addresses already explained in the log
    this._freeGB     = null;    // cached — `df` every 3 s is not free on an N97
    this._freeGBAt   = 0;
    // Files a split has detached but whose ffmpeg is still flushing. They are
    // no longer in `state`, yet must still read as in progress; see split().
    this._finishing  = new Set();
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async start() {
    this.loadConfig();
    this._ensureDir();   // sets this.dirOk
    await this._reconcileOnBoot();

    this._pollTimer  = setInterval(() => this._poll().catch(() => {}), POLL_MS);
    this._sweepTimer = setInterval(() => this.sweep().catch(() => {}), SWEEP_MS);
    this.sweep().catch(() => {});

    console.log(
      `🎥 Recording manager started — ${this.config.enabled ? "ENABLED" : "disabled"}, ` +
      `dir=${RECORDINGS_DIR}, grace=${this.config.graceSeconds}s, ` +
      `split=${this.config.splitMinutes > 0 ? `${this.config.splitMinutes}min` : "off"}, ` +
      `retention=${this.config.retentionDays}d/${this.config.maxTotalGB}GB, floor=${this.config.minFreeGB}GB`
    );
  }

  /**
   * Stop every recorder and wait for ffmpeg to finalize. Called from the
   * shutdown handler, which has a hard 7 s budget for all child processes —
   * hence the short cap here. Fragmented MP4 means blowing the budget costs at
   * most the final fragment, not the file.
   */
  async shutdown() {
    if (this._pollTimer)  clearInterval(this._pollTimer);
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._pollTimer = this._sweepTimer = null;

    await Promise.all(
      [...this.state.values()]
        .filter((s) => s.proc)
        .map((s) => this._stopRecording(s, "shutdown", 2500))
    );
  }

  // ── config ───────────────────────────────────────────────────────────────

  loadConfig() {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
        this.config = { ...DEFAULT_CONFIG, ...saved };
        console.log("✅ Loaded recording config from file:", CONFIG_FILE);
      }
    } catch (err) {
      console.error("⚠️  Failed to load recording config, using defaults:", err.message);
      this.config = { ...DEFAULT_CONFIG };
    }
    return this.config;
  }

  /**
   * Merge and persist. Values are clamped rather than rejected so a bad field
   * from the UI can never leave recording in a state that fills the disk.
   */
  saveConfig(patch = {}) {
    const n = (v, min, max, fallback) => {
      const x = Number(v);
      return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : fallback;
    };
    const next = { ...this.config };

    if ("enabled"       in patch) next.enabled       = !!patch.enabled;
    if ("graceSeconds"  in patch) next.graceSeconds  = n(patch.graceSeconds,  0,  3600, next.graceSeconds);
    // 0 turns splitting off; anything else is held to at least 5 minutes so a
    // typo can't make the recorder churn files.
    if ("splitMinutes"  in patch) {
      const m = n(patch.splitMinutes, 0, 1440, next.splitMinutes);
      next.splitMinutes = m > 0 && m < 5 ? 5 : m;
    }
    if ("retentionDays" in patch) next.retentionDays = n(patch.retentionDays, 1,   365, next.retentionDays);
    if ("maxTotalGB"    in patch) next.maxTotalGB    = n(patch.maxTotalGB,    1, 10000, next.maxTotalGB);
    if ("minFreeGB"     in patch) next.minFreeGB     = n(patch.minFreeGB,     1,  1000, next.minFreeGB);

    // Accept an array or a comma/newline separated string, and keep only
    // entries that actually parse. A typo that silently widened the filter
    // would start recording whatever it let through, so drop bad entries and
    // say so rather than storing them.
    if ("ignoredNetworks" in patch) {
      const raw = Array.isArray(patch.ignoredNetworks)
        ? patch.ignoredNetworks
        : String(patch.ignoredNetworks || "").split(/[,\n]/);
      const cleaned = [], rejected = [];
      for (const entry of raw) {
        const t = String(entry).trim();
        if (!t) continue;
        (parseCidr(t) ? cleaned : rejected).push(t);
      }
      if (rejected.length) console.error(`⚠️  Ignoring unparseable network(s): ${rejected.join(", ")}`);
      next.ignoredNetworks = cleaned;
      this._ignoredSeen = new Set();   // re-explain under the new rule
    }

    const wasEnabled = this.config.enabled;
    this.config = next;

    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2));
      console.log("✅ Saved recording config to file:", CONFIG_FILE);
    } catch (err) {
      console.error("❌ Failed to save recording config:", err.message);
    }

    // Turning the feature off stops anything in flight immediately — an
    // operator flipping the switch expects the writing to stop now, not at the
    // end of the grace window.
    if (wasEnabled && !next.enabled) {
      for (const s of this.state.values()) {
        if (s.proc) this._stopRecording(s, "disabled").catch(() => {});
      }
    }
    this._emitState();
    return next;
  }

  // ── reader detection ─────────────────────────────────────────────────────

  _mediamtxGet(apiPath) {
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

  _extractIp(remoteAddr) {
    if (!remoteAddr) return null;
    const ipv6 = remoteAddr.match(/^\[(.+)\]:\d+$/);
    if (ipv6) return ipv6[1];
    const colon = remoteAddr.lastIndexOf(":");
    return colon >= 0 ? remoteAddr.slice(0, colon) : remoteAddr;
  }

  /**
   * A reader counts only if it is genuinely an off-box consumer.
   *
   * The test is configurable (`ignoredNetworks`) rather than hardcoded because
   * the heuristic has been wrong twice: first for the AP hotspot, then for a
   * laptop on the venue LAN at 192.168.1.38, which armed a recording nobody
   * asked for. Both are now covered by the 192.168/16 default, and a network
   * that surprises us next can be added from the UI instead of in a release.
   *
   * Logs the first time it refuses a given address, so "why is it recording"
   * and "why is it not recording" are both answerable from the journal.
   */
  _isRemoteIp(ip) {
    if (!ip) return false;
    const bare = ip.startsWith("::ffff:") ? ip.slice(7) : ip;

    // Loopback is excluded unconditionally, never via the list. This module's
    // own ffmpeg reads the stream over 127.0.0.1, so a list edited down to
    // nothing would let the first recording arm the next one and never stop.
    // That is a self-sustaining loop that fills the disk, so it is not left to
    // configuration.
    if (bare === "::1" || bare.startsWith("127.")) return false;

    // The AP hotspot is excluded unconditionally, not via the list. Its subnet
    // is overridable in .env, so a device configured away from 192.168.50. would
    // otherwise fall outside the 192.168/16 default and start recording the
    // tablet the match is being run from. Recording a hotspot preview is never
    // what anyone wants, so this one is not left to configuration.
    const hotspot = process.env.HOTSPOT_SUBNET || "192.168.50.";
    if (bare.startsWith(hotspot)) {
      if (!this._ignoredSeen.has(bare)) {
        this._ignoredSeen.add(bare);
        console.log(`🎥 Ignoring reader ${bare} — on the AP hotspot subnet (${hotspot})`);
      }
      return false;
    }

    const nets = Array.isArray(this.config.ignoredNetworks) ? this.config.ignoredNetworks : [];
    for (const net of nets) {
      if (inCidr(bare, net)) {
        if (!this._ignoredSeen.has(bare)) {
          this._ignoredSeen.add(bare);
          console.log(`🎥 Ignoring reader ${bare} — matches ignored network ${net}`);
        }
        return false;
      }
    }

    // A non-IPv4 address we cannot CIDR-match is treated as remote rather than
    // silently dropped; failing to record is the worse error here.
    return true;
  }

  /**
   * Map of watched path -> IP of a qualifying reader (RTSP, reading, remote).
   * Only RTSP is queried: Wowza pulls RTSP, and the admin preview is WebRTC.
   */
  async _qualifyingReaders() {
    const out = new Map();
    const data = await this._mediamtxGet("/v3/rtspsessions/list");
    for (const s of data.items || []) {
      if (s.state !== "read") continue;
      if (!this.state.has(s.path)) continue;
      const ip = this._extractIp(s.remoteAddr);
      if (!this._isRemoteIp(ip)) continue;
      if (!out.has(s.path)) out.set(s.path, ip);
    }
    return out;
  }

  // ── the poll loop ────────────────────────────────────────────────────────

  async _poll() {
    if (!this.config.enabled) return;

    // A stop waits up to 5 s for ffmpeg to finalize, which is longer than the
    // 3 s tick. Without this guard a slow stop lets the next tick observe
    // `!s.proc` and start a second recorder for the same path.
    if (this._polling) return;
    this._polling = true;
    try {
      await this._pollOnce();
      await this._maybeAutoSplit();
    } finally {
      this._polling = false;
    }
  }

  async _pollOnce() {
    let readers;
    try {
      readers = await this._qualifyingReaders();
    } catch {
      // MediaMTX down or restarting. Leave recorders alone — ffmpeg will exit
      // on its own if the source really went away, and the next tick restarts
      // it. Tearing down on a single failed poll would chop files needlessly.
      return;
    }

    // A recording that outlives the free-space floor takes the whole box down
    // with it, so this check outranks everything else.
    const freeGB = await this._freeGBCached();
    const now = Date.now();
    let changed = false;

    const recording  = [...this.state.values()].filter((s) => s.proc);
    const anyReader  = readers.size > 0;

    // ── Shared grace window ──────────────────────────────────────────────
    // When the consumer disappears entirely it is one event, not one per
    // camera, so both cameras must be governed by a single deadline. Armed
    // per-path, cam1 and cam2 each started their own clock on whichever tick
    // first saw them reader-less, and their files ended at different moments —
    // useless for laying two angles on one timeline.
    //
    // A path only falls back to its own clock when OTHER paths still have
    // readers, which means the consumers are genuinely independent (an operator
    // on VLC pulling one camera while Wowza pulls the other). Without that
    // fallback, one camera losing its reader mid-match would keep recording for
    // as long as the other kept streaming.
    if (anyReader) {
      if (this._groupGraceUntil !== null) { this._groupGraceUntil = null; changed = true; }
    } else if (recording.length && this._groupGraceUntil === null) {
      this._groupGraceUntil = now + this.config.graceSeconds * 1000;
      console.log(
        `🎥 All readers gone — holding ${recording.length} recording(s) for ` +
        `${this.config.graceSeconds}s in case they reconnect`
      );
      changed = true;
    }
    const groupExpired = this._groupGraceUntil !== null && now >= this._groupGraceUntil;

    // Stops are collected and run together below rather than awaited here.
    const toStop = [];

    for (const s of this.state.values()) {
      const readerIp = readers.get(s.path) || null;

      // ffmpeg died on its own (publisher restart, decode error, OOM). Checked
      // via the close handler rather than `proc.exitCode`, because a process
      // killed by a signal leaves exitCode null forever — the path would then
      // look permanently "recording" and never restart.
      if (s.proc && s.exited) {
        this._finalize(s, `ffmpeg exited (${s.exited.signal || `code ${s.exited.code}`})`);
        changed = true;
      }

      if (s.proc && freeGB !== null && freeGB < this.config.minFreeGB) {
        console.error(
          `🎥 [${s.label}] Stopping recording — free space ${freeGB.toFixed(1)} GB ` +
          `below floor ${this.config.minFreeGB} GB`
        );
        toStop.push({ s, reason: "low disk space" });
        changed = true;
        continue;
      }

      if (readerIp && !s.proc && !s.stopping) {
        // ffmpeg that dies immediately (bad path, missing codec) would
        // otherwise be respawned every 3 s, littering the store with junk
        // fragments and hammering the CPU. Back off instead.
        if (now < s.retryAfter) continue;

        if (freeGB !== null && freeGB < this.config.minFreeGB) {
          if (s.lastError !== "low-space") {
            s.lastError = "low-space";
            console.error(
              `🎥 [${s.label}] Reader ${readerIp} connected but free space ` +
              `${freeGB.toFixed(1)} GB is below the ${this.config.minFreeGB} GB floor — not recording`
            );
            changed = true;
          }
          continue;
        }
        s.lastError = null;
        await this._startRecording(s, readerIp);
        changed = true;
        continue;
      }

      if (readerIp && s.proc && s.graceUntil) {
        // Reader came back inside the grace window — this is the 2026-09-14
        // case. Keep the same file; the gap stays inside one recording.
        console.log(`🎥 [${s.label}] Reader ${readerIp} returned within grace — recording continues`);
        s.graceUntil = null;
        s.readerIp = readerIp;
        changed = true;
        continue;
      }

      if (!readerIp && s.proc && !s.stopping) {
        if (!anyReader) {
          // The consumer is gone entirely — the shared deadline governs, so
          // every camera stops on the same tick. Mirrored onto the path so the
          // UI countdown still has something to read.
          if (s.graceUntil !== this._groupGraceUntil) {
            s.graceUntil = this._groupGraceUntil;
            changed = true;
          }
          if (groupExpired) {
            toStop.push({ s, reason: "all readers disconnected" });
            changed = true;
          }
        } else if (!s.graceUntil) {
          s.graceUntil = now + this.config.graceSeconds * 1000;
          console.log(
            `🎥 [${s.label}] Reader gone (others still connected) — holding recording ` +
            `for ${this.config.graceSeconds}s in case it reconnects`
          );
          changed = true;
        } else if (now >= s.graceUntil) {
          toStop.push({ s, reason: "reader disconnected" });
          changed = true;
        }
      }
    }

    if (toStop.length) {
      // Concurrently, not in series. _stopRecording waits up to 5 s for ffmpeg
      // to flush its last fragment, so awaiting each one inside the loop put
      // that much distance between the two cameras' final frames — the single
      // largest contributor to the files ending out of step.
      await Promise.all(toStop.map(({ s, reason }) => this._stopRecording(s, reason)));
      if (groupExpired) this._groupGraceUntil = null;
    }

    if (changed) this._emitState();
  }

  // ── manual split ─────────────────────────────────────────────────────────

  /**
   * Save the current set of recordings and carry on in new files, e.g.
   * between matches, so each match is its own download rather than one
   * multi-hour file the operator has to trim.
   *
   * Every camera splits together and the new files share one timestamp, so
   * the set still lines up as two angles of the same match.
   *
   * The new recorder starts BEFORE the old one is stopped. Stopping first
   * would leave a gap: up to 5 s for ffmpeg to flush, plus the wait for the
   * next keyframe. Overlapping costs a second ffmpeg remux for a few seconds,
   * which is nothing, and the split loses no footage.
   *
   * A path in its grace window (reader gone) is only stopped, not restarted —
   * nothing is pulling it, so a new file would just be the tail of an empty
   * hold-open window.
   */
  async split() {
    // Hold the poll lock so a tick cannot see a half-swapped path and start a
    // third recorder, or stop the new one as reader-less.
    const deadline = Date.now() + 10000;
    while (this._polling) {
      if (Date.now() > deadline) throw new Error("recorder is busy, try again");
      await new Promise((r) => setTimeout(r, 100));
    }
    this._polling = true;
    try {
      return await this._splitLocked("split manually", "Split by operator");
    } finally {
      this._polling = false;
    }
  }

  /**
   * Split on a timer so no single file grows without bound.
   *
   * On 2026-11-07 a reader stayed connected overnight and cam2 wrote one
   * 33.5 GB file across 15 hours, right up to the moment the box froze. A file
   * that size takes ages to download, can't be copied to a FAT32 stick (4 GiB
   * limit), and puts a whole night's footage at the mercy of one container.
   * At ~2.15 GiB/hour, the 60-minute default keeps every file under that 4 GiB
   * line with room to spare.
   *
   * Runs inside the poll lock (from _poll), and waits out a grace window rather
   * than splitting into it: split() would only stop such a path, which is the
   * poll loop's job anyway.
   */
  async _maybeAutoSplit() {
    const minutes = this.config.splitMinutes;
    if (!(minutes > 0)) return;
    const now = Date.now();
    if (now < this._autoSplitRetryAt) return;

    const recording = [...this.state.values()].filter((s) => s.proc && !s.stopping && !s.exited);
    if (!recording.length || recording.some((s) => s.graceUntil)) return;
    // The oldest file decides, and every camera splits with it — the same rule
    // as the operator's button, so the sets stay aligned for editing.
    const oldest = Math.min(...recording.map((s) => s.startedAt));
    if (now - oldest < minutes * 60 * 1000) return;

    try {
      await this._splitLocked(`split at ${minutes} min`, `Split automatically after ${minutes} min`);
    } catch (err) {
      // Don't retry every 3 s tick into the same failure.
      this._autoSplitRetryAt = now + 60 * 1000;
      console.error(`🎥 Automatic split failed, retrying in 60s: ${err.message}`);
    }
  }

  async _splitLocked(reason, logPrefix) {
    const recording = [...this.state.values()].filter((s) => s.proc && !s.stopping && !s.exited);
    if (!recording.length) throw new Error("nothing is recording");

    // Second-resolution names: a split straight after a start would reuse
    // the file ffmpeg is still writing.
    if (recording.some((s) => Date.now() - s.startedAt < 2000)) {
      throw new Error("recording only just started, try again in a moment");
    }

    const freeGB = await this._freeGBCached();
    const lowSpace = freeGB !== null && freeGB < this.config.minFreeGB;
    const when = new Date();
    const old = [];
    const started = [];

    for (const s of recording) {
      // Detach the running ffmpeg onto its own record so _startRecording can
      // reuse `s`. Its close handler already ignores a proc that is no longer
      // s.proc, so the old one exiting cannot mark the new one dead.
      const prev = { ...s };
      const inGrace = !!s.graceUntil;
      old.push(prev);
      this._finishing.add(prev.name);
      // Cleared before restarting, not after: _startRecording can bail out
      // (store unwritable) and must not leave `s` naming the old file.
      s.proc = null; s.name = null; s.file = null; s.exited = null;
      s.startedAt = null; s.readerIp = null; s.graceUntil = null; s.stopping = false;

      if (inGrace || lowSpace) continue;
      await this._startRecording(s, prev.readerIp, when);
      if (s.proc) started.push(s.name);
    }

    // Every camera must be clear of the grace deadline the old files were on.
    if (!started.length) this._groupGraceUntil = null;

    const saved = [];
    await Promise.all(old.map(async (prev) => {
      const name = prev.name;   // _finalize clears it
      try {
        await this._stopRecording(prev, reason);
        saved.push(name);
      } finally {
        this._finishing.delete(name);
      }
    }));

    // _finalize discards a file too small to be footage; report only what
    // actually reached disk.
    const kept = saved.filter((n) => fs.existsSync(path.join(RECORDINGS_DIR, n)));
    console.log(
      `🎥 ${logPrefix} — saved ${kept.join(", ") || "nothing"}; ` +
      (started.length ? `continuing in ${started.join(", ")}` : "not restarted") +
      (lowSpace ? " (free space below floor)" : "")
    );
    this._emitState();
    return { saved: kept, started, lowSpace };
  }

  // ── start / stop ─────────────────────────────────────────────────────────

  async _startRecording(s, readerIp, when = new Date()) {
    if (!this._ensureDir()) {
      if (s.lastError !== "no-dir") {
        s.lastError = "no-dir";
        console.error(`🎥 [${s.label}] Cannot record — ${RECORDINGS_DIR} is not writable`);
      }
      return;
    }

    const name = `dp-rec-${s.label}-${stamp(when)}.mp4`;
    const file = path.join(RECORDINGS_DIR, name);

    // -c copy: remux only, no decode/encode. The N97 is already carrying two
    // encoders plus overlay compositing, so a recorder that costs real CPU
    // would trade one failure mode for another.
    const args = [
      "-hide_banner", "-nostdin", "-loglevel", "warning",
      "-rtsp_transport", "tcp",
      "-i", `rtsp://127.0.0.1:8554/${s.path}`,
      "-c", "copy",
      "-f", "mp4",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
      "-y", file,
    ];

    let proc;
    try {
      proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (err) {
      s.lastError = err.message;
      console.error(`🎥 [${s.label}] Failed to spawn ffmpeg: ${err.message}`);
      return;
    }

    s.proc = proc;
    s.name = name;
    s.file = file;
    s.startedAt = Date.now();
    s.readerIp = readerIp;
    s.graceUntil = null;
    s.stopping = false;
    s.lastError = null;
    s.exited = null;

    proc.stderr.on("data", (d) => {
      const msg = String(d).trim();
      if (msg) console.error(`[rec ${s.label}] ${msg}`);
    });
    proc.on("error", (err) => {
      s.lastError = err.message;
      console.error(`🎥 [${s.label}] ffmpeg error: ${err.message}`);
    });
    // `close` covers both a normal exit and death by signal; the poll loop
    // reads this rather than proc.exitCode, which stays null when signalled.
    proc.on("close", (code, signal) => {
      if (s.proc === proc) s.exited = { code, signal };
    });

    this._writeSidecar(s, null);
    console.log(`🎥 [${s.label}] Recording started → ${name} (reader ${readerIp})`);
    this.emit("started", { label: s.label, name, startedAt: s.startedAt, readerIp });
  }

  /**
   * SIGINT, not SIGTERM: ffmpeg treats SIGINT as "wrap up now" and flushes its
   * last fragment before exiting. SIGKILL after `waitMs` guarantees we never
   * hang the shutdown path.
   */
  async _stopRecording(s, reason, waitMs = 5000) {
    const proc = s.proc;
    if (!proc) return;
    s.stopping = true;
    console.log(`🎥 [${s.label}] Stopping recording (${reason}) → ${s.name}`);

    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* already gone */ }
        finish();
      }, waitMs);
      proc.once("close", finish);
      try { proc.kill("SIGINT"); } catch { finish(); }
    });

    this._finalize(s, reason);
    this.sweep().catch(() => {});
  }

  /** Close out in-memory state and stamp the sidecar. Safe to call twice. */
  _finalize(s, reason) {
    if (!s.name) { s.proc = null; s.stopping = false; return; }
    const name = s.name;
    const startedAt = s.startedAt;
    const endedAt = Date.now();

    this._writeSidecar(s, endedAt);
    const bytes = this._size(s.file);
    const durationSec = Math.round((endedAt - startedAt) / 1000);

    // An ffmpeg that failed to connect leaves a 0-byte (or header-only) file.
    // Keeping those would bury real footage in the list and make the "no
    // recordings" case indistinguishable from "recording is broken".
    const stillborn = bytes < 65536;
    if (stillborn) {
      try { this._unlinkPair(name); } catch { /* already gone */ }
      s.failCount += 1;
      // 6 s, 12 s, 24 s, 48 s, then a flat minute.
      const backoffSec = Math.min(60, 3 * 2 ** s.failCount);
      s.retryAfter = Date.now() + backoffSec * 1000;
      console.error(
        `🎥 [${s.label}] Recording produced nothing (${reason}) — discarded ${name}, ` +
        `retrying in ${backoffSec}s (failure ${s.failCount})`
      );
      this.emit("failed", {
        label: s.label, name, reason, failCount: s.failCount, retryInSec: backoffSec,
      });
    } else {
      s.failCount = 0;
      s.retryAfter = 0;
      console.log(
        `🎥 [${s.label}] Recording finished → ${name} ` +
        `(${durationSec}s, ${(bytes / GiB).toFixed(2)} GB, ${reason})`
      );
    }

    s.proc = null; s.name = null; s.file = null; s.exited = null;
    s.startedAt = null; s.readerIp = null; s.graceUntil = null; s.stopping = false;

    if (!stillborn) {
      this.emit("stopped", { label: s.label, name, startedAt, endedAt, bytes, reason });
    }
  }

  // ── sidecar metadata ─────────────────────────────────────────────────────
  //
  // Duration and camera can't be recovered from the file alone: ext4 birthtime
  // is not reliably exposed, and probing every file with ffprobe to render a
  // list would be absurd. A sidecar written at start and stamped at stop is
  // cheap and survives a crash (endedAt stays null and boot reconciles it).

  _sidecarPath(file) { return file.replace(/\.mp4$/, ".json"); }

  _writeSidecar(s, endedAt) {
    if (!s.file) return;
    try {
      fs.writeFileSync(this._sidecarPath(s.file), JSON.stringify({
        name: s.name, label: s.label, streamId: s.streamId, path: s.path,
        startedAt: s.startedAt, endedAt, readerIp: s.readerIp,
      }, null, 2));
    } catch (err) {
      console.error(`⚠️  Failed to write recording metadata for ${s.name}: ${err.message}`);
    }
  }

  _readSidecar(file) {
    try { return JSON.parse(fs.readFileSync(this._sidecarPath(file), "utf8")); }
    catch { return null; }
  }

  /**
   * A recording interrupted by a crash or an OOM kill leaves `endedAt: null`
   * forever, which would render as a permanently "recording" row in the UI.
   * Nothing is actually writing at boot, so stamp those closed from the file's
   * mtime — the last moment ffmpeg wrote a fragment.
   */
  async _reconcileOnBoot() {
    if (!this.dirOk) return;
    let files;
    try { files = fs.readdirSync(RECORDINGS_DIR); } catch { return; }
    for (const f of files) {
      if (!safeRecordingName(f)) continue;
      const full = path.join(RECORDINGS_DIR, f);
      const meta = this._readSidecar(full);
      if (!meta || meta.endedAt) continue;
      try {
        meta.endedAt = fs.statSync(full).mtimeMs;
        meta.interrupted = true;
        fs.writeFileSync(this._sidecarPath(full), JSON.stringify(meta, null, 2));
        console.log(`🎥 Recovered interrupted recording ${f} (closed at file mtime)`);
      } catch { /* leave it; listing falls back to mtime anyway */ }
    }
  }

  // ── listing ──────────────────────────────────────────────────────────────

  _size(p) { try { return fs.statSync(p).size; } catch { return 0; } }

  /**
   * Check (and create) the store. Safe to call often — mkdir with recursive:true
   * is a no-op when the directory exists. Logs only on a transition so that
   * status(), which runs on every UI poll, cannot fill the journal.
   */
  _ensureDir() {
    let ok = false, err = null;
    try {
      fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
      fs.accessSync(RECORDINGS_DIR, fs.constants.W_OK);
      ok = true;
    } catch (e) { err = e; }

    if (ok !== this.dirOk) {
      if (ok && this.dirOk === false) {
        console.log(`✅ Recordings directory is writable again (${RECORDINGS_DIR})`);
      } else if (!ok) {
        console.error(`⚠️  Recordings directory unusable (${RECORDINGS_DIR}): ${err.message}`);
      }
    }
    this.dirOk = ok;
    return ok;
  }

  /**
   * Free space on the recordings volume, cached for `maxAgeMs`.
   *
   * The poll loop runs every 3 s; shelling out to `df` that often would be
   * ~29k subprocesses a day on a box whose CPU headroom is already the binding
   * constraint for dual-stream encoding. Disk fills slowly enough that a
   * 30-second-old answer is as good as a fresh one.
   */
  async _freeGBCached(maxAgeMs = 30000) {
    if (this._freeGB !== null && Date.now() - this._freeGBAt < maxAgeMs) return this._freeGB;
    const v = await this._freeGBNow();
    this._freeGB = v;
    this._freeGBAt = Date.now();
    return v;
  }

  async _freeGBNow() {
    try {
      const { stdout } = await execAsync(`df -B1 --output=avail ${JSON.stringify(RECORDINGS_DIR)} | tail -n1`);
      const bytes = parseInt(stdout.trim(), 10);
      return Number.isFinite(bytes) ? bytes / GiB : null;
    } catch { return null; }
  }

  list() {
    const active = new Map();
    for (const s of this.state.values()) if (s.name) active.set(s.name, s);

    let files = [];
    try { files = fs.readdirSync(RECORDINGS_DIR).filter(safeRecordingName); } catch { /* dir missing */ }

    // ffmpeg creates its output a moment after spawn, so a just-started
    // recording is briefly absent from the directory listing. Include it from
    // in-memory state instead: a row that appears at 0 bytes and grows reads
    // correctly, whereas one that pops into existence a beat later looks like
    // the UI missed it.
    for (const name of active.keys()) if (!files.includes(name)) files.push(name);

    return files.map((name) => {
      const full = path.join(RECORDINGS_DIR, name);
      const meta = this._readSidecar(full) || {};
      const st   = (() => { try { return fs.statSync(full); } catch { return null; } })();
      const live = active.get(name) || this._finishing.has(name);
      const startedAt = meta.startedAt ?? (st ? st.mtimeMs : null);
      const endedAt   = live ? null : (meta.endedAt ?? (st ? st.mtimeMs : null));
      return {
        name,
        label:      meta.label   ?? "unknown",
        streamId:   meta.streamId ?? null,
        bytes:      st ? st.size : 0,
        startedAt,
        endedAt,
        durationSec: startedAt ? Math.round(((endedAt ?? Date.now()) - startedAt) / 1000) : null,
        readerIp:   meta.readerIp ?? null,
        recording:  !!live,
        interrupted: !!meta.interrupted,
      };
    }).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  async status() {
    // Re-check rather than trusting the cached value: this is two cheap
    // syscalls, it closes the startup window above, and it means fixing
    // ownership on the device clears the warning without an app restart.
    this._ensureDir();
    const items = this.list();
    const totalBytes = items.reduce((n, r) => n + r.bytes, 0);
    return {
      config: this.config,
      dir: RECORDINGS_DIR,
      dirOk: this.dirOk,
      freeGB: await this._freeGBCached(5000),
      totalBytes,
      recordings: items,
      active: [...this.state.values()]
        .filter((s) => s.proc)
        .map((s) => ({
          label: s.label, name: s.name, startedAt: s.startedAt, readerIp: s.readerIp,
          bytes: this._size(s.file),
          graceRemainingSec: s.graceUntil ? Math.max(0, Math.round((s.graceUntil - Date.now()) / 1000)) : null,
        })),
    };
  }

  _emitState() {
    this.status().then((st) => this.emit("state", st)).catch(() => {});
  }

  // ── deletion & retention ─────────────────────────────────────────────────

  /** Refuses to delete a file that is currently being written. */
  remove(name) {
    if (!safeRecordingName(name)) throw new Error("bad recording name");
    if (this.isRecording(name)) throw new Error("recording is still in progress");
    const full = path.join(RECORDINGS_DIR, name);
    // Distinguish "already gone" from a real failure so the route can answer
    // 404 rather than a 500 that reads like the delete broke.
    if (!fs.existsSync(full)) throw new Error("recording not found");
    fs.unlinkSync(full);
    try { fs.unlinkSync(this._sidecarPath(full)); } catch { /* sidecar may be absent */ }
    console.log(`🎥 Deleted recording ${name}`);
    this._emitState();
    return true;
  }

  /**
   * Age first, then size. Files being written now are never candidates — the
   * size pass could otherwise delete the match currently in progress, which is
   * exactly the footage this module exists to protect.
   */
  async sweep() {
    if (!this.dirOk) return { deleted: [] };
    const activeNames = new Set([
      ...[...this.state.values()].map((s) => s.name).filter(Boolean),
      ...this._finishing,
    ]);
    const deleted = [];

    const candidates = this.list().filter((r) => !activeNames.has(r.name) && !r.recording);

    const cutoff = Date.now() - this.config.retentionDays * 86400 * 1000;
    const survivors = [];
    for (const r of candidates) {
      if ((r.endedAt ?? r.startedAt ?? 0) < cutoff) {
        try { this._unlinkPair(r.name); deleted.push({ name: r.name, reason: "age" }); }
        catch (err) { console.error(`⚠️  Retention: could not delete ${r.name}: ${err.message}`); survivors.push(r); }
      } else survivors.push(r);
    }

    // Oldest-first until under the cap.
    const cap = this.config.maxTotalGB * GiB;
    let total = survivors.reduce((n, r) => n + r.bytes, 0);
    const oldestFirst = [...survivors].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    for (const r of oldestFirst) {
      if (total <= cap) break;
      try { this._unlinkPair(r.name); total -= r.bytes; deleted.push({ name: r.name, reason: "size cap" }); }
      catch (err) { console.error(`⚠️  Retention: could not delete ${r.name}: ${err.message}`); }
    }

    if (deleted.length) {
      console.log(`🎥 Retention removed ${deleted.length} recording(s): ` +
        deleted.map((d) => `${d.name} (${d.reason})`).join(", "));
      this._emitState();
    }
    return { deleted };
  }

  /**
   * Delete every stored recording.
   *
   * A recording that is still being written is skipped, not deleted: its ffmpeg
   * holds the file open, and removing it would leave that process writing to an
   * unlinked inode — the match would appear to be recording while the bytes went
   * nowhere. The caller is told which ones were spared so the UI can say so.
   *
   * Errors are collected per file rather than thrown, so one undeletable file
   * doesn't strand the rest.
   */
  removeAll() {
    let files = [];
    try { files = fs.readdirSync(RECORDINGS_DIR).filter(safeRecordingName); } catch { /* dir missing */ }

    const deleted = [];
    const skipped = [];
    const errors = [];
    let bytes = 0;

    for (const name of files) {
      if (this.isRecording(name)) { skipped.push(name); continue; }
      try {
        const full = path.join(RECORDINGS_DIR, name);
        try { bytes += fs.statSync(full).size; } catch { /* counted as 0 */ }
        this._unlinkPair(name);
        deleted.push(name);
      } catch (err) {
        errors.push({ name, error: err.message });
      }
    }

    console.log(`🎥 Cleared ${deleted.length} recording(s), ${(bytes / 1073741824).toFixed(2)} GB` +
                (skipped.length ? `; kept ${skipped.length} still recording` : "") +
                (errors.length ? `; ${errors.length} failed` : ""));
    this._emitState();
    return { deleted, skipped, errors, bytes };
  }

  _unlinkPair(name) {
    const full = path.join(RECORDINGS_DIR, name);
    fs.unlinkSync(full);
    try { fs.unlinkSync(this._sidecarPath(full)); } catch { /* sidecar may be absent */ }
  }

  pathFor(name) {
    if (!safeRecordingName(name)) throw new Error("bad recording name");
    return path.join(RECORDINGS_DIR, name);
  }

  /** Is this camera slot recording right now? `streamId` is 1 or 2. */
  isCameraRecording(streamId) {
    for (const s of this.state.values()) {
      if (Number(s.streamId) === Number(streamId) && s.proc) return true;
    }
    return false;
  }

  isRecording(name) {
    if (this._finishing.has(name)) return true;
    for (const s of this.state.values()) if (s.name === name) return true;
    return false;
  }
}

module.exports = { RecordingManager, safeRecordingName, RECORDINGS_DIR };
