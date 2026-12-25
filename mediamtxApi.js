/**
 * mediamtxApi.js — the credential this app uses for MediaMTX's control API.
 *
 * MediaMTX runs as root, and its API can rewrite the config, including the
 * runOn* commands it executes. Its auth goes to our hook (server.js
 * /api/mediamtx/auth), which until 2026-12-24 allowed everything.
 *
 * "Local requests only" is not enough on this box: the overlay Chromium loads
 * arbitrary web pages, and their JavaScript reaches 127.0.0.1:9997 as a local
 * client — a plain cross-site POST needs no CORS preflight. So the hook also
 * demands this token for the api/metrics/pprof actions, from localhost too.
 *
 * The token is random per run of the app and travels to child processes in
 * DP_MEDIAMTX_API_TOKEN (gst-overlay-pipeline.py polls the API). Nothing
 * outside this process tree calls the API, so nothing needs to persist it.
 */
const crypto = require("crypto");

if (!process.env.DP_MEDIAMTX_API_TOKEN) {
  process.env.DP_MEDIAMTX_API_TOKEN = crypto.randomBytes(24).toString("hex");
}

const MEDIAMTX_API_USER = "dpapp";
const MEDIAMTX_API_TOKEN = process.env.DP_MEDIAMTX_API_TOKEN;

module.exports = {
  MEDIAMTX_API_USER,
  MEDIAMTX_API_TOKEN,
  /** For http.get / http.request options: `{ ..., auth: MEDIAMTX_AUTH }`. */
  MEDIAMTX_AUTH: `${MEDIAMTX_API_USER}:${MEDIAMTX_API_TOKEN}`,
  /** For fetch(): `{ headers: MEDIAMTX_AUTH_HEADERS }`. */
  MEDIAMTX_AUTH_HEADERS: {
    Authorization: "Basic " + Buffer.from(`${MEDIAMTX_API_USER}:${MEDIAMTX_API_TOKEN}`).toString("base64"),
  },
};
