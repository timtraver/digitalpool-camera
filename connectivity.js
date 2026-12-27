/**
 * connectivity.js — "is this box online?", answered honestly, with the reason
 * when it is not.
 *
 * The box used to answer that with one HEAD request to vpn.digitalpool.com.
 * When that one host failed, the box reported itself offline, and the app told
 * the venue to plug in a cable, even when the rest of the internet worked. On
 * 2026-12-27 a box on a venue's WiFi (dp-duocast-4704) joined successfully,
 * kept sending alert emails, and still showed "This box isn't online", with no
 * way to tell a DNS failure from a firewall from a wrong clock.
 *
 * So four targets are probed at once, each with its own 5 s limit:
 *
 *   internet     http://connectivity-check.ubuntu.com/  (expects 204)
 *   internet2    https://www.google.com/generate_204    (expects 204)
 *   digitalpool  the cloud functions the box registers and reports to
 *   vpn          the NetBird management server (remote support)
 *
 * `internet` is true when ANY of them answers. A plain-HTTP target answering
 * with anything but 204 is a captive portal or a filter rewriting the page, so
 * it does not count. Any HTTPS response does: TLS has already proven it came
 * from the real host.
 *
 * Each failure gets a short code rather than an error message, so the app can
 * say something useful and the codes stay stable:
 *
 *   DNS        the name did not resolve (the network's DNS failed or filtered it)
 *   TIMEOUT    no answer in time (a firewall that drops, or a dead route)
 *   REFUSED    connection refused
 *   RESET      the connection was cut (firewalls that block by sending a reset)
 *   NO_ROUTE   no route to the host (no gateway: connected to WiFi, going nowhere)
 *   CLOCK      the certificate is "not yet valid" or "expired": the box's clock is wrong
 *   TLS        another certificate problem; usually a firewall intercepting HTTPS
 *   CAPTIVE    a plain-HTTP check got a page instead of 204: a login page or a filter
 *   ERROR      anything else (`detail` has the raw code)
 *
 * `problem` sums it up in one code for the app:
 *
 *   null                  everything answered
 *   NO_INTERNET           nothing answered
 *   CAPTIVE_PORTAL        the only answers were captive-portal pages
 *   CLOCK                 certificates fail because the box's clock is wrong
 *   DIGITALPOOL_BLOCKED   the internet works, DigitalPool's servers do not
 *   VPN_BLOCKED           all but the VPN server work (streaming fine, no remote support)
 *
 * Never throws.
 */
const http = require("http");
const https = require("https");
const { execFile } = require("child_process");

const PROBE_TIMEOUT_MS = 5000;
const DEFAULT_FUNCTIONS_URL = "https://us-central1-digital-pool.cloudfunctions.net";
const DEFAULT_VPN_URL = "https://vpn.digitalpool.com";

function targets() {
  const strip = (u) => String(u).replace(/\/$/, "");
  return {
    internet:    { url: "http://connectivity-check.ubuntu.com/", expect204: true },
    internet2:   { url: "https://www.google.com/generate_204", expect204: true },
    digitalpool: { url: strip(process.env.DIGITALPOOL_FUNCTIONS_URL || DEFAULT_FUNCTIONS_URL) },
    vpn:         { url: strip(process.env.NETBIRD_MANAGEMENT_URL || DEFAULT_VPN_URL) },
  };
}

const CLOCK_CODES = new Set(["CERT_NOT_YET_VALID", "CERT_HAS_EXPIRED"]);

/** A Node network error → one of the codes above. */
function classify(err) {
  const code = (err && err.code) || "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_FAIL" || code === "EAI_NODATA") return "DNS";
  if (code === "PROBE_TIMEOUT" || code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return "TIMEOUT";
  if (code === "ECONNREFUSED") return "REFUSED";
  if (code === "ECONNRESET" || code === "EPIPE") return "RESET";
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "ENETDOWN") return "NO_ROUTE";
  if (CLOCK_CODES.has(code)) return "CLOCK";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH/i.test(code)) return "TLS";
  return "ERROR";
}

