# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Node.js web service that turns a USB PTZ camera into a professional live-streaming
appliance for pool/billiards match production. It runs headless on **Intel N97 mini-PCs**
(GMKtec G5) and **Rockchip RK3588 SBCs** (Orange Pi 5, Radxa Rock 5C) under Ubuntu Server
24.04, and is reached from a tablet/phone over an always-on WiFi hotspot it hosts itself.

It streams hardware-encoded H.264 (SRT / RTMP / RTSP), composites transparent PNG overlays
(scoreboards, logos) into the GStreamer pipeline, and exposes camera PTZ + settings control.

## Running & operating

There is **no build step, no linter, and no test suite** (`npm test` is a placeholder that
exits 1). The app is plain CommonJS Node.

```bash
npm start                 # === node server.js ; serves on PORT (default 3000)
```

On a deployed device it runs as a systemd service named `digitalpool-camera`, as user **`dp`**,
from `/home/dp/digitalpool-camera`:

```bash
sudo systemctl restart digitalpool-camera
journalctl -u digitalpool-camera -f     # logs
```

The app **cannot run meaningfully on macOS** — it depends on Linux-only tooling
(`v4l2-ctl`, GStreamer with hardware encoders, `nmcli`/NetworkManager, ALSA, MediaMTX).
Development is done on the target device over SSH; the author syncs from the Mac with
`rsync` (see `DEPLOY_GRAPHICS.md`). The default admin login is `admin` / `Digitalpool`
(forced password change on first login; see `authManager.js`).

`do_git.py` is a personal helper that scripts `git add/commit/push` and writes output to
`do_git_out.txt` — plain `git` works fine; you do not need it.

> Note: `package.json`, several docs, and code comments still reference "Jetson Nano" — that
> is **legacy**. Current hardware targets are Intel N97 and Rockchip RK3588. Jetson encoder
> paths (`nvv4l2h264enc`) remain as fallbacks but aren't the primary target.

## Architecture

The system is one Node process orchestrating external media processes. Nothing does encoding
in Node — Node builds command lines, spawns child processes, and pipes/monitors them.

**`server.js`** (~4800 lines) — the hub. Express REST API + Socket.IO, session auth (shared
between HTTP and WebSocket via the same session middleware), captive-portal responses for the
hotspot, a GraphQL/API proxy to `digitalpool.com`, system/network/WiFi/remote-access admin
endpoints, and graceful shutdown (kills child media processes within a hard 7s deadline).

**`streamController.js`** (~2470 lines, extends EventEmitter) — one instance *per stream*.
Owns the full media pipeline lifecycle: auto-detects the hardware encoder, builds the
GStreamer/ffmpeg command, spawns and supervises the child processes, monitors FPS / bitrate /
clock drift, and tears everything down on stop. Emits `preparing`/`started`/`stopped`/`error`/
`log`/`fps`/`bitrate`/`drift` which `server.js` relays to clients over Socket.IO.

**`gst-overlay-pipeline.py`** (~81KB, Python + GLib/GStreamer) — the *actual* streaming engine,
spawned as a child by `streamController`. Unlike `gst-launch-1.0` it reloads the overlay PNG at
runtime by polling the file's mtime and updating `gdkpixbufoverlay`'s `location`. It forces the
GStreamer system clock to `CLOCK_REALTIME` at startup — this is the basis of long-term A/V sync
(both audio and video use wall-clock timestamps). CLI arg order is a fragile contract between
this script and `streamController._buildGStreamerPipeline()` / `_buildPNGOverlayPipeline()` —
changing one requires changing the other.

**`cameraController.js`** (~843 lines) — one instance *per camera*. PTZ + image controls via
`v4l2-ctl`. PTZ commands are serialized onto a promise chain (`_ptzQueue`) to prevent racing
`v4l2-ctl` processes from reading stale pan/tilt state. Discovers real hardware control ranges
at activation; falls back to hardcoded OBSBOT Tiny 2 Lite ranges otherwise.

