// Stream Destinations: the YouTube channel and Facebook Page each camera's matches go to.
//
// The camera streams to DigitalPool's datacenter, which records each match and
// restreams it to the accounts connected here. Those accounts are kept on
// DigitalPool, not on the box: the admin page reads and changes them through
// the boxCameraRestream cloud function (digitalpool-antd
// functions/lib/venueCameraRestream.js), and the DigitalPool app changes the
// same ones through its own. Neither tells the other anything — both read what
// DigitalPool has.
//
// Signing in uses Google's and Facebook's device codes: a page at a LAN address
// can't take a sign-in redirect, so the person enters a code on the service's
// own page while the admin page asks the function, through the routes here,
// whether it has been entered. The function hands back what a sign-in carries
// between steps sealed; the box passes it along and can't read it, so no token
// is ever on the box.
//
// The box is trusted by the function on its MAC and the owner email that
// registration saved in remote.json, as its overlay list is (Tim's call,
// 2026-12-01). These routes are admin-only on the box itself.
const fs = require("fs");
const path = require("path");
const { callDigitalPoolFunction } = require("./digitalpoolApi");

const FUNCTION = process.env.DIGITALPOOL_RESTREAM_FUNCTION || "boxCameraRestream";

// What the admin page may ask for beyond the overview, as the function names them
const ACTIONS = new Set(["youtube_begin", "youtube_poll", "facebook_begin", "facebook_poll", "facebook_save", "update_stream", "remove"]);

// The box once held YouTube and Facebook sign-ins of its own (destinations.js,
// BLUETOOTH_ONBOARDING.md §6.13, removed). Its file held refresh tokens.
const LEGACY_STORE = path.join(process.env.DP_STATE_DIR || "/var/lib/digitalpool-camera", "destinations.json");

/** Deletes the old box-held sign-ins, so no token from them stays on the box. Safe to call every boot. */
function removeLegacyAccounts(log = console.log) {
  try {
    if (fs.existsSync(LEGACY_STORE)) {
      fs.unlinkSync(LEGACY_STORE);
      log("📺 Removed the box's old YouTube/Facebook sign-ins: Stream Destinations are kept on DigitalPool now");
    }
  } catch (e) {
    log(`⚠️  Could not remove ${LEGACY_STORE}: ${e.message}`);
  }
}

/**
 * Registers the admin page's routes.
 *
 * @param {import("express").Express} app
 * @param {object} deps
 * @param {Function} deps.requireAdmin - the box's admin guard
 * @param {Function} deps.json - express.json()
 * @param {() => object} deps.loadRemoteConfig - remote.json
 * @param {() => string} deps.getPrimaryMac
 */
function registerRestreamRoutes(app, { requireAdmin, json, loadRemoteConfig, getPrimaryMac }) {
  // Calls the function as this box. Resolves the function's answer, or throws one
  // with an HTTP status and the message an operator reads.
  async function call(action, args = {}) {
    const cfg = loadRemoteConfig();
    if (!cfg.registered) {
      const err = new Error("Register this camera to a DigitalPool account to set up Stream Destinations.");
      err.status = 409;
      err.code = "not-registered";
      throw err;
    }
    let result;
    try {
      result = await callDigitalPoolFunction(FUNCTION, {
        ...args,
        action,
        macAddress: cfg.macAddress || getPrimaryMac(),
        ownerEmail: cfg.ownerEmail || "",
      });
    } catch (e) {
      const err = new Error(`Could not reach DigitalPool: ${e.message}`);
      err.status = 502;
      err.code = "unreachable";
      throw err;
    }
    if (result.statusCode >= 400 || result.body?.ok === false) {
      const err = new Error(result.body?.error?.message || `DigitalPool answered ${result.statusCode}`);
      err.status = result.statusCode >= 400 && result.statusCode < 600 ? result.statusCode : 502;
      err.code = result.body?.error?.code || "upstream";
      throw err;
    }
    return result.body;
  }

  const send = (res, err) => res.status(err.status || 500).json({ ok: false, error: { code: err.code || "internal", message: err.message } });

  // The box's cameras on DigitalPool, each with its accounts' summaries (no tokens)
  app.get("/api/restream", requireAdmin, async (req, res) => {
    try {
      res.json(await call("overview"));
    } catch (err) {
      send(res, err);
    }
  });

  app.post("/api/restream/:action", requireAdmin, json, async (req, res) => {
    const action = req.params.action;
    if (!ACTIONS.has(action)) {
      res.status(404).json({ ok: false, error: { code: "unknown-action", message: "Unknown action." } });
      return;
    }
    // Only what each action takes, never the box's own identity from the page
    const { macAddress, ownerEmail, action: _ignored, ...args } = req.body || {};
    try {
      res.json(await call(action, args));
    } catch (err) {
      send(res, err);
    }
  });
}

module.exports = { registerRestreamRoutes, removeLegacyAccounts };
