// Settings changed from DigitalPool (a venue's Devices tab), carried out here.
//
// Nothing can dial in to a box, so DigitalPool leaves a change waiting and the box
// collects it with its heartbeat (boxHeartbeat.js). Each one is a signed pass: a
// compact JWS made with the same key as the Bluetooth grants (ble/grant-keys.json,
// BLUETOOTH_ONBOARDING.md §7.2) after DigitalPool has checked who is asking. What the
// box checks for itself, so that nothing but DigitalPool can change it:
//
//   • the signature, by a key it ships with, and the pass's own type
//     (`dp-device-command`), so a Bluetooth grant can't be replayed as a command;
//   • it is for THIS box (MAC) at the venue it is registered to now, so a change made
//     before the box moved venues never lands at the new one;
//   • it has not expired (when the clock can be trusted);
//   • it is newer than the last one carried out for the same camera (`seq`), so an old
//     pass can't be played back. Kept on disk (box-commands.json), so across restarts.
//
// Only the commands named in `handlers` exist. The contract is BOX_COMMANDS.md.

const crypto = require("crypto");
const fs = require("fs");
const { execFile } = require("child_process");

const COMMAND_TYPE = "dp-device-command";
const CLOCK_SLACK_S = 5 * 60;
const MAX_COMMANDS = 4;

const macKey = (mac) => String(mac || "").toLowerCase().replace(/[^0-9a-f]/g, "");

/** Is the system clock NTP-synced? A box with no RTC battery boots in 1970. */
function clockSynced() {
  return new Promise((resolve) => {
    execFile("timedatectl", ["show", "-p", "NTPSynchronized", "--value"], { timeout: 2000 },
      (err, stdout) => resolve(!err && String(stdout).trim() === "yes"));
  });
}

class BoxCommands {
  /**
   * @param {object} deps
   * @param {() => { registered: boolean, macAddress: string, venueId: string|number }} deps.getIdentity
   * @param {Record<string, (args: object) => Promise<any>>} deps.handlers  command name → what it does
   * @param {string} deps.keysFile   ble/grant-keys.json
   * @param {string} deps.stateFile  box-commands.json
   */
  constructor({ getIdentity, handlers, keysFile, stateFile, clockTrusted = clockSynced, now = () => Date.now() }) {
    this.getIdentity = getIdentity;
    this.handlers = handlers;
    this.keysFile = keysFile;
    this.stateFile = stateFile;
    this.clockTrusted = clockTrusted;
    this.now = now;
    this.refused = new Set();   // ids refused since start, so a repeat is not news
  }

  /** The commands this box understands, reported in its heartbeat. */
  names() { return Object.keys(this.handlers); }

  /**
   * Carry out what a heartbeat's answer brought. Never throws.
   * @returns {Promise<Array<{ id, ok, error?, fresh }>>} `fresh` is false for one
   *   already answered, whose result is only being repeated.
   */
  async run(list) {
    const results = [];
    for (const token of (Array.isArray(list) ? list : []).slice(0, MAX_COMMANDS)) {
      const result = await this._runOne(token);
      if (result) results.push(result);
    }
    return results;
  }

  async _runOne(token) {
    let claims;
    try {
      claims = this._verify(token);
      const state = this._load();
      const last = state[this._slot(claims)];
      if (last && last.id === claims.jti) {
        return { id: last.id, ok: last.ok, ...(last.error ? { error: last.error } : {}), fresh: false };
      }
      if (last && claims.seq <= last.seq) throw new Error("older than the last change");
      if (claims.exp + CLOCK_SLACK_S < this.now() / 1000 && await this.clockTrusted()) throw new Error("expired");
    } catch (error) {
      const id = this._claimedId(token);
      console.warn(`📬 Refused a command from DigitalPool: ${error.message}`);
      if (!id) return null;
      const fresh = !this.refused.has(id);
      this.refused.add(id);
      return { id, ok: false, error: `The camera refused this change: ${error.message}.`, fresh };
    }

    const slot = this._slot(claims);
    const entry = { id: claims.jti, seq: claims.seq };
    // Recorded before it runs: a command that takes the process down with it is
    // reported as failed afterwards instead of being run again on every start.
    this._save(slot, { ...entry, ok: false, error: "The camera restarted while making this change." });
    let result;
    try {
      await this.handlers[claims.cmd](claims.args);
      result = { ok: true };
      console.log(`📬 ${claims.cmd} from DigitalPool done (${slot}, by ${claims.by || "unknown"})`);
    } catch (error) {
      result = { ok: false, error: String(error.message || error).slice(0, 200) };
      console.warn(`📬 ${claims.cmd} from DigitalPool failed (${slot}): ${result.error}`);
    }
    this._save(slot, { ...entry, ...result });
    return { id: claims.jti, ...result, fresh: true };
  }

  /** What a command replaces: a newer one for the same camera wins over an older. */
  _slot(claims) { return `${claims.cmd}:${claims.args.camera}`; }

  _verify(token) {
    if (typeof token !== "string" || token.length > 4096) throw new Error("not a command");
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("not a command");
    const [h, p, sig] = parts;
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      throw new Error("unreadable");
    }
    if (!header || !claims || header.alg !== "EdDSA" || header.typ !== COMMAND_TYPE) throw new Error("not a command");

    const keys = JSON.parse(fs.readFileSync(this.keysFile, "utf8"));
    const pem = Object.prototype.hasOwnProperty.call(keys, header.kid) ? keys[header.kid] : null;
    if (!pem) throw new Error("signed with a key this camera does not know");
    if (!crypto.verify(null, Buffer.from(`${h}.${p}`), crypto.createPublicKey(pem), Buffer.from(sig, "base64url"))) {
      throw new Error("bad signature");
    }

    if (claims.v !== 1) throw new Error("needs newer camera software");
    const me = this.getIdentity() || {};
    if (macKey(claims.mac).length !== 12 || macKey(claims.mac) !== macKey(me.macAddress)) throw new Error("for another camera");
    if (!me.registered || !me.venueId || String(claims.venueId) !== String(me.venueId)) throw new Error("for another venue");
    if (typeof claims.jti !== "string" || !Number.isFinite(claims.seq) || !Number.isFinite(claims.exp)) throw new Error("incomplete");
    if (!Object.prototype.hasOwnProperty.call(this.handlers, claims.cmd)) throw new Error("needs newer camera software");
    if (!claims.args || (claims.args.camera !== 1 && claims.args.camera !== 2)) throw new Error("names no camera");
    return claims;
  }

  /** The id a refused command gives for itself, only ever used to say it was refused. */
  _claimedId(token) {
    try {
      const { jti } = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
      return typeof jti === "string" && jti.length <= 64 ? jti : null;
    } catch {
      return null;
    }
  }

  _load() {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      return state && typeof state === "object" ? state : {};
    } catch {
      return {};
    }
  }

  _save(slot, entry) {
    const state = this._load();
    state[slot] = entry;
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }
}

module.exports = { BoxCommands, COMMAND_TYPE, macKey };