**`puppeteerOverlay.js`** (~528 lines) — renders the overlay PNG that GStreamer composites.
Two modes: local HTML via `wkhtmltoimage` + ImageMagick chroma-key, or a remote URL screenshotted
by headless Chromium (`puppeteer-core`) with native transparency. Writes to
`/tmp/graphics-overlay.png`. Restarts Chromium hourly to bound memory growth (Chrome orphans are
also killed by the service's `ExecStopPost`).

**`boxHeartbeat.js`** — reports in every ~2 minutes (POST `registerCameraDevice` action
`heartbeat`, authorised by MAC) with commit, uptime, per-camera streaming/readers,
temperature and `rescued_by_watchdog` (this boot followed a `dp-oc-watchdog` reset). The
backend keeps the last report per box in RTDB `duocastBoxes/health/<mac>`, and
`/admin/duocast-boxes` shows Online / Offline from it — a box is offline when its reports
stop. The server sets the interval (`interval_s` in its answer); a 4xx (an older backend
or an unknown MAC) backs the box off to hourly.

**`boxCommands.js` + `boxSignal.js`** — settings changed from a venue's Devices tab on
digitalpool.com (so far a camera's overlay). Commands arrive in the heartbeat's answer, signed
with the Bluetooth grant key and bound to this MAC and venue; `boxSignal.js` holds a
Realtime Database event stream open so they arrive in seconds. Only the handlers listed in
`server.js` exist. See `BOX_COMMANDS.md`, the contract shared with digitalpool-antd.

**`hdmiOutput.js` + `hdmi-output.py`** — HDMI out (2026-12-23). Each HDMI port can show one
camera's frames as they leave the overlay stage (stream running) or its idle preview (not).
Both pipelines publish a fixed NV12 1080p `shmsink` tap per camera behind a valve that opens
only while `<socket>.want` exists. One Python daemon owns the DRM card and drives both ports
with `kmssink`; it runs only while a port is set to a camera and restores the console on exit.
Set from the web UI's HDMI tabs (`/api/hdmi`) or over BLE (`hdmi.*`, BLUETOOTH_ONBOARDING.md
§6.19). The KMS details (shared fd, CRTC choice, why not unixfdsink) are in the daemon's comments.

**`authManager.js`** — bcrypt users persisted to `users.json`; guards `requireAuth`/`requireAdmin`.

**`subscriptionManager.js`** — **nothing is gated on a subscription** (changed
2026-11-14; registration and streaming were ungated 2026-11-11, the packages followed).
The single switch is `ENFORCE_PACKAGES` at the top of the file, currently `false`: with it
off `gate()`, `can()` and `gateProtocol()` all answer "allowed" whatever the service
reported, so registration, streaming, every output mode and the venue's own overlays work
on an account with no plan at all. `streamStartGate()` requires only that the device is
*registered*.

**One exception, independent of `ENFORCE_PACKAGES` (2026-12-12):** what is *drawn* on a
no-plan stream. When DigitalPool's answer says the stream must carry the default scoreboard
(no active subscription, `overlays: false`, `stock_overlays_only`, or `stream.watermark`),
`defaultOverlayRequired()` is true and `effectiveOverlay()` composites the DUOCAST Scoreboard
(overlay 306, served from digitalpool.com for the camera's venue/table) whatever is picked
locally, "No overlay" included. Nothing is blocked by it. Registration also sets every camera
to the DUOCAST Scoreboard as its starting overlay, whatever the plan.

The manager still runs, still checks every 14 days and still reports truthfully —
`getStatus()` keeps the real `active`/`plan`/`status`, Admin Settings shows the plan, and
the camera's own UI may link to digitalpool.com (that restriction applies only to the
mobile app). It just no longer blocks anything.

Turning `ENFORCE_PACKAGES` back to `true` restores the package model in one line: the
**Advanced Streaming** package unlocks the RTSP/SRT Server output modes our datacenter
pulls (via `gateProtocol()`) and the venue's own overlays (via `effectiveOverlay()`);
without it a camera pushes to the venue's own YouTube/Facebook/RTMP and carries the
DigitalPool branded overlay.

Nothing shown while registering mentions plans, pricing or Enterprise. Note that
`subscriptionRefusal()` is still called on every registration response even though it
refuses nothing: that call is what **records** the subscription facts the package gates
later read, so deleting it would leave a freshly-registered box with no idea what it is
entitled to. Identity-based — the password is never kept. Enforcement is one-sided on purpose: an unreachable service changes
nothing until the last good answer is 21 days stale; a feature flag the service does not
mention is granted, not withheld; and a running stream is never torn down. Two single
points of truth: `streamStartGate()` (registration + output-mode package) and
`effectiveOverlay()` (whose overlay is composited), both in `server.js`. See `SUBSCRIPTION_CHECK.md` for the
cloud-function contract — the backend half is not implemented yet, and until it reports
subscriptions nothing is blocked.

**`wifiManager.js`** — manages the always-on AP hotspot (`DigitalPool-Camera`) via `nmcli`,
running concurrently with client WiFi (AP+STA). Onboard chip runs the AP; USB dongle is the client.
AP+STA is an N100 (`iwlwifi`) capability only — the N97's `rtw_8821ce` supports no interface
combination at all, so there the radio is the hotspot *or* the client, never both.

> **No hotspot under BLE onboarding (decided 2026-11-10):** with `ONBOARDING_MODE=ble` the
> camera never raises its AP. `wifiManager._startAP()` refuses outright, `dp-hotspot.sh`
> stands down at boot, and the AP profile is pinned to `autoconnect=no`. Bluetooth is the
> recovery path, including on a box with no network. The trade-off is that a venue with
> client isolation has no fallback — see `BLUETOOTH_ONBOARDING.md` §14.4.

> **Device naming (changed 2026-11-10):** the hostname is `dp-duocast-<last 4 of MAC>`
> (lowercase — NetBird and mediamtx derive from it); everything a person reads shows
> `DP-DuoCast-XXXX` from `getDisplayName()`. Migration `0031` renames boxes still on the
> old `dp-stream-XXXX`, skipping any an operator renamed by hand.

**`bleBridge.js` + `ble/dp-ble.py`** — BLE onboarding: a phone sets the box's network and
registers it over Bluetooth instead of through the setup hotspot, so the onboard WiFi is free
to be the internet connection. The Python daemon (`digitalpool-ble.service`) owns the radio —
GATT, advertising as `DP-DuoCast-<last 4 of MAC>`, pairing, chunking — and pipes whole messages
over `/run/digitalpool-camera/ble.sock` to `bleBridge.js`, which does all the deciding. Gated by
`ONBOARDING_MODE=auto|ble|hotspot` in `.env`, read by the daemon (not systemd) so a box can be
switched without root. `ble/tools/dpble-cli.py` drives the protocol from a laptop.
**See `BLUETOOTH_ONBOARDING.md`** — it is the contract shared with `digitalpool-app` and the
backend, and records what the hardware actually does.

**`public/`** — static frontend served by Express: `index.html` + `app.js` (~4900 lines),
`login.html`, `overlay.html`. No framework, no bundler.

### Dual-camera / dual-stream model

The app supports two independent cameras/streams. `server.js` constructs
`streamController` + `camera` (id 1, `/dev/video0`) and `streamController2` + `camera2`
(id 2, `/dev/video2`, optional). `getSC(idx)` / camera lookups route requests by index. The
`streamId` / `controllerId` (1 or 2) drives **everything that must not collide**: per-stream
config filenames (`camera-config-2.json`, etc.), MediaMTX path names, and ports — e.g. camera 1
serves SRT on **8891**, camera 2 on **8892**.

### External services it depends on

- **MediaMTX** (separate systemd service) — provides the RTSP server (`:8554`), RTMP (`:8890`),
  and the WebRTC **WHEP** low-fps browser preview. The Node app proxies WHEP offers over
  Socket.IO (`whep-offer`) and manages MediaMTX paths per stream.
  **Its auth is the app's hook (`/api/mediamtx/auth`), and it decides everything** (hardened
  2026-12-24, migrations 0037/0038). MediaMTX runs as root and its API can set `runOn*` shell
  commands, so the API listens on `127.0.0.1:9997` only *and* needs the app's per-run token
  even from localhost — the overlay Chromium runs arbitrary web pages on the box, whose
  requests arrive as local. Every API call must send it: `auth: MEDIAMTX_AUTH` /
  `MEDIAMTX_AUTH_HEADERS` from `mediamtxApi.js` (children get `DP_MEDIAMTX_API_TOKEN`).
  `authHTTPExclude` must stay `[]`: an excluded action skips the hook and is allowed outright.
  Nobody but the box may publish to its own paths (`live`, `live2`, `preview`, `preview2`, `stream`).