/** One HEAD request: { ok, ms, error, detail }. Never rejects. */
function probe({ url, expect204 = false }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve({ ms: Date.now() - started, ...result });
    };
    let req;
    try {
      const mod = url.startsWith("https:") ? https : http;
      req = mod.request(url, { method: "HEAD", agent: false, headers: { "User-Agent": "digitalpool-camera" } }, (res) => {
        res.resume();
        if (expect204 && res.statusCode !== 204 && !url.startsWith("https:")) {
          finish({ ok: false, error: "CAPTIVE", detail: `HTTP ${res.statusCode}` });
        } else {
          finish({ ok: true, error: null, detail: `HTTP ${res.statusCode}` });
        }
      });
    } catch (e) {
      finish({ ok: false, error: "ERROR", detail: e.code || e.message });
      return;
    }
    // One deadline for the whole request, DNS and TLS included; the socket
    // `timeout` option only measures inactivity once connected.
    const timer = setTimeout(() => {
      const e = new Error("probe timed out");
      e.code = "PROBE_TIMEOUT";
      req.destroy(e);
    }, PROBE_TIMEOUT_MS);
    req.on("error", (err) => finish({ ok: false, error: classify(err), detail: err.code || err.message }));
    req.on("close", () => clearTimeout(timer));
    req.end();
  });
}

/**
 * Whether systemd has synchronised the clock with a time server this boot.
 * These boards' hardware clocks do not keep time with the power off, so a box
 * starts at the last time it saved and stays there until NTP answers; on a
 * network that blocks NTP that can be days behind, and every certificate
 * issued since then is "not yet valid" (4704: stuck at Dec 20, vpn.digitalpool.com
 * renewed Dec 25). null when it cannot be read.
 */
function clockSynced() {
  return new Promise((resolve) => {
    execFile("timedatectl", ["show", "-p", "NTPSynchronized", "--value"], { timeout: 2000 }, (err, out) => {
      if (err) return resolve(null);
      const v = String(out).trim();
      resolve(v === "yes" ? true : v === "no" ? false : null);
    });
  });
}

/** Every target at once, and the summary. Never rejects. */
async function checkConnectivity() {
  const t = targets();
  const names = Object.keys(t);
  const [results, synced] = await Promise.all([
    Promise.all(names.map((n) => probe(t[n]))),
    clockSynced(),
  ]);
  const probes = {};
  names.forEach((n, i) => { probes[n] = { host: hostOf(t[n].url), ...results[i] }; });

  const internet = results.some((r) => r.ok);
  const all = Object.values(probes);
  // A certificate "not yet valid" or "expired" on a real server is rare; the
  // box's clock being wrong is the usual reason, and it is the one cause worth
  // naming first because restarting on a network with NTP fixes everything
  // else it breaks.
  let problem = null;
  if (all.some((p) => p.error === "CLOCK")) problem = "CLOCK";
  else if (!internet) problem = all.some((p) => p.error === "CAPTIVE") ? "CAPTIVE_PORTAL" : "NO_INTERNET";
  else if (!probes.digitalpool.ok) problem = "DIGITALPOOL_BLOCKED";
  else if (!probes.vpn.ok) problem = "VPN_BLOCKED";

  return {
    internet,
    problem,
    // The box's own clock, so a CLOCK diagnosis can be checked at a glance.
    clock: new Date().toISOString(),
    clockSynced: synced,
    probes,
  };
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url; }
}

/** One line for the journal: "internet ok; vpn TIMEOUT (5001 ms)". */
function describe(result) {
  const bad = Object.entries(result.probes)
    .filter(([, p]) => !p.ok)
    .map(([n, p]) => `${n} ${p.error} (${p.host}, ${p.detail}, ${p.ms} ms)`);
  return `${result.internet ? "online" : "OFFLINE"}${result.problem ? ` — ${result.problem}` : ""}` +
         (result.clockSynced === false ? ` (clock not synced: ${result.clock})` : "") +
         (bad.length ? `; failed: ${bad.join("; ")}` : "");
}

module.exports = { checkConnectivity, describe, classify, PROBE_TIMEOUT_MS };