**Security rules that are easy to undo by accident (2026-12-24 review).** The hotspot login
bypass (`isHotspotRequest`) needs *both* ends of the connection on the hotspot — client in
`192.168.50.x` and our side at the AP address — never a substring match on the client IP.
There is no blanket CORS. Camera device paths, source URLs, NDI names, overlay URLs and
Ethernet settings are validated before they reach a shell, a GStreamer pipeline, Chromium or
netplan. Boxes never carry `NETBIRD_API_TOKEN`. Note the limit: the migration runner runs repo
code as root and `dp` may start it, so code execution as `dp` is root — keep input validation
tight rather than relying on sudoers.
- **NetBird** — the VPN behind the admin "Remote Access" toggle (`/api/remote/*`).
  **A box keeps its peer for life once it has enrolled** (decided 2026-11-17). Nothing on
  the box may delete the peer, stop the daemon or clear `/var/lib/netbird` — not
  deregistration, not `dp-device-reset.sh`, not the old force-re-register endpoint (which
  now answers 409 `NETBIRD_PEER_IS_PERMANENT`), and not `netbirdDeleteCurrentPeer()` (which
  throws). NetBird is *our* management network, and a box being reset or moved between
  venues is exactly the one that needs reaching. The single exception is
  `dp-firstboot.sh`, where a freshly imaged box sheds the identity it **inherited** from
  the golden image and has never used as itself. If a box genuinely has to leave, an admin
  removes its peer on the NetBird server. Note `netbird down` (the Remote Access toggle and
  the SSH flag changes) only disconnects — it keeps the identity — and is unaffected.
- Config is `.env` (see `.env.example`: `PORT`, `CAMERA_DEVICE`, `CAMERA_DEVICE_2`, NetBird keys)
  plus JSON state files written into the repo dir (`users.json`, `camera-config*.json`,
  `camera-startup-config*.json`) — these are runtime state, not committed.

### Systemd hardening worth knowing (`digitalpool-camera.service`)

- `MemoryMax=2500M` cgroup cap — the Python/GStreamer process leaked to 3.3GB over ~8h and
  triggered the kernel OOM killer, which took down the WiFi driver. The cgroup cap makes the
  kernel kill only this service (→ `Restart=always`) instead of random system processes.
- `OOMScoreAdjust=-900` protects Node itself. Watchdog is deliberately **not** per-service
  (keepalives from `execFile` children get rejected and killed the service every ~60s).
- **Last-resort protection is `dp-oc-watchdog.service` (migration 0035), not `/dev/watchdog`.**
  The iTCO watchdog systemd pets (`system.conf.d/watchdog.conf`, 0019) **cannot reset these
  Alder Lake-N boards**: the BIOS routes its timeout to an SMI and locks that
  (`TCO_EN=1`, `TCO_LOCK=1`), so a box with a dead kernel stays dead — proven by crash test
  on 2026-12-13. The Intel *OC* watchdog (PMC I/O `0x1854`) does reset them and is not
  locked; `watchdog/dp-oc-watchdog.c` arms it and pets it after an fsync'd heartbeat. It
  needs 32-bit port writes (byte writes are ignored). A boot it rescued logs
  `THE PREVIOUS BOOT ENDED IN A WATCHDOG RESET` in `journalctl -u dp-oc-watchdog`.
  **It is not proven against every freeze:** 85E4 froze on 2026-12-15 and was not reset.
  Since 0036 every start appends how the previous boot ended (clean stop, watchdog reset,
  or neither, plus the last pet time) to `/var/lib/dp-oc-watchdog/history`, which a log
  flood cannot rotate away. Read that file first after any freeze.

## Reference docs in the repo

`README.md` is a ~95KB step-by-step device provisioning guide (OS install → drivers → service).
`STREAMING_ARCHITECTURE.md`, `SRT_SETUP_GUIDE.md`, `OBS_SETUP_GUIDE.md`, `DEPLOY_GRAPHICS.md`
cover streaming/receiver setup. `AUDIO.md` covers the two things done to the sound:
how A/V sync is measured rather than configured (there is no offset setting), and the
LADSPA background-music filter in `audio/`. `SUBSCRIPTION_CHECK.md` is the device↔cloud-function
contract for subscription enforcement. `BLUETOOTH_ONBOARDING.md` is the design for
replacing hotspot onboarding with BLE setup from the DigitalPool mobile app, including the GATT
protocol and the backend grant contract; M0 (hardware) and M1 (read-only BLE) are built and
running, M2 onwards is not. `SYSTEM_IMAGE.md` covers golden-image capture and the
self-installing USB built from it (`dp-create-image.sh` → `dp-build-recovery-iso.sh` →
`dp-factory-install.sh` → `dp-restore.sh` → `dp-firstboot.sh`); `FACTORY_INSTALL.md` is the
operator-facing copy of that flow written for the OEM factory, not for us. `.sh`/`.service`/`.timer`/`.rules` files at the repo root are
device provisioning artifacts (hotspot, network watchdog, camera monitor, device reset).
