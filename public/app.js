console.log("=".repeat(60));
console.log("🎬 DIGITALPOOL CAMERA APP.JS STARTING");
console.log("=".repeat(60));

// ── Device registration state ─────────────────────────────────────────────────
// Set to true once /api/setup/status confirms the device is registered.
// The stream start button is kept disabled until this is true.
let deviceRegistered = false;

// ── Subscription state ────────────────────────────────────────────────────────
// Mirrors the server's gate (subscriptionManager.gate()).  The device may only
// start a stream while the DigitalPool account it is registered to holds a
// subscription; the server re-checks every two weeks.  Defaults to true so a
// transient status-fetch failure never locks an operator out of their own
// camera — the server is the authority and refuses the start regardless.
let subscriptionOk = true;
// Packages the plan includes. `datacenter` covers the RTSP/SRT Server output
// modes our datacenter pulls; `overlays` covers the venue's own graphics
// overlay. Both default true for the same reason subscriptionOk does.
let subscriptionFeatures = { subscribed: true, overlays: true, datacenter: true };
// Output Mode values the plan does not include, as the server names them.
let lockedProtocols = [];
// The last status the server sent, kept so the plan panel can render without
// re-fetching.
let subscriptionStatus = null;

/** Is the Output Mode currently selected one the plan does not include? */
function selectedProtocolLocked() {
  const sel = document.getElementById("streamProtocol");
  return !!(sel && lockedProtocols.includes(sel.value));
}

/** Every gate the Start button answers to. */
function canStartStream() {
  return deviceRegistered && subscriptionOk && !selectedProtocolLocked();
}

/**
 * Grey out the Output Modes this plan does not include and explain why, both in
 * the native <select> and in the custom dropdown cloned from it.  Called on any
 * subscription change and whenever the mode is switched.
 */
function applyProtocolLocks() {
  const sel  = document.getElementById("streamProtocol");
  const note = document.getElementById("protocolLockNote");
  if (!sel) return;

  let changed = false;
  for (const opt of Array.from(sel.options)) {
    if (!opt.dataset.baseText) opt.dataset.baseText = opt.text;
    const lock = lockedProtocols.includes(opt.value);
    if (opt.disabled !== lock) changed = true;
    opt.disabled = lock;
    // Short marker, not a sentence — a long suffix wraps the dropdown rows onto
    // two lines. The note below the control carries the explanation.
    opt.text = lock ? `${opt.dataset.baseText} 🔒` : opt.dataset.baseText;
  }

  // The custom dropdown is a static clone of the <option> list, so a change to
  // the lock state means rebuilding it (same as the camera-mode dropdown).
  if (changed && sel.parentElement) {
    const existing = sel.parentElement.querySelector(".custom-dropdown");
    if (existing) {
      existing.remove();
      createCustomDropdown(sel);
    }
  }

  // The note holds a "check now" button, so only its text span is rewritten.
  const noteText = document.getElementById("protocolLockText");
  if (note && noteText) {
    if (selectedProtocolLocked()) {
      noteText.textContent =
        "⛔ This output mode needs the Advanced Streaming package. Your plan can push to your own "
        + "RTMP destination (such as a YouTube or Facebook stream key) — switch to RTMP Push, or "
        + "upgrade at digitalpool.com to stream back to DigitalPool.";
      note.style.display = "";
    } else if (lockedProtocols.length) {
      noteText.textContent =
        "RTSP and SRT Server output (streaming back to DigitalPool) need the Advanced Streaming package.";
      note.style.display = "";
    } else {
      note.style.display = "none";
    }
  }
}

/**
 * Tell the operator when the stream carries the DUOCAST Scoreboard whatever
 * they pick (an account with no plan — subscriptionManager.
 * defaultOverlayRequired()), so a choice that seems to be ignored is explained.
 */
function applyOverlayEntitlement() {
  const note = document.getElementById("overlayPlanNote");
  const text = document.getElementById("overlayPlanText");
  if (!note || !text) return;
  if (!(subscriptionStatus && subscriptionStatus.defaultOverlay)) {
    note.style.display = "none";
    return;
  }
  text.textContent =
    "🏷️ This camera has no DigitalPool plan, so its stream carries the DUOCAST Scoreboard. "
    + "Your own overlays come with a plan at digitalpool.com.";
  note.style.display = "";
}

// ── Plan status: the chip in the header and the panel behind it ─────────────

/** What each package means to the operator, in the order the panel lists them. */
const PLAN_FEATURES = [
  { key: null, label: "Push to your own RTMP destination (such as a YouTube or Facebook stream key)",
    detail: "Included with every plan" },
  { key: "datacenter", label: "Stream back to DigitalPool (RTSP / SRT Server output)",
    detail: "Advanced Streaming package" },
  { key: "overlays", label: "Your own overlays — scoreboards and graphics",
    detail: "Included with a plan; without one, streams carry the DUOCAST Scoreboard" },
];

/**
 * Render the header chip + the plan panel from a status payload.  The chip is
 * the always-visible answer to "does this device have everything?", and it is
 * amber the moment any package is missing rather than only when streaming is
 * blocked outright.
 */
function renderPlanUi(sub) {
  const chip = document.getElementById("planChip");
  const f = subscriptionFeatures;
  const missing = PLAN_FEATURES.filter((x) => x.key && !f[x.key]);

  if (chip) {
    chip.style.display = "";
    chip.classList.remove("limited", "blocked");
    if (!subscriptionOk) {
      chip.classList.add("blocked");
      chip.textContent = "⛔ No subscription";
      chip.title = "This device cannot stream — click for details";
    } else if (missing.length) {
      chip.classList.add("limited");
      chip.textContent = `⚠️ ${sub.plan || "Base"} plan — limited`;
      chip.title = `${missing.length} feature${missing.length > 1 ? "s" : ""} not included — click for details`;
    } else {
      chip.textContent = `✓ ${sub.plan || "All features"}`;
      chip.title = "Every feature is available on this device — click for details";
    }
  }

  const planEl = document.getElementById("planModalPlan");
  if (planEl) {
    planEl.textContent = subscriptionOk
      ? `${sub.plan || "Active"}${missing.length ? " (limited)" : ""}`
      : (sub.status ? `None (${sub.status})` : "None");
    planEl.style.color = !subscriptionOk ? "#f87171" : (missing.length ? "#fbbf24" : "#4ade80");
  }
  const when = (v) => (v ? new Date(v).toLocaleString() : "—");
  const checkedEl = document.getElementById("planModalChecked");
  if (checkedEl) {
    checkedEl.textContent = sub.lastSuccessAt ? when(sub.lastSuccessAt)
      : (sub.lastError ? `Failed — ${sub.lastError}` : "Not yet verified");
  }
  const nextEl = document.getElementById("planModalNext");
  if (nextEl) nextEl.textContent = when(sub.nextCheckAt);

  const list = document.getElementById("planFeatureList");
  if (list) {
    list.textContent = "";
    for (const feat of PLAN_FEATURES) {
      // Without a live subscription nothing is available, including the modes
      // every plan otherwise includes.
      const has = subscriptionOk && (!feat.key || !!f[feat.key]);
      const row = document.createElement("div");
      row.className = `plan-feature${has ? "" : " missing"}`;
      const mark = document.createElement("span");
      mark.className = "mark";
      mark.textContent = has ? "✅" : "🔒";
      const body = document.createElement("span");
      body.textContent = feat.label;
      const detail = document.createElement("span");
      detail.className = "detail";
      detail.textContent = feat.detail;
      body.appendChild(detail);
      row.appendChild(mark);
      row.appendChild(body);
      list.appendChild(row);
    }
  }

  const hint = document.getElementById("planModalHint");
  if (hint) {
    if (!subscriptionOk) {
      hint.textContent = sub.message || "This device needs an active DigitalPool subscription to stream.";
      hint.style.display = "";
    } else if (missing.length) {
      hint.textContent = "Upgrade to the Advanced Streaming package on digitalpool.com, then click "
                       + "Check Now — the device picks it up immediately.";
      hint.style.display = "";
    } else {
      hint.style.display = "none";
    }
  }
}

/**
 * Apply a subscription status ({ allowed, plan, status, message, ... } from
 * /api/setup/status, /api/subscription/* or the `subscriptionStatus` socket
 * event) to the UI: the blocker banner, the Admin Settings badge, the detail
 * rows, and the Start button.
 */
function applySubscriptionStatus(sub) {
  if (!sub || typeof sub !== "object") return;
  subscriptionOk = sub.allowed !== false;
  if (sub.features && typeof sub.features === "object") subscriptionFeatures = sub.features;
  if (Array.isArray(sub.lockedProtocols)) lockedProtocols = sub.lockedProtocols;
  subscriptionStatus = sub;
  applyProtocolLocks();
  applyOverlayEntitlement();
  renderPlanUi(sub);

  const banner     = document.getElementById("subscriptionBanner");
  const bannerText = document.getElementById("subscriptionBannerText");
  const badge      = document.getElementById("subRequiredBadge");
  const planRow    = document.getElementById("regStatusSubscription");
  const checkedRow = document.getElementById("regStatusSubChecked");

  // Streaming no longer requires a subscription (Tim, 2026-11-11), so neither
  // the banner nor the badge may claim it is blocked — they said "An active
  // DigitalPool subscription is required to stream", which is now simply
  // untrue, and a red banner over a camera that streams fine is worse than no
  // banner at all. What the account HAS is still shown, in the rows below and
  // in Admin Settings → Subscription, links included.
  //
  // Output modes that need the Advanced Streaming package are still locked,
  // through lockedProtocols/applyProtocolLocks, which carries its own wording.
  if (banner) banner.style.display = "none";
  if (badge)  badge.style.display  = "none";
  if (bannerText) bannerText.textContent = "";

  if (planRow) {
    if (sub.active === true) {
      const pkg = subscriptionFeatures.datacenter ? "Advanced Streaming" : "Base";
      planRow.textContent = `✓ ${sub.plan || "Active"} (${pkg})`;
      planRow.style.color = "#4ade80";
    } else if (sub.active === false) {
      planRow.textContent = sub.status ? `⛔ ${sub.status}` : "⛔ None";
      planRow.style.color = "#f87171";
    } else {
      planRow.textContent = "Not yet verified";
      planRow.style.color = "";
    }
  }
  if (checkedRow) {
    checkedRow.textContent = sub.lastSuccessAt
      ? new Date(sub.lastSuccessAt).toLocaleString()
      : (sub.lastError ? `Failed — ${sub.lastError}` : "—");
    checkedRow.style.color = (!sub.lastSuccessAt && sub.lastError) ? "#fbbf24" : "";
  }

  // Never re-enable Start while a stream is running (the button is the Restart
  // button then) — only correct the idle state.
  const btn = document.getElementById("startStream");
  if (btn && !isCurrentlyStreaming) btn.disabled = !canStartStream();
}

/**
 * Ask the server to check with DigitalPool right now — what someone clicks the
 * moment they have bought or upgraded, instead of waiting out the fortnightly
 * check.  Reports what actually changed, so "I just paid" gets a definite answer
 * either way.  Returns the new status.
 */
async function recheckSubscription(msgEl, btnEls = []) {
  const before = { ok: subscriptionOk, ...subscriptionFeatures };
  for (const b of btnEls) if (b) b.disabled = true;
  if (msgEl) { msgEl.textContent = "⏳ Checking with DigitalPool…"; msgEl.style.color = ""; }
  try {
    const r = await fetch("/api/subscription/check", { method: "POST" });
    const d = await r.json();
    applySubscriptionStatus(d);

    if (msgEl) {
      const gained = ["datacenter", "overlays"].filter((k) => !before[k] && subscriptionFeatures[k]);
      let text, good = true;
      if (!r.ok) {
        text = `❌ ${d.error || `Check failed (HTTP ${r.status})`}`; good = false;
      } else if (d.allowed === false) {
        text = `❌ ${d.message || "No active subscription"}`; good = false;
      } else if (d.allowed !== true) {
        // Never announce an unlock off a response that did not state one.
        text = "Checked — DigitalPool reported no change."; good = false;
      } else if (!before.ok) {
        text = `✅ Subscription active${d.plan ? ` — ${d.plan}` : ""}. Streaming is unlocked.`;
      } else if (gained.length) {
        text = "✅ Advanced Streaming unlocked — RTSP/SRT output and your own overlays are available now.";
      } else if (d.throttled) {
        text = "Checked a moment ago — showing the latest answer.";
      } else {
        const limited = !subscriptionFeatures.datacenter || !subscriptionFeatures.overlays;
        text = limited
          ? `Checked — still on ${d.plan || "your current plan"}. The Advanced Streaming package is not on this account yet.`
          : `✅ Up to date${d.plan ? ` — ${d.plan}` : ""}.`;
        good = !limited;
      }
      msgEl.textContent = text;
      msgEl.style.color = good ? "#4ade80" : "#f87171";
    }
    return d;
  } catch (e) {
    if (msgEl) { msgEl.textContent = `❌ ${e.message}`; msgEl.style.color = "#f87171"; }
    return null;
  } finally {
    for (const b of btnEls) if (b) b.disabled = false;
  }
}

// ── Global 401 interceptor ────────────────────────────────────────────────────
// Wraps window.fetch so that a session-expiry 401 redirects to the login page
// instead of leaving the user staring at a UI that looks active but is actually
// unauthenticated.  The server's auth guard marks those 401s with
// { redirect: "/login" }; application-level 401s (e.g. a wrong DigitalPool
// password during registration) do NOT carry that marker and are passed straight
// back to the caller so it can show an inline error — otherwise the redirect
// reloads the page and hides the message.
(function installAuthInterceptor() {
  const _fetch = window.fetch.bind(window);
  window.fetch = async function (...args) {
    const res = await _fetch(...args);
    if (res.status === 401 && !window.location.pathname.startsWith("/login")) {
      let sessionExpired = true;   // default: treat unreadable 401s as session loss
      try {
        const data = await res.clone().json();
        // Only a genuine session-expiry 401 is marked with redirect:"/login".
        sessionExpired = data?.redirect === "/login";
      } catch { /* non-JSON body → assume session expiry */ }
      if (sessionExpired) {
        console.warn("🔒 Session expired — redirecting to login");
        window.location.href = "/login";
      }
    }
    return res;
  };
})();

// Custom Dropdown Helper Function
function createCustomDropdown(selectElement) {
  const options = Array.from(selectElement.options).map((opt) => ({
    value: opt.value,
    text: opt.text,
    html: opt.dataset.html || null, // optional rich HTML label (e.g. SVG logo)
    selected: opt.selected,
    // A disabled <option> renders greyed and is not selectable. Used to lock
    // Output Modes the account's plan does not include.
    disabled: opt.disabled,
  }));

  const selectedOption = options.find((opt) => opt.selected) || options[0];

  // Create custom dropdown structure
  const container = document.createElement("div");
  container.className = "custom-dropdown";

  const selected = document.createElement("div");
  selected.className = "custom-dropdown-selected";
  // Use innerHTML when a rich label is supplied, otherwise plain text
  if (selectedOption.html) { selected.innerHTML = selectedOption.html; }
  else { selected.textContent = selectedOption.text; }
  selected.dataset.value = selectedOption.value;

  const optionsContainer = document.createElement("div");
  optionsContainer.className = "custom-dropdown-options";

  options.forEach((opt) => {
    const optionDiv = document.createElement("div");
    optionDiv.className = "custom-dropdown-option";
    if (opt.value === selectedOption.value) {
      optionDiv.classList.add("selected");
    }
    if (opt.disabled) {
      optionDiv.classList.add("disabled");
      optionDiv.title = "Not included in this device's DigitalPool plan";
    }
    if (opt.html) { optionDiv.innerHTML = opt.html; }
    else { optionDiv.textContent = opt.text; }
    optionDiv.dataset.value = opt.value;

    optionDiv.addEventListener("click", () => {
      if (opt.disabled) return;   // locked by the account's plan
      // Update selected display
      if (opt.html) { selected.innerHTML = opt.html; }
      else { selected.textContent = opt.text; }
      selected.dataset.value = opt.value;

      // Update selected class
      optionsContainer
        .querySelectorAll(".custom-dropdown-option")
        .forEach((o) => {
          o.classList.remove("selected");
        });
      optionDiv.classList.add("selected");

      // Update original select element
      selectElement.value = opt.value;
      console.log(
        `🔄 Custom dropdown changed: ${selectElement.id} = ${opt.value}`,
      );

      // Trigger change event on original select
      const event = new Event("change", { bubbles: true });
      selectElement.dispatchEvent(event);

      // Close dropdown
      optionsContainer.classList.remove("open");
      selected.classList.remove("open");
    });

    optionsContainer.appendChild(optionDiv);
  });

  // Toggle dropdown
  selected.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = optionsContainer.classList.contains("open");

    // Close all other dropdowns
    document
      .querySelectorAll(".custom-dropdown-options.open")
      .forEach((dropdown) => {
        dropdown.classList.remove("open");
      });
    document
      .querySelectorAll(".custom-dropdown-selected.open")
      .forEach((sel) => {
        sel.classList.remove("open");
      });

    // Toggle this dropdown
    if (!isOpen) {
      optionsContainer.classList.add("open");
      selected.classList.add("open");
    }
  });

  container.appendChild(selected);
  container.appendChild(optionsContainer);

  // Hide original select
  selectElement.style.display = "none";

  // Insert custom dropdown after original select
  selectElement.parentNode.insertBefore(container, selectElement.nextSibling);

  return container;
}

// Close dropdowns when clicking outside
document.addEventListener("click", () => {
  document
    .querySelectorAll(".custom-dropdown-options.open")
    .forEach((dropdown) => {
      dropdown.classList.remove("open");
    });
  document.querySelectorAll(".custom-dropdown-selected.open").forEach((sel) => {
    sel.classList.remove("open");
  });
});

// Helper function to update custom dropdown display when value is set programmatically
function updateCustomDropdownDisplay(selectElement) {
  const customDropdown = selectElement.parentElement.querySelector(
    ".custom-dropdown-selected",
  );
  if (customDropdown) {
    const selectedOption = selectElement.options[selectElement.selectedIndex];
    if (selectedOption) {
      if (selectedOption.dataset.html) { customDropdown.innerHTML = selectedOption.dataset.html; }
      else { customDropdown.textContent = selectedOption.text; }
      customDropdown.dataset.value = selectedOption.value;

      // Update selected class in options
      const optionsContainer = selectElement.parentElement.querySelector(
        ".custom-dropdown-options",
      );
      if (optionsContainer) {
        optionsContainer
          .querySelectorAll(".custom-dropdown-option")
          .forEach((opt) => {
            if (opt.dataset.value === selectedOption.value) {
              opt.classList.add("selected");
            } else {
              opt.classList.remove("selected");
            }
          });
      }
    }
  }
}

// Initialize Socket.IO connection
const socket = io();
console.log("🔌 Socket.IO initialized:", socket);

// ── Active camera index ─────────────────────────────────────────────────────
// 1 = Camera 1 (default), 2 = Camera 2.  All socket emits and API calls
// include `cameraIndex: activeCamIndex` so the server routes to the right
// controller instance.
let activeCamIndex = 1;

/** Switch the UI to the given camera index (1 or 2). */
function switchCamera(newIdx) {
  if (newIdx === activeCamIndex) return;
  activeCamIndex = newIdx;
  console.log(`📷 Switching to Camera ${activeCamIndex}`);

  // Update tab bar active state
  document.querySelectorAll(".camera-tab").forEach((tab) => {
    tab.classList.toggle("active", parseInt(tab.dataset.cam) === activeCamIndex);
  });

  // Reset the camera-presence badge while we wait for the new camera's config
  statusElement.textContent = "…";
  statusElement.className = "status status-disconnected";

  // Re-request configs for the newly-selected camera
  socket.emit("getCameraConfig",      { cameraIndex: activeCamIndex });
  socket.emit("getStartupPosition",   { cameraIndex: activeCamIndex });
  socket.emit("getStreamStatus",      { cameraIndex: activeCamIndex });

  // Reload camera input panel (source type, USB device, RTSP URL, NDI name)
  // for the new camera — reloadCameraInput is assigned by initCameraInput IIFE.
  if (reloadCameraInput) reloadCameraInput();

  // Reload stream settings (protocol, bitrate, resolution, audio, flip, etc.)
  // from the server for the new camera. loadStreamConfig() reads activeCamIndex
  // so it must be called after the assignment above.
  //
  // If the audio device list was already loaded (user previously clicked 🔄),
  // reload it for the new camera so the correct per-camera device is selected
  // automatically — the user should never have to click 🔄 again just because
  // they switched tabs.
  loadStreamConfig().then(() => {
    if (_audioDevicesLoaded) loadAudioDevices();
  });

  // Stream Destinations (restream.js) follow the selected camera
  document.dispatchEvent(new CustomEvent("dp:camera-switched", { detail: { cameraIndex: activeCamIndex } }));

  // Refresh the connection info box for the correct camera's paths/ports
  // (loadStreamConfig also calls this after the fetch, but update immediately
  // so the URL box doesn't lag behind while the request is in-flight)
  updateConnectionInfo(streamProtocol.value, deviceLocalIP);

  // Refresh the idle preview to the correct camera
  const videoStream = document.getElementById("videoStream");
  if (videoStream) {
    videoStream.src = `/video/stream?cam=${activeCamIndex}&t=${Date.now()}`;
  }
  // Switch WebRTC preview path if one is active
  switchToWebRTCPreview(`preview${activeCamIndex === 2 ? "2" : ""}`);
}

// Wire up tab buttons
document.querySelectorAll(".camera-tab").forEach((tab) => {
  tab.addEventListener("click", () => switchCamera(parseInt(tab.dataset.cam)));
});

// ── HDMI output tabs ──────────────────────────────────────────────────────────
// Each HDMI port can show one camera's stream (overlays drawn, before encoding).
// State comes from GET /api/hdmi and the "hdmiStatus" socket event; changes go
// to POST /api/hdmi. See hdmiOutput.js.
(function initHdmiTabs() {
  const tabs  = document.getElementById("hdmiTabs");
  const panel = document.getElementById("hdmiPanel");
  if (!tabs || !panel) return;
  let status = null;
  let openPort = null;

  const portInfo = (n) => (status && status.ports || []).find((p) => p.port === n);
  const STATE_TEXT = {
    off:          () => "Off — the box's console is shown.",
    "no-monitor": () => "No monitor plugged into this port.",
    starting:     (p) => `Starting Camera ${p.source}…`,
    live:         (p) => `🟢 Showing Camera ${p.source}.`,
    slate:        (p) => `🟠 No picture from Camera ${p.source} (unplugged, or switching between preview and stream) — showing a holding slate.`,
    error:        (p) => `🔴 ${p.detail || "HDMI output failed"} — retrying.`,
  };

  function render() {
    const ports = (status && status.ports) || [];
    tabs.style.display = status && status.available ? "flex" : "none";
    for (const n of [1, 2]) {
      const tab = document.getElementById(`hdmiTab${n}`);
      const p = portInfo(n);
      if (!tab) continue;
      tab.style.display = p ? "flex" : "none";
      if (!p) continue;
      tab.classList.toggle("open", openPort === n);
      tab.classList.toggle("no-monitor", !p.connected);
      document.getElementById(`hdmiTabSource${n}`).textContent = p.source === "off" ? "" : `· Cam ${p.source}`;
      const dot = document.getElementById(`hdmiTabStatus${n}`);
      dot.classList.toggle("live", p.state === "live");
      dot.classList.toggle("waiting", p.state === "slate" || p.state === "starting");
      dot.classList.toggle("error", p.state === "error");
    }
    const p = openPort && portInfo(openPort);
    panel.style.display = p ? "block" : "none";
    if (!p) return;
    document.getElementById("hdmiPanelTitle").textContent = `HDMI ${p.port}`;
    document.getElementById("hdmiPanelMonitor").textContent = p.connected
      ? `Monitor connected${p.size ? ` · ${p.size}` : ""}`
      : "No monitor detected";
    panel.querySelectorAll("[data-source]").forEach((b) => {
      b.classList.toggle("selected", b.dataset.source === p.source);
    });
    document.getElementById("hdmiPanelState").textContent = (STATE_TEXT[p.state] || (() => p.state))(p);
  }

  async function refresh() {
    try {
      const r = await fetch("/api/hdmi");
      if (r.ok) { status = await r.json(); render(); }
    } catch (_) { /* offline — the socket event will catch us up */ }
  }

  tabs.querySelectorAll(".hdmi-tab").forEach((tab) => {
    tab.addEventListener("click", (e) => {
      e.stopPropagation();
      const n = parseInt(tab.dataset.hdmi, 10);
      openPort = openPort === n ? null : n;
      render();
    });
  });

  panel.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (openPort) { openPort = null; render(); } });

  panel.querySelectorAll("[data-source]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!openPort) return;
      const buttons = panel.querySelectorAll("[data-source]");
      buttons.forEach((b) => (b.disabled = true));
      try {
        const r = await fetch("/api/hdmi", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ port: openPort, source: btn.dataset.source }),
        });
        const data = await r.json();
        if (!data.success) throw new Error(data.error || "failed");
        status = data;
      } catch (err) {
        document.getElementById("hdmiPanelState").textContent = `🔴 ${err.message}`;
      } finally {
        buttons.forEach((b) => (b.disabled = false));
        render();
      }
    });
  });

  socket.on("hdmiStatus", (st) => { status = st; render(); });
  socket.on("connect", refresh);
  refresh();
})();

// Update live-stream dot in tab when stream status changes for that camera
function updateCameraTabStatus(camIdx, isLive) {
  const dot = document.getElementById(`camTabStatus${camIdx}`);
  if (dot) dot.classList.toggle("live", isLive);
}

// Connection status
const statusElement = document.getElementById("connectionStatus");

socket.on("connect", () => {
  statusElement.textContent = "Connected";
  statusElement.className = "status status-connected";
  console.log("Connected to server");

  // Request camera configuration on connect
  socket.emit("getCameraConfig",    { cameraIndex: activeCamIndex });
  socket.emit("getStartupPosition", { cameraIndex: activeCamIndex });
});

socket.on("disconnect", () => {
  statusElement.textContent = "Disconnected";
  statusElement.className = "status status-disconnected";
  console.log("Disconnected from server");
});

socket.on("controlResult", (result) => {
  console.log("Control result:", result);
  if (!result.success) {
    console.error(`❌ Control error [${result.control}]:`, result.error);
    // Show a brief visible error so failures aren't silent
    showControlError(result.control, result.error);
  }
});

// Full-screen "Restarting Software…" blocker — the last thing shown before the
// service restarts or the device reboots. Sits above every other modal/overlay
// (z-index 100000) and is dismissed only by the automatic page reload once the
// server is reachable again.
/**
 * @param {string} title
 * @param {string} sub
 * @param {object} [update] - The change being deployed, from POST /api/update:
 *   { from, to, direction: "forward"|"rollback"|"same", commits: [{hash, date, subject}] }.
 *   Rendered inside the overlay because the version list in the admin panel is
 *   behind the backdrop and unreadable while this is up. Omitted for restarts
 *   that aren't software updates.
 */
function showRestartingModal(title, sub, update) {
  const modal = document.getElementById("restartingModal");
  if (!modal) return;
  const titleEl = document.getElementById("restartingTitle");
  const subEl = document.getElementById("restartingSub");
  if (titleEl && title) titleEl.textContent = title;
  if (subEl && sub) subEl.textContent = sub;
  renderRestartingDetails(update);
  modal.style.display = "flex";
}

/** Fill (or clear) the changelog area of the restarting overlay. */
function renderRestartingDetails(update) {
  const box = document.getElementById("restartingDetails");
  if (!box) return;
  box.textContent = "";
  const commits = update?.commits || [];
  if (!commits.length) {
    // Still say something when there's nothing to list — "already up to date"
    // is a real outcome of pressing Update, and silence looks like a failure.
    if (update) {
      const head = document.createElement("div");
      head.className = "restarting-details-head";
      head.textContent = update.from === update.to
        ? `Already on ${update.to} — no new versions to install`
        : `Deploying ${update.to}`;
      box.appendChild(head);
      box.style.display = "block";
    } else {
      box.style.display = "none";
    }
    return;
  }

  const head = document.createElement("div");
  head.className = "restarting-details-head";
  const n = commits.length;
  head.textContent = update.direction === "rollback"
    ? `Rolling back to ${update.to} — removing ${n} change${n === 1 ? "" : "s"}:`
    : `Installing ${n} new version${n === 1 ? "" : "s"} (${update.from} → ${update.to}):`;
  box.appendChild(head);

  for (const c of commits) {
    const row = document.createElement("div");
    row.className = "restarting-commit";
    const hash = document.createElement("span");
    hash.className = "restarting-commit-hash";
    hash.textContent = c.hash || "";
    const subject = document.createElement("span");
    subject.className = "restarting-commit-subject";
    // textContent, not innerHTML: commit subjects are arbitrary text.
    subject.textContent = c.subject || "";
    const date = document.createElement("span");
    date.className = "restarting-commit-date";
    date.textContent = c.date || "";
    row.append(hash, subject, date);
    box.appendChild(row);
  }
  box.style.display = "block";
}

function showControlError(control, message) {
  let toast = document.getElementById("controlErrorToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "controlErrorToast";
    toast.style.cssText =
      "position:fixed;bottom:1rem;left:50%;transform:translateX(-50%);" +
      "background:#b91c1c;color:#fff;padding:0.5rem 1.2rem;border-radius:6px;" +
      "font-size:0.85rem;z-index:9999;max-width:90vw;text-align:center;" +
      "box-shadow:0 2px 8px rgba(0,0,0,0.4);";
    document.body.appendChild(toast);
  }
  toast.textContent = `⚠️ ${control}: ${message || "command failed"}`;
  toast.style.display = "block";
  clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => {
    toast.style.display = "none";
  }, 4000);
}

// Handle camera configuration from server
socket.on("cameraConfig", (data) => {
  // Ignore updates for the non-active camera
  if (data.cameraIndex && data.cameraIndex !== activeCamIndex) return;

  // Update the camera-hardware presence badge.  This is separate from the
  // WebSocket connection state — a connected socket doesn't mean a camera is
  // plugged in, especially for Camera 2 on single-camera setups.
  if ("cameraPresent" in data) {
    if (data.cameraPresent) {
      statusElement.textContent = "Connected";
      statusElement.className = "status status-connected";
      // An OBSBOT is recognised and kept with AI tracking and auto-sleep off.
      const ob = data.obsbot;
      if (ob && ob.obsbot) {
        const s = ob.status || {};
        const g = ob.sdk && ob.sdk.gestures;
        const gestures = !ob.sdk ? "" : !g ? ", gestures unknown"
          : (g.target || g.zoom || g.dynamicZoom) ? ", gestures ON" : ", gestures off";
        statusElement.title = ob.supported || (ob.sdk && ob.sdk.managed)
          ? `${ob.model}: AI tracking ${s.aiMode || "off"}, auto-sleep ${s.autoSleepSecs === 0 || s.autoSleepSecs == null ? "never" : s.autoSleepSecs + " s"}${gestures}`
          : `${ob.model} (AI settings not managed on this model)`;
      } else {
        statusElement.title = "";
      }
    } else {
      statusElement.title = "";
      statusElement.textContent = "No Camera";
      statusElement.className = "status status-disconnected";
    }
  }

  if (data.success && data.config) {
    console.log(`📸 [Cam${data.cameraIndex || 1}] Received camera configuration:`, data.config);

    // Size the sliders to this camera FIRST — loadCameraConfigToUI assigns saved
    // values, and a value above a stale max would be silently clamped down.
    applyControlRanges(data.controlRanges);
    loadCameraConfigToUI(data.config);

    // Dim controls that the attached camera doesn't support.
    if (data.supportedControls) {
      applyControlAvailability(data.supportedControls);
      // applyControlAvailability re-enables every supported row, so re-assert the
      // exposure-mode gating afterwards — otherwise the exposure slider looks
      // live while the camera is metering for itself and ignoring it.
      updateExposureControlsState();
    }
    // Coarse camera-level gates (PTZ, autofocus), applied after the per-control
    // pass above so they win over the rows that pass re-enabled.
    applyCapabilities(data.capabilities);

    // Update PTZ hardware state for percentage/step calculations.
    // ptzRanges: { pan_absolute, tilt_absolute, zoom_absolute } each {min, max, step}
    // All values are raw hardware units — no degree conversion needed.
    if (data.ptzRanges) applyPtzRanges(data.ptzRanges);
  }
});

// Handle camera reset response
socket.on("cameraConfigReset", (data) => {
  // Ignore broadcasts for the non-active camera so multi-tab/multi-client
  // sessions don't get cross-talk.
  if (data.cameraIndex && data.cameraIndex !== activeCamIndex) return;
  if (data.success && data.config) {
    console.log(`🔄 [Cam${data.cameraIndex || 1}] Reset to defaults — capabilities re-read`);
    // Ranges before values, for the same reason as in the cameraConfig handler.
    applyControlRanges(data.controlRanges);
    loadCameraConfigToUI(data.config);
    // Re-apply availability with the freshly-discovered hardware controls so
    // newly-supported rows un-dim and unsupported rows dim, all in one pass.
    if (data.supportedControls) {
      applyControlAvailability(data.supportedControls);
      updateExposureControlsState();
    }
    applyCapabilities(data.capabilities);
    // The reset cleared the saved home too, so auto-home is inert again until
    // a new one is set — renderHomeState says both halves of that.
    renderHomeState(null);
    alert("All camera settings have been reset to defaults!");
  }
});

/** Size the PTZ buttons and zoom slider to this camera's ranges/steps. */
function applyPtzRanges(ptzRanges) {
  if (ptzRanges.pan_absolute) {
    // fineStep: an OBSBOT driven through its SDK moves in 0.1 degree steps
    // instead of V4L2's whole degrees. Moves then carry `unit` so the
    // server knows which step size these counts are in.
    const { min, max, step, fineStep } = ptzRanges.pan_absolute;
    _panHwStep  = fineStep || step || 3600;
    _panFine    = !!fineStep;
    _panHwRange = max - min;
  }
  if (ptzRanges.tilt_absolute) {
    const { min, max, step, fineStep } = ptzRanges.tilt_absolute;
    _tiltHwStep  = fineStep || step || 3600;
    _tiltFine    = !!fineStep;
    _tiltHwRange = max - min;
  }
  if (ptzRanges.zoom_absolute) {
    // Drive the zoom slider from the camera's REAL hardware range/step so a
    // single notch = the smallest zoom change the camera actually makes.
    applyZoomRange(ptzRanges.zoom_absolute);
  }
  console.log(
    `📐 PTZ hw state updated — ` +
    `pan: range=${_panHwRange} units, step=${_panHwStep} units, fine=${panSmallSteps()}/coarse=${panLargeSteps()} steps | ` +
    `tilt: range=${_tiltHwRange} units, step=${_tiltHwStep} units, fine=${tiltSmallSteps()}/coarse=${tiltLargeSteps()} steps | ` +
    `zoom: min=${_zoomHwMin} max=${_zoomHwMax} step=${_zoomHwStep}`
  );
}

// The server pushes fresh ranges when an OBSBOT's fine pan/tilt comes up
// after the page has loaded.
socket.on("ptzRanges", (data) => {
  if ((data?.cameraIndex || 1) !== activeCamIndex || !data.ptzRanges) return;
  applyPtzRanges(data.ptzRanges);
});

// ── Pan/Tilt/Zoom Controls ────────────────────────────────────────────────────
//
// All movement is expressed in RAW HARDWARE STEPS — the integer multiple of the
// camera's minimum step unit — so nothing is lost to degree conversion rounding.
//
//   Inner ring / Arrow key      → PTZ_SMALL_PCT % of full travel, ramping to
//                                  PTZ_LARGE_PCT % on hold (fine positioning)
//   Outer ring / Shift+Arrow    → PTZ_LARGE_PCT % of the full travel (coarse)
//
// The server's pan(steps) and tilt(steps) methods multiply by hwCtrl.step to
// get the actual hardware unit delta, then clamp to [min, max].
// Movement is sized as a PERCENTAGE OF EACH CAMERA'S FULL TRAVEL, then converted
// to hardware steps using that camera's discovered range/step. This gives the
// same feel on every camera regardless of whether its range is tiny or huge —
// a single raw hardware step is imperceptible on wide-range cameras, so we never
// use it as the base movement.
const PTZ_LARGE_PCT = 5;   // % of full travel per outer-ring / Shift+arrow press (coarse)
const PTZ_SMALL_PCT = 0.1; // % of full travel per inner-ring / Arrow key press   (fine — 10 steps/%)

// Live hardware state — updated from ptzRanges in the cameraConfig socket event.
// Defaults are for the OBSBot Tiny 2 Lite: step=3600 units, range ±468000/±324000.
let _panHwStep   = 3600;   // minimum hardware units per pan step
let _tiltHwStep  = 3600;   // minimum hardware units per tilt step
// True when the camera offered a fineStep (OBSBOT via its SDK: 0.1 degree).
let _panFine = false, _tiltFine = false;
let _panHwRange  = 936000; // total pan travel in hardware units (max − min)
let _tiltHwRange = 648000; // total tilt travel in hardware units (max − min)

/** Steps for a given percentage of full travel (minimum 1 hw step). */
const _stepsForPct = (range, hwStep, pct) => Math.max(1, Math.round(range * pct / 100 / hwStep));

/** Inner ring / fine: PTZ_SMALL_PCT (0.5%) of full travel. */
// With a fine step on offer, a single press is exactly one of them (0.1 degree
// on an OBSBOT); holding still accelerates up to the coarse step.
const panSmallSteps  = () => _panFine  ? 1 : _stepsForPct(_panHwRange,  _panHwStep,  PTZ_SMALL_PCT);
const tiltSmallSteps = () => _tiltFine ? 1 : _stepsForPct(_tiltHwRange, _tiltHwStep, PTZ_SMALL_PCT);

/** Outer ring / coarse: PTZ_LARGE_PCT (5%) of full travel. */
const panLargeSteps  = () => _stepsForPct(_panHwRange,  _panHwStep,  PTZ_LARGE_PCT);
const tiltLargeSteps = () => _stepsForPct(_tiltHwRange, _tiltHwStep, PTZ_LARGE_PCT);

// ── Hold-to-repeat + acceleration ────────────────────────────────────────────
// After PTZ_REPEAT_DELAY ms, commands fire every PTZ_REPEAT_INTERVAL ms.
// For inner-ring buttons the step count grows exponentially with each tick,
// from 1 hardware step up to the outer-ring step count over PTZ_RAMP_TICKS ticks.
const PTZ_REPEAT_DELAY    = 400; // ms before repeat kicks in
const PTZ_REPEAT_INTERVAL = 200; // ms between repeat commands while held
const PTZ_RAMP_TICKS      = 15;  // ticks to reach full outer-ring speed (~3 s)

// Shared repeat-timer state — only one button active at a time.
let _ptzDelayTimer  = null;
let _ptzRepeatTimer = null;

function _clearPTZTimers() {
  if (_ptzDelayTimer)  { clearTimeout(_ptzDelayTimer);   _ptzDelayTimer  = null; }
  if (_ptzRepeatTimer) { clearInterval(_ptzRepeatTimer); _ptzRepeatTimer = null; }
}

/**
 * Compute an exponentially accelerated step count that ramps from the fine
 * (inner-ring, 0.5%) step up to the coarse (outer-ring, 5%) step on hold.
 *
 * Uses the curve  steps = round( minSteps · (maxSteps / minSteps) ^ (tick / N) )
 * which gives:
 *   tick  0   →  minSteps  (first press — fine 0.5% movement)
 *   tick  N/2 →  geometric midpoint
 *   tick  N   →  maxSteps  (full coarse 5% speed)
 *
 * @param {number} tick      How many fire() calls have happened so far (0-based)
 * @param {number} minSteps  The fine base — the inner-ring step count for this axis
 * @param {number} maxSteps  The ceiling — the outer-ring step count for this axis
 * @returns {number}         Positive step count (≥ 1)
 */
function ptzAccelSteps(tick, minSteps, maxSteps) {
  minSteps = Math.max(1, minSteps);
  maxSteps = Math.max(minSteps, maxSteps);
  if (maxSteps <= minSteps || tick <= 0) return minSteps;
  const factor = Math.min(1, tick / PTZ_RAMP_TICKS);
  return Math.max(1, Math.round(minSteps * Math.pow(maxSteps / minSteps, factor)));
}

/**
 * Wire a PTZ button with immediate-fire, hold-to-repeat, and optional
 * exponential acceleration on hold.
 *
 * @param {string}         id          Element id
 * @param {string}         evt         Socket event ('pan' or 'tilt')
 * @param {()=>number}     getSteps    Getter for base step count (signed).
 *                                     For inner ring this is always ±1.
 * @param {string}         label       Log label
 * @param {()=>number|null} getMaxSteps Optional getter for the acceleration ceiling
 *                                     (the outer-ring step count for this axis).
 *                                     Pass null / omit for outer ring (no ramp).
 */
function makePTZButton(id, evt, getSteps, label, getMaxSteps = null) {
  const el = document.getElementById(id);
  if (!el) return;

  let _tick = 0;

  function currentSteps() {
    const base = getSteps();
    if (!getMaxSteps) return base; // outer ring: always constant
    const sign = base < 0 ? -1 : 1;
    // Math.abs — getSteps()/getMaxSteps() may be negative for right/down buttons;
    // the sign is applied above, so the ramp works on positive magnitudes.
    return sign * ptzAccelSteps(_tick, Math.abs(base), Math.abs(getMaxSteps()));
  }

  function fire() {
    const steps = currentSteps();
    console.log(`${label}: ${steps} step(s) [tick=${_tick}]`);
    socket.emit(evt, { steps, unit: evt === "pan" ? _panHwStep : _tiltHwStep, cameraIndex: activeCamIndex });
    _tick++;
  }

  function startRepeat() {
    _clearPTZTimers();
    _tick = 0;
    fire(); // immediate first step on press
    _ptzDelayTimer = setTimeout(() => {
      _ptzRepeatTimer = setInterval(fire, PTZ_REPEAT_INTERVAL);
    }, PTZ_REPEAT_DELAY);
  }

  function stopRepeat() {
    _clearPTZTimers();
    _tick = 0;
  }

  // Mouse — preventDefault stops text-selection drag from leaving button stuck
  el.addEventListener("mousedown",   (e) => { e.preventDefault(); startRepeat(); });
  el.addEventListener("mouseup",     stopRepeat);
  el.addEventListener("mouseleave",  stopRepeat);
  el.addEventListener("contextmenu", stopRepeat);

  // Touch (mobile / tablet)
  el.addEventListener("touchstart",  (e) => { e.preventDefault(); startRepeat(); }, { passive: false });
  el.addEventListener("touchend",    stopRepeat);
  el.addEventListener("touchcancel", stopRepeat);
}

// Inner ring — starts at the fine PTZ_SMALL_PCT (0.5%) step, accelerates up to
// the coarse PTZ_LARGE_PCT (5%) step on hold.
makePTZButton("panLeftSmall",  "pan",  () =>  panSmallSteps(),  "🔵 Pan Left",  () =>  panLargeSteps());
makePTZButton("panRightSmall", "pan",  () => -panSmallSteps(),  "🔵 Pan Right", () => -panLargeSteps());
makePTZButton("tiltUpSmall",   "tilt", () =>  tiltSmallSteps(), "🔵 Tilt Up",   () =>  tiltLargeSteps());
makePTZButton("tiltDownSmall", "tilt", () => -tiltSmallSteps(), "🔵 Tilt Down", () => -tiltLargeSteps());

// Outer ring — constant PTZ_LARGE_PCT % of full travel (no acceleration)
makePTZButton("panLeftLarge",  "pan",  () =>  panLargeSteps(),  "🔷 Pan Left (large)");
makePTZButton("panRightLarge", "pan",  () => -panLargeSteps(),  "🔷 Pan Right (large)");
makePTZButton("tiltUpLarge",   "tilt", () =>  tiltLargeSteps(), "🔷 Tilt Up (large)");
makePTZButton("tiltDownLarge", "tilt", () => -tiltLargeSteps(), "🔷 Tilt Down (large)");

// Center reset button
document.getElementById("resetPos").addEventListener("click", () => {
  socket.emit("resetPosition", { cameraIndex: activeCamIndex });
});

// Zoom controls - range slider.
// The slider works in RAW hardware zoom units (min/max/step come from the
// camera via ptzRanges), so one notch = the smallest zoom change the camera
// actually supports. The value label shows a friendly 0-100% derived from the
// raw position. Defaults below match the old 0-100 slider until a camera's real
// range arrives in the cameraConfig event.
const zoomLevel = document.getElementById("zoomLevel");
const zoomLevelValue = document.getElementById("zoomLevelValue");
let currentZoom = 0;
let _zoomHwMin = 0, _zoomHwMax = 100, _zoomHwStep = 1;

/** Convert a raw zoom value to a 0-100% label for display. */
function _zoomPct(raw) {
  const span = _zoomHwMax - _zoomHwMin;
  if (span <= 0) return 0;
  return Math.round(((raw - _zoomHwMin) / span) * 100);
}

/** Apply the camera's discovered zoom range/step to the slider. */
function applyZoomRange({ min, max, step }) {
  _zoomHwMin  = Number.isFinite(min)  ? min  : 0;
  _zoomHwMax  = Number.isFinite(max)  ? max  : 100;
  _zoomHwStep = (Number.isFinite(step) && step > 0) ? step : 1;
  if (!zoomLevel) return;
  zoomLevel.min  = _zoomHwMin;
  zoomLevel.max  = _zoomHwMax;
  zoomLevel.step = _zoomHwStep;
  // Clamp the current position into the (possibly new) range and refresh label.
  const clamped = Math.max(_zoomHwMin, Math.min(_zoomHwMax, currentZoom));
  currentZoom = clamped;
  zoomLevel.value = clamped;
  if (zoomLevelValue) zoomLevelValue.textContent = `${_zoomPct(clamped)}%`;
}

if (zoomLevel) {
  zoomLevel.addEventListener("input", (e) => {
    const value = parseInt(e.target.value);
    currentZoom = value;
    if (zoomLevelValue) zoomLevelValue.textContent = `${_zoomPct(value)}%`;
    console.log(`🔍 Zoom → raw=${value} (${_zoomPct(value)}%)`);
    // Send the raw hardware value; the server clamps/step-snaps to the range.
    socket.emit("zoom", { level: value, cameraIndex: activeCamIndex });
  });
}

// When PTZ "home" is pressed, the server reports the position the camera landed
// on. Sync the zoom slider to the home zoom — otherwise the camera moves but the
// slider stays at its previous value, misrepresenting the actual zoom.
socket.on("positionReset", (data) => {
  if (data.cameraIndex && data.cameraIndex !== activeCamIndex) return;
  const pos = data.position || {};
  if (pos.zoom_absolute !== undefined && pos.zoom_absolute !== null && zoomLevel) {
    currentZoom = pos.zoom_absolute;
    zoomLevel.value = pos.zoom_absolute;
    if (zoomLevelValue) zoomLevelValue.textContent = `${_zoomPct(pos.zoom_absolute)}%`;
    console.log(`🏠 Home applied — zoom slider synced to raw=${pos.zoom_absolute} (${_zoomPct(pos.zoom_absolute)}%)`);
  }
});

// Startup position controls
const setStartupBtn = document.getElementById("setStartupPosition");
const startupPosInfo = document.getElementById("startupPosInfo");

if (setStartupBtn) {
  setStartupBtn.addEventListener("click", () => {
    socket.emit("setStartupPosition", { cameraIndex: activeCamIndex });
  });
}

/**
 * Show whether this camera has a Home position, and what that means for
 * auto-home.
 *
 * Both states have to render.  Only painting the "Home: \u2026" case left the
 * PREVIOUS camera's home on screen after a tab switch, so a camera with no home
 * saved looked like it had one \u2014 and auto-home, which needs a saved home,
 * looked broken when it was correctly declining to run.
 */
function renderHomeState(position) {
  if (startupPosInfo) {
    startupPosInfo.textContent = position
      ? `Home: pan=${position.pan_absolute}, tilt=${position.tilt_absolute}, zoom=${position.zoom_absolute}`
      : "No home position set";
  }
  const hint = document.getElementById("autoHomeHint");
  if (hint) {
    hint.textContent = position
      ? "0 = off. Returns here after this long with no PTZ."
      : "⚠️ Inactive — press Set Home on this camera first.";
    // Both branches set a colour explicitly: element.style IS the inline style
    // attribute, so clearing it here would delete the grey the span is declared
    // with in index.html and leave default-black text on a dark panel.
    hint.style.color = position ? "rgba(255,255,255,0.5)" : "#f0b429";
  }
}

socket.on("startupPositionSet", (data) => {
  if (data.cameraIndex && data.cameraIndex !== activeCamIndex) return;
  if (data.success) {
    renderHomeState(data.position);
    console.log("📌 Home position saved:", data.position);
  }
});

socket.on("startupPosition", (data) => {
  if (data.cameraIndex && data.cameraIndex !== activeCamIndex) return;
  // A null position is the answer "no home saved", not a missing reply.
  renderHomeState(data.position || null);
});

// ── Camera control ranges ─────────────────────────────────────────────────────
//
// Every non-PTZ slider takes its min/max/step from the ATTACHED camera, sent by
// the server as `controlRanges` in the cameraConfig event. The values baked into
// index.html are only placeholders for the moment before that arrives.
//
// This matters far more than it looks: the placeholders are OBSBot ranges, and on
// a camera with a wider range they used to cap the slider partway up. On the ELP
// 4K U3 the gain slider ended at 64 of a real 0-190 and exposure at 2500 of
// 10000 — every brightness control could be pegged in the UI while the camera sat
// at a third of its actual capability, with nothing on screen to explain it.
const RANGE_SLIDER_MAP = {
  brightness:                "brightness",
  contrast:                  "contrast",
  saturation:                "saturation",
  sharpness:                 "sharpness",
  gamma:                     "gamma",
  exposure_time_absolute:    "exposureAbsolute",
  gain:                      "gain",
  backlight_compensation:    "backlightCompensation",
  white_balance_temperature: "whiteBalanceTemp",
  focus_absolute:            "focusAbsolute",
};

/**
 * Exposure is expressed in units of 100 µs, which is unreadable as a bare
 * number, so the label carries the millisecond equivalent as well.
 */
const _exposureLabel = (v) => `${v} (${(v / 10).toFixed(1)} ms)`;

/**
 * Rebuild the Auto Exposure dropdown from the modes the camera reports.
 *
 * Cameras implement different subsets of the V4L2 exposure enum — the OBSBot
 * offers Auto/Manual/Aperture Priority, the ELP 4K U3 only Manual and Aperture
 * Priority. Listing all four meant two of them silently failed to apply, so the
 * options come from the camera's own menu items, with its own labels.
 */
function exposureModeLabel(value, offeredValues) {
  // V4L2: 0=Auto, 1=Manual, 2=Shutter Priority, 3=Aperture Priority.
  // Modes 0 and 3 both meter automatically. When a camera offers 3 but not 0 —
  // as the ELP 4K U3 does — mode 3 IS its automatic mode and must say so, or it
  // reads as a manual setting and nobody finds the auto option.
  switch (value) {
    case 0: return "Auto";
    case 1: return "Manual";
    case 2: return "Shutter Priority (manual exposure)";
    case 3: return offeredValues.includes(0) ? "Aperture Priority (auto exposure)" : "Auto (aperture priority)";
    default: return `Mode ${value}`;
  }
}

function rebuildExposureModeOptions(menuItems) {
  const sel = document.getElementById("exposureAuto");
  if (!sel || !Array.isArray(menuItems) || menuItems.length === 0) return;
  const prev = sel.value;
  const offered = menuItems.map((i) => i.value);
  sel.innerHTML = "";
  for (const item of menuItems) {
    const opt = document.createElement("option");
    opt.value = String(item.value);
    opt.text = exposureModeLabel(item.value, offered);
    opt.title = item.label; // the camera's own wording, for reference
    sel.appendChild(opt);
  }
  // Keep the current selection when this camera still offers that mode.
  if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
  // The custom dropdown is a static clone of the <option> list, so it has to be
  // torn down and rebuilt whenever the option set changes.
  const existing = sel.parentElement.querySelector(".custom-dropdown");
  if (existing) existing.remove();
  createCustomDropdown(sel);
  updateExposureControlsState();
}

/**
 * Size every slider to the attached camera's real hardware range.
 * Must run BEFORE loadCameraConfigToUI() — assigning a value to a slider whose
 * max is still the old camera's would clamp it, and the clamped number is what
 * gets sent back on the next change.
 */
function applyControlRanges(controlRanges) {
  if (!controlRanges) return;
  for (const [controlName, elementId] of Object.entries(RANGE_SLIDER_MAP)) {
    const el = document.getElementById(elementId);
    const r = controlRanges[controlName];
    if (!el || !r) continue;
    if (r.percentage) {
      // The server scales these from 0-100 into the camera's real range, so the
      // slider stays 0-100 no matter what the underlying hardware range is.
      el.min = 0;
      el.max = 100;
      el.step = 1;
    } else if (Number.isFinite(r.min) && Number.isFinite(r.max)) {
      el.min = r.min;
      el.max = r.max;
      el.step = Number.isFinite(r.step) && r.step > 0 ? r.step : 1;
    }
  }
  if (controlRanges.auto_exposure && controlRanges.auto_exposure.menuItems) {
    rebuildExposureModeOptions(controlRanges.auto_exposure.menuItems);
  }
  const g = controlRanges.gain;
  const e = controlRanges.exposure_time_absolute;
  console.log(
    `📐 Control ranges applied — ` +
    `gain: ${g ? `${g.min}-${g.max} (default ${g.default})` : "n/a"} | ` +
    `exposure: ${e ? `${e.min}-${e.max} (default ${e.default})` : "n/a"}`
  );
}

// ── Mechanical capability gating ─────────────────────────────────────────────
//
// A camera advertising pan/tilt/zoom or autofocus does not mean it can perform
// them: UVC firmware exposes the Camera Terminal controls regardless of the
// mechanics, so the fixed, manual-focus ELP 4K U3 presents a full D-pad AND an
// autofocus toggle, and even behaves correctly at the driver level — writes are
// retained, focus_absolute is properly marked inactive while "auto focus" is on.
// There is simply nothing behind either one.
//
// Only MECHANICAL features need this. Auto exposure and auto white balance are
// computed in the camera's image pipeline, so advertising them is implementing
// them — they are trusted as reported and are not gated here.
//
// The server sends a resolved verdict per feature (detection heuristic, overridden
// by the operator's choice) and the matching section is dimmed when it says no.
const CAPABILITY_TARGETS = {
  // feature → the elements that make up its section
  ptz:   { selectId: "ptzMode",   header: "ptzToggle", body: "ptzBody" },
  focus: { selectId: "focusMode", sectionOf: "focusAuto" },
};

let _capabilities = {};

/** Dim (or restore) one feature's whole section. */
function applyCapability(feature, capability) {
  if (!capability) return;
  const target = CAPABILITY_TARGETS[feature];
  if (!target) return;
  const supported = capability.supported !== false;
  const reason = capability.reason || "";

  // Two shapes of section: the PTZ card (its own header + body) and the Focus
  // sub-section inside Camera Settings, located via one of its controls.
  const parts = [];
  if (target.header) parts.push({ el: document.getElementById(target.header), inert: false });
  if (target.body) parts.push({ el: document.getElementById(target.body), inert: true });
  if (target.sectionOf) {
    const anchor = document.getElementById(target.sectionOf);
    const section = anchor && anchor.closest("details.cam-subsection");
    if (section) {
      // Keep the summary clickable so the section can be opened to read why.
      const body = section.querySelector(".cam-subsection-body");
      parts.push({ el: section.querySelector("summary"), inert: false });
      parts.push({ el: body, inert: true });
    }
  }

  for (const { el, inert } of parts) {
    if (!el) continue;
    el.style.opacity = supported ? "" : "0.35";
    if (inert) el.style.pointerEvents = supported ? "" : "none";
    el.title = supported ? "" : `Not available — ${reason}`;
  }

  // Badge the heading so a collapsed section still explains itself.
  const heading = target.header
    ? document.getElementById(target.header)
    : (document.getElementById(target.sectionOf)?.closest("details.cam-subsection")?.querySelector("summary"));
  if (heading) {
    let badge = heading.querySelector(".capability-badge");
    if (supported) {
      if (badge) badge.remove();
    } else {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "capability-badge";
        badge.style.cssText = "font-size:10px;opacity:0.7;margin-left:6px;font-weight:normal";
        (heading.querySelector("span") || heading).after(badge);
      }
      badge.textContent = capability.mode === "off" ? "(turned off)" : "(not supported)";
    }
  }

  // Keep the selector in sync with the stored mode.
  const sel = document.getElementById(target.selectId);
  if (sel) {
    sel.value = capability.mode || "auto";
    updateCustomDropdownDisplay(sel);
  }

  console.log(`🔧 ${feature} ${supported ? "enabled" : "disabled"} (mode=${capability.mode}) — ${reason}`);
}

/** Apply every feature's verdict and summarise it under the selectors. */
function applyCapabilities(capabilities) {
  if (!capabilities) return;
  _capabilities = capabilities;
  for (const feature of Object.keys(CAPABILITY_TARGETS)) {
    applyCapability(feature, capabilities[feature]);
  }
  // Report what was decided and how much to trust it. `confident` is absent when
  // an override is in force — there is no guess to qualify then.
  const info = document.getElementById("capabilityInfo");
  if (info) {
    const lines = [];
    for (const [feature, cap] of Object.entries(capabilities)) {
      if (!cap?.reason) continue;
      const name = feature === "ptz" ? "PTZ" : "Autofocus";
      const hedge = cap.confident === false ? " (best guess)" : "";
      lines.push(`${name}: ${cap.supported ? "on" : "off"} — ${cap.reason}${hedge}`);
    }
    if (lines.length) info.textContent = lines.join(" · ");
  }
}

/** Persist an override for one feature. */
async function setCapabilityMode(feature, mode) {
  try {
    const res = await fetch(`/api/camera/features?cam=${activeCamIndex}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feature, mode }),
    });
    const data = await res.json();
    if (data.success) applyCapabilities(data.capabilities);
    else console.error(`❌ Failed to set ${feature} mode:`, data.error);
  } catch (err) {
    console.error(`❌ Failed to set ${feature} mode:`, err.message);
  }
}

for (const [feature, target] of Object.entries(CAPABILITY_TARGETS)) {
  const sel = document.getElementById(target.selectId);
  if (sel) sel.addEventListener("change", (e) => setCapabilityMode(feature, e.target.value));
}

// Another tab changed an override — re-gate here too.
socket.on("cameraCapabilities", (data) => {
  if (data.cameraIndex && data.cameraIndex !== activeCamIndex) return;
  applyCapabilities(data.capabilities);
});

// Helper function to create control handlers
function createSliderControl(controlName, elementId, valueDisplayId, format) {
  const slider = document.getElementById(elementId);
  const valueDisplay = document.getElementById(valueDisplayId);

  if (!slider || !valueDisplay) {
    console.warn(
      `⚠️ Missing elements for ${controlName}: slider=${!!slider}, display=${!!valueDisplay}`,
    );
    return;
  }

  slider.addEventListener("input", (e) => {
    const value = parseInt(e.target.value);
    valueDisplay.textContent = format ? format(value) : value;
  });

  slider.addEventListener("change", (e) => {
    const value = parseInt(e.target.value);
    console.log(`🎚️  Slider changed: ${controlName} = ${value}`);
    socket.emit("setControl", { control: controlName, value: value, cameraIndex: activeCamIndex });
  });
}

// Image Quality Controls
createSliderControl("brightness", "brightness", "brightnessValue");
createSliderControl("contrast", "contrast", "contrastValue");
createSliderControl("saturation", "saturation", "saturationValue");
createSliderControl("sharpness", "sharpness", "sharpnessValue");
createSliderControl("gamma", "gamma", "gammaValue");

// Exposure Controls
const exposureAuto = document.getElementById("exposureAuto");
const exposureAbsoluteSlider = document.getElementById("exposureAbsolute");
const gainSlider = document.getElementById("gain");
const exposureAbsoluteValue = document.getElementById("exposureAbsoluteValue");
const gainValue = document.getElementById("gainValue");

// Function to enable/disable manual exposure controls based on auto mode
function updateExposureControlsState() {
  // V4L2 exposure modes: 0=Auto, 1=Manual, 2=Shutter Priority, 3=Aperture
  // Priority. Modes 0 and 3 let the camera pick the exposure time; 1 and 2 take
  // it from the slider. Treating everything but "1" as auto wrongly disabled the
  // exposure slider in Shutter Priority, where it is exactly what you set.
  if (!exposureAuto) return; // camera panel absent — nothing to gate
  const mode = parseInt(exposureAuto.value, 10);
  const isAuto = mode === 0 || mode === 3;

  // Disable manual controls when auto is enabled
  if (exposureAbsoluteSlider) {
    exposureAbsoluteSlider.disabled = isAuto;
    exposureAbsoluteSlider.style.opacity = isAuto ? "0.5" : "1";
    exposureAbsoluteSlider.style.cursor = isAuto ? "not-allowed" : "pointer";

    // Find and dim the label
    const exposureLabel =
      exposureAbsoluteSlider.parentElement.querySelector("label");
    if (exposureLabel) {
      exposureLabel.style.opacity = isAuto ? "0.5" : "1";
    }

    // Dim the value display
    if (exposureAbsoluteValue) {
      exposureAbsoluteValue.style.opacity = isAuto ? "0.5" : "1";
    }
  }

  // Gain stays live in every exposure mode. It is a UVC *User* Control, not part
  // of the exposure-mode group, and when exposure_dynamic_framerate is off the
  // exposure time is capped at the frame period (33 ms at 30 fps) — so gain is
  // often the only lever left for a brighter picture. Disabling it alongside the
  // exposure slider removed the one control that could still help.
  if (gainSlider) {
    gainSlider.disabled = false;
    gainSlider.style.opacity = "1";
    gainSlider.style.cursor = "pointer";
    const gainLabel = gainSlider.parentElement.querySelector("label");
    if (gainLabel) gainLabel.style.opacity = "1";
    if (gainValue) gainValue.style.opacity = "1";
  }

  console.log(
    `Exposure mode: ${isAuto ? "Auto" : "Manual"} - Manual controls ${isAuto ? "disabled" : "enabled"}`,
  );
}

if (exposureAuto) {
  exposureAuto.addEventListener("change", (e) => {
    const value = parseInt(e.target.value);
    socket.emit("setControl", { control: "auto_exposure", value: value, cameraIndex: activeCamIndex });
    updateExposureControlsState(); // Update control states
  });

  // Set initial state
  updateExposureControlsState();
}

createSliderControl(
  "exposure_time_absolute",
  "exposureAbsolute",
  "exposureAbsoluteValue",
  _exposureLabel,
);
createSliderControl("gain", "gain", "gainValue");

createSliderControl(
  "backlight_compensation",
  "backlightCompensation",
  "backlightCompensationValue",
);

// White Balance Controls
const whiteBalanceAuto = document.getElementById("whiteBalanceAuto");
if (whiteBalanceAuto) {
  whiteBalanceAuto.addEventListener("change", (e) => {
    const value = e.target.checked ? 1 : 0;
    socket.emit("setControl", {
      control: "white_balance_automatic",
      value: value,
      cameraIndex: activeCamIndex,
    });
  });
}

createSliderControl(
  "white_balance_temperature",
  "whiteBalanceTemp",
  "whiteBalanceTempValue",
);

// Focus Controls
const focusAuto = document.getElementById("focusAuto");
if (focusAuto) {
  focusAuto.addEventListener("change", (e) => {
    const value = e.target.checked ? 1 : 0;
    socket.emit("setControl", { control: "focus_automatic_continuous", value: value, cameraIndex: activeCamIndex });
  });
}

createSliderControl("focus_absolute", "focusAbsolute", "focusAbsoluteValue");

// Function to load camera configuration into UI
function loadCameraConfigToUI(config) {
  console.log("🔧 Loading camera config to UI...");

  // Image Quality controls
  if (config.brightness !== undefined) {
    document.getElementById("brightness").value = config.brightness;
    document.getElementById("brightnessValue").textContent = config.brightness;
  }
  if (config.contrast !== undefined) {
    document.getElementById("contrast").value = config.contrast;
    document.getElementById("contrastValue").textContent = config.contrast;
  }
  if (config.saturation !== undefined) {
    document.getElementById("saturation").value = config.saturation;
    document.getElementById("saturationValue").textContent = config.saturation;
  }
  if (config.sharpness !== undefined) {
    document.getElementById("sharpness").value = config.sharpness;
    document.getElementById("sharpnessValue").textContent = config.sharpness;
  }
  if (config.gamma !== undefined) {
    const gammaEl = document.getElementById("gamma");
    if (gammaEl) {
      gammaEl.value = config.gamma;
      document.getElementById("gammaValue").textContent = config.gamma;
    }
  }

  // Exposure controls
  if (config.auto_exposure !== undefined) {
    const exposureAutoSelect = document.getElementById("exposureAuto");
    exposureAutoSelect.value = config.auto_exposure;
    if (exposureAutoSelect.selectedIndex < 0 && exposureAutoSelect.options.length) {
      // Saved mode isn't offered by this camera (the options come from the
      // camera itself) — show a mode that exists rather than nothing.
      console.warn(`⚠️ Saved exposure mode ${config.auto_exposure} not offered by this camera`);
      exposureAutoSelect.selectedIndex = 0;
    }
    updateCustomDropdownDisplay(exposureAutoSelect);
    updateExposureControlsState();
  }
  if (config.exposure_time_absolute !== undefined) {
    document.getElementById("exposureAbsolute").value =
      config.exposure_time_absolute;
    document.getElementById("exposureAbsoluteValue").textContent =
      _exposureLabel(config.exposure_time_absolute);
  }
  if (config.gain !== undefined) {
    document.getElementById("gain").value = config.gain;
    document.getElementById("gainValue").textContent = config.gain;
  }
  if (config.backlight_compensation !== undefined) {
    document.getElementById("backlightCompensation").value =
      config.backlight_compensation;
    document.getElementById("backlightCompensationValue").textContent =
      config.backlight_compensation;
  }

  // White Balance controls
  if (config.white_balance_automatic !== undefined) {
    document.getElementById("whiteBalanceAuto").checked =
      config.white_balance_automatic === 1;
  }
  if (config.white_balance_temperature !== undefined) {
    document.getElementById("whiteBalanceTemp").value =
      config.white_balance_temperature;
    document.getElementById("whiteBalanceTempValue").textContent =
      config.white_balance_temperature;
  }

  // Focus controls
  if (config.focus_automatic_continuous !== undefined) {
    document.getElementById("focusAuto").checked = config.focus_automatic_continuous === 1;
  }
  if (config.focus_absolute !== undefined) {
    document.getElementById("focusAbsolute").value = config.focus_absolute;
    document.getElementById("focusAbsoluteValue").textContent =
      config.focus_absolute;
  }

  // Zoom control — config.zoom_absolute is a RAW hardware value. The slider's
  // range/step is set by applyZoomRange() when ptzRanges arrives; here we just
  // place the slider at the saved raw value and show its 0-100% label.
  if (config.zoom_absolute !== undefined) {
    const zoomLevelInput = document.getElementById("zoomLevel");
    const zoomValueDisplay = document.getElementById("zoomLevelValue");
    if (zoomLevelInput) {
      currentZoom = config.zoom_absolute;
      zoomLevelInput.value = config.zoom_absolute;
      if (zoomValueDisplay) zoomValueDisplay.textContent = `${_zoomPct(config.zoom_absolute)}%`;
      console.log(`🔍 Loaded zoom: raw=${config.zoom_absolute} (${_zoomPct(config.zoom_absolute)}%)`);
    }
  }

  console.log("✅ Camera config loaded to UI");
}

/**
 * Dim (and disable) any camera control rows whose v4l2 control is not
 * supported by the currently-attached camera, and un-dim controls that ARE
 * supported.  Symmetric so it can be safely re-run after a camera swap or
 * a manual capability re-read (Reset All) without leaving stale state.
 *
 * @param {string[]} supportedControls - Array of v4l2 control names reported
 *   by the server from camera.discoveredControls.  When empty/missing the
 *   function is a no-op so the UI stays fully functional.
 */
function applyControlAvailability(supportedControls) {
  if (!supportedControls || supportedControls.length === 0) return;
  const supported = new Set(supportedControls);

  // Map each v4l2 control name to the HTML element id that represents it.
  // PTZ directional buttons are handled separately below.
  const CONTROL_MAP = {
    brightness:                 "brightness",
    contrast:                   "contrast",
    saturation:                 "saturation",
    hue:                        "hue",
    sharpness:                  "sharpness",
    gamma:                      "gamma",
    auto_exposure:              "exposureAuto",
    exposure_time_absolute:     "exposureAbsolute",
    gain:                       "gain",
    backlight_compensation:     "backlightCompensation",
    white_balance_automatic:    "whiteBalanceAuto",
    white_balance_temperature:  "whiteBalanceTemp",
    focus_automatic_continuous: "focusAuto",
    focus_absolute:             "focusAbsolute",
    zoom_absolute:              "zoomLevel",
  };

  for (const [controlName, elementId] of Object.entries(CONTROL_MAP)) {
    const el = document.getElementById(elementId);
    if (!el) continue;
    const row = el.closest(".control-item");
    if (!row) continue;
    if (supported.has(controlName)) {
      // Re-enable a previously-dimmed row in case the camera was swapped or
      // capabilities were re-read.
      row.style.opacity = "";
      row.style.pointerEvents = "";
      row.title = "";
      el.disabled = false;
    } else {
      // Dim the entire row so label, input, and value display fade together.
      row.style.opacity = "0.35";
      row.style.pointerEvents = "none";
      row.title = "Not supported by this camera";
      el.disabled = true;
    }
  }

  // Dim the directional pad and Set-Home button when pan/tilt aren't available.
  const hasPan  = supported.has("pan_absolute");
  const hasTilt = supported.has("tilt_absolute");
  const padContainer = document.querySelector(".directional-pad-container");
  const homeBtn = document.getElementById("setStartupPosition");
  if (!hasPan && !hasTilt) {
    if (padContainer) {
      padContainer.style.opacity = "0.35";
      padContainer.style.pointerEvents = "none";
      padContainer.title = "Pan/tilt not supported by this camera";
    }
    if (homeBtn) { homeBtn.disabled = true; homeBtn.style.opacity = "0.35"; }
  } else {
    if (padContainer) {
      padContainer.style.opacity = "";
      padContainer.style.pointerEvents = "";
      padContainer.title = "";
    }
    if (homeBtn) { homeBtn.disabled = false; homeBtn.style.opacity = ""; }
  }

  // After individual rows are updated, refresh each collapsible section's
  // "(not supported)" badge based on current state.
  document.querySelectorAll("details.cam-subsection").forEach((section) => {
    const inputs = Array.from(section.querySelectorAll("input, select"));
    const titleEl = section.querySelector(".cam-subsection-title");
    if (!titleEl) return;
    const existingBadge = titleEl.querySelector(".unsupported-badge");
    const allDisabled = inputs.length > 0 && inputs.every((inp) => inp.disabled);
    if (allDisabled) {
      if (!existingBadge) {
        const badge = document.createElement("span");
        badge.className = "unsupported-badge";
        badge.style.cssText = "font-size:10px;opacity:0.55;margin-left:8px;font-style:italic;font-weight:normal;";
        badge.textContent = "(not supported)";
        titleEl.appendChild(badge);
      }
      section.style.opacity = "0.5";
    } else {
      if (existingBadge) existingBadge.remove();
      section.style.opacity = "";
    }
  });

  console.log(`🎛️  Control availability applied — ${supportedControls.length} controls supported by this camera`);
}

// Reset all settings
const resetAllBtn = document.getElementById("resetAll");
if (resetAllBtn) {
  resetAllBtn.addEventListener("click", async () => {
    if (confirm("Reset all camera settings to defaults?")) {
      // Send reset command to server
      socket.emit("resetCameraSettings", { cameraIndex: activeCamIndex });
    }
  });
}

// Declared here (before initCameraInput IIFE) so the IIFE can reference them
// without hitting the const Temporal Dead Zone.
const audioEnabledCheckbox   = document.getElementById("audioEnabled");
const audioSourceRow         = document.getElementById("audioSourceRow");
const audioSourceTypeSelect  = document.getElementById("audioSourceType");
const audioDeviceRow         = document.getElementById("audioDeviceRow");
const audioDeviceSelect      = document.getElementById("audioDeviceSelect");
const refreshAudioDevicesBtn = document.getElementById("refreshAudioDevices");
const audioDeviceInfoBtn     = document.getElementById("audioDeviceInfo");
const audioFilterRow         = document.getElementById("audioFilterRow");
const audioFilterCheckbox    = document.getElementById("audioFilter");
const audioFilterStrengthRow = document.getElementById("audioFilterStrengthRow");
const audioFilterStrength    = document.getElementById("audioFilterStrength");
const audioFilterStrengthVal = document.getElementById("audioFilterStrengthValue");

// True once the user has clicked 🔄 at least once (audio device list was fetched).
// Used by switchCamera() to auto-refresh the device list on tab switch so the
// correct per-camera device is pre-selected without the user having to click 🔄 again.
let _audioDevicesLoaded = false;

// Video orientation flip checkboxes
const flipHorizontalCheckbox = document.getElementById("flipHorizontal");
const flipVerticalCheckbox   = document.getElementById("flipVertical");
const panInvertedCheckbox    = document.getElementById("panInverted");
const tiltInvertedCheckbox   = document.getElementById("tiltInverted");

// Minutes of PTZ inactivity before the camera returns to its saved Home
// position (0 = off). Lives in streamConfig alongside panInverted.
const autoHomeMinutesInput   = document.getElementById("autoHomeMinutes");

// Exposed by the initCameraInput IIFE so switchCamera() can re-load device
// list and current source for the newly-selected camera.
let reloadCameraInput = null;

// ── Camera Input section ──────────────────────────────────────────────────────
(function initCameraInput() {
  const sourceTypeEl    = document.getElementById("cameraSourceType");
  const usbSection      = document.getElementById("cameraInputUsb");
  const rtspSection     = document.getElementById("cameraInputRtsp");
  const rtmpSection     = document.getElementById("cameraInputRtmp");
  const ndiSection      = document.getElementById("cameraInputNdi");
  const deviceSelect    = document.getElementById("cameraUsbDevice");
  const refreshBtn      = document.getElementById("refreshCameraDevices");
  const rtspUrlEl       = document.getElementById("cameraRtspUrl");
  const rtmpUrlEl       = document.getElementById("cameraRtmpUrl");
  const ndiNameEl       = document.getElementById("cameraNdiName");
  const ndiSearchBtn    = document.getElementById("ndiSearchBtn");
  const ndiSourceList   = document.getElementById("ndiSourceList");
  const ndiSourceSelect = document.getElementById("ndiSourceSelect");
  const ndiSearchStatus = document.getElementById("ndiSearchStatus");
  const applyBtn        = document.getElementById("applyCameraInput");
  const statusEl        = document.getElementById("cameraInputStatus");

  if (!sourceTypeEl) return;

  // Tracks what the server considers the active source so we can dim the button
  // when the UI selection already matches it.
  let activeSource = { type: "usb", device: "", rtspUrl: "", rtmpUrl: "", ndiName: "" };

  function updateApplyButton() {
    if (!applyBtn) return;
    // "No Camera" is offered inside the USB device list; when picked the effective
    // source type is "none" (clears the slot) rather than "usb".
    let type = sourceTypeEl.value;
    if (type === "usb" && (deviceSelect?.value || "") === "none") type = "none";
    let matches = type === activeSource.type;
    if (matches) {
      if (type === "usb")  matches = (deviceSelect?.value || "") === activeSource.device;
      if (type === "rtsp") matches = (rtspUrlEl?.value.trim() || "") === (activeSource.rtspUrl || "");
      if (type === "rtmp") matches = (rtmpUrlEl?.value.trim() || "") === (activeSource.rtmpUrl || "");
      if (type === "ndi")  matches = (ndiNameEl?.value.trim() || "") === (activeSource.ndiName || "");
    }
    applyBtn.disabled = matches;
  }

  async function loadDevices() {
    if (deviceSelect) deviceSelect.innerHTML = "<option>Scanning…</option>";
    // Capture which camera this load is for.  Clicking between tabs fires
    // loadDevices() repeatedly; a fetch started for the previous camera can
    // resolve AFTER the user has switched, and would then repopulate the panel
    // (source type, device, sub-panels) with the wrong camera's data.  Bail if
    // the active camera changed while our request was in flight.
    const reqCam = activeCamIndex;
    try {
      const r = await fetch(`/api/camera/devices?cam=${reqCam}`);
      const data = await r.json();
      if (reqCam !== activeCamIndex) return;   // user switched tabs mid-fetch
      if (!deviceSelect) return;
      deviceSelect.innerHTML = "";
      // "No Camera" always leads the list — selecting it clears this slot and
      // releases the physical device so it can be assigned to the other camera.
      const noneOpt = document.createElement("option");
      noneOpt.value = "none";
      noneOpt.textContent = "— No Camera —";
      deviceSelect.appendChild(noneOpt);
      if (!data.devices || data.devices.length === 0) {
        const noDev = document.createElement("option");
        noDev.value = "";
        noDev.disabled = true;
        noDev.textContent = "No devices found";
        deviceSelect.appendChild(noDev);
      } else {
        // Deduplicate by device path, not by name. The server now returns only
        // capture nodes, so there is no metadata-node duplicate left to collapse
        // — and collapsing by name would hide a second camera of the same model,
        // which is the normal setup for a two-table venue.
        const seen = new Set();
        data.devices.forEach(({ device, name, label }) => {
          if (seen.has(device)) return;
          seen.add(device);
          const opt = document.createElement("option");
          opt.value = device;
          opt.textContent = label || `${name} (${device})`;
          deviceSelect.appendChild(opt);
        });
      }
      // Pre-select the current active source.
      if (data.current?.type === "none") {
        // Cleared slot: show the USB device row with "No Camera" selected.
        sourceTypeEl.value = "usb";
        deviceSelect.value = "none";
        usbSection.style.display  = "";
        rtspSection.style.display = "none";
        if (rtmpSection) rtmpSection.style.display = "none";
        if (ndiSection) ndiSection.style.display = "none";
        activeSource = { type: "none", device: "", rtspUrl: "", rtmpUrl: "", ndiName: "" };
      }
      // Pre-select the current active device and record it as activeSource
      if (data.current?.type === "usb" && data.current.device) {
        deviceSelect.value = data.current.device;
        activeSource = { type: "usb", device: data.current.device, rtspUrl: "", ndiName: "" };
      }
      // Pre-fill RTSP URL if currently active
      if (data.current?.type === "rtsp" && rtspUrlEl) {
        rtspUrlEl.value = data.current.rtspUrl || "";
        sourceTypeEl.value = "rtsp";
        usbSection.style.display  = "none";
        rtspSection.style.display = "";
        if (rtmpSection) rtmpSection.style.display = "none";
        if (ndiSection) ndiSection.style.display = "none";
        activeSource = { type: "rtsp", device: "", rtspUrl: data.current.rtspUrl || "", rtmpUrl: "", ndiName: "" };
      }
      // Pre-fill RTMP URL if currently active
      if (data.current?.type === "rtmp" && rtmpUrlEl) {
        rtmpUrlEl.value = data.current.rtmpUrl || "";
        sourceTypeEl.value = "rtmp";
        usbSection.style.display  = "none";
        rtspSection.style.display = "none";
        if (rtmpSection) rtmpSection.style.display = "";
        if (ndiSection) ndiSection.style.display = "none";
        activeSource = { type: "rtmp", device: "", rtspUrl: "", rtmpUrl: data.current.rtmpUrl || "", ndiName: "" };
      }
      // Pre-fill NDI source name if currently active
      if (data.current?.type === "ndi" && ndiNameEl) {
        ndiNameEl.value = data.current.ndiName || "";
        sourceTypeEl.value = "ndi";
        usbSection.style.display  = "none";
        rtspSection.style.display = "none";
        if (rtmpSection) rtmpSection.style.display = "none";
        if (ndiSection) ndiSection.style.display = "";
        activeSource = { type: "ndi", device: "", rtspUrl: "", rtmpUrl: "", ndiName: data.current.ndiName || "" };
      }

      // Reflect the applied source type in the dropdown + panels for ALL cases.
      // The per-type blocks above only fill in their own field/URL; the USB case
      // in particular never set the type, so switching camera tabs left the
      // dropdown showing the previous camera's source type.  Setting
      // <select>.value programmatically does NOT fire "change", so we must also
      // refresh the custom-dropdown display and toggle the panels here.
      const curType = (data.current?.type && data.current.type !== "none")
        ? data.current.type : "usb";
      sourceTypeEl.value = curType;
      updateCustomDropdownDisplay(sourceTypeEl);
      usbSection.style.display                    = curType === "usb"  ? "" : "none";
      rtspSection.style.display                   = curType === "rtsp" ? "" : "none";
      if (rtmpSection) rtmpSection.style.display  = curType === "rtmp" ? "" : "none";
      if (ndiSection)  ndiSection.style.display   = curType === "ndi"  ? "" : "none";
      updateAudioDeviceRowVisibility();
    } catch (e) {
      if (deviceSelect) deviceSelect.innerHTML = "<option value=''>Error loading devices</option>";
    }
    updateApplyButton();
    applyCameraSourceUI(activeSource.type);
  }

  // Hide camera-only controls (image quality / exposure / WB / focus, the Reset
  // All button, and the entire PTZ card) when the active source isn't USB.
  // Driven by the *applied* source, not the dropdown selection.
  function applyCameraSourceUI(type) {
    const isUsb = type === "usb";
    const camBody = document.getElementById("cameraSettingsBody");
    if (camBody) {
      const inputSection = document.getElementById("cameraSourceType")?.closest(".cam-subsection");
      camBody.querySelectorAll(".cam-subsection").forEach((sub) => {
        if (sub === inputSection) return;
        sub.style.display = isUsb ? "" : "none";
      });
      const resetBtn = document.getElementById("resetAll");
      if (resetBtn) resetBtn.style.display = isUsb ? "" : "none";
    }
    // PTZ stays visible but is greyed out + non-interactive when source isn't USB.
    const ptzToggle = document.getElementById("ptzToggle");
    const ptzBody   = document.getElementById("ptzBody");
    if (ptzToggle) ptzToggle.style.opacity = isUsb ? "" : "0.5";
    if (ptzBody) {
      ptzBody.style.opacity       = isUsb ? "" : "0.4";
      ptzBody.style.pointerEvents = isUsb ? "" : "none";
    }
  }

  // Toggle USB / RTSP / RTMP / NDI panels on source type change, and update audio device row.
  sourceTypeEl.addEventListener("change", () => {
    const type = sourceTypeEl.value;
    usbSection.style.display                 = type === "usb"  ? "" : "none";
    rtspSection.style.display                = type === "rtsp" ? "" : "none";
    if (rtmpSection) rtmpSection.style.display = type === "rtmp" ? "" : "none";
    if (ndiSection)  ndiSection.style.display  = type === "ndi"  ? "" : "none";
    updateAudioDeviceRowVisibility();
    updateApplyButton();
  });

  if (deviceSelect) deviceSelect.addEventListener("change", updateApplyButton);
  if (rtspUrlEl)    rtspUrlEl.addEventListener("input",  updateApplyButton);
  if (rtmpUrlEl)    rtmpUrlEl.addEventListener("input",  updateApplyButton);
  if (ndiNameEl)    ndiNameEl.addEventListener("input",  updateApplyButton);

  if (refreshBtn) refreshBtn.addEventListener("click", loadDevices);
  if (refreshAudioDevicesBtn) refreshAudioDevicesBtn.addEventListener("click", () => loadAudioDevices());
  if (audioEnabledCheckbox) audioEnabledCheckbox.addEventListener("change", updateAudioDeviceRowVisibility);
  if (audioSourceTypeSelect) audioSourceTypeSelect.addEventListener("change", updateAudioDeviceRowVisibility);
  if (audioFilterCheckbox) audioFilterCheckbox.addEventListener("change", updateAudioDeviceRowVisibility);
  if (audioFilterStrength) audioFilterStrength.addEventListener("input", updateAudioFilterStrengthLabel);
  if (audioDeviceSelect) audioDeviceSelect.addEventListener("change", syncAudioDeviceInfo);
  // Whether the name fits depends on the width the row ends up with, which
  // changes with the window and when the row is first shown.
  window.addEventListener("resize", syncAudioDeviceInfo);

  // ── NDI source discovery ───────────────────────────────────────────────────
  // Clicking 🔍 calls /api/ndi/sources, waits up to 5 s for the SDK to find
  // any sources on the network, then shows a dropdown so the user can pick one.
  // Selecting from the dropdown auto-fills the text input and enables Apply.
  if (ndiSearchBtn) {
    ndiSearchBtn.addEventListener("click", async () => {
      ndiSearchBtn.disabled  = true;
      ndiSearchBtn.textContent = "⏳";
      if (ndiSearchStatus) {
        ndiSearchStatus.style.color = "rgba(255,255,255,0.55)";
        ndiSearchStatus.textContent = "🔍 Searching for NDI sources… (up to 5 s)";
      }
      if (ndiSourceList)   ndiSourceList.style.display = "none";
      if (ndiSourceSelect) ndiSourceSelect.innerHTML   = '<option value="">— select a discovered source —</option>';

      try {
        const r    = await fetch("/api/ndi/sources?timeout=5000");
        const data = await r.json();

        if (!data.success || !data.sources || data.sources.length === 0) {
          if (ndiSearchStatus) {
            ndiSearchStatus.style.color = "rgba(255,160,80,0.9)";
            ndiSearchStatus.textContent = data.error
              ? `⚠️ Discovery error: ${data.error}`
              : "⚠️ No NDI sources found. Make sure your NDI source is active on the same network.";
          }
        } else {
          // Populate the dropdown
          data.sources.forEach(({ name, url }) => {
            const opt = document.createElement("option");
            opt.value       = name;
            opt.textContent = url ? `${name}  [${url}]` : name;
            ndiSourceSelect.appendChild(opt);
          });
          if (ndiSourceList) ndiSourceList.style.display = "";
          if (ndiSearchStatus) {
            ndiSearchStatus.style.color = "rgba(80,220,120,0.9)";
            ndiSearchStatus.textContent = `✅ Found ${data.sources.length} source${data.sources.length === 1 ? "" : "s"} — select one below or type a name above.`;
          }
        }
      } catch (e) {
        if (ndiSearchStatus) {
          ndiSearchStatus.style.color = "rgba(255,160,80,0.9)";
          ndiSearchStatus.textContent = "⚠️ Network error during NDI discovery.";
        }
      } finally {
        ndiSearchBtn.disabled    = false;
        ndiSearchBtn.textContent = "🔍";
      }
    });
  }

  // Selecting a discovered source auto-fills the name input and enables Apply.
  if (ndiSourceSelect) {
    ndiSourceSelect.addEventListener("change", () => {
      const chosen = ndiSourceSelect.value;
      if (chosen && ndiNameEl) {
        ndiNameEl.value = chosen;
        updateApplyButton();
      }
    });
  }

  if (applyBtn) {
    applyBtn.addEventListener("click", async () => {
      // "No Camera" is selected via the USB device list but applies as type "none".
      let type = sourceTypeEl.value;
      if (type === "usb" && (deviceSelect?.value || "") === "none") type = "none";
      const body = { type };
      if (type === "none") {
        // Nothing else to send — the slot is being cleared.
      } else if (type === "usb") {
        body.device = deviceSelect?.value || "";
        if (!body.device) { statusEl.textContent = "⚠️ Select a device first."; return; }
      } else if (type === "rtsp") {
        body.rtspUrl = rtspUrlEl?.value.trim() || "";
        if (!body.rtspUrl) { statusEl.textContent = "⚠️ Enter an RTSP URL first."; return; }
      } else if (type === "rtmp") {
        body.rtmpUrl = rtmpUrlEl?.value.trim() || "";
        if (!body.rtmpUrl) { statusEl.textContent = "⚠️ Enter an RTMP URL first."; return; }
      } else if (type === "ndi") {
        body.ndiName = ndiNameEl?.value.trim() || "";
        if (!body.ndiName) { statusEl.textContent = "⚠️ Enter an NDI source name first."; return; }
      }
      applyBtn.disabled = true;
      // Show a contextual message — if streaming, we'll stop → switch → restart.
      if (isCurrentlyStreaming) {
        statusEl.style.color = "rgba(255,160,80,0.9)";
        statusEl.textContent = "Switching… stopping stream & reconnecting";
      } else if (type === "rtsp" || type === "rtmp" || type === "ndi") {
        statusEl.textContent = "Connecting… (up to 12 s)";
      } else {
        statusEl.textContent = "Applying…";
      }
      try {
        const r = await fetch(`/api/camera/source?cam=${activeCamIndex}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await r.json();
        if (data.success) {
          // Record the new active source so the button dims again
          activeSource = { ...data.source };
          applyCameraSourceUI(activeSource.type);
          // Refresh resolution capabilities for the newly-active source.
          if (typeof loadCameraCapabilities === "function") loadCameraCapabilities();
          statusEl.style.color = "rgba(80,220,120,0.9)";
          statusEl.textContent = activeSource.type === "none"
            ? "✅ Camera cleared — device released"
            : data.streamRestarted ? "✅ Applied — stream restarted" : "✅ Applied";
        } else {
          statusEl.style.color = "rgba(255,160,80,0.9)";
          statusEl.textContent = `⚠️ ${data.error}`;
        }
        setTimeout(() => { statusEl.textContent = ""; statusEl.style.color = ""; }, 6000);
      } catch (e) {
        statusEl.style.color = "rgba(255,160,80,0.9)";
        statusEl.textContent = "⚠️ Network error";
      } finally {
        // Dim if the UI still matches the (possibly reverted) active source
        updateApplyButton();
      }
    });
  }

  // Expose loadDevices so switchCamera() can reload for the new camera.
  reloadCameraInput = loadDevices;

  // Load video device list on page ready.
  // Audio devices are loaded on demand (refresh button) to avoid blocking startup.
  loadDevices();
  updateAudioDeviceRowVisibility();
})();

// Keyboard controls — Arrow = 1 hw step (accelerating), Shift+Arrow = outer-ring speed.
// The browser fires native keydown repeat at ~30–50 Hz which is far faster than
// the camera motor can respond.  We suppress native repeat and drive our own
// PTZ_REPEAT_DELAY / PTZ_REPEAT_INTERVAL loop with the same acceleration curve
// as the inner-ring buttons.
const _heldKeys = new Set();
let _keyDelayTimer   = null;
let _keyRepeatTimer  = null;
let _keyTick         = 0;   // acceleration tick counter, reset on key release

function _clearKeyTimers() {
  if (_keyDelayTimer)  { clearTimeout(_keyDelayTimer);   _keyDelayTimer  = null; }
  if (_keyRepeatTimer) { clearInterval(_keyRepeatTimer); _keyRepeatTimer = null; }
}

document.addEventListener("keydown", (e) => {
  if (!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key)) return;
  e.preventDefault();

  // Ignore browser-generated key-repeat events — we handle our own.
  if (_heldKeys.has(e.key)) return;
  _heldKeys.add(e.key);

  // Shift+Arrow: constant coarse (outer-ring, 5%) speed (no ramp).
  // Arrow alone: starts at the fine (0.5%) step, accelerates to coarse on hold.
  const isLarge = e.shiftKey;
  let evt, sign, getSmall, getLarge;
  switch (e.key) {
    case "ArrowLeft":  evt = "pan";  sign = +1; getSmall = panSmallSteps;  getLarge = panLargeSteps;  break;
    case "ArrowRight": evt = "pan";  sign = -1; getSmall = panSmallSteps;  getLarge = panLargeSteps;  break;
    case "ArrowUp":    evt = "tilt"; sign = +1; getSmall = tiltSmallSteps; getLarge = tiltLargeSteps; break;
    case "ArrowDown":  evt = "tilt"; sign = -1; getSmall = tiltSmallSteps; getLarge = tiltLargeSteps; break;
  }

  function fire() {
    const steps = sign * (isLarge ? getLarge() : ptzAccelSteps(_keyTick, getSmall(), getLarge()));
    socket.emit(evt, { steps, unit: evt === "pan" ? _panHwStep : _tiltHwStep, cameraIndex: activeCamIndex });
    _keyTick++;
  }

  _clearKeyTimers();
  _keyTick = 0;
  fire(); // immediate first step
  _keyDelayTimer = setTimeout(() => {
    _keyRepeatTimer = setInterval(fire, PTZ_REPEAT_INTERVAL);
  }, PTZ_REPEAT_DELAY);
});

document.addEventListener("keyup", (e) => {
  if (!_heldKeys.has(e.key)) return;
  _heldKeys.delete(e.key);
  _clearKeyTimers();
  _keyTick = 0;
});

// ============ STREAMING CONTROLS ============

const streamProtocol = document.getElementById("streamProtocol");
const streamDestination = document.getElementById("streamDestination");
const streamBitrate = document.getElementById("streamBitrate");
const streamResolution = document.getElementById("streamResolution");
const streamFramerate = document.getElementById("streamFramerate");
const streamCodec = document.getElementById("streamCodec");
const streamKeyframeInterval = document.getElementById("streamKeyframeInterval");
// audioEnabledCheckbox, audioSourceRow, audioSourceTypeSelect,
// audioDeviceRow, audioDeviceSelect, refreshAudioDevicesBtn
// are declared before the initCameraInput IIFE above.
const startStreamBtn = document.getElementById("startStream");
const stopStreamBtn = document.getElementById("stopStream");
const streamStatusText = document.getElementById("streamStatusText");
const streamStatusBar = document.getElementById("streamStatus");
const startBtnIcon = document.getElementById("startBtnIcon");
const startBtnText = document.getElementById("startBtnText");
const connectionInfoBox = document.getElementById("connectionInfoBox");
const connectionUrlEl = document.getElementById("connectionUrl");
const connectionInfoExtra = document.getElementById("connectionInfoExtra");
const destinationRow = document.getElementById("destinationRow");
const copyConnectionUrlBtn = document.getElementById("copyConnectionUrl");

const destinationLabel    = document.getElementById("destinationLabel");

// Track streaming state
let isCurrentlyStreaming = false;
// Track device IP for connection info
let deviceLocalIP = null;

// Helper: update the connection info box based on protocol and IP
function updateConnectionInfo(protocol, ip) {
  const resolved   = ip || deviceLocalIP || null;
  const resolvedIP = resolved || "device-ip";
  // No address yet is a state, not an error: say so rather than printing the
  // alternative URLs for an address that does not exist.
  const waiting    = !resolved;
  const waitingNote = `<span style="color:rgba(251,191,36,0.85);font-size:10px">`
    + `Waiting for a network — plug in a cable or join WiFi above, and this fills itself in.`
    + `</span>`;
  // Per-camera path and port — Camera 2 uses /live2, :8892; Camera 1 uses /live, :8891
  const rtspSuffix = activeCamIndex === 2 ? "live2" : "live";
  const srtPort    = activeCamIndex === 2 ? 8892 : 8891;
  if (protocol === "rtsp") {
    connectionInfoBox.style.display = "block";
    destinationRow.style.display = "none";
    connectionUrlEl.textContent = `rtsp://${resolvedIP}:8554/${rtspSuffix}`;
    connectionInfoExtra.innerHTML = waiting ? waitingNote :
      `<span style="color:rgba(255,255,255,0.45);font-size:10px">` +
      `Also: HLS → <code style="font-size:10px">http://${resolvedIP}:8888/${rtspSuffix}</code>` +
      `&nbsp;&nbsp;SRT → <code style="font-size:10px">srt://${resolvedIP}:8890?streamid=read:${rtspSuffix}</code>` +
      `</span>`;
  } else if (protocol === "srt") {
    connectionInfoBox.style.display = "block";
    destinationRow.style.display = "none";
    connectionUrlEl.textContent = `srt://${resolvedIP}:${srtPort}`;
    connectionInfoExtra.innerHTML = waiting ? waitingNote :
      `<span style="color:rgba(255,255,255,0.45);font-size:10px">` +
      `Listener mode — clients connect directly to this device` +
      `</span>`;
  } else {
    // Generic RTMP push — single destination field, no key row
    connectionInfoBox.style.display = "none";
    destinationRow.style.display = "";
    if (destinationLabel) destinationLabel.textContent = "Destination:";
    if (streamDestination) streamDestination.placeholder = "rtmp://server/live/stream";
  }
}

// Copy connection URL to clipboard
if (copyConnectionUrlBtn) {
  copyConnectionUrlBtn.addEventListener("click", () => {
    const url = connectionUrlEl ? connectionUrlEl.textContent.trim() : "";
    if (!url) return;

    const showFeedback = (ok) => {
      copyConnectionUrlBtn.textContent = ok ? "✅ Copied!" : "❌ Failed";
      setTimeout(() => { copyConnectionUrlBtn.textContent = "📋"; }, 1500);
    };

    const execFallback = () => {
      try {
        const ta = document.createElement("textarea");
        ta.value = url;
        ta.style.cssText = "position:fixed;opacity:0;pointer-events:none;";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        showFeedback(ok);
      } catch (e) {
        showFeedback(false);
      }
    };

    // navigator.clipboard requires a secure context (HTTPS/localhost).
    // The admin UI is served over HTTP so fall back to execCommand directly.
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(url).then(() => showFeedback(true)).catch(execFallback);
    } else {
      execFallback();
    }
  });
}


// Initialize connection info box on page load with the default protocol selection
updateConnectionInfo(streamProtocol.value, deviceLocalIP);

// Helper to update stream status display
const streamServerHeaderStatus = document.getElementById("streamServerHeaderStatus");
function setStreamStatus(state, text) {
  streamStatusBar.className = "stream-status-bar";
  let headerBadge = "";
  switch (state) {
    case "idle":
      streamStatusBar.classList.add("status-idle");
      streamStatusText.textContent = "⏹ " + text;
      headerBadge = "⚫ Offline";
      break;
    case "starting":
      streamStatusBar.classList.add("status-starting");
      streamStatusText.textContent = "⏳ " + text;
      headerBadge = "⏳ Starting…";
      break;
    case "stopping":
      streamStatusBar.classList.add("status-stopping");
      streamStatusText.textContent = "⏳ " + text;
      headerBadge = "⏳ Stopping…";
      break;
    case "live":
      streamStatusBar.classList.add("status-live");
      streamStatusText.textContent = "🟢 " + text;
      headerBadge = "🟢 LIVE";
      break;
    case "error":
      streamStatusBar.classList.add("status-error");
      streamStatusText.textContent = "⚠️ " + text;
      headerBadge = "⚠️ Error";
      break;
  }
  if (streamServerHeaderStatus) streamServerHeaderStatus.textContent = headerBadge;
}

// Update UI when protocol changes
streamProtocol.addEventListener("change", () => {
  const protocol = streamProtocol.value;
  updateConnectionInfo(protocol, deviceLocalIP);

  // H.265 is incompatible with RTMP (FLV container only supports H.264)
  const h265Option = streamCodec.querySelector('option[value="h265"]');
  if (protocol === "rtmp") {
    h265Option.disabled = true;
    if (streamCodec.value === "h265") {
      streamCodec.value = "h264";
      // Sync the custom dropdown label AND option highlight back to H.264
      updateCustomDropdownDisplay(streamCodec);
    }
  } else {
    h265Option.disabled = false;
  }

  // Update protocol custom dropdown display
  updateCustomDropdownDisplay(streamProtocol);

  // A saved config can still hold an Output Mode this plan no longer includes,
  // so re-check the note and the Start button on every switch.
  applyProtocolLocks();
  if (!isCurrentlyStreaming) startStreamBtn.disabled = !canStartStream();
});

// Start/Restart stream
startStreamBtn.addEventListener("click", async () => {
  // Check if currently streaming (button shows "Restart")
  const isRestart = !stopStreamBtn.disabled;

  // Disable both buttons immediately during transition
  startStreamBtn.disabled = true;
  stopStreamBtn.disabled = true;

  // Parse "1920x1080" → { width: 1920, height: 1080 }
  const [resW, resH] = (streamResolution.value || "1920x1080").split("x").map((n) => parseInt(n, 10));

  // YouTube and Facebook are set up under Stream Destinations (restreamed by
  // DigitalPool), so Output Mode only holds the manual choices.
  const effectiveProtocol = streamProtocol.value;
  const effectiveDestination = streamDestination.value;

  if (isRestart) {
    console.log("Restarting stream...");
    // Let the server handle the full stop→start cycle atomically.
    // The browser stays on "Restarting…" the whole time; no intermediate
    // MJPEG preview is opened, so there's no double-stream issue.
    const config = {
      protocol: effectiveProtocol,
      destination: effectiveDestination,
      bitrate: parseInt(streamBitrate.value),
      audioEnabled: audioEnabledCheckbox.checked,
      audioSource: audioSourceTypeSelect ? audioSourceTypeSelect.value : "video",
      audioDevice: currentAudioDevice(),
      audioFilter: audioFilterCheckbox ? audioFilterCheckbox.checked : true,
      audioFilterStrength: currentAudioFilterStrength(),
      width: resW,
      height: resH,
      framerate: parseInt(streamFramerate.value),
      codec: streamCodec.value,
      keyframeInterval: parseFloat(streamKeyframeInterval.value),
      // flip settings are NOT included here — they are persisted independently
      // via saveFlipConfig() → POST /api/stream/config, so the server always has
      // the current value in streamConfig. Sending them here would cause a race
      // condition on initial page load (checkbox not yet restored) that overwrites
      // a saved flip=true with false.
    };
    console.log("Restarting stream with config:", config);
    socket.emit("restartStream", { ...config, cameraIndex: activeCamIndex });
  } else {
    // Normal start
    const config = {
      protocol: effectiveProtocol,
      destination: effectiveDestination,
      bitrate: parseInt(streamBitrate.value),
      audioEnabled: audioEnabledCheckbox.checked,
      audioSource: audioSourceTypeSelect ? audioSourceTypeSelect.value : "video",
      audioDevice: currentAudioDevice(),
      audioFilter: audioFilterCheckbox ? audioFilterCheckbox.checked : true,
      audioFilterStrength: currentAudioFilterStrength(),
      width: resW,
      height: resH,
      framerate: parseInt(streamFramerate.value),
      codec: streamCodec.value,
      keyframeInterval: parseFloat(streamKeyframeInterval.value),
      // flip settings omitted — server uses its persisted streamConfig values
    };
    console.log("Starting stream with config:", config);
    socket.emit("startStream", { ...config, cameraIndex: activeCamIndex });
  }
});

// Stop stream
stopStreamBtn.addEventListener("click", () => {
  console.log("Stopping stream");
  startStreamBtn.disabled = true;
  stopStreamBtn.disabled = true;
  socket.emit("stopStream", { cameraIndex: activeCamIndex });
});

// Stream result handler
socket.on("streamResult", (result) => {
  console.log("Stream result:", result);
  if (!result.success) {
    alert(`Stream error: ${result.error}`);
    // A subscription refusal is not a stream error the operator can retry out
    // of — pull the current status so the banner explains why, and leave the
    // button disabled rather than inviting another doomed attempt.
    if (result.subscriptionRequired || result.packageRequired) {
      if (result.subscriptionRequired) subscriptionOk = false;
      fetch("/api/subscription/status")
        .then((r) => r.json())
        .then(applySubscriptionStatus)
        .catch(() => {});
    }
    startStreamBtn.disabled = !canStartStream();
    stopStreamBtn.disabled = true;
    setStreamStatus("error", "Stream Error");
  }
});

// Server-pushed subscription changes (a scheduled check flipped the state).
socket.on("subscriptionStatus", (status) => {
  console.log("Subscription status:", status);
  applySubscriptionStatus(status);
});

// Idle preview refresh — server killed the preview, reconnect with updated settings
socket.on("refreshIdlePreview", (data) => {
  // Only act if this event is for the currently-active camera (or no cameraIndex = broadcast)
  const evtCam = data?.cameraIndex || 1;
  if (evtCam !== activeCamIndex) return;

  if (!isCurrentlyStreaming) {
    console.log(`🔄 [Cam${evtCam}] Refreshing idle preview for overlay changes...`);
    const previewStatus = document.getElementById("overlayPreviewStatus");
    if (previewStatus) {
      previewStatus.textContent = "🔄 Updating preview…";
      previewStatus.style.display = "block";
    }
    const previewPath = activeCamIndex === 2 ? "preview2" : "preview";
    setTimeout(() => {
      switchToWebRTCPreview(previewPath, () => {
        if (previewStatus) previewStatus.style.display = "none";
      });
    }, 400);
  }
});

// previewRefreshNeeded is no longer emitted by the server — preview reconnects
// automatically via the "refreshIdlePreview" event once the idle preview port
// is confirmed ready.  Handler removed.

// Stream status updates
socket.on("streamStatus", (status) => {
  // Always update per-camera tab status dot
  if (status.cameraIndex) {
    updateCameraTabStatus(status.cameraIndex, status.isStreaming);
  }
  // Only update the main UI for the active camera
  if (status.cameraIndex && status.cameraIndex !== activeCamIndex) return;

  console.log(`Stream status [Cam${status.cameraIndex || 1}]:`, status);
  isCurrentlyStreaming = status.isStreaming;

  // Update preview source indicator
  const previewIndicator = document.getElementById("previewSourceIndicator");
  if (previewIndicator) {
    if (status.isStreaming) {
      previewIndicator.textContent = "📡 Live Stream Preview";
      previewIndicator.style.display = "block";
      previewIndicator.style.background = "rgba(18, 199, 255, 0.9)";
    } else {
      previewIndicator.textContent = "📹 Raw Camera View";
      previewIndicator.style.display = "block";
      previewIndicator.style.background = "rgba(139, 92, 246, 0.9)";
    }
  }

  // Hide "needs restart" banner when stream is (re)starting
  if (status.status === "starting" || status.status === "preparing") {
    overlayNeedsRestart.style.display = "none";
  }

  // Handle granular statuses
  if (status.status === "restarting") {
    startStreamBtn.disabled = true;
    stopStreamBtn.disabled = true;
    setStreamStatus("starting", "Restarting Stream...");
    // Cancel the existing TCP preview img RIGHT NOW so that when GStreamer
    // dies and the HTTP response ends, the img's onerror retry logic does
    // NOT open a new /video/tcp-preview connection during the restart.
    cancelCurrentPreviewImg();
    // Also discard any queued preview-switch timers.
    if (_tcpPreviewTimeout) { clearTimeout(_tcpPreviewTimeout); _tcpPreviewTimeout = null; }
    if (_mjpegPreviewTimeout) { clearTimeout(_mjpegPreviewTimeout); _mjpegPreviewTimeout = null; }
    return;
  }

  if (status.status === "starting") {
    startStreamBtn.disabled = true;
    stopStreamBtn.disabled = true;
    setStreamStatus("starting", "Starting Stream...");
    return;
  }

  if (status.status === "preparing") {
    startStreamBtn.disabled = true;
    stopStreamBtn.disabled = true;
    setStreamStatus("starting", "Preparing Stream...");
    return;
  }

  if (status.status === "stopping") {
    startStreamBtn.disabled = true;
    stopStreamBtn.disabled = true;
    setStreamStatus("stopping", "Stopping Stream...");
    return;
  }

  if (status.isStreaming) {
    // Change Start button to Restart button
    startStreamBtn.disabled = false;
    startBtnIcon.textContent = "🔄";
    startBtnText.textContent = "Restart";
    startStreamBtn.classList.remove("btn-start");
    startStreamBtn.classList.add("btn-restart");

    stopStreamBtn.disabled = false;
    const liveProtocol = status.config?.protocol || "rtsp";
    const liveLabel = liveProtocol === "rtsp" ? "RTSP Server" : liveProtocol === "srt" ? "SRT Server" : "RTMP Push";
    setStreamStatus("live", `Streaming LIVE — ${liveLabel}`);

    // Update connection info with actual IP from server status.
    // Only trust the server IP if it isn't the WiFi hotspot address —
    // clients must connect over Ethernet/WiFi, never the AP subnet.
    if (status.localIP && status.localIP !== AP_IP) deviceLocalIP = status.localIP;
    // Render the full box (main URL + HLS/SRT extras) from the resolved IP so
    // every line stays in sync, then let the server's URL override the main line.
    updateConnectionInfo(liveProtocol, deviceLocalIP);
    if (status.connectionUrl && !status.connectionUrl.includes(AP_IP) && connectionUrlEl) {
      connectionUrlEl.textContent = status.connectionUrl;
    }

    // Switch to WebRTC "live" preview when streaming.
    // Cancel any stale pending switch first so we never queue two connections.
    if (_tcpPreviewTimeout)   { clearTimeout(_tcpPreviewTimeout);   _tcpPreviewTimeout   = null; }
    if (_mjpegPreviewTimeout) { clearTimeout(_mjpegPreviewTimeout); _mjpegPreviewTimeout = null; }
    if (_webrtcRetryTimer)    { clearTimeout(_webrtcRetryTimer);    _webrtcRetryTimer    = null; }
    _tcpPreviewTimeout = setTimeout(() => {
      _tcpPreviewTimeout = null;
      // Use the active camera's preview tee branch
      const _livePath = activeCamIndex === 2 ? "preview2" : "preview";
      switchToWebRTCPreview(_livePath);
    }, 2000); // 2 s grace period for GStreamer + MediaMTX to start publishing
  } else {
    // Change Restart button back to Start button
    // Registration + subscription gate: keep disabled until both are satisfied
    startStreamBtn.disabled = !canStartStream();
    startBtnIcon.textContent = "▶";
    startBtnText.textContent = "Start";
    startStreamBtn.classList.remove("btn-restart");
    startStreamBtn.classList.add("btn-start");

    stopStreamBtn.disabled = true;
    setStreamStatus("idle", "Not Streaming");
    overlayNeedsRestart.style.display = "none";

    // Switch back to WebRTC "preview" path when the stream stops.
    // Cancel any stale pending switch that might be in-flight.
    if (_tcpPreviewTimeout)   { clearTimeout(_tcpPreviewTimeout);   _tcpPreviewTimeout   = null; }
    if (_mjpegPreviewTimeout) { clearTimeout(_mjpegPreviewTimeout); _mjpegPreviewTimeout = null; }
    if (_webrtcRetryTimer)    { clearTimeout(_webrtcRetryTimer);    _webrtcRetryTimer    = null; }
    _mjpegPreviewTimeout = setTimeout(() => {
      _mjpegPreviewTimeout = null;
      const _idlePath = activeCamIndex === 2 ? "preview2" : "preview";
      switchToWebRTCPreview(_idlePath); // idle camera feed via WHEP
    }, 500);
  }
});

// Stream error handler
socket.on("streamError", (data) => {
  console.error("Stream error:", data.error);
  // Only show error status if stream is not running
  // (some "errors" are just informational messages)
  if (!stopStreamBtn.disabled) {
    // Stream is not running, so this is a real error
    setStreamStatus("error", "Stream Error");
  }
});

// Get initial stream status on connect (for both cameras)
socket.on("connect", () => {
  socket.emit("getStreamStatus", { cameraIndex: 1 });
  socket.emit("getStreamStatus", { cameraIndex: 2 });
});

// ============ OVERLAY CONTROLS ============

const overlayEnabled = document.getElementById("overlayEnabled");
const overlayType = document.getElementById("overlayType");
const urlOverlayOptions = document.getElementById("urlOverlayOptions");
const overlayText = document.getElementById("overlayText");
const showTimestamp = document.getElementById("showTimestamp");
const overlayUrl = document.getElementById("overlayUrl");
const overlaySelect = document.getElementById("overlaySelect");
const overlayUrlRow = document.getElementById("overlayUrlRow");
const timestampPosition = document.getElementById("timestampPosition");
const timestampFormat = document.getElementById("timestampFormat");
const titlePosition = document.getElementById("titlePosition");
// Per-element formatting controls
const titleFontSize = document.getElementById("titleFontSize");
const titleColor = document.getElementById("titleColor");
const titleBackground = document.getElementById("titleBackground");
const timestampFontSize = document.getElementById("timestampFontSize");
const timestampColor = document.getElementById("timestampColor");
const timestampBackground = document.getElementById("timestampBackground");
// Hidden backward-compat fields (synced from per-element values)
const overlayFontSize = document.getElementById("overlayFontSize");
const overlayColor = document.getElementById("overlayColor");
const overlayBackground = document.getElementById("overlayBackground");
const remoteOverlayEnabled = document.getElementById("remoteOverlayEnabled");
const overlayZoom = document.getElementById("overlayZoom");
const overlayZoomValue = document.getElementById("overlayZoomValue");
const titleOptions = document.getElementById("titleOptions");
const timestampOptions = document.getElementById("timestampOptions");
const titleFormatToggle = document.getElementById("titleFormatToggle");
const timestampFormatToggle = document.getElementById("timestampFormatToggle");
const overlayNeedsRestart = document.getElementById("overlayNeedsRestart");

// The overlay status banner (one slot, two messages) reflects whether a change
// applies live while streaming:
//   • Remote overlay content (URL/zoom) is reloaded live by the streaming pipeline
//     (gst-overlay-pipeline.py polls the PNG mtime), so we show a transient
//     "Updating overlay now…" and auto-dismiss it.
//   • Text/timestamp elements are baked into the GStreamer pipeline at stream start,
//     and toggling the remote overlay on/off changes whether the overlay element
//     exists at all — those only take effect on restart, so we show a persistent
//     "Restart stream…" warning.
let _overlayUpdatingHideTimer = null;
function showOverlayUpdating() {
  if (!overlayNeedsRestart) return;
  clearTimeout(_overlayUpdatingHideTimer);
  overlayNeedsRestart.textContent = "🔄 Updating overlay now…";
  overlayNeedsRestart.className = "overlay-preview-status";
  overlayNeedsRestart.style.display = "";
  _overlayUpdatingHideTimer = setTimeout(() => {
    overlayNeedsRestart.style.display = "none";
  }, 2500);
}
function showOverlayNeedsRestart() {
  if (!overlayNeedsRestart) return;
  clearTimeout(_overlayUpdatingHideTimer); // keep the warning visible; don't auto-hide
  overlayNeedsRestart.textContent = "⚠️ Restart stream to apply this overlay change";
  overlayNeedsRestart.className = "overlay-needs-restart";
  overlayNeedsRestart.style.display = "";
}

// Initialize custom dropdowns for ALL select elements
console.log("🎨 Initializing custom dropdowns...");

// Overlay position dropdowns
createCustomDropdown(timestampPosition);
createCustomDropdown(titlePosition);

// Per-element style dropdowns
createCustomDropdown(titleColor);
createCustomDropdown(titleBackground);
createCustomDropdown(timestampColor);
createCustomDropdown(timestampBackground);


// Stream control dropdowns
createCustomDropdown(streamProtocol);
createCustomDropdown(streamResolution);
createCustomDropdown(streamBitrate);
createCustomDropdown(streamFramerate);
createCustomDropdown(streamCodec);

// Camera control dropdowns
const exposureAutoSelect = document.getElementById("exposureAuto");
if (exposureAutoSelect) {
  createCustomDropdown(exposureAutoSelect);
}
for (const id of ["ptzMode", "focusMode"]) {
  const el = document.getElementById(id);
  if (el) createCustomDropdown(el);
}

console.log("✅ Custom dropdowns initialized");

console.log("🚀 app.js loaded!");

// Video preview switching functions
let hlsPlayer = null;

// Pending preview-switch timeout handles — only one should ever be queued at a time.
let _tcpPreviewTimeout   = null;
let _mjpegPreviewTimeout = null;
let _webrtcRetryTimer    = null;   // retry timer when WHEP publisher not yet ready

// Active WebRTC peer connection for the admin preview (null when closed)
let _webrtcPc = null;

// Snapshot polling state
let _snapshotPollActive = false;
let _snapshotBlobUrl    = null;

/**
 * Stop snapshot polling, close any active WebRTC session, and cancel any
 * in-flight preview img/video elements.
 * Call this before any operation that will replace or restart the stream.
 */
function cancelCurrentPreviewImg() {
  // Stop snapshot polling immediately
  _snapshotPollActive = false;
  if (_snapshotBlobUrl) { URL.revokeObjectURL(_snapshotBlobUrl); _snapshotBlobUrl = null; }
  const lowBwLabel = document.getElementById("lowBwLabel");
  if (lowBwLabel) lowBwLabel.style.display = "none";

  // Cancel any pending WebRTC retry
  if (_webrtcRetryTimer) { clearTimeout(_webrtcRetryTimer); _webrtcRetryTimer = null; }
  // Close the active RTCPeerConnection (idempotent — safe to call if null)
  if (_webrtcPc) { _webrtcPc.close(); _webrtcPc = null; }

  for (const id of ["videoStream", "videoStreamNew"]) {
    const el = document.getElementById(id);
    if (el) {
      el._cancelled = true;
      if (el.tagName === "VIDEO") { el.pause(); el.src = ""; el.srcObject = null; }
      else el.src = "";
      el.remove();
    }
  }
}

// Snapshot-fallback poll interval (seconds). Used when WebRTC preview can't
// connect and we fall back to periodic JPEG snapshots.
const SNAPSHOT_FALLBACK_SECS = 3;

/**
 * Snapshot-fallback preview — polls /video/snapshot on a fixed interval instead
 * of opening a continuous MJPEG/HLS stream.  One HTTP request per interval;
 * ~5–15 KB per frame vs. ~60–200 KB/s for a continuous stream.  Reached only as
 * a last resort when WebRTC fails to connect after repeated attempts.
 * Works in both idle (GStreamer idle preview) and streaming (port 8555) states.
 */
function switchToSnapshotPreview() {
  console.log("🔄 Switching to snapshot fallback preview...");
  cancelCurrentPreviewImg(); // tears down any existing MJPEG/HLS/snapshot

  const container = document.querySelector(".video-container");
  const img = document.createElement("img");
  img.id = "videoStream";
  img.alt = "Camera Preview";
  img.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;background:#000";
  container.insertBefore(img, container.firstChild);

  _snapshotPollActive = true;

  const lowBwLabel = document.getElementById("lowBwLabel");
  if (lowBwLabel) lowBwLabel.style.display = "inline";

  async function fetchNext() {
    if (!_snapshotPollActive) return;

    try {
      const resp = await fetch("/video/snapshot?t=" + Date.now());
      if (resp.ok) {
        const blob = await resp.blob();
        if (!_snapshotPollActive) { URL.revokeObjectURL(URL.createObjectURL(blob)); return; }
        const url = URL.createObjectURL(blob);
        if (_snapshotBlobUrl) URL.revokeObjectURL(_snapshotBlobUrl);
        _snapshotBlobUrl = url;
        const el = document.getElementById("videoStream");
        if (el && !el._cancelled) el.src = url;
      }
    } catch (e) {
      // Network error — silently retry on the next interval
      console.warn("📸 Snapshot fetch failed:", e.message);
    }

    if (!_snapshotPollActive) return;
    setTimeout(fetchNext, SNAPSHOT_FALLBACK_SECS * 1000);
  }

  fetchNext(); // immediate first frame, then recurring
}

/**
 * Switch the preview area to a WebRTC stream delivered via MediaMTX WHEP.
 *
 * @param {string}   streamPath  - MediaMTX path: "preview" (idle) or "live" (streaming)
 * @param {Function} [onConnected] - called once the first video frame arrives
 * @param {number}   [_attempt=0]  - internal retry counter (do not pass from call sites)
 */
async function switchToWebRTCPreview(streamPath, onConnected, _attempt = 0) {
  console.log(`🔄 Switching to WebRTC preview (path="${streamPath}", attempt=${_attempt})...`);

  // Tear down everything that might currently own the preview area
  cancelCurrentPreviewImg();

  const container = document.querySelector(".video-container");

  // Create the <video> element that will host the WebRTC stream
  const video = document.createElement("video");
  video.id        = "videoStream";
  video.dataset.webrtc = "1";
  video.muted     = true;
  video.autoplay  = true;
  video.playsInline = true;
  video.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;background:#000";
  container.insertBefore(video, container.firstChild);

  // Notify caller when the first frame actually appears
  video.addEventListener("playing", function onPlaying() {
    video.removeEventListener("playing", onPlaying);
    if (typeof onConnected === "function") { onConnected(); onConnected = null; }
  }, { once: true });

  // Build the RTCPeerConnection (no STUN/TURN needed on a local network)
  const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
  _webrtcPc = pc;

  // WHEP role is "viewer" — video-only receive transceiver.
  // The preview path (rtmp://localhost:1935/preview) carries H264 video only —
  // no audio track.  Adding an audio transceiver causes the browser SDP to
  // include an m=audio section that MediaMTX cannot satisfy, which causes it
  // to ECONNRESET the WHEP connection instead of returning a 201 answer.
  pc.addTransceiver("video", { direction: "recvonly" });

  // Attach incoming media tracks to the <video> element
  pc.ontrack = (evt) => {
    if (evt.streams && evt.streams[0]) video.srcObject = evt.streams[0];
  };

  // Auto-reconnect if the ICE connection breaks unexpectedly
  pc.addEventListener("iceconnectionstatechange", () => {
    if (pc !== _webrtcPc) return; // stale connection
    if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "disconnected") {
      console.warn(`⚠️ WebRTC "${streamPath}" ICE ${pc.iceConnectionState} — reconnecting in 3 s`);
      _webrtcRetryTimer = setTimeout(() => switchToWebRTCPreview(streamPath, null, 0), 3000);
    }
  });

  // Create SDP offer and set it as the local description
  let offer;
  try {
    offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
  } catch (err) {
    console.error("❌ WebRTC createOffer failed:", err);
    if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
    return;
  }

  // Wait for ICE gathering to reach "complete" (or 5 s timeout).
  // Do NOT use { once: true } — icegatheringstatechange fires multiple times:
  //   new → gathering → complete
  // Using once resolves on the first event (new→gathering) and sends an SDP
  // offer with no candidates.  MediaMTX has no address to send video to, and
  // since we send no PATCH trickle-ICE requests, the session never connects.
  await new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") { resolve(); return; }
    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") {
        pc.removeEventListener("icegatheringstatechange", onStateChange);
        resolve();
      }
    };
    pc.addEventListener("icegatheringstatechange", onStateChange);
    setTimeout(() => { pc.removeEventListener("icegatheringstatechange", onStateChange); resolve(); }, 5000);
  });

  // Determine the best WHEP URL for this access scenario:
  //
  // • LAN / hotspot / direct NetBird:
  //     whep-base returns the device IP matching this connection (e.g. 192.168.1.81 or
  //     192.168.50.1 or NetBird IP). That host matches window.location.hostname, so the
  //     browser can reach MediaMTX port 8889 directly — no CORS or mixed-content issues.
  //
  // • Reverse proxy (cameras.digitalpool.com/camera/home-1):
  //     whep-base returns the NetBird IP but the page origin is cameras.digitalpool.com.
  //     The browser cannot make a cross-origin or HTTP→HTTPS mixed-content request to
  //     that IP, so we route through the Express WHEP proxy (/api/whep/<path>) which
  //     forwards to MediaMTX on localhost.
  //     The actual media UDP still flows directly over NetBird via the ICE candidates
  //     advertised in the SDP answer — only the signaling goes through the proxy.

  let whepBase = null; // null → fall back to proxy
  try {
    const baseRes = await fetch("/api/stream/whep-base");
    if (baseRes.ok) {
      const data = await baseRes.json();
      if (data.whepBase) whepBase = data.whepBase;
    }
  } catch (_) { /* network error — proxy fallback */ }

  // Use the Express proxy if the whepBase host differs from the page host
  // (different host = reverse proxy scenario where direct access is blocked).
  const whepHost = whepBase ? new URL(whepBase).hostname : null;
  const useProxy = !whepHost || (whepHost !== window.location.hostname);
  // ── WHEP signaling: Socket.IO relay (proxy path) or direct fetch ───────────
  //
  // When accessed via a reverse proxy (NetBird), the Express HTTP WHEP proxy
  // (/api/whep/*) times out because the proxy closes idle HTTP connections before
  // MediaMTX finishes SDP negotiation.  Relaying the offer over the already-open
  // Socket.IO WebSocket avoids this — the WS connection stays alive through
  // the reverse proxy with no request timeout.
  //
  // Direct path (same-host LAN / hotspot / direct NetBird): plain fetch to
  // MediaMTX port 8889 — no proxy involved, no timeout concern.

  let sdpAnswer;

  if (useProxy) {
    // ── Socket.IO relay ───────────────────────────────────────────────────────
    console.log(`📡 WHEP signaling via Socket.IO relay (proxy path, stream="${streamPath}")`);

    const whepResult = await new Promise((resolve) => {
      // One-time listener — the server always emits exactly one "whep-answer"
      // per "whep-offer" it receives, so this is safe even if another session
      // is later initiated (it creates a fresh promise + listener).
      socket.once("whep-answer", resolve);
      socket.emit("whep-offer", { streamPath, sdp: pc.localDescription.sdp });
    });

    if (whepResult.error) {
      console.error(`❌ WHEP socket relay error: ${whepResult.error}`);
      if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
      if (_attempt < 12) {
        const delay = Math.min(1000 + _attempt * 500, 4000);
        console.log(`⏳ WHEP "${streamPath}" relay failed — retry ${_attempt + 1}/12 in ${delay} ms`);
        _webrtcRetryTimer = setTimeout(() => switchToWebRTCPreview(streamPath, onConnected, _attempt + 1), delay);
      } else {
        console.warn(`❌ WebRTC "${streamPath}" gave up after 12 attempts — falling back to snapshot`);
        switchToSnapshotPreview();
      }
      return;
    }

    if (whepResult.status === 404 || whepResult.status === 503) {
      if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
      if (_attempt < 12) {
        const delay = Math.min(1000 + _attempt * 500, 4000);
        console.log(`⏳ WHEP "${streamPath}" not ready (HTTP ${whepResult.status}) — retry ${_attempt + 1}/12 in ${delay} ms`);
        _webrtcRetryTimer = setTimeout(() => switchToWebRTCPreview(streamPath, onConnected, _attempt + 1), delay);
      } else {
        console.warn(`❌ WebRTC "${streamPath}" gave up after 12 attempts — falling back to snapshot`);
        switchToSnapshotPreview();
      }
      return;
    }

    if (!whepResult.status || whepResult.status < 200 || whepResult.status >= 300) {
      console.error(`❌ WHEP "${streamPath}" unexpected HTTP ${whepResult.status}`);
      if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
      return;
    }

    sdpAnswer = whepResult.sdp;

  } else {
    // ── Direct fetch — same host, MediaMTX port 8889 reachable ──────────────
    const whepUrl = `${whepBase}/${streamPath}/whep`;
    console.log(`📡 WHEP URL: ${whepUrl} (direct, base: ${whepBase})`);

    let whepRes;
    try {
      whepRes = await fetch(whepUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription.sdp,
      });
    } catch (err) {
      console.error("❌ WHEP POST network error:", err);
      if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
      return;
    }

    // 404/503 = publisher not yet pushing to MediaMTX — retry with back-off
    if (whepRes.status === 404 || whepRes.status === 503) {
      if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
      if (_attempt < 12) {
        const delay = Math.min(1000 + _attempt * 500, 4000);
        console.log(`⏳ WHEP "${streamPath}" not ready (HTTP ${whepRes.status}) — retry ${_attempt + 1}/12 in ${delay} ms`);
        _webrtcRetryTimer = setTimeout(() => switchToWebRTCPreview(streamPath, onConnected, _attempt + 1), delay);
      } else {
        console.warn(`❌ WebRTC "${streamPath}" gave up after 12 attempts — falling back to snapshot`);
        switchToSnapshotPreview();
      }
      return;
    }

    if (!whepRes.ok) {
      console.error(`❌ WHEP "${streamPath}" unexpected HTTP ${whepRes.status}`);
      if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
      return;
    }

    sdpAnswer = await whepRes.text();
  }

  // Apply the SDP answer returned by MediaMTX
  try {
    await pc.setRemoteDescription({ type: "answer", sdp: sdpAnswer });
    console.log(`✅ WebRTC "${streamPath}" negotiation complete — waiting for first frame`);
  } catch (err) {
    console.error("❌ setRemoteDescription failed:", err);
    if (_webrtcPc === pc) { pc.close(); _webrtcPc = null; }
  }
}

/**
 * Switch the preview area to the live HLS stream served by MediaMTX.
 * Falls back to TCP MJPEG (port 8555) if HLS is unavailable (e.g. SRT mode).
 */
function switchToHLSPreview() {
  console.log("🔄 Switching to HLS live preview...");
  const container = document.querySelector(".video-container");

  _snapshotPollActive = false; // stop idle snapshot polling
  cancelCurrentPreviewImg();
  if (hlsPlayer) { hlsPlayer.destroy(); hlsPlayer = null; }

  const oldElement = document.getElementById("videoStream");
  if (oldElement) {
    if (oldElement.tagName === "VIDEO") { oldElement.pause(); oldElement.src = ""; }
    oldElement.remove();
  }

  const hlsUrl = "/video/hls-live/index.m3u8";

  // Create <video> element to host the HLS stream
  const video = document.createElement("video");
  video.id = "videoStream";
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;background:#000";
  container.insertBefore(video, container.firstChild);

  // Fall back to TCP MJPEG if HLS doesn't load within 8 seconds
  let hlsLoaded = false;
  const fallbackTimer = setTimeout(() => {
    if (!hlsLoaded) {
      console.warn("⏱️ HLS timed out — falling back to TCP MJPEG preview");
      if (hlsPlayer) { hlsPlayer.destroy(); hlsPlayer = null; }
      video.remove();
      _switchToTCPMJPEG(container);
    }
  }, 8000);

  function onHlsReady() {
    hlsLoaded = true;
    clearTimeout(fallbackTimer);
    video.play().catch(() => {});
    console.log("✅ HLS live preview playing");

    // On slow connections the player drifts behind the live edge.
    // Every 3 s check; if we're more than 5 s behind, snap back to live.
    const liveEdgeInterval = setInterval(() => {
      if (!hlsPlayer) { clearInterval(liveEdgeInterval); return; }
      const target = hlsPlayer.liveSyncPosition;
      if (target != null && video.currentTime < target - 5) {
        console.log(`🔄 Snapping to live edge (${(target - video.currentTime).toFixed(1)}s behind)`);
        video.currentTime = target;
      }
    }, 3000);
    // Attach so the error handler can clear it
    video._liveEdgeInterval = liveEdgeInterval;
  }

  if (typeof Hls !== "undefined" && Hls.isSupported()) {
    hlsPlayer = new Hls({
      lowLatencyMode:            true,
      backBufferLength:          4,
      maxBufferLength:           8,
      liveSyncDurationCount:     2,
      liveMaxLatencyDurationCount: 5,
    });
    hlsPlayer.loadSource(hlsUrl);
    hlsPlayer.attachMedia(video);
    hlsPlayer.on(Hls.Events.MANIFEST_PARSED, onHlsReady);
    hlsPlayer.on(Hls.Events.ERROR, (_evt, data) => {
      if (data.fatal) {
        console.error("❌ HLS fatal error:", data.details, "— falling back to TCP MJPEG");
        clearTimeout(fallbackTimer);
        if (video._liveEdgeInterval) clearInterval(video._liveEdgeInterval);
        hlsPlayer.destroy(); hlsPlayer = null;
        video.remove();
        _switchToTCPMJPEG(container);
      }
    });
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    // Native HLS (Safari / iOS)
    video.src = hlsUrl;
    video.addEventListener("loadedmetadata", onHlsReady, { once: true });
  } else {
    // No HLS support at all — go straight to TCP MJPEG
    clearTimeout(fallbackTimer);
    video.remove();
    _switchToTCPMJPEG(container);
  }
}

/**
 * TCP MJPEG fallback — used when HLS is unavailable (SRT mode, or MediaMTX not ready).
 * Connects to the GStreamer tcpserversink on port 8555 via the /video/tcp-preview proxy.
 */
function _switchToTCPMJPEG(container) {
  console.log("🔄 Using TCP MJPEG fallback preview...");
  const img = document.createElement("img");
  img.id = "videoStream";
  img.alt = "Camera Stream";
  img.style.cssText = "width:100%;height:100%;object-fit:contain;display:block";
  img.src = "/video/tcp-preview?t=" + Date.now();

  let retryCount = 0;
  img.onerror = function() {
    if (img._cancelled) return;
    retryCount++;
    if (retryCount < 5) {
      setTimeout(() => {
        if (img._cancelled) return;
        img.src = "/video/tcp-preview?t=" + Date.now();
      }, 1000);
    } else {
      console.error("❌ TCP MJPEG preview failed after 5 retries");
    }
  };
  img.onload = () => console.log("✅ TCP MJPEG preview loaded");

  container.insertBefore(img, container.firstChild);
}

/**
 * Idle MJPEG preview — connects to /video/stream (1 fps GStreamer pipeline).
 * Streams continuously as multipart/x-mixed-replace; the browser renders each
 * JPEG as it arrives. Reduced to 1 fps so the TCP buffer stays tiny even on
 * slow/remote connections, preventing the runaway lag that occurred at 5 fps.
 */
function switchToMJPEGPreview(onLoaded) {
  console.log("🔄 Switching to idle MJPEG preview (1 fps)...");
  const container = document.querySelector(".video-container");
  const oldElement = document.getElementById("videoStream");

  // Tear down HLS player if stream just stopped
  if (hlsPlayer) {
    if (oldElement && oldElement._liveEdgeInterval) clearInterval(oldElement._liveEdgeInterval);
    hlsPlayer.destroy();
    hlsPlayer = null;
  }

  // Tear down any live <video> or stale elements
  if (oldElement) {
    if (oldElement.tagName === "VIDEO") { oldElement.pause(); oldElement.src = ""; }
    else { oldElement._cancelled = true; oldElement.src = ""; }
    oldElement.remove();
  }
  const staleNew = document.getElementById("videoStreamNew");
  if (staleNew) {
    staleNew._cancelled = true;
    if (staleNew.tagName === "VIDEO") { staleNew.pause(); staleNew.src = ""; }
    else staleNew.src = "";
    staleNew.remove();
  }

  const overlaysEnabled = overlayEnabled.checked || showTimestamp.checked || remoteOverlayEnabled.checked;
  const img = document.createElement("img");
  img.id = "videoStream";
  img.alt = "Camera Stream";
  img.style.cssText = "width:100%;height:100%;object-fit:contain;display:block";
  img.src = `/video/stream?overlays=${overlaysEnabled}&t=${Date.now()}`;

  let retryCount = 0;
  img.onerror = function() {
    if (img._cancelled) return;
    retryCount++;
    if (retryCount < 10) {
      setTimeout(() => {
        if (img._cancelled) return;
        img.src = `/video/stream?overlays=${overlaysEnabled}&t=${Date.now()}`;
      }, 1000);
    } else {
      console.error("❌ Idle MJPEG preview failed after 10 retries");
    }
  };
  img.onload = () => {
    console.log("✅ Idle MJPEG preview loaded");
    if (typeof onLoaded === "function") { onLoaded(); onLoaded = null; }
  };

  container.insertBefore(img, container.firstChild);
}

// Canvas overlay removed - preview now shows actual stream output via tee
// Overlay settings still work, they just apply to the GStreamer pipeline
const videoStream = document.getElementById("videoStream");

// ── Outgoing stream FPS display ───────────────────────────────────────────
// Updated by the server polling v4l2-ctl --get-parm every 5 s while streaming.
// Shows "—" when the stream is stopped.
const outgoingFpsEl = document.getElementById("outgoingFps");
socket.on("streamFps", ({ fps }) => {
  if (outgoingFpsEl) {
    outgoingFpsEl.textContent = fps !== null ? fps + " fps" : "—";
  }
});

// ── CPU load display ──────────────────────────────────────────────────────
// Broadcast every 2 s from /proc/stat on the server. Colour-coded by load.
const cpuLoadEl = document.getElementById("cpuLoad");
socket.on("cpuLoad", ({ percent }) => {
  if (!cpuLoadEl) return;
  cpuLoadEl.textContent = percent + "%";
  cpuLoadEl.style.color = percent > 80 ? "#f87171"   // red   — high load
                        : percent > 50 ? "#fbbf24"   // amber — moderate
                        :                "#12c7ff";  // blue  — normal
});

// ── GStreamer drift display ───────────────────────────────────────────────
// Emitted every ~60 s from the GStreamer drift check. Colour-coded by magnitude.
// Positive = GStreamer clock running fast; negative = running slow.
// Displayed as seconds-per-hour (ppm × 3600 / 1e6) for human-relatability.
// ── Viewer window (public/viewer.html) ────────────────────────────────────────
// One window per camera, reused if already open.
document.getElementById("openViewerBtn")?.addEventListener("click", () => {
  window.open(`/viewer.html?cam=${activeCamIndex}`, `dp-viewer-${activeCamIndex}`);
});

// ── Audio level meter (public/audio-meter.js) ─────────────────────────────────
// Follows the selected camera tab.
{
  const meterRoot = document.getElementById("audioMeter");
  if (meterRoot && window.DPAudioMeter) {
    window.DPAudioMeter.mount(meterRoot, { socket, getCamera: () => activeCamIndex });
  }
}

const streamDriftEl = document.getElementById("streamDrift");
// Like the bitrate above, both cameras report drift into this one field, so
// with two streams it flickered between their values. Keep them apart and show
// the WORST — a clock problem on either stream is the thing worth seeing — and
// name the camera once there is more than one to confuse it with.
const driftByCamera = new Map(); // cameraIndex -> ppm

socket.on("streamDrift", ({ ppm, cameraIndex }) => {
  if (!streamDriftEl) return;
  const cam = cameraIndex || 1;
  if (ppm === null) driftByCamera.delete(cam);
  else driftByCamera.set(cam, ppm);

  if (driftByCamera.size === 0) {
    streamDriftEl.textContent = "—";
    streamDriftEl.style.color = "#12c7ff";
    return;
  }
  let worstCam = null;
  for (const [c, v] of driftByCamera) {
    if (worstCam === null || Math.abs(v) > Math.abs(driftByCamera.get(worstCam))) worstCam = c;
  }
  const sPerHr = driftByCamera.get(worstCam) * 0.0036;
  const tag = driftByCamera.size > 1 ? ` (c${worstCam})` : "";
  const abs    = Math.abs(sPerHr);
  // 1 decimal under 10 s/hr, integer beyond — keeps the field width steady.
  const shown = abs < 10 ? sPerHr.toFixed(1) : Math.round(sPerHr).toString();
  streamDriftEl.textContent = (sPerHr >= 0 ? "+" : "") + shown + " s/hr" + tag;
  streamDriftEl.style.color = abs > 18 ? "#f87171"   // red   — significant drift (>18 s/hr ≈ >5000 ppm)
                            : abs >  4 ? "#fbbf24"   // amber — mild drift       (>4  s/hr ≈ >1100 ppm)
                            :            "#4ade80";  // green — negligible
});

// ── System stats bar ─────────────────────────────────────────────────────────
// Receives "systemStats" events broadcast by the server every 3 seconds.
// Shows CPU package temperature (color-coded), RAM usage, and RAPL power draw.
(function () {
  const tempEl  = document.getElementById("statCpuTemp");
  const ramEl   = document.getElementById("statRam");
  const powerEl = document.getElementById("statPower");

  function updateStats({ cpuTempC, ramUsedGb, ramTotalGb, powerW }) {
    if (tempEl) {
      tempEl.textContent = cpuTempC !== null ? `🌡️ ${cpuTempC}°C` : "🌡️ —";
      // Color-code by temperature: ≤70 = cool (green), ≤85 = warm (amber), >85 = hot (red)
      tempEl.className = "sys-stat" + (
        cpuTempC === null  ? "" :
        cpuTempC > 85      ? " stat-temp-hot" :
        cpuTempC > 70      ? " stat-temp-warm" :
                             " stat-temp-cool"
      );
    }
    if (ramEl) {
      ramEl.textContent = (ramUsedGb !== null && ramTotalGb !== null)
        ? `💾 ${ramUsedGb}/${ramTotalGb} GB`
        : "💾 —";
    }
    if (powerEl) {
      powerEl.textContent = powerW !== null ? `⚡ ${powerW}W` : "⚡ —";
    }
  }

  socket.on("systemStats", updateStats);

  // Also fetch on page load so stats appear immediately without waiting 3 s.
  fetch("/api/system/stats")
    .then(r => r.json())
    .then(d => { if (d.success) updateStats(d); })
    .catch(() => {});
})();

// ── Live TX bitrate sparkline ─────────────────────────────────────────────
// Receives "streamBitrate" events from the server (1 Hz, Mbps).
// Draws a scrolling filled-area chart on a canvas below the video.
(function () {
  const HISTORY = 120; // seconds of data to keep (2 min rolling window)
  const canvas  = document.getElementById("bitrateGraph");
  const wrap    = document.getElementById("bitrateGraphWrap");
  const valEl   = document.getElementById("bitrateValue");
  const maxEl   = document.getElementById("bitrateMax");
  if (!canvas || !wrap || !valEl) return;

  const data = []; // rolling array of Mbps values (null = no data)
  let peakMbps = 0;
  let animFrame = null;

  function draw() {
    animFrame = null;
    const W = canvas.offsetWidth;
    const H = canvas.height;
    if (W === 0 || H === 0) return;
    if (canvas.width !== W) canvas.width = W;

    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, W, H);

    // Determine Y scale from peak (minimum 1 Mbps so axis isn't flat)
    const yMax = Math.max(peakMbps * 1.15, 1);

    const points = data.slice(-HISTORY);
    if (points.length < 2) return;

    // STEP_PX is calculated so that a full HISTORY of samples spans the entire
    // canvas width.  This means the graph always fills edge-to-edge once the
    // 2-minute buffer is complete, regardless of screen/window width.
    // While filling, the newest sample is pinned to the right edge and older
    // samples grow leftward — standard network-monitor behaviour.
    const STEP_PX = W / Math.max(HISTORY - 1, 1);
    const xOf = (i) => W - (points.length - 1 - i) * STEP_PX;

    // Build fill path
    ctx.beginPath();
    let started = false;
    let firstX = null;
    for (let i = 0; i < points.length; i++) {
      const v = points[i];
      const x = xOf(i);
      if (x < 0) { started = false; continue; } // off left edge
      if (v === null) { started = false; continue; }
      const y = H - (v / yMax) * (H - 6) - 2;
      if (!started) { ctx.moveTo(x, y); started = true; if (firstX === null) firstX = x; }
      else ctx.lineTo(x, y);
    }

    // Close fill to bottom
    const lastValidIdx = [...points].reduce((last, v, i) => v !== null ? i : last, -1);
    if (lastValidIdx >= 0 && firstX !== null) {
      ctx.lineTo(xOf(lastValidIdx), H);
      ctx.lineTo(firstX, H);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, "rgba(18,199,255,0.55)");
      grad.addColorStop(1, "rgba(18,199,255,0.04)");
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // Re-draw the line on top (sharp)
    ctx.beginPath();
    started = false;
    for (let i = 0; i < points.length; i++) {
      const v = points[i];
      const x = xOf(i);
      if (x < 0) { started = false; continue; }
      if (v === null) { started = false; continue; }
      const y = H - (v / yMax) * (H - 6) - 2;
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = "#12c7ff";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Y-axis label (top = yMax)
    ctx.fillStyle = "rgba(255,255,255,0.3)";
    ctx.font = "9px monospace";
    ctx.fillText(yMax.toFixed(1) + " Mbps", 4, 11);
  }

  function schedDraw() {
    if (!animFrame) animFrame = requestAnimationFrame(draw);
  }

  // Both cameras emit "streamBitrate" once a second, each tagged with its own
  // cameraIndex. Pushing every event straight into one series interleaved them,
  // so with two streams running the trace alternated camera 1, camera 2, camera
  // 1 ... and appeared to bounce between their two rates — e.g. 8 Mbps and
  // 1 Mbps — when in fact both were steady.
  //
  // The label is "Total Out", so keep the latest reading per camera and plot
  // their SUM. Sampling is driven by a local 1 Hz timer rather than by event
  // arrival, so the time axis stays even no matter how many cameras report.
  const latest = new Map(); // cameraIndex -> Mbps
  let sampler = null;

  function resetGraph() {
    data.length = 0;
    peakMbps = 0;
    wrap.style.display = "none";
    valEl.textContent = "—";
    if (maxEl) maxEl.textContent = "";
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function sample() {
    if (latest.size === 0) return;
    let total = 0;
    for (const v of latest.values()) total += v;

    wrap.style.display = "block";
    data.push(total);
    if (data.length > HISTORY) data.shift();
    if (total > peakMbps) peakMbps = total;

    valEl.textContent = total.toFixed(2);
    if (maxEl) maxEl.textContent = "↑" + peakMbps.toFixed(2);
    schedDraw();
  }

  socket.on("streamBitrate", ({ mbps, cameraIndex }) => {
    const cam = cameraIndex || 1;
    if (mbps === null) {
      latest.delete(cam);
      if (latest.size === 0) {
        if (sampler) { clearInterval(sampler); sampler = null; }
        resetGraph();
      }
      return;
    }
    latest.set(cam, mbps);
    if (!sampler) {
      sample();                       // draw the first point immediately
      sampler = setInterval(sample, 1000);
    }
  });

  // Redraw on resize so canvas pixel width stays correct
  window.addEventListener("resize", schedDraw);
})();

// ── Connected Clients panel ───────────────────────────────────────────────────
// Polls /api/stream/viewers every 2 seconds while the stream is active.
// Shows each RTSP viewer's IP, data rate, and a Kick button.
(function () {
  const wrap      = document.getElementById("viewersWrap");
  const countEl   = document.getElementById("viewerCount");
  const listEl    = document.getElementById("viewerList");
  if (!wrap || !countEl || !listEl) return;

  let pollTimer   = null;
  let kickingIds  = new Set(); // IDs currently being kicked (debounce)

  async function fetchViewers() {
    try {
      const r = await fetch("/api/stream/viewers");
      const d = await r.json();
      renderViewers(d.viewers || [], d.bannedIPs || []);
    } catch (_) {
      renderViewers([], []);
    }
  }

  // Shared button style fragments
  const BTN_BASE = `border:none;color:#fff;font-size:10px;padding:2px 5px;border-radius:3px;cursor:pointer;font-family:monospace;white-space:nowrap;`;

  // Format milliseconds into a compact "Xh Ym Zs" duration string.
  // Seconds are shown for the first 2 minutes, then suppressed to keep it tidy.
  function fmtDuration(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0)  return `${h}h ${m}m`;
    if (m >= 2) return `${m}m`;
    return `${m}m ${s}s`;
  }

  // Protocol badge colours (subtle, readable on dark bg)
  const PROTO_COLOR = {
    RTSP:   "rgba(30,120,220,0.85)",
    SRT:    "rgba(30,170,100,0.85)",
    RTMP:   "rgba(200,120,20,0.85)",
    WebRTC: "rgba(140,60,200,0.85)",
  };
  function protoBadge(type) {
    const bg = PROTO_COLOR[type] || "rgba(80,80,80,0.7)";
    return `<span style="font-size:9px;font-family:monospace;background:${bg};color:#fff;padding:1px 4px;border-radius:3px;margin-right:5px;flex-shrink:0;">${type}</span>`;
  }

  function renderViewers(viewers, banned) {
    countEl.textContent = viewers.length;

    // Always keep the panel visible once it has content (banned list persists
    // across stream stop/start).
    const hasContent = viewers.length > 0 || banned.length > 0;
    wrap.style.display = hasContent ? "block" : "none";

    let html = "";

    // ── Active viewers ──────────────────────────────────────────────────────
    if (viewers.length === 0 && banned.length === 0) {
      listEl.innerHTML = '<span style="color:rgba(255,255,255,0.3);">No clients connected</span>';
      return;
    }

    const now = Date.now();
    viewers.forEach((v) => {
      const ip       = v.ip || v.remoteAddr || "unknown";
      const rate     = v.mbps !== null ? v.mbps.toFixed(2) + " Mbps" : "…";
      const duration = v.connectedAt ? fmtDuration(now - v.connectedAt) : "…";
      html += `<div style="display:flex;justify-content:space-between;align-items:center;padding:2px 0;border-bottom:1px solid rgba(255,255,255,0.06);">
        ${protoBadge(v.type)}
        <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${ip}">${ip}</span>
        <span style="color:rgba(255,255,255,0.4);margin:0 4px;min-width:40px;text-align:right;font-size:10px;" title="Connected for ${duration}">${duration}</span>
        <span style="color:#12c7ff;margin:0 6px;min-width:68px;text-align:right;">${rate}</span>
        <button id="kick-${v.id}" data-id="${v.id}" style="${BTN_BASE}background:rgba(200,80,80,0.75);">Kick</button>
        <button id="ban-${v.id}"  data-id="${v.id}" style="${BTN_BASE}background:rgba(160,40,40,0.85);margin-left:3px;">Ban</button>
      </div>`;
    });

    // ── Banned IPs (always shown while panel is open) ───────────────────────
    if (banned.length > 0) {
      html += `<div style="margin-top:4px;padding-top:4px;border-top:1px solid rgba(255,80,80,0.25);">`;
      banned.forEach((ip) => {
        html += `<div style="display:flex;justify-content:space-between;align-items:center;padding:2px 0;">
          <span style="color:rgba(255,100,100,0.75);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${ip}">🚫 ${ip}</span>
          <span style="color:rgba(255,255,255,0.3);margin:0 6px;min-width:68px;text-align:right;">0.00 Mbps</span>
          <button id="unban-${ip.replace(/[.:]/g,'-')}" data-ip="${ip}" style="${BTN_BASE}background:rgba(60,140,60,0.8);">Unban</button>
        </div>`;
      });
      html += `</div>`;
    }

    listEl.innerHTML = html;

    // ── Wire up Kick buttons ────────────────────────────────────────────────
    viewers.forEach((v) => {
      const btn = document.getElementById(`kick-${v.id}`);
      if (!btn) return;
      btn.addEventListener("click", async () => {
        if (kickingIds.has(v.id)) return;
        kickingIds.add(v.id);
        btn.textContent = "…"; btn.disabled = true;
        try {
          await fetch(`/api/stream/kick/${v.id}`, { method: "POST" });
        } catch (_) { /* ignore */ } finally {
          kickingIds.delete(v.id);
          await fetchViewers();
        }
      });
    });

    // ── Wire up Ban buttons ─────────────────────────────────────────────────
    viewers.forEach((v) => {
      const btn = document.getElementById(`ban-${v.id}`);
      if (!btn) return;
      btn.addEventListener("click", async () => {
        if (kickingIds.has(v.id)) return;
        kickingIds.add(v.id);
        btn.textContent = "…"; btn.disabled = true;
        try {
          await fetch(`/api/stream/ban/${v.id}`, { method: "POST" });
        } catch (_) { /* ignore */ } finally {
          kickingIds.delete(v.id);
          await fetchViewers();
        }
      });
    });

    // ── Wire up Unban buttons ───────────────────────────────────────────────
    banned.forEach((ip) => {
      const btnId = `unban-${ip.replace(/[.:]/g, "-")}`;
      const btn = document.getElementById(btnId);
      if (!btn) return;
      btn.addEventListener("click", async () => {
        btn.textContent = "…"; btn.disabled = true;
        try {
          await fetch("/api/stream/unban", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ip }),
          });
        } catch (_) { /* ignore */ } finally {
          await fetchViewers();
        }
      });
    });
  }

  function startPolling() {
    // Only start the interval once; renderViewers() controls visibility.
    if (!pollTimer) {
      fetchViewers();
      pollTimer = setInterval(fetchViewers, 2000);
    }
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    // Fetch one last time so the banned-IP list stays visible even when
    // the stream is stopped — banned entries persist regardless of stream state.
    fetchViewers();
  }

  // Show banned IPs immediately on page load (even before the stream starts)
  fetchViewers();

  // Tie polling lifecycle to the stream — start interval when live, stop when idle.
  socket.on("streamBitrate", ({ mbps }) => {
    if (mbps !== null) startPolling();
    else stopPolling();
  });
})();

// const overlayCanvas = document.getElementById("overlayCanvas");
// const ctx = overlayCanvas.getContext("2d");

console.log("📺 Video element:", videoStream);
// console.log("🎨 Canvas element:", overlayCanvas);
// console.log("🖌️ Canvas context:", ctx);

// Debug elements
const canvasSizeSpan = document.getElementById("canvasSize");

console.log("🔧 Debug elements:", {
  canvasSizeSpan,
});

// Current overlay config
let currentOverlayConfig = {
  overlayEnabled: true,
  overlayType: "text",
  overlayText: "DigitalPool",
  showTimestamp: true,
  remoteOverlayEnabled: false,
  overlayUrl: "",
  timestampPosition: "bottom-right",
  titlePosition: "bottom-left",
  // Per-element formatting
  titleFontSize: 12,
  titleColor: "white",
  titleBackground: "transparent",
  timestampFontSize: 6,
  timestampColor: "white",
  timestampBackground: "transparent",
  // Legacy shared (kept for backward compat with server)
  overlayFontSize: 12,
  overlayColor: "white",
  overlayBackground: "transparent",
};

// URL overlay iframe
let urlOverlayIframe = null;

// Update canvas size when video loads or changes
function updateCanvasSize() {
  const rect = videoStream.getBoundingClientRect();

  console.log("updateCanvasSize called - rect:", rect.width, "x", rect.height);

  // Only update if we have valid dimensions
  if (rect.width > 0 && rect.height > 0) {
    // Don't use DPR scaling - just match display size exactly
    // This gives us crystal clear rendering like the test button did
    overlayCanvas.width = rect.width;
    overlayCanvas.height = rect.height;

    console.log("✅ Canvas sized:", rect.width, "x", rect.height);

    // Update debug info
    if (canvasSizeSpan) {
      canvasSizeSpan.textContent = `${rect.width}x${rect.height}`;
    }

    return true; // Success
  } else {
    console.warn("⚠️ Video has no dimensions yet, retrying...");
    if (canvasSizeSpan) {
      canvasSizeSpan.textContent = "Waiting for video...";
    }

    return false; // Failed
  }
}

// Canvas initialization disabled - overlay now rendered by GStreamer only
// let canvasInitialized = false;
// let initAttempts = 0;
// const MAX_INIT_ATTEMPTS = 50; // Try for 10 seconds

// function initializeCanvas() {
//   initAttempts++;
//   console.log(`🔄 Canvas init attempt ${initAttempts}/${MAX_INIT_ATTEMPTS}`);
//   const success = updateCanvasSize();
//   if (success && !canvasInitialized) {
//     canvasInitialized = true;
//     console.log("✅ Canvas initialized successfully!");
//     drawOverlay();
//   } else if (!canvasInitialized && initAttempts < MAX_INIT_ATTEMPTS) {
//     const delay = initAttempts < 10 ? 200 : 500;
//     setTimeout(initializeCanvas, delay);
//   } else if (initAttempts >= MAX_INIT_ATTEMPTS) {
//     console.error("❌ Failed to initialize canvas after", MAX_INIT_ATTEMPTS, "attempts");
//     console.error("Video element might not be loading. Check MJPEG stream.");
//   }
// }
// initializeCanvas();
// setTimeout(() => { if (!canvasInitialized) { initAttempts = 0; initializeCanvas(); } }, 2000);
// setTimeout(() => { if (!canvasInitialized) { initAttempts = 0; initializeCanvas(); } }, 5000);
// window.addEventListener("resize", () => { updateCanvasSize(); drawOverlay(); });

// Helper: show/hide sub-options based on checkbox state
function updateOverlayVisibility() {
  // Remote overlay URL options - always visible, but dimmed when unchecked
  urlOverlayOptions.style.opacity = remoteOverlayEnabled.checked ? "1" : "0.4";
  urlOverlayOptions.style.pointerEvents = remoteOverlayEnabled.checked ? "" : "none";
}
updateOverlayVisibility();

// Format toggle buttons — click to expand/collapse per-element formatting
titleFormatToggle.addEventListener("click", () => {
  const open = titleOptions.style.display === "none";
  titleOptions.style.display = open ? "" : "none";
  titleFormatToggle.classList.toggle("active", open);
});
timestampFormatToggle.addEventListener("click", () => {
  const open = timestampOptions.style.display === "none";
  timestampOptions.style.display = open ? "" : "none";
  timestampFormatToggle.classList.toggle("active", open);
});

// Canvas overlay redraw disabled - overlays now rendered by GStreamer only
// setInterval(() => {
//   if (currentOverlayConfig.overlayEnabled) {
//     drawOverlay();
//   } else {
//     ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
//     if (urlOverlayIframe) {
//       urlOverlayIframe.style.display = "none";
//     }
//   }
// }, 100);

// Draw overlay on canvas - DISABLED
// Canvas overlay removed - preview now shows actual stream output via tee
function drawOverlay() {
  // Canvas overlay disabled - overlays are now only rendered by GStreamer
  // When streaming, the preview shows the actual tee output with overlays
  // When not streaming, the preview shows direct camera feed without overlays
  return;

  /* DISABLED CODE:
  // Removed verbose logging - was flooding console at 5fps
  // console.log("=== drawOverlay called ===");
  // console.log("Canvas dimensions:", overlayCanvas.width, "x", overlayCanvas.height);
  // console.log("Overlay config:", currentOverlayConfig);

  // Clear canvas
  ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

  if (!currentOverlayConfig.overlayEnabled) {
    // console.log("Overlay disabled, clearing canvas");
    // Hide URL overlay iframe if exists
    if (urlOverlayIframe) {
      urlOverlayIframe.style.display = "none";
    }
    return;
  }

  // Check if canvas has valid dimensions
  if (overlayCanvas.width === 0 || overlayCanvas.height === 0) {
    console.warn("Canvas has no dimensions, skipping draw");
    return;
  }

  // Handle URL overlay
  if (currentOverlayConfig.overlayType === "url") {
    drawUrlOverlay();
    return;
  }

  // Handle text overlay (existing code)
  drawTextOverlay();
}

// Draw URL overlay using iframe
function drawUrlOverlay() {
  console.log("drawUrlOverlay called, URL:", currentOverlayConfig.overlayUrl);

  if (!currentOverlayConfig.overlayUrl) {
    console.log("No URL specified for overlay");
    if (urlOverlayIframe) {
      urlOverlayIframe.style.display = "none";
    }
    return;
  }

  // Create iframe if it doesn't exist
  if (!urlOverlayIframe) {
    console.log("Creating new iframe for URL overlay");
    urlOverlayIframe = document.createElement("iframe");
    urlOverlayIframe.id = "urlOverlayIframe";
    urlOverlayIframe.style.position = "absolute";
    urlOverlayIframe.style.top = "0";
    urlOverlayIframe.style.left = "0";
    urlOverlayIframe.style.width = "100%";
    urlOverlayIframe.style.height = "100%";
    urlOverlayIframe.style.border = "none";
    urlOverlayIframe.style.pointerEvents = "none"; // Don't capture mouse events
    urlOverlayIframe.style.zIndex = "20"; // Above canvas (canvas is z-index 10)
    urlOverlayIframe.style.background = "transparent";

    // Add load handler
    urlOverlayIframe.addEventListener("load", () => {
      console.log("✅ URL overlay loaded successfully");
    });

    // Add error handler
    urlOverlayIframe.addEventListener("error", () => {
      console.error(
        "❌ Failed to load URL overlay:",
        currentOverlayConfig.overlayUrl,
      );
    });

    overlayCanvas.parentElement.appendChild(urlOverlayIframe);
    console.log("Iframe appended to parent:", overlayCanvas.parentElement);
  }

  // Update iframe src if changed
  // Extract the path from the URL and use it directly (server proxies /tournaments)
  let proxyUrl;
  try {
    const url = new URL(currentOverlayConfig.overlayUrl);
    proxyUrl = url.pathname; // e.g., /tournaments/2026-wpba-classics-players-championship/overlay/table-1
  } catch (e) {
    console.error("Invalid overlay URL:", currentOverlayConfig.overlayUrl);
    return;
  }

  if (urlOverlayIframe.src !== window.location.origin + proxyUrl) {
    console.log("Loading URL overlay:", currentOverlayConfig.overlayUrl);
    console.log("Proxy URL:", proxyUrl);
    console.log("Using direct path (server proxies /tournaments)");
    urlOverlayIframe.src = proxyUrl;
  }

  urlOverlayIframe.style.display = "block";
}

// Draw text overlay on canvas
function drawTextOverlay() {
  // Scale font size based on canvas width (assuming 1920px base)
  const scale = overlayCanvas.width / 1920 || 1;
  const padding = 20 * scale;

  // Get background color for a given setting
  function getBackgroundColor(bgSetting) {
    return bgSetting === "shaded" ? "rgba(0, 0, 0, 0.7)" : "rgba(0, 0, 0, 0)";
  }

  // Helper function to calculate position from position string
  function getPositionCoords(position) {
    let xPos, yPos, textAlign, textBaseline;

    if (position.includes("top")) {
      yPos = padding;
      textBaseline = "top";
    } else if (position.includes("bottom")) {
      yPos = overlayCanvas.height - padding;
      textBaseline = "bottom";
    } else {
      yPos = overlayCanvas.height / 2;
      textBaseline = "middle";
    }

    if (position.includes("left")) {
      xPos = padding;
      textAlign = "left";
    } else if (position.includes("right")) {
      xPos = overlayCanvas.width - padding;
      textAlign = "right";
    } else {
      xPos = overlayCanvas.width / 2;
      textAlign = "center";
    }

    console.log(
      `📐 Position "${position}" → x:${xPos}, y:${yPos}, align:${textAlign}, baseline:${textBaseline}`,
    );
    return { xPos, yPos, textAlign, textBaseline };
  }

  // Helper function to draw single text element with per-element styling
  function drawSingleText(text, font, position, color, bgSetting) {
    const { xPos, yPos, textAlign, textBaseline } = getPositionCoords(position);
    const bgColor = getBackgroundColor(bgSetting);

    ctx.textAlign = textAlign;
    ctx.textBaseline = textBaseline;
    ctx.font = font;

    const metrics = ctx.measureText(text);
    const textWidth = metrics.width;
    const fSize = parseInt(font.match(/([0-9]+)px/)?.[1] || "16");

    // Calculate background rectangle
    let bgX, bgY, bgWidth, bgHeight;

    if (textAlign === "left") {
      bgX = xPos - padding / 2;
      bgWidth = textWidth + padding;
    } else if (textAlign === "right") {
      bgX = xPos - textWidth - padding / 2;
      bgWidth = textWidth + padding;
    } else {
      bgX = xPos - textWidth / 2 - padding / 2;
      bgWidth = textWidth + padding;
    }

    if (textBaseline === "top") {
      bgY = yPos - padding / 4;
      bgHeight = fSize + padding / 2;
    } else if (textBaseline === "bottom") {
      bgY = yPos - fSize - padding / 4;
      bgHeight = fSize + padding / 2;
    } else {
      bgY = yPos - fSize / 2 - padding / 4;
      bgHeight = fSize + padding / 2;
    }

    // Draw background if not transparent
    if (bgColor !== "rgba(0, 0, 0, 0)") {
      ctx.fillStyle = bgColor;
      ctx.fillRect(bgX, bgY, bgWidth, bgHeight);
    }

    // Draw text
    ctx.fillStyle = color;
    ctx.fillText(text, xPos, yPos);
  }

  // Draw timestamp if enabled
  if (currentOverlayConfig.showTimestamp) {
    const now = new Date();
    const timestamp = now.toLocaleString();
    const tsFontSize = Math.floor((currentOverlayConfig.timestampFontSize || 24) * scale);
    drawSingleText(
      timestamp,
      `bold ${tsFontSize}px Sans-serif`,
      currentOverlayConfig.timestampPosition,
      currentOverlayConfig.timestampColor || "white",
      currentOverlayConfig.timestampBackground || "transparent",
    );
  }

  // Draw main text (title)
  if (currentOverlayConfig.overlayText) {
    const titleFs = Math.floor((currentOverlayConfig.titleFontSize || 32) * scale);
    drawSingleText(
      currentOverlayConfig.overlayText,
      `bold ${titleFs}px Sans-serif`,
      currentOverlayConfig.titlePosition,
      currentOverlayConfig.titleColor || "white",
      currentOverlayConfig.titleBackground || "transparent",
    );
  }

  // console.log("✅ Overlay drawing complete"); // Removed - floods console at 5fps
  */
}

// Helper function to apply overlay settings to server
function applyOverlaySettings() {
  // Derive overlayType from which checkboxes are active
  const hasRemote = remoteOverlayEnabled.checked;
  const overlayConfig = {
    overlayEnabled: overlayEnabled.checked,
    overlayType: hasRemote ? "url" : "text",
    overlayText: overlayText.value,
    showTimestamp: showTimestamp.checked,
    remoteOverlayEnabled: remoteOverlayEnabled.checked,
    overlayUrl: overlayUrl.value,
    timestampPosition: timestampPosition.value,
    timestampFormat: timestampFormat.value,
    titlePosition: titlePosition.value,
    // Per-element formatting
    titleFontSize: parseInt(titleFontSize.value),
    titleColor: titleColor.value,
    titleBackground: titleBackground.value,
    timestampFontSize: parseInt(timestampFontSize.value),
    timestampColor: timestampColor.value,
    timestampBackground: timestampBackground.value,
    // Legacy shared fields (backward compat)
    overlayFontSize: parseInt(titleFontSize.value),
    overlayColor: titleColor.value,
    overlayBackground: titleBackground.value,
    overlayZoom: parseInt(overlayZoom.value),
  };

  console.log("Saving overlay config:", overlayConfig);
  socket.emit("updateOverlay", { ...overlayConfig, cameraIndex: activeCamIndex });

  // Note: the streaming status banner is set by each change handler (via
  // showOverlayUpdating / showOverlayNeedsRestart) since only the handler knows
  // whether its change applies live or requires a restart.

  // Show "Updating preview..." immediately when not streaming
  // (the banner will be hidden by the refreshIdlePreview handler once the preview loads)
  if (!isCurrentlyStreaming) {
    const previewStatus = document.getElementById("overlayPreviewStatus");
    if (previewStatus) {
      previewStatus.style.display = "block";
      console.log("🔄 Showing 'Updating preview' banner immediately");
    }
  }
}

// Live preview updates (update preview as user types/changes)
overlayEnabled.addEventListener("change", () => {
  currentOverlayConfig.overlayEnabled = overlayEnabled.checked;
  console.log("Title overlay changed:", overlayEnabled.checked);
  updateOverlayVisibility();
  drawOverlay();
  if (!isCurrentlyStreaming) {
    const ps = document.getElementById("overlayPreviewStatus");
    if (ps) ps.style.display = "block";
  } else {
    showOverlayNeedsRestart(); // title overlay is baked into the pipeline
  }
  applyOverlaySettings();
});

remoteOverlayEnabled.addEventListener("change", () => {
  currentOverlayConfig.remoteOverlayEnabled = remoteOverlayEnabled.checked;
  console.log("Remote overlay changed:", remoteOverlayEnabled.checked);
  if (remoteOverlayEnabled.checked) {
    // Pull a fresh overlay list each time the feature is switched on, so an
    // overlay just created on the website shows up without waiting out the cache.
    loadOverlayList(true);
  } else {
    // Switching the feature off drops the choice with it: nothing is being
    // drawn any more, so the selector must not go on naming an overlay as if
    // it were. reconcile puts it back to "— None —" and hides the custom-URL
    // row, and the empty URL goes to the server with this same change.
    overlayUrl.value = "";
    currentOverlayConfig.overlayUrl = "";
    reconcileOverlaySelect();
  }
  updateOverlayVisibility();
  drawOverlay();
  // Show "Updating preview" banner immediately — don't wait for server round-trip
  if (!isCurrentlyStreaming) {
    const ps = document.getElementById("overlayPreviewStatus");
    if (ps) ps.style.display = "block";
  } else {
    // This used to warn that a restart was needed, because the pipeline either
    // had a compositing element or it didn't. It now always has one at or below
    // 1080p, and above that the server rebuilds the pipeline by itself — so the
    // change does apply live and there is nothing to ask the operator to do.
    showOverlayUpdating();
  }
  applyOverlaySettings();
});

// Apply text changes when user leaves the field or presses Enter
overlayText.addEventListener("input", () => {
  currentOverlayConfig.overlayText = overlayText.value;
  drawOverlay();
});
overlayText.addEventListener("blur", () => {
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});
overlayText.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { overlayText.blur(); }
});

showTimestamp.addEventListener("change", () => {
  currentOverlayConfig.showTimestamp = showTimestamp.checked;
  updateOverlayVisibility();
  drawOverlay();
  if (!isCurrentlyStreaming) {
    const ps = document.getElementById("overlayPreviewStatus");
    if (ps) ps.style.display = "block";
  } else {
    showOverlayNeedsRestart(); // clockoverlay is baked into the pipeline
  }
  applyOverlaySettings();
});

// Apply timestamp format changes when user leaves the field or presses Enter
timestampFormat.addEventListener("input", () => {
  currentOverlayConfig.timestampFormat = timestampFormat.value;
});
timestampFormat.addEventListener("blur", () => {
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});
timestampFormat.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { timestampFormat.blur(); }
});

// Per-element font size changes (debounced)
let titleFontSizeTimeout;
titleFontSize.addEventListener("input", () => {
  currentOverlayConfig.titleFontSize = parseInt(titleFontSize.value);
  currentOverlayConfig.overlayFontSize = parseInt(titleFontSize.value); // sync legacy
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  clearTimeout(titleFontSizeTimeout);
  titleFontSizeTimeout = setTimeout(() => { applyOverlaySettings(); }, 500);
});

let tsFontSizeTimeout;
timestampFontSize.addEventListener("input", () => {
  currentOverlayConfig.timestampFontSize = parseInt(timestampFontSize.value);
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  clearTimeout(tsFontSizeTimeout);
  tsFontSizeTimeout = setTimeout(() => { applyOverlaySettings(); }, 500);
});

// Per-element color changes
titleColor.addEventListener("change", () => {
  currentOverlayConfig.titleColor = titleColor.value;
  currentOverlayConfig.overlayColor = titleColor.value; // sync legacy
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});
timestampColor.addEventListener("change", () => {
  currentOverlayConfig.timestampColor = timestampColor.value;
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});

// Per-element background changes
titleBackground.addEventListener("change", () => {
  currentOverlayConfig.titleBackground = titleBackground.value;
  currentOverlayConfig.overlayBackground = titleBackground.value; // sync legacy
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});
timestampBackground.addEventListener("change", () => {
  currentOverlayConfig.timestampBackground = timestampBackground.value;
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});

// Apply URL changes when user leaves the field or presses Enter
overlayUrl.addEventListener("input", () => {
  currentOverlayConfig.overlayUrl = overlayUrl.value;
  drawOverlay();
});
overlayUrl.addEventListener("blur", () => {
  if (isCurrentlyStreaming) showOverlayUpdating();
  applyOverlaySettings();
});
overlayUrl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { overlayUrl.blur(); }
});

// ── Overlay picker (overlays from the user's DigitalPool account) ────────────
// The list is the owner's own overlays plus the venue's public ones, and it is
// fetched PER CAMERA: a venue can point each camera at a different tournament
// table, and the overlay mirrored onto that table comes back in the same
// answer. `availableOverlaysCam` records which camera the list in hand belongs
// to, so switching tabs refetches instead of showing the other camera's.
// Selecting an item just sets overlayUrl.value and flows through the existing
// applyOverlaySettings() path.
let availableOverlays = [];
let availableOverlaysCam = 0;

function populateOverlaySelect() {
  // Rebuild options: — None —, [My Overlays], [Venue Overlays], Custom URL…
  overlaySelect.innerHTML = "";
  const none = new Option("— None —", "");
  overlaySelect.add(none);

  const groups = [
    { label: "My Overlays",    scope: "mine" },
    { label: "Venue Overlays", scope: "public" },
  ];
  for (const g of groups) {
    const items = availableOverlays.filter((o) => o.scope === g.scope);
    if (!items.length) continue;
    const og = document.createElement("optgroup");
    og.label = g.label;
    for (const o of items) og.appendChild(new Option(o.name, o.url));
    overlaySelect.appendChild(og);
  }

  overlaySelect.add(new Option("Custom URL…", "__custom__"));
}

// Sync the dropdown + custom-URL row to the current overlayUrl.value.
function reconcileOverlaySelect() {
  const url = overlayUrl.value || "";
  const known = availableOverlays.some((o) => o.url === url);
  if (!url) {
    overlaySelect.value = "";
    overlayUrlRow.style.display = "none";
  } else if (known) {
    overlaySelect.value = url;
    overlayUrlRow.style.display = "none";
  } else {
    // A pasted/legacy URL not in the list → show it under "Custom URL…".
    overlaySelect.value = "__custom__";
    overlayUrlRow.style.display = "";
  }
}

async function loadOverlayList(force = false) {
  try {
    const cam = activeCamIndex;
    const resp = await fetch(`/api/overlays?cam=${cam}${force ? "&refresh=1" : ""}`);
    const data = await resp.json();
    // The tab may have been switched while this was in flight; a late answer
    // for the camera no longer on screen must not overwrite the current one.
    if (cam !== activeCamIndex) return;
    availableOverlays = data.ok && Array.isArray(data.overlays) ? data.overlays : [];
    availableOverlaysCam = cam;
  } catch (e) {
    console.warn("Could not load overlay list:", e);
    availableOverlays = [];
    availableOverlaysCam = 0;
  }
  populateOverlaySelect();
  reconcileOverlaySelect();
}

overlaySelect.addEventListener("change", () => {
  const val = overlaySelect.value;
  if (val === "__custom__") {
    // Reveal the free-text field for an arbitrary URL; keep whatever's typed.
    overlayUrlRow.style.display = "";
    overlayUrl.focus();
    return;
  }
  // "" (None) or a concrete overlay URL — set it and apply through the normal path.
  overlayUrlRow.style.display = "none";
  overlayUrl.value = val;
  currentOverlayConfig.overlayUrl = val;
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayUpdating();
  applyOverlaySettings();
});

// Reload the running overlay's data from scratch — the overlay re-subscribes to
// its table and redraws. For a scoreboard that has stopped following the match.
document.getElementById("overlayRefresh")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const r = await fetch(`/api/overlay/refresh?cam=${activeCamIndex}`, { method: "POST" });
    const d = await r.json();
    if (d.ok) {
      showOverlayUpdating();
    } else if (overlayNeedsRestart) {
      clearTimeout(_overlayUpdatingHideTimer);
      overlayNeedsRestart.textContent = `⚠️ ${d.error || "Could not refresh the overlay"}`;
      overlayNeedsRestart.className = "overlay-needs-restart";
      overlayNeedsRestart.style.display = "";
      _overlayUpdatingHideTimer = setTimeout(() => { overlayNeedsRestart.style.display = "none"; }, 4000);
    }
  } catch (err) {
    console.warn("Overlay refresh failed:", err);
  }
  // A reload takes a few seconds to land; don't let repeated taps restart it.
  setTimeout(() => { btn.disabled = false; }, 4000);
});

// The overlay list is fetched when "Remote Overlay" is switched on (below) and
// when a camera's saved config loads with it already enabled (streamStatus
// handler) — not unconditionally at startup.

// Overlay zoom slider
overlayZoom.addEventListener("input", () => {
  overlayZoomValue.textContent = overlayZoom.value + "%";
  currentOverlayConfig.overlayZoom = parseInt(overlayZoom.value);
});
overlayZoom.addEventListener("change", () => {
  if (isCurrentlyStreaming) showOverlayUpdating(); // zoom is applied to the live PNG
  applyOverlaySettings();
});

// Position dropdowns
console.log(`🔍 Initial timestampPosition value: ${timestampPosition.value}`);
console.log(`🔍 Initial titlePosition value: ${titlePosition.value}`);

timestampPosition.addEventListener("change", () => {
  currentOverlayConfig.timestampPosition = timestampPosition.value;
  console.log(`📍 Timestamp position changed to: ${timestampPosition.value}`);
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});

titlePosition.addEventListener("change", () => {
  currentOverlayConfig.titlePosition = titlePosition.value;
  console.log(`📍 Title position changed to: ${titlePosition.value}`);
  drawOverlay();
  if (isCurrentlyStreaming) showOverlayNeedsRestart();
  applyOverlaySettings();
});

// Overlay result handler
socket.on("overlayResult", (result) => {
  console.log("Overlay saved:", result);
  if (!result.success) {
    alert(`Overlay error: ${result.error}`);
  }
});

// Load overlay settings from stream status (only for active camera)
socket.on("streamStatus", (status) => {
  if (status.cameraIndex && status.cameraIndex !== activeCamIndex) return;
  if (status.config) {
    overlayEnabled.checked = status.config.overlayEnabled || false;
    overlayText.value = status.config.overlayText || "";
    showTimestamp.checked = status.config.showTimestamp || false;
    remoteOverlayEnabled.checked = status.config.remoteOverlayEnabled || false;
    overlayUrl.value = status.config.overlayUrl || "";
    // If this camera already has remote overlay on, make sure the picker is
    // populated (cache is fine here); otherwise just re-sync the selection.
    // Refetch when there is no list yet, and also when the one in hand was
    // fetched for the other camera — the two can differ.
    if (remoteOverlayEnabled.checked
        && (availableOverlays.length === 0 || availableOverlaysCam !== activeCamIndex)) {
      loadOverlayList();
    } else {
      reconcileOverlaySelect();
    }
    overlayZoom.value = status.config.overlayZoom || 100;
    overlayZoomValue.textContent = overlayZoom.value + "%";

    // Set position dropdowns and update custom dropdown displays
    timestampPosition.value = status.config.timestampPosition || "bottom-right";
    timestampFormat.value = status.config.timestampFormat || "%Y-%m-%d %H:%M:%S";
    titlePosition.value = status.config.titlePosition || "top-left";
    updateCustomDropdownDisplay(timestampPosition);
    updateCustomDropdownDisplay(titlePosition);

    // Per-element formatting — fall back to legacy shared values if per-element not saved yet
    const savedTitleFontSize = status.config.titleFontSize || status.config.overlayFontSize || 32;
    const savedTitleColor = status.config.titleColor || status.config.overlayColor || "white";
    const savedTitleBg = status.config.titleBackground || status.config.overlayBackground || "transparent";
    const savedTsFontSize = status.config.timestampFontSize || Math.round((status.config.overlayFontSize || 32) * 0.75);
    const savedTsColor = status.config.timestampColor || status.config.overlayColor || "white";
    const savedTsBg = status.config.timestampBackground || status.config.overlayBackground || "transparent";

    titleFontSize.value = savedTitleFontSize;
    titleColor.value = savedTitleColor;
    updateCustomDropdownDisplay(titleColor);
    titleBackground.value = savedTitleBg;
    updateCustomDropdownDisplay(titleBackground);

    timestampFontSize.value = savedTsFontSize;
    timestampColor.value = savedTsColor;
    updateCustomDropdownDisplay(timestampColor);
    timestampBackground.value = savedTsBg;
    updateCustomDropdownDisplay(timestampBackground);

    // Sync hidden legacy fields
    overlayFontSize.value = savedTitleFontSize;
    overlayColor.value = savedTitleColor;
    overlayBackground.value = savedTitleBg;

    // Update visibility based on loaded state
    updateOverlayVisibility();

    // Update preview overlay
    currentOverlayConfig = {
      overlayEnabled: status.config.overlayEnabled || false,
      overlayType: status.config.overlayType || "text",
      overlayText: status.config.overlayText || "",
      showTimestamp: status.config.showTimestamp || false,
      remoteOverlayEnabled: status.config.remoteOverlayEnabled || false,
      overlayUrl: status.config.overlayUrl || "",
      timestampPosition: status.config.timestampPosition || "bottom-right",
      timestampFormat: status.config.timestampFormat || "%Y-%m-%d %H:%M:%S",
      titlePosition: status.config.titlePosition || "top-left",
      titleFontSize: savedTitleFontSize,
      titleColor: savedTitleColor,
      titleBackground: savedTitleBg,
      timestampFontSize: savedTsFontSize,
      timestampColor: savedTsColor,
      timestampBackground: savedTsBg,
      overlayFontSize: savedTitleFontSize,
      overlayColor: savedTitleColor,
      overlayBackground: savedTitleBg,
      overlayZoom: status.config.overlayZoom || 100,
    };
    drawOverlay();
  }
});

// ── Audio device helpers (module scope so loadStreamConfig can call them) ──────

function updateAudioDeviceRowVisibility() {
  const sourceTypeEl = document.getElementById("cameraSourceType");
  const inputType    = sourceTypeEl ? sourceTypeEl.value : "usb";
  const audioEnabled = audioEnabledCheckbox && audioEnabledCheckbox.checked;
  const audioSource  = audioSourceTypeSelect ? audioSourceTypeSelect.value : "video";

  // "Audio From" selector only makes sense for RTSP, RTMP, and NDI sources, which
  // carry embedded audio.  For USB the audio always comes from an ALSA device, so
  // the "From video source" option would be misleading — hide the selector in that case.
  const showAudioSourcePicker = audioEnabled && (inputType === "rtsp" || inputType === "rtmp" || inputType === "ndi");
  if (audioSourceRow) {
    audioSourceRow.style.display = showAudioSourcePicker ? "" : "none";
  }

  // ALSA device picker is visible when:
  //   • USB source (audio always from ALSA), or
  //   • RTSP/NDI source AND user has selected "External device"
  const showDevicePicker = audioEnabled && (inputType === "usb" || audioSource === "external");
  // A hidden control has no width, so anything measured against it is
  // meaningless — re-measure once the row is on screen.
  if (showDevicePicker) requestAnimationFrame(() => syncAudioDeviceInfo());
  if (audioDeviceRow) {
    audioDeviceRow.style.display = showDevicePicker ? "" : "none";
  }

  // The music filter applies to whatever audio the stream carries, so it shows
  // whenever audio is on; the strength slider only matters while it is enabled.
  if (audioFilterRow) {
    audioFilterRow.style.display = audioEnabled ? "" : "none";
  }
  if (audioFilterStrengthRow) {
    const filterOn = audioEnabled && audioFilterCheckbox && audioFilterCheckbox.checked;
    audioFilterStrengthRow.style.display = filterOn ? "" : "none";
  }
}

/**
 * Show the full value of a control whose text has been clipped.
 *
 * Long ALSA device names ("OBSBOT Tiny 2 Lite — USB Audio (plughw:0,0)") used
 * to widen the settings panel past the screen, so the operator had to swipe
 * sideways to read a row. The text is clipped now; this is how to get it back.
 *
 * The trigger is a separate ⓘ button rather than the control itself, because
 * this panel is driven from a tablet: tapping a <select> opens the native
 * picker, and a `title` tooltip — which is set here too, for a mouse — never
 * appears on touch at all.
 *
 * The button only exists when it is needed: `sync()` measures the text against
 * the room the control has and shows or hides it.
 */
function attachValuePopover(control, button, getText) {
  if (!control || !button) return () => {};

  const sync = () => {
    const text = (getText() || "").trim();
    control.title = text;
    button.classList.toggle("is-needed", !!text && !textFitsIn(control, text));
  };

  button.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    showValuePopover(button, (getText() || "").trim());
  });

  return sync;
}

// Measuring a <select>'s overflow is not something the DOM will answer —
// scrollWidth tracks its box, not the selected option's text — so the text is
// measured in the control's own font and compared with the room it has.
let _textRuler = null;
function textFitsIn(control, text) {
  if (!_textRuler) _textRuler = document.createElement("canvas").getContext("2d");
  const cs = window.getComputedStyle(control);
  const width = control.clientWidth;
  if (!width) return true;                 // hidden: nothing is clipped yet
  _textRuler.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const padding = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  // A <select> also keeps room for its own dropdown arrow.
  const arrow = control.tagName === "SELECT" ? 22 : 0;
  return _textRuler.measureText(text).width <= width - padding - arrow;
}

let _valuePopover = null;
function showValuePopover(anchor, text) {
  if (!text) return;
  if (!_valuePopover) {
    _valuePopover = document.createElement("div");
    _valuePopover.className = "value-popover";
    document.body.appendChild(_valuePopover);
    // Anything that moves the page moves the anchor out from under it.
    const close = () => hideValuePopover();
    document.addEventListener("click", close);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  }
  _valuePopover.textContent = text;
  _valuePopover.style.visibility = "hidden";
  _valuePopover.style.display = "block";

  // Hang it under the button, pulled back from the right edge if it would
  // otherwise run off a tablet screen.
  const a = anchor.getBoundingClientRect();
  const p = _valuePopover.getBoundingClientRect();
  const margin = 8;
  let left = a.right - p.width;
  left = Math.max(margin, Math.min(left, window.innerWidth - p.width - margin));
  let top = a.bottom + 6;
  if (top + p.height > window.innerHeight - margin) top = Math.max(margin, a.top - p.height - 6);
  _valuePopover.style.left = `${Math.round(left)}px`;
  _valuePopover.style.top = `${Math.round(top)}px`;
  _valuePopover.style.visibility = "visible";
}

function hideValuePopover() {
  if (_valuePopover) _valuePopover.style.display = "none";
}

// The device row's ⓘ: the full name of whatever is selected.
//
// A hoisted function rather than a const holding the closure, because this is
// called from listener wiring and from updateAudioDeviceRowVisibility(), both
// of which can run before this point in the file — a const would still be in
// its temporal dead zone and throw.
let _audioDeviceInfoSync = null;
function syncAudioDeviceInfo() {
  if (!_audioDeviceInfoSync) {
    _audioDeviceInfoSync = attachValuePopover(
      audioDeviceSelect,
      audioDeviceInfoBtn,
      () => {
        const opt = audioDeviceSelect && audioDeviceSelect.selectedOptions[0];
        return opt ? opt.textContent : "";
      }
    );
  }
  _audioDeviceInfoSync();
}

/** Filter strength as the 0-1 fraction the server stores. */
function currentAudioFilterStrength() {
  if (!audioFilterStrength) return 1;
  const pct = parseInt(audioFilterStrength.value, 10);
  return Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) / 100 : 1;
}

function updateAudioFilterStrengthLabel() {
  if (audioFilterStrengthVal && audioFilterStrength) {
    audioFilterStrengthVal.textContent = `${audioFilterStrength.value}%`;
  }
}

/**
 * The audio device to send with a start/restart.
 *
 * The <select> reads "" until loadAudioDevices() has populated it, so reading
 * .value directly would send an empty audioDevice on every start from a freshly
 * loaded page — silently wiping the saved device server-side.  dataset.savedDevice
 * holds what loadStreamConfig() read from the server, so fall back to that
 * whenever the list has no real selection yet.
 */
function currentAudioDevice() {
  if (!audioDeviceSelect) return "";
  return audioDeviceSelect.value || audioDeviceSelect.dataset.savedDevice || "";
}

async function loadAudioDevices() {
  if (!audioDeviceSelect) return;
  audioDeviceSelect.innerHTML = "<option>Scanning…</option>";
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 5000);
    const r = await fetch(`/api/audio/devices?cam=${activeCamIndex}`, { signal: ctrl.signal });
    clearTimeout(tid);
    const data = await r.json();
    audioDeviceSelect.innerHTML = "";
    if (!data.devices || data.devices.length === 0) {
      audioDeviceSelect.innerHTML = "<option value=''>No audio devices found</option>";
      return;
    }
    data.devices.forEach(({ device, name }) => {
      const opt = document.createElement("option");
      opt.value = device;
      opt.textContent = name;
      audioDeviceSelect.appendChild(opt);
    });
    // Pre-select priority:
    //  1. The device saved in streamConfig for this camera (dataset.savedDevice,
    //     updated by loadStreamConfig() on every camera tab switch).
    //  2. The server's auto-detected current device (data.current) — used when
    //     no device has been explicitly saved yet (empty audioDevice in config).
    // If the saved device string isn't present in the populated list (e.g. it was
    // saved on a different machine or the card number changed), fall back to
    // data.current so the user always sees a valid, usable selection.
    const saved = audioDeviceSelect.dataset.savedDevice;
    const preferred = saved || data.current;
    if (preferred) {
      audioDeviceSelect.value = preferred;
      // If the preferred value wasn't found in the list, fall back to data.current.
      if (audioDeviceSelect.value !== preferred && data.current) {
        audioDeviceSelect.value = data.current;
      }
    }
    // Mark that devices have been loaded at least once so switchCamera() can
    // auto-refresh the list (and selection) on subsequent tab switches.
    _audioDevicesLoaded = true;
    syncAudioDeviceInfo();
  } catch (e) {
    audioDeviceSelect.innerHTML = "<option value=''>Error — click 🔄 to retry</option>";
  }
  syncAudioDeviceInfo();
}

// Load stream configuration on page load
async function loadStreamConfig() {
  // Bail if the user switches tabs while this request is in flight, so a
  // late response for the previous camera can't overwrite the current panel.
  const reqCam = activeCamIndex;
  try {
    const response = await fetch(`/api/stream/config?cam=${reqCam}`);
    const data = await response.json();
    if (reqCam !== activeCamIndex) return;
    if (data.success && data.config) {
      console.log("📡 Loaded stream config:", data.config);

      // Update UI with saved settings. YouTube and Facebook are no longer Output Modes
      // (they're Stream Destinations, restreamed by DigitalPool): a camera saved in one
      // of the old modes pushes to the same full URL, so it opens as RTMP Push with it.
      const savedProtocol    = ["youtube", "facebook"].includes(data.config.protocol) ? "rtmp" : (data.config.protocol || "rtsp");
      const savedDestination = data.config.destination || "";
      streamProtocol.value = savedProtocol;
      streamDestination.value = savedDestination;
      // Stream Destinations (restream.js) show whether the datacenter gets this camera
      document.dispatchEvent(new CustomEvent("dp:stream-config-loaded", { detail: { protocol: savedProtocol } }));
      // Best-effort for the moment before applyBitrateOptions() rebuilds the menu;
      // _pendingBitrate is what actually survives, since 30/40 Mbps only exist as
      // options once a high-throughput resolution/framerate is selected.
      _pendingBitrate = data.config.bitrate || 2000000;
      streamBitrate.value = String(_pendingBitrate);
      // Stash the saved framerate/resolution so loadCameraCapabilities() honors
      // them when it rebuilds the menus from the camera's real capabilities —
      // even for values not in the static fallback lists (e.g. a 100 fps camera
      // or an unusual resolution). The .value assignments below are best-effort
      // for the brief moment before that async rebuild finalizes the options.
      _pendingFramerate = data.config.framerate || 30;
      streamFramerate.value = String(_pendingFramerate);
      streamCodec.value = data.config.codec || "h264";
      streamKeyframeInterval.value = String(data.config.keyframeInterval || 1);
      const w = data.config.width || 1920, h = data.config.height || 1080;
      const resKey = `${w}x${h}`;
      _pendingResolution = resKey;
      // Only assign if the option exists; otherwise fall back to 1080p.
      streamResolution.value = Array.from(streamResolution.options).some((o) => o.value === resKey) ? resKey : "1920x1080";
      audioEnabledCheckbox.checked = data.config.audioEnabled !== false; // default true

      // Restore audio source type selection (default "video").
      if (audioSourceTypeSelect) {
        audioSourceTypeSelect.value = data.config.audioSource || "video";
      }

      // Store the saved audio device so loadAudioDevices() can pre-select it.
      // We do NOT trigger an arecord scan here — it can be slow and would block
      // the page startup.  switchCamera() triggers loadAudioDevices() automatically
      // once the user has loaded devices at least once (_audioDevicesLoaded flag).
      if (audioDeviceSelect) {
        const dev = data.config.audioDevice || "";
        audioDeviceSelect.dataset.savedDevice = dev;
        // If the dropdown is already populated (user previously clicked 🔄),
        // immediately update the selected option so switching tabs gives instant
        // visual feedback without waiting for the async loadAudioDevices() call.
        if (_audioDevicesLoaded && dev && audioDeviceSelect.options.length > 0 &&
            audioDeviceSelect.options[0].value) {
          audioDeviceSelect.value = dev;
        }
      }

      // Restore the music filter (on unless it was turned off).
      if (audioFilterCheckbox) {
        audioFilterCheckbox.checked = data.config.audioFilter !== false;
      }
      if (audioFilterStrength) {
        const saved = data.config.audioFilterStrength;
        audioFilterStrength.value = Math.round((saved == null ? 1 : saved) * 100);
        updateAudioFilterStrengthLabel();
      }

      updateAudioDeviceRowVisibility();

      // Enforce H.265 restriction on RTMP (FLV container only supports H.264)
      const h265Option = streamCodec.querySelector('option[value="h265"]');
      if (savedProtocol === "rtmp") {
        h265Option.disabled = true;
        if (streamCodec.value === "h265") streamCodec.value = "h264";
      } else {
        h265Option.disabled = false;
      }

      // Update custom dropdowns. updateCustomDropdownDisplay handles both the
      // closed display AND the .selected highlight on the option rows (and
      // data-html / SVG logos) — the earlier manual updates only touched the
      // closed display, leaving the open menu highlighting the stale default.
      updateCustomDropdownDisplay(streamProtocol);
      updateCustomDropdownDisplay(streamBitrate);
      updateCustomDropdownDisplay(streamFramerate);
      updateCustomDropdownDisplay(streamCodec);
      updateCustomDropdownDisplay(streamResolution);

      // Show/hide destination field and connection info box based on UI protocol selection
      updateConnectionInfo(streamProtocol.value, deviceLocalIP);

      // Restore video orientation (flip) settings
      if (flipHorizontalCheckbox) flipHorizontalCheckbox.checked = data.config.flipHorizontal || false;
      if (flipVerticalCheckbox)   flipVerticalCheckbox.checked   = data.config.flipVertical   || false;
      if (panInvertedCheckbox)    panInvertedCheckbox.checked    = data.config.panInverted    || false;
      if (tiltInvertedCheckbox)   tiltInvertedCheckbox.checked   = data.config.tiltInverted   || false;

      // Auto-home interval (0 = off). `?? 2` rather than `|| 2` so a stored 0
      // survives the reload instead of reverting to the default.
      if (autoHomeMinutesInput) autoHomeMinutesInput.value = data.config.autoHomeMinutes ?? 2;

      // Rebuild the resolution + framerate menus from the camera's actual
      // capabilities. This also honors the _pendingResolution/_pendingFramerate
      // stashed above and finalizes the dropdown selections.
      loadCameraCapabilities();
    }
  } catch (error) {
    console.error("❌ Error loading stream config:", error);
  }
}

// Save flip orientation to server.
// • Not streaming → shows "🔄 Applying flip…" banner; server restarts idle preview
//   and emits refreshIdlePreview, which hides the banner once the first frame arrives.
// • Streaming → shows existing "Restarting Stream…" UI via restartStream socket event.
async function saveFlipConfig() {
  const flipHorizontal = flipHorizontalCheckbox ? flipHorizontalCheckbox.checked : false;
  const flipVertical   = flipVerticalCheckbox   ? flipVerticalCheckbox.checked   : false;
  const panInverted    = panInvertedCheckbox    ? panInvertedCheckbox.checked    : false;
  const tiltInverted   = tiltInvertedCheckbox   ? tiltInvertedCheckbox.checked   : false;

  // Show progress feedback immediately — before the network round-trip.
  const previewStatus = document.getElementById("overlayPreviewStatus");
  if (!isCurrentlyStreaming && previewStatus) {
    previewStatus.textContent = "🔄 Applying flip…";
    previewStatus.style.display = "block";
  }

  try {
    const resp = await fetch(`/api/stream/config?cam=${activeCamIndex}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flipHorizontal, flipVertical, panInverted, tiltInverted }),
    });
    const result = await resp.json();
    console.log(`🔄 Flip config saved — H=${flipHorizontal} V=${flipVertical}`);

    if (result.restartStreamNeeded) {
      // Stream is live — use the atomic restartStream path so the existing
      // "Restarting…" status UI and preview switching are handled consistently.
      // The POST above already saved the new flip values to streamConfig on the
      // server, so we do NOT include flip here — the server uses its saved values.
      const [resW, resH] = streamResolution.value.split("x").map(Number);
      const config = {
        protocol:     streamProtocol.value,
        destination:  streamDestination.value,
        bitrate:      parseInt(streamBitrate.value),
        audioEnabled: audioEnabledCheckbox ? audioEnabledCheckbox.checked : true,
        audioSource:  audioSourceTypeSelect ? audioSourceTypeSelect.value : "video",
        audioDevice:  currentAudioDevice(),
        audioFilter:  audioFilterCheckbox ? audioFilterCheckbox.checked : true,
        audioFilterStrength: currentAudioFilterStrength(),
        width:        resW,
        height:       resH,
        framerate:    parseInt(streamFramerate.value),
        codec:        streamCodec.value,
        keyframeInterval: parseFloat(streamKeyframeInterval.value),
      };
      socket.emit("restartStream", { ...config, cameraIndex: activeCamIndex });
    }
    // If not streaming: the server emits refreshIdlePreview which triggers
    // switchToWebRTCPreview() → its onConnected callback resets the banner text
    // and hides it once the first frame arrives.
  } catch (err) {
    console.error("❌ Failed to save flip config:", err);
    if (previewStatus && !isCurrentlyStreaming) previewStatus.style.display = "none";
  }
}

// Wire flip / pan-invert checkbox change events
if (flipHorizontalCheckbox) flipHorizontalCheckbox.addEventListener("change", saveFlipConfig);
if (flipVerticalCheckbox)   flipVerticalCheckbox.addEventListener("change", saveFlipConfig);
if (panInvertedCheckbox)    panInvertedCheckbox.addEventListener("change", saveFlipConfig);
if (tiltInvertedCheckbox)   tiltInvertedCheckbox.addEventListener("change", saveFlipConfig);

// Save the auto-home interval. Saved on its own rather than through
// saveFlipConfig() because it touches nothing in the pipeline — no preview
// restart, no stream restart, the server just re-arms its countdown.
async function saveAutoHomeConfig() {
  if (!autoHomeMinutesInput) return;
  let minutes = parseInt(autoHomeMinutesInput.value, 10);
  if (!Number.isFinite(minutes) || minutes < 0) minutes = 0;
  minutes = Math.min(minutes, 240);
  autoHomeMinutesInput.value = minutes; // reflect the clamp back to the user
  try {
    await fetch(`/api/stream/config?cam=${activeCamIndex}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoHomeMinutes: minutes }),
    });
    console.log(`🏠 Auto-home ${minutes ? `set to ${minutes} min` : "disabled"}`);
  } catch (err) {
    console.error("❌ Failed to save auto-home setting:", err);
  }
}

if (autoHomeMinutesInput) autoHomeMinutesInput.addEventListener("change", saveAutoHomeConfig);

// ── Data-driven resolution / framerate dropdowns ────────────────────────────
// The resolution and framerate menus are populated from what the active camera
// actually advertises via `v4l2-ctl --list-formats-ext` (relayed by
// /api/camera/capabilities). This means whatever modes the camera supports —
// including uncommon resolutions or high rates like 100/120 fps — show up, and
// modes it can't do never appear, so the user can't start a stream that v4l2src
// would reject with "not-negotiated (-4)".

// Per-resolution framerates the active camera advertises ("WxH" → [fps,…]),
// populated by loadCameraCapabilities(). Empty {} for network sources (RTSP/NDI,
// which are transcoded so the camera imposes no constraint) or before load.
let cameraFramerates = {};

// Saved config values to honor on the next capabilities-driven rebuild. Needed
// because the saved resolution/framerate may not exist in the current (static
// or previous-camera) option list yet — we can't just set select.value.
let _pendingResolution = null;
let _pendingFramerate  = null;
let _pendingBitrate    = null;

// Fallbacks used when there is no camera capability data (network source, or
// the capability query failed). Match the original static HTML menus.
const DEFAULT_RESOLUTIONS = ["1280x720", "1920x1080", "3840x2160"];
const DEFAULT_FRAMERATES  = [24, 25, 30, 50, 60];

function _resArea(res) {
  const [w, h] = String(res).split("x").map(Number);
  return (w || 0) * (h || 0);
}

function formatResolutionLabel(res) {
  const [w, h] = String(res).split("x").map(Number);
  const known = { "1280x720": "720p", "1920x1080": "1080p", "2560x1440": "1440p", "3840x2160": "4K" };
  return known[res] ? `${w}×${h} (${known[res]})` : `${w}×${h}`;
}

// Pick a sensible resolution when the saved/selected one isn't available:
// prefer 1080p, else the largest that doesn't exceed 1080p, else the smallest.
function pickFallbackResolution(values) {
  if (values.includes("1920x1080")) return "1920x1080";
  const area1080 = 1920 * 1080;
  const withArea = values.map((v) => ({ v, a: _resArea(v) }));
  const below = withArea.filter((x) => x.a <= area1080).sort((a, b) => b.a - a.a);
  if (below.length) return below[0].v;
  const asc = withArea.slice().sort((a, b) => a.a - b.a);
  return asc.length ? asc[0].v : "1920x1080";
}

// Repopulate a custom-dropdown's underlying <select> with a fresh option set and
// re-render its custom UI, preserving `preferredValue` if it's still available.
// The change listener lives on the <select> (which persists), so it survives.
function rebuildCustomDropdown(selectEl, items, preferredValue) {
  selectEl.innerHTML = "";
  for (const it of items) {
    const o = document.createElement("option");
    o.value = it.value;
    o.textContent = it.text;
    selectEl.appendChild(o);
  }
  let chosen = items.find((it) => it.value === preferredValue) || items[0];
  if (chosen) selectEl.value = chosen.value;
  const existing = selectEl.parentElement.querySelector(".custom-dropdown");
  if (existing) existing.remove();
  createCustomDropdown(selectEl);
}

// ── Bitrate menu ─────────────────────────────────────────────────────────────
//
// The base set covers every ordinary case. The high options exist because 20 Mbps
// at 4K60 is only ~0.04 bits/pixel — too thin to hold detail — so offering 4K60
// without them is close to pointless.
//
// They are intended for a LOCAL receiver: an OBS instance on the same network
// pulling SRT/RTSP can absorb 40 Mbps comfortably. They are NOT realistic for the
// remote WAN pull, which is bound by upstream bandwidth, so they stay out of the
// menu until the selected format actually warrants them.
const BASE_BITRATES_MBPS = [1, 2, 4, 5, 8, 10, 15, 20];
const HIGH_BITRATES_MBPS = [30, 40];

// Threshold expressed as a pixel RATE rather than a resolution test, because
// that's the thing that actually consumes bitrate. Set just above 4K30
// (3840×2160×30 ≈ 249 Mpx/s) so 4K30 keeps the base list and 4K above 30 fps
// unlocks the extras.
const HIGH_THROUGHPUT_PPS = 3840 * 2160 * 30;

function bitratesFor(res, fps) {
  const pixelsPerSecond = _resArea(res) * (Number.isFinite(fps) ? fps : 30);
  return pixelsPerSecond > HIGH_THROUGHPUT_PPS
    ? BASE_BITRATES_MBPS.concat(HIGH_BITRATES_MBPS)
    : BASE_BITRATES_MBPS;
}

// Rebuild the bitrate menu for the current resolution + framerate. Runs after the
// framerate menu is settled, since the offered set depends on the chosen fps.
function applyBitrateOptions() {
  if (!streamBitrate) return;
  const res = streamResolution ? streamResolution.value : "";
  const fps = streamFramerate ? parseInt(streamFramerate.value, 10) : 30;
  const allowed = bitratesFor(res, fps);
  const maxBps = Math.max(...allowed) * 1000000;

  let desired = _pendingBitrate != null ? _pendingBitrate : parseInt(streamBitrate.value, 10);
  _pendingBitrate = null;
  if (!Number.isFinite(desired)) desired = 2000000;

  // Clamp when the high options are withdrawn — e.g. dropping from 4K60 back to
  // 1080p30 with 40 Mbps selected. rebuildCustomDropdown falls back to items[0]
  // for an unknown value, which here would silently drop the stream to 1 Mbps.
  if (desired > maxBps) {
    console.log(`ℹ️  Bitrate ${desired / 1e6} Mbps isn't offered at ${res}@${fps} — using ${maxBps / 1e6} Mbps`);
    desired = maxBps;
  } else if (!allowed.includes(desired / 1000000)) {
    // A saved value that was never in the list (hand-edited config) — snap to the
    // nearest offered rather than to whichever option happens to be first.
    const nearest = allowed.reduce(
      (best, v) => (Math.abs(v * 1e6 - desired) < Math.abs(best * 1e6 - desired) ? v : best),
      allowed[0]);
    desired = nearest * 1000000;
  }

  const items = allowed.map((mbps) => ({ value: String(mbps * 1000000), text: `${mbps} Mbps` }));
  rebuildCustomDropdown(streamBitrate, items, String(desired));
}

// Rebuild the framerate menu for the currently-selected resolution. Called after
// the resolution list is (re)built and whenever the user changes resolution.
//
// The menu offers exactly what the camera advertises for the chosen resolution in
// the format the pipeline captures in (from /api/camera/capabilities, which parses
// `v4l2-ctl --list-formats-ext`). There is deliberately NO 4K framerate cap:
//
//   A `rates.filter(r => r <= 30)` used to sit here, attributed to an Orange Pi 5
//   encoder limit, but it was applied on every platform regardless of encoder and
//   regardless of whether the second camera was even in use — discarding rates the
//   camera genuinely offers (the ELP 4K U3 does 4K60 in MJPG). It was removed
//   deliberately; do not reinstate it as a blanket rule.
//
// What actually limits 4K60 in practice, none of which a fixed fps filter models:
//   • the NV12↔BGRA vapostproc round-trip used for overlay compositing — the
//     dominant cost on N97-class hardware, and 4K60 is ~8× the pixel throughput
//     of 1080p30 through it (vacompositor won't negotiate as an alternative);
//   • two simultaneous streams contending for the same media engine;
//   • the bitrate ceiling (4K60 needs far more than 1080p to look equivalent);
//   • upstream bandwidth, since delivery is a remote server pulling RTSP.
// streamController._clampFramerateToCamera() still clamps at start time if the
// saved rate isn't one the camera advertises for the configured resolution.
function applyResolutionConstraints() {
  if (!streamFramerate) return;
  const res = streamResolution ? streamResolution.value : "";

  let rates = (cameraFramerates[res] && cameraFramerates[res].length)
    ? cameraFramerates[res].slice()
    : DEFAULT_FRAMERATES.slice();
  if (!rates.length) rates = [30];
  rates.sort((a, b) => a - b);

  // Desired fps: pending saved value on first load → current selection → smart
  // default (30 if available, else highest ≤30, else lowest offered).
  let desired = _pendingFramerate != null ? _pendingFramerate : parseInt(streamFramerate.value, 10);
  _pendingFramerate = null;
  if (!rates.includes(desired)) {
    if (rates.includes(30)) desired = 30;
    else {
      const below = rates.filter((r) => r <= 30);
      desired = below.length ? Math.max(...below) : Math.min(...rates);
    }
  }

  const items = rates.map((f) => ({ value: String(f), text: `${f} fps` }));
  rebuildCustomDropdown(streamFramerate, items, String(desired));

  // The bitrate menu depends on the framerate that just settled.
  applyBitrateOptions();
}

// Query the backend for what the active source can deliver and rebuild the
// resolution + framerate menus from it. Call after loadStreamConfig and after a
// successful camera-source switch.
async function loadCameraCapabilities() {
  if (!streamResolution) return;
  try {
    const r = await fetch(`/api/camera/capabilities?cam=${activeCamIndex}`);
    const d = await r.json();
    cameraFramerates = d.framerates || {};

    const resValues = Object.keys(cameraFramerates);
    const list = (resValues.length ? resValues : DEFAULT_RESOLUTIONS)
      .slice()
      .sort((a, b) => _resArea(b) - _resArea(a)); // largest first

    let preferredRes = _pendingResolution || streamResolution.value;
    if (!list.includes(preferredRes)) preferredRes = pickFallbackResolution(list);
    _pendingResolution = null;

    const items = list.map((res) => ({ value: res, text: formatResolutionLabel(res) }));
    rebuildCustomDropdown(streamResolution, items, preferredRes);

    applyResolutionConstraints(); // rebuild framerate menu for the chosen resolution
  } catch (e) {
    console.warn("⚠️  Could not load camera capabilities:", e.message);
    _pendingResolution = null;
    _pendingFramerate = null;
  }
}

if (streamResolution) {
  streamResolution.addEventListener("change", applyResolutionConstraints);
}
// Changing framerate alone (without touching resolution) also changes whether the
// high bitrates apply — e.g. 4K 30 → 60.
if (streamFramerate) {
  streamFramerate.addEventListener("change", applyBitrateOptions);
}

// Load stream config on page load, then populate the ALSA device list so the
// saved audio device is visible as the selected option.  The scan is an ordinary
// async fetch — it does not block page startup — and without it the dropdown sits
// on its "Click 🔄 to load devices" placeholder after every reload, making a saved
// device look unset.
loadStreamConfig().then(() => {
  if (audioDeviceSelect) loadAudioDevices();
});

// Fetch and display device IP address.
// Prefers the Ethernet IP so the streaming URL (RTSP/SRT) always shows
// the correct address for OBS and other clients, even when the admin UI
// is being viewed from the WiFi hotspot (192.168.50.1).
const AP_IP = "192.168.50.1";

/**
 * The address other machines use to reach this camera, or null when it has
 * none yet.
 *
 * The hotspot's own address is never it. This used to fall back to the first
 * address on the box, which on a camera with no network is 192.168.50.1 — so
 * "Connect Local Clients To" offered the admin's own hotspot, an address no
 * client on the venue network can reach. A placeholder says "not yet"; a wrong
 * address says "here", and gets pasted into OBS.
 */
function pickDeviceAddress(addresses) {
  const usable = (addresses || []).filter((a) => a.address !== AP_IP && !String(a.address).startsWith("192.168.50."));
  if (!usable.length) return null;
  const eth = usable.filter((a) => /^e(th|n)/.test(a.interface));
  return ((eth.find((a) => a.primary) || eth[0]) || usable[0]).address;
}

async function loadDeviceIp() {
  try {
    const response = await fetch("/api/network");
    const data = await response.json();
    const next = data.success ? pickDeviceAddress(data.addresses) : null;
    const changed = next !== deviceLocalIP;
    deviceLocalIP = next;
    // Refresh connection info box with resolved IP
    updateConnectionInfo(streamProtocol.value, deviceLocalIP);
    if (changed) {
      console.log(`🌐 Device address is now ${deviceLocalIP || "(none)"} — refreshed the client URLs`);
      // Anything else showing an address — the wizard's finishing step prints
      // the same one — hears about it here rather than polling on its own.
      document.dispatchEvent(new CustomEvent("dp:address-changed", { detail: { address: deviceLocalIP } }));
    }
    return changed;
  } catch (error) {
    console.error("❌ Error loading device IP:", error);
    return false;
  }
}
loadDeviceIp();

// A camera's address changes under a page that is already open: it gets plugged
// in, moves to another WiFi, or its lease changes. Nothing reloads the page when
// that happens — the operator is usually looking at it over the hotspot, which
// is exactly the case where the address was wrong to begin with.
setInterval(loadDeviceIp, 15000);

// ═══════════════════════════════════════════════════════════════
//  WiFi / Hotspot Panel
// ═══════════════════════════════════════════════════════════════

(function initWifiPanel() {

  // ── collapse / expand toggle ────────────────────────────────
  const toggle  = document.getElementById("wifiPanelToggle");
  const body    = document.getElementById("wifiPanelBody");
  const chevron = document.getElementById("wifiChevron");
  if (toggle) {
    // Start collapsed
    body.style.display = "none";
    chevron.textContent = "▶";

    toggle.addEventListener("click", () => {
      const open = body.style.display !== "none";
      body.style.display = open ? "none" : "block";
      chevron.textContent = open ? "▶" : "▼";
    });
  }

  // ── helper: show a temporary message ───────────────────────
  function showMsg(el, text, isError = false) {
    if (!el) return;
    el.textContent = text;
    el.style.color = isError ? "#f87171" : "#4ade80";
    setTimeout(() => { el.textContent = ""; }, 5000);
  }

  // ── load & display current WiFi / AP status ─────────────────
  async function loadWifiStatus() {
    try {
      const r = await fetch("/api/wifi/status");
      const d = await r.json();
      if (!d.success) return;

      // The Device Hotspot card is hidden on a camera that has no hotspot —
      // under BLE onboarding it never raises one, so offering an SSID and
      // password for it would be offering a setting that does nothing. Shown
      // only when the device says the hotspot applies, which keeps it working
      // for boxes still on hotspot onboarding.
      const hotspotCard = document.getElementById("hotspotCard");
      if (hotspotCard) {
        hotspotCard.style.display = d.hotspotAvailable === false ? "none" : "";
      }
      // The Ethernet-change warning offers the hotspot as a way back in. On a
      // camera that has none, that is advice which would strand whoever
      // follows it — the way back is the DigitalPool app over Bluetooth.
      const ethHint = document.getElementById("ethFallbackHint");
      if (ethHint) {
        if (d.hotspotAvailable === false) {
          ethHint.textContent = ", or reach the camera from the DigitalPool app over Bluetooth";
        }
      }

      // AP badge
      const badge = document.getElementById("apBadge");
      if (badge) {
        badge.textContent = d.apRunning ? "● Active" : "○ Inactive";
        badge.className = "ap-badge " + (d.apRunning ? "ap-badge-on" : "ap-badge-off");
      }
      setText("apSsid",     d.apSsid     || "—");
      setText("apPassword", d.apPassword || "—");

      const urlEl = document.getElementById("apAdminUrl");
      if (urlEl && d.apAdminUrl) {
        urlEl.textContent = d.apAdminUrl;
        urlEl.href = d.apAdminUrl;
      }

      setText("connectedNetwork", d.connectedNetwork || "Not connected");
    } catch (e) {
      console.warn("WiFi status fetch failed:", e.message);
    }
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  // ── Ethernet / network status ───────────────────────────────
  async function loadNetworkStatus() {
    try {
      const r = await fetch("/api/network");
      const d = await r.json();
      if (!d.success) return;

      // All ethernet addresses (eth*, en*), filtered by primary default-route
      // interface when multiple ethernet ports exist (e.g. dual-NIC N97).
      const ethAddrs = d.addresses.filter(a => /^e(th|n)/.test(a.interface));
      const primaryEth = ethAddrs.find(a => a.primary) || ethAddrs[0] || null;
      const allNonAp  = d.addresses.filter(a => a.interface !== 'lo');

      const ethEl   = document.getElementById("ethernetStatus");
      const ethIpEl = document.getElementById("ethernetIp");
      const allEl   = document.getElementById("allIps");

      if (ethEl) {
        if (primaryEth) {
          ethEl.textContent = "🟢 Connected";
          ethEl.style.color = "#4ade80";
        } else {
          ethEl.textContent = "🔴 Not connected";
          ethEl.style.color = "#f87171";
        }
      }
      if (ethIpEl) {
        ethIpEl.textContent = primaryEth ? primaryEth.address : '—';
      }
      if (allEl) {
        allEl.textContent = allNonAp.map(a => `${a.interface}: ${a.address}`).join('\n') || '—';
      }
    } catch (e) {
      console.warn("Network status fetch failed:", e.message);
    }
  }

  // ── WiFi client (USB dongle) status + scan/connect ──────────
  const wifiUnavail    = document.getElementById("wifiClientUnavailable");
  const wifiAvail      = document.getElementById("wifiClientAvailable");
  const wifiStatusEl   = document.getElementById("wifiClientStatus");
  const wifiSsidRow    = document.getElementById("wifiClientSsidRow");
  const wifiSsidEl     = document.getElementById("wifiClientSsid");
  const wifiIpRow      = document.getElementById("wifiClientIpRow");
  const wifiIpEl       = document.getElementById("wifiClientIp");
  const wifiDisconnBtn = document.getElementById("wifiDisconnectBtn");
  const wifiConnectDetails = document.getElementById("wifiConnectDetails");

  function showWifiMsg(text, isError = false) {
    const el = document.getElementById("wifiClientMsg");
    if (!el) return;
    el.textContent = text;
    el.style.color = isError ? "#f87171" : "#4ade80";
    if (!isError) setTimeout(() => { el.textContent = ""; }, 5000);
  }

  async function loadWifiClientStatus() {
    try {
      const r = await fetch("/api/wifi/client/status");
      const d = await r.json();
      if (!d.success || !d.available) {
        if (wifiUnavail) wifiUnavail.style.display = "";
        if (wifiAvail)   wifiAvail.style.display   = "none";
        return;
      }
      if (wifiUnavail) wifiUnavail.style.display = "none";
      if (wifiAvail)   wifiAvail.style.display   = "";

      const connected = d.state === "connected";
      if (wifiStatusEl) {
        wifiStatusEl.textContent = connected ? "🟢 Connected" : "⚪ Not connected";
        wifiStatusEl.style.color = connected ? "#4ade80" : "rgba(255,255,255,0.5)";
      }
      if (wifiSsidRow) wifiSsidRow.style.display = connected ? "flex" : "none";
      if (wifiSsidEl)  wifiSsidEl.textContent    = d.ssid || "—";
      if (wifiIpRow)   wifiIpRow.style.display   = (connected && d.ip) ? "flex" : "none";
      if (wifiIpEl)    wifiIpEl.textContent       = d.ip || "—";
      if (wifiDisconnBtn) wifiDisconnBtn.style.display = connected ? "" : "none";
    } catch (e) {
      console.warn("WiFi client status fetch failed:", e.message);
    }
  }

  // ── WiFi scan ───────────────────────────────────────────────────────────────
  // Nobody reads a magnifying glass as "you must press this first". Opening the
  // list is the natural way to ask what is nearby, so opening it scans — the
  // button is now the way to scan AGAIN, not the way to scan at all.
  let _wifiScanning = false;
  let _wifiScanAt   = 0;
  const WIFI_SCAN_FRESH_MS = 60000;   // a list older than this is worth redoing

  async function scanWifiNetworks() {
    const btn    = document.getElementById("wifiScanBtn");
    const select = document.getElementById("wifiNetworkSelect");
    if (!select || _wifiScanning) return;
    _wifiScanning = true;
    if (btn) { btn.disabled = true; btn.textContent = "⏳"; }
    select.innerHTML = '<option value="">🔍 Searching for networks…</option>';
    try {
      const r = await fetch("/api/wifi/networks");
      const d = await r.json();
      select.innerHTML = '<option value="">— Select network —</option>';
      if (d.success && d.networks?.length) {
        d.networks.forEach(n => {
          const opt = document.createElement("option");
          opt.value = n.ssid;
          const bars = n.signal >= 75 ? "▂▄▆█" : n.signal >= 50 ? "▂▄▆_" : n.signal >= 25 ? "▂▄__" : "▂___";
          const lock = n.security ? " 🔒" : "";
          opt.textContent = `${n.ssid}  ${bars}${lock}`;
          opt.dataset.security = n.security || "";
          select.appendChild(opt);
        });
        _wifiScanAt = Date.now();
      } else {
        select.innerHTML = '<option value="">No networks found — press 🔍 to look again</option>';
        _wifiScanAt = 0;   // nothing found is not a list worth keeping
      }
    } catch (e) {
      select.innerHTML = '<option value="">Scan failed — press 🔍 to try again</option>';
      _wifiScanAt = 0;
    } finally {
      _wifiScanning = false;
      if (btn) { btn.disabled = false; btn.textContent = "🔍"; }
    }
  }

  document.getElementById("wifiScanBtn")?.addEventListener("click", () => scanWifiNetworks());

  // Opening the list with nothing in it (or something stale) scans first.
  //
  // The picker is held shut while that happens: a native select renders its
  // options when it opens and does not re-render them underneath an open
  // picker, so letting it open on an empty list would show an empty list and
  // keep showing it after the results arrived.
  const wifiSelectEl = document.getElementById("wifiNetworkSelect");
  async function scanBeforeOpening(e) {
    if (_wifiScanning) { e.preventDefault(); return; }
    if (_wifiScanAt && Date.now() - _wifiScanAt < WIFI_SCAN_FRESH_MS) return;
    e.preventDefault();
    await scanWifiNetworks();
    wifiSelectEl.focus();
    // Re-open it for them where the browser allows it. This needs a live user
    // gesture, which the scan has usually outlived, so a second tap is the
    // normal path and this is a bonus rather than the mechanism.
    try { wifiSelectEl.showPicker?.(); } catch { /* they tap again */ }
  }
  wifiSelectEl?.addEventListener("mousedown", scanBeforeOpening);
  wifiSelectEl?.addEventListener("keydown", (e) => {
    // Enter, Space and the arrows are how a keyboard opens a select.
    if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) scanBeforeOpening(e);
  });

  // Show/hide password field based on selected network's security
  document.getElementById("wifiNetworkSelect")?.addEventListener("change", function () {
    const opt = this.options[this.selectedIndex];
    const hasSecurity = opt?.dataset.security && opt.dataset.security !== "";
    const pwRow = document.getElementById("wifiPasswordRow");
    if (pwRow) pwRow.style.display = (hasSecurity && this.value) ? "" : "none";
  });

  // Connect button
  document.getElementById("wifiConnectBtn")?.addEventListener("click", async () => {
    const ssid = document.getElementById("wifiNetworkSelect")?.value;
    const pw   = document.getElementById("wifiPassword")?.value.trim();
    if (!ssid) { showWifiMsg("Select a network first", true); return; }
    showWifiMsg("⏳ Connecting…");
    const btn = document.getElementById("wifiConnectBtn");
    btn.disabled = true;
    try {
      const r = await fetch("/api/wifi/connect", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid, password: pw || undefined }),
      });
      const d = await r.json();
      if (d.success) {
        showWifiMsg(`✅ Connected to ${ssid}`);
        if (wifiConnectDetails) wifiConnectDetails.open = false;
        await loadWifiClientStatus();
        // The address almost certainly just changed; do not make them wait for
        // the poll, or worse, reload the page to find out.
        await loadDeviceIp();
      } else {
        showWifiMsg(`❌ ${d.error || "Connection failed"}`, true);
      }
    } catch (e) {
      showWifiMsg(`❌ ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Disconnect button
  document.getElementById("wifiDisconnectBtn")?.addEventListener("click", async () => {
    showWifiMsg("⏳ Disconnecting…");
    const btn = document.getElementById("wifiDisconnectBtn");
    btn.disabled = true;
    try {
      const r = await fetch("/api/wifi/disconnect", { method: "POST" });
      const d = await r.json();
      if (d.success) {
        showWifiMsg("✅ Disconnected");
        await loadWifiClientStatus();
        await loadDeviceIp();
      } else {
        showWifiMsg(`❌ ${d.error}`, true);
      }
    } catch (e) {
      showWifiMsg(`❌ ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // ── save AP config ──────────────────────────────────────────
  document.getElementById("saveApConfig")?.addEventListener("click", async () => {
    const ssid = document.getElementById("newApSsid").value.trim();
    const pw   = document.getElementById("newApPassword").value.trim();
    const msg  = document.getElementById("apConfigMsg");
    if (!ssid && !pw) { showMsg(msg, "Enter a new SSID and/or password", true); return; }
    if (pw && pw.length < 8) { showMsg(msg, "Password must be at least 8 characters", true); return; }

    const btn = document.getElementById("saveApConfig");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const r = await fetch("/api/wifi/ap/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ssid: ssid || undefined, password: pw || undefined }),
      });
      const d = await r.json();
      if (d.success) {
        showMsg(msg, "✅ Hotspot updated — reconnect using the new SSID");
        loadWifiStatus();
      } else {
        showMsg(msg, `❌ ${d.error}`, true);
      }
    } catch (e) {
      showMsg(msg, `❌ ${e.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "💾 Save & Restart Hotspot";
    }
  });

  // ── Ethernet IP config ──────────────────────────────────────
  async function loadEthernetConfig() {
    try {
      const r = await fetch("/api/ethernet/config");
      const d = await r.json();
      if (!d.success) return;

      const dhcpRadio    = document.getElementById("ethModeDhcp");
      const staticRadio  = document.getElementById("ethModeStatic");
      const staticFields = document.getElementById("ethStaticFields");

      if (d.method === 'static') {
        if (staticRadio)  staticRadio.checked = true;
        if (staticFields) staticFields.style.display = 'flex';
        const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val || ''; };
        set("ethIp",      d.ip);
        set("ethPrefix",  d.prefix || '24');
        set("ethGateway", d.gateway);
        set("ethDns",     d.dns);
      } else {
        if (dhcpRadio)    dhcpRadio.checked = true;
        if (staticFields) staticFields.style.display = 'none';
      }
    } catch (e) {
      console.warn("Ethernet config fetch failed:", e.message);
    }
  }

  // Show/hide static fields when mode radio changes
  ['ethModeDhcp', 'ethModeStatic'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', () => {
      const isStatic = document.getElementById("ethModeStatic")?.checked;
      const sf = document.getElementById("ethStaticFields");
      if (sf) sf.style.display = isStatic ? 'flex' : 'none';
    });
  });

  // ── Ethernet warning modal helpers ─────────────────────────────────────
  const ethModal       = document.getElementById("ethWarningModal");
  const ethModalAddr   = document.getElementById("ethModalNewAddress");
  const ethModalCancel = document.getElementById("ethWarningCancel");
  const ethModalConfirm= document.getElementById("ethWarningConfirm");

  function showEthModal(labelText) {
    if (ethModalAddr) ethModalAddr.textContent = labelText;
    if (ethModal)     ethModal.style.display = "flex";
  }
  function hideEthModal() {
    if (ethModal) ethModal.style.display = "none";
  }

  ethModalCancel?.addEventListener("click", hideEthModal);
  // Close on backdrop click
  ethModal?.addEventListener("click", (e) => { if (e.target === ethModal) hideEthModal(); });

  // The actual save — called after the user confirms in the modal
  async function _doSaveEthConfig() {
    hideEthModal();
    const btn = document.getElementById("saveEthConfig");
    const msg = document.getElementById("ethConfigMsg");
    const method = document.getElementById("ethModeStatic")?.checked ? "static" : "dhcp";

    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const body = {
        method,
        ip:      document.getElementById("ethIp")?.value.trim()      || undefined,
        prefix:  document.getElementById("ethPrefix")?.value          || '24',
        gateway: document.getElementById("ethGateway")?.value.trim() || undefined,
        dns:     document.getElementById("ethDns")?.value.trim()     || undefined,
      };
      const r = await fetch("/api/ethernet/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (d.success) {
        showMsg(msg, `✅ ${d.message}`);
        setTimeout(loadNetworkStatus, 3000);
      } else {
        showMsg(msg, `❌ ${d.error}`, true);
      }
    } catch (e) {
      showMsg(msg, `❌ ${e.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "💾 Save Ethernet Config";
    }
  }

  ethModalConfirm?.addEventListener("click", _doSaveEthConfig);

  // Save button — validate then show the warning modal
  document.getElementById("saveEthConfig")?.addEventListener("click", () => {
    const msg    = document.getElementById("ethConfigMsg");
    const method = document.getElementById("ethModeStatic")?.checked ? "static" : "dhcp";
    const port   = window.location.port || "3000";

    if (method === 'static') {
      const ip = document.getElementById("ethIp")?.value.trim();
      if (!ip) { showMsg(msg, "IP address is required for static mode", true); return; }
      const prefix = document.getElementById("ethPrefix")?.value || '24';
      showEthModal(`http://${ip}:${port}`);
    } else {
      // DHCP — new IP will be assigned by router; user won't know it in advance
      showEthModal("New DHCP address (check your router)");
    }
  });

  // ── kick off ────────────────────────────────────────────────
  loadWifiStatus();
  loadNetworkStatus();
  loadEthernetConfig();
  loadWifiClientStatus();
  // Refresh every 30 s
  setInterval(loadWifiStatus,       30_000);
  setInterval(loadNetworkStatus,    30_000);
  setInterval(loadWifiClientStatus, 30_000);

  // Manual refresh button
  document.getElementById("networkRefreshBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "⏳";
    await Promise.all([loadNetworkStatus(), loadWifiStatus(), loadWifiClientStatus()]);
    btn.textContent = "✅";
    setTimeout(() => { btn.textContent = "🔄"; btn.disabled = false; }, 1200);
  });

})();

// ═══════════════════════════════════════════════════════════════
//  Auth — check session, populate header, handle logout
// ═══════════════════════════════════════════════════════════════
(async function initAuth() {
  let currentUser = null;

  // Check who is logged in
  try {
    const res  = await fetch("/api/auth/me");
    const data = await res.json();
    if (res.ok && data.user) {
      currentUser = data.user;
    } else {
      // Not authenticated — redirect to login (unless hotspot)
      window.location.href = "/login";
      return;
    }
  } catch (e) {
    window.location.href = "/login";
    return;
  }

  // Show username in header
  const headerUsername = document.getElementById("headerUsername");
  const headerUser     = document.getElementById("headerUser");
  if (headerUsername) {
    headerUsername.textContent = currentUser.hotspot
      ? "Hotspot Access"
      : `👤 ${currentUser.username}`;
  }
  if (headerUser) headerUser.style.display = "flex";

  // Logout button
  document.getElementById("logoutBtn")?.addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  });

  // A session handed over from the mobile app (BLUETOOTH_ONBOARDING.md §9.2)
  // belongs to a DigitalPool account, not to a local user in users.json. There
  // is no local password to change, so the Change Password form would post to
  // /api/users/app/password and fail with "user not found". Hide it, and offer
  // the header name the app's identity instead of the placeholder username.
  if (currentUser.via === "app") {
    const details = document.getElementById("changePasswordDetails");
    if (details) details.style.display = "none";
    if (headerUsername && currentUser.displayName) {
      headerUsername.textContent = `👤 ${currentUser.displayName}`;
    }
  }

  // Force-password-change banner — show it when forcePasswordChange is set and auto-open admin settings
  if (currentUser.forcePasswordChange && !currentUser.hotspot && currentUser.via !== "app") {
    const banner = document.getElementById("forcePasswordBanner");
    if (banner) banner.style.display = "block";
    // Auto-open the Admin Settings card and the Change Password section
    const adminBody    = document.getElementById("adminSettingsBody");
    const adminChevron = document.getElementById("adminSettingsChevron");
    if (adminBody)    adminBody.style.display = "block";
    if (adminChevron) adminChevron.textContent = "▼";
    document.getElementById("changePasswordDetails")?.setAttribute("open", "");
  }

  // Show User Management + Remote Access sections for admins only
  if (currentUser.role === "admin" || currentUser.hotspot) {
    const sec = document.getElementById("userMgmtSection");
    if (sec) sec.style.display = "block";
    loadUserList();

    const remoteSec = document.getElementById("remoteAccessSection");
    if (remoteSec) remoteSec.style.display = "block";
    await initRegistration();   // sets deviceRegistered + gates start button
    initRemoteAccess();
    // SSH is a dpadmin-only support control — never surface it to venue admins.
    if (currentUser.username === "dpadmin") { initRemoteSsh(); initDefaultOverlay(); }

    // Operators can list and download recordings; only admins change retention
    // or delete footage. The API enforces the same split.
    const recSettings = document.getElementById("recordingsSettingsSection");
    if (recSettings) recSettings.style.display = "block";
  }

  initRecordings();
  initSubscription();   // banner + Start-button gate, for every role

  // ── Software version ─────────────────────────────────────────
  (async () => {
    try {
      const r = await fetch("/api/version");
      const d = await r.json();
      const el = document.getElementById("softwareVersion");
      if (el && !el.dataset.commit) el.textContent = `v${d.version}`;
    } catch { /* silently ignore */ }
  })();

  // ── Update check (admins) ────────────────────────────────────
  // Asked once per page load after login; the server reuses a check from the
  // last five minutes, so reloading doesn't fetch again. The button forces one.
  const isAdminUser = currentUser.role === "admin" || currentUser.hotspot;
  async function checkForUpdates(fresh = false) {
    const status = document.getElementById("updateCheckStatus");
    const badge  = document.getElementById("updateAvailableBadge");
    const dot    = document.getElementById("updateAvailableDot");
    const btn    = document.getElementById("checkUpdatesBtn");
    if (status) { status.textContent = "Checking…"; status.style.color = ""; }
    if (btn) btn.disabled = true;
    try {
      const r = await fetch("/api/software/check" + (fresh ? "?fresh=1" : ""));
      const d = await r.json();
      const ver = document.getElementById("softwareVersion");
      if (ver && d.current?.hash) {
        ver.dataset.commit = d.current.hash;
        ver.textContent = `${d.current.hash} (${d.current.date})`;
      }
      const available = Boolean(d.success && d.available);
      if (badge) badge.style.display = available ? "inline-block" : "none";
      if (dot) dot.style.display = available ? "inline" : "none";
      const installBtn = document.getElementById("installUpdateBtn");
      if (installBtn) installBtn.style.display = available && !d.installing ? "block" : "none";
      if (!status) return;
      if (!d.success) {
        status.textContent = "⚠️ " + (d.error || "Check failed");
        status.style.color = "#fbbf24";
      } else if (d.installing) {
        status.textContent = "🔄 Installing an update…";
        status.style.color = "#facc15";
      } else if (available) {
        status.textContent = `⬆️ ${d.commits} update${d.commits === 1 ? "" : "s"} available (${d.from} → ${d.to})`;
        status.style.color = "#93c5fd";
      } else {
        status.textContent = "✅ Up to date";
        status.style.color = "#4ade80";
      }
    } catch {
      if (status) { status.textContent = "⚠️ Check failed"; status.style.color = "#fbbf24"; }
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  if (isAdminUser) {
    checkForUpdates();
    document.getElementById("checkUpdatesBtn")?.addEventListener("click", () => checkForUpdates(true));

    // Latest version only, forward only (POST /api/software/install). Picking
    // a version or rolling back stays in dpadmin's version history below.
    document.getElementById("installUpdateBtn")?.addEventListener("click", async () => {
      const btn = document.getElementById("installUpdateBtn");
      const msg = document.getElementById("installUpdateMsg");
      if (!confirm("Install the latest software now?\n\nThe camera software restarts, so any stream " +
                   "or recording running now stops for about a minute. This page reloads by itself.")) return;
      btn.disabled = true;
      btn.textContent = "⏳ Installing…";
      msg.textContent = "Downloading and installing — this can take a minute or two…";
      msg.style.color = "#facc15";
      const pollUntilBack = () => {
        const poll = async () => {
          try {
            const pr = await fetch("/api/status");
            if (pr.ok) { setTimeout(() => window.location.reload(), 1500); return; }
          } catch { /* still restarting */ }
          setTimeout(poll, 2000);
        };
        setTimeout(poll, 3000);
      };
      try {
        const r = await fetch("/api/software/install", { method: "POST" });
        const d = await r.json();
        if (!d.success) {
          msg.textContent = (d.code === "UP_TO_DATE" ? "✅ " : "❌ ") + d.error;
          msg.style.color = d.code === "UP_TO_DATE" ? "#4ade80" : "#f87171";
          btn.disabled = false;
          btn.textContent = "⬆️ Install Update";
          if (d.code === "UP_TO_DATE") checkForUpdates();
          return;
        }
        msg.textContent = "🔄 Restarting…";
        showRestartingModal("Installing Update…", "The camera is restarting with the new software — this page will reload automatically.", d.update);
        pollUntilBack();
      } catch {
        // The restart beat the answer — wait for it to come back
        msg.textContent = "🔄 Restarting…";
        showRestartingModal("Installing Update…", "The camera is restarting with the new software — this page will reload automatically.");
        pollUntilBack();
      }
    });
  } else {
    document.getElementById("updateCheckStatus")?.closest(".wifi-info-row")?.remove();
    document.getElementById("checkUpdatesBtn")?.remove();
  }

  // ── Timezone ──────────────────────────────────────────────────
  (async () => {
    try {
      const r = await fetch("/api/timezone");
      const d = await r.json();
      if (!d.success) return;

      const currentEl = document.getElementById("currentTimezone");
      if (currentEl) currentEl.textContent = d.current || "—";

      const sel = document.getElementById("timezoneSelect");
      if (sel && d.timezones) {
        sel.innerHTML = (d.timezones)
          .map(tz => `<option value="${tz.value}"${tz.value === d.current ? " selected" : ""}>${tz.label}</option>`)
          .join("");
      }
    } catch { /* silently ignore */ }
  })();

  document.getElementById("saveTimezoneBtn")?.addEventListener("click", async () => {
    const msg = document.getElementById("timezoneMsg");
    const sel = document.getElementById("timezoneSelect");
    const tz  = sel?.value?.trim();
    if (!tz) { showMsg(msg, "❌ Please select a timezone", true); return; }
    try {
      const r = await fetch("/api/timezone", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ timezone: tz }),
      });
      const d = await r.json();
      if (d.success) {
        showMsg(msg, `✅ Timezone set to ${d.timezone}`);
        const currentEl = document.getElementById("currentTimezone");
        if (currentEl) currentEl.textContent = d.timezone;
      } else {
        showMsg(msg, `❌ ${d.error}`, true);
      }
    } catch (e) {
      showMsg(msg, `❌ ${e.message}`, true);
    }
  });

  // ── Power: restart software (any admin) ──────────────────────
  document.getElementById("restartSoftwareBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("restartSoftwareBtn");
    const msg = document.getElementById("restartSoftwareMsg");

    if (!confirm("Restart the camera software now?")) return;

    btn.disabled = true;
    btn.textContent = "⏳ Restarting…";
    msg.textContent = "🔄 Restarting service…";
    msg.style.color = "#facc15";

    showRestartingModal("Restarting Software…", "Please wait — this page will reload automatically.");

    try {
      await fetch("/api/restart", { method: "POST" });
    } catch { /* server already restarting */ }

    const poll = async () => {
      try {
        const pr = await fetch("/api/status");
        if (pr.ok) {
          msg.textContent = "✅ Restarted — reloading…";
          msg.style.color = "#4ade80";
          setTimeout(() => window.location.reload(), 1500);
          return;
        }
      } catch { /* still restarting */ }
      setTimeout(poll, 2000);
    };
    setTimeout(poll, 3000);
  });

  // ── Power: reboot device (any admin) ─────────────────────────
  document.getElementById("rebootSystemBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("rebootSystemBtn");
    const msg = document.getElementById("rebootSystemMsg");

    if (!confirm("Reboot the entire device? The camera will be offline for 30–60 seconds.")) return;

    btn.disabled = true;
    btn.textContent = "⏳ Rebooting…";
    msg.textContent = "🔄 Device is rebooting — reconnect in about 30–60 seconds…";
    msg.style.color = "#facc15";

    showRestartingModal("Rebooting Device…", "The camera will be offline for 30–60 seconds. This page will reload automatically.");

    try {
      await fetch("/api/reboot", { method: "POST" });
    } catch { /* device already rebooting */ }

    // Reboot takes longer — wait 15s before starting to poll
    const poll = async () => {
      try {
        const pr = await fetch("/api/status");
        if (pr.ok) {
          msg.textContent = "✅ Device back online — reloading…";
          msg.style.color = "#4ade80";
          setTimeout(() => window.location.reload(), 1500);
          return;
        }
      } catch { /* still rebooting */ }
      setTimeout(poll, 3000);
    };
    setTimeout(poll, 15000);
  });

  // ── Power: shut down device (any admin) ──────────────────────
  document.getElementById("shutdownSystemBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("shutdownSystemBtn");
    const msg = document.getElementById("shutdownSystemMsg");

    if (!confirm("Power down the entire device? It will turn off and must be powered on manually to use again.")) return;

    btn.disabled = true;
    btn.textContent = "⏳ Powering down…";
    msg.textContent = "⏻ Device is powering down — power it on manually to use again.";
    msg.style.color = "#facc15";

    try {
      await fetch("/api/shutdown", { method: "POST" });
    } catch { /* device already shutting down */ }
  });

  // ── Targeted USB reset of the active camera ──────────────────
  // Unbinds/rebinds just this camera's USB port (unplug/replug in software) to
  // clear a wedged camera, without touching the WiFi dongle or the other camera.
  document.getElementById("usbResetBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("usbResetBtn");
    const msg = document.getElementById("usbResetMsg");
    const cam = activeCamIndex;

    if (!confirm(`Reset the USB connection for Camera ${cam}? It will briefly go offline (5–10 seconds) and the stream will restart automatically.`)) return;

    btn.disabled = true;
    btn.textContent = "⏳ Resetting USB…";
    msg.textContent = `🔌 Resetting Camera ${cam} USB — reconnecting in a few seconds…`;
    msg.style.color = "#facc15";

    try {
      const r = await fetch(`/api/camera/usb-reset?cam=${cam}`, { method: "POST" });
      const d = await r.json();
      if (!d.success) {
        msg.textContent = "⚠️ " + (d.error || "USB reset failed.");
        msg.style.color = "#f87171";
      } else {
        msg.textContent = `✅ Reset sent for Camera ${cam} — the camera is coming back online…`;
        msg.style.color = "#4ade80";
      }
    } catch {
      msg.textContent = "⚠️ Could not reach the device to reset USB.";
      msg.style.color = "#f87171";
    } finally {
      // Re-enable after the reset window; the preview refreshes itself via socket.
      setTimeout(() => { btn.disabled = false; btn.textContent = "🔌 Reset Camera USB"; }, 12000);
    }
  });

  // ── Timed shutdown + RTC wake (Intel/x86 only) ───────────────
  // Reveal the wake controls only on boards that can wake from a full power-off.
  fetch("/api/power/capabilities").then(r => r.json()).then((d) => {
    if (d && d.timedWake) {
      const sec = document.getElementById("timedWakeSection");
      if (sec) sec.style.display = "block";
    }
  }).catch(() => { /* leave hidden on error */ });

  // Toggle the relative vs absolute inputs when the mode changes.
  document.getElementById("wakeModeSelect")?.addEventListener("change", (e) => {
    const at = e.target.value === "at";
    const inRow = document.getElementById("wakeInRow");
    const atRow = document.getElementById("wakeAtRow");
    if (inRow) inRow.style.display = at ? "none" : "flex";
    if (atRow) atRow.style.display = at ? "block" : "none";
  });

  document.getElementById("shutdownWakeBtn")?.addEventListener("click", async () => {
    const btn  = document.getElementById("shutdownWakeBtn");
    const msg  = document.getElementById("shutdownWakeMsg");
    const mode = document.getElementById("wakeModeSelect")?.value || "in";

    // Resolve the chosen mode down to an absolute epoch (seconds) the server accepts.
    let wakeAt;
    if (mode === "at") {
      const val = document.getElementById("wakeAtInput")?.value;
      if (!val) {
        msg.textContent = "⚠️ Pick a wake date/time first.";
        msg.style.color = "#f87171";
        return;
      }
      // datetime-local has no timezone — new Date(val) parses it in the device's
      // local time, which is what the operator picked.
      wakeAt = Math.floor(new Date(val).getTime() / 1000);
    } else {
      const amount = parseInt(document.getElementById("wakeInAmount")?.value, 10);
      const unit   = parseInt(document.getElementById("wakeInUnit")?.value, 10); // 60 or 3600
      if (!Number.isFinite(amount) || amount < 1 || !Number.isFinite(unit)) {
        msg.textContent = "⚠️ Enter how long to stay off (1 or more).";
        msg.style.color = "#f87171";
        return;
      }
      wakeAt = Math.floor(Date.now() / 1000) + amount * unit;
    }

    if (!Number.isFinite(wakeAt) || wakeAt <= Math.floor(Date.now() / 1000)) {
      msg.textContent = "⚠️ Wake time must be in the future.";
      msg.style.color = "#f87171";
      return;
    }

    const when = new Date(wakeAt * 1000).toLocaleString();
    if (!confirm(`Power down now and automatically wake at ${when}?\n\nThe device will be off until then. This needs the BIOS "Wake on RTC" option enabled.`)) return;

    btn.disabled = true;
    btn.textContent = "⏳ Shutting down…";
    msg.textContent = `⏻ Powering down — the device will wake at ${when}.`;
    msg.style.color = "#facc15";

    try {
      const r = await fetch("/api/shutdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wakeAt }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok === false || d.success === false) {
        btn.disabled = false;
        btn.textContent = "⏻ Shut Down & Wake";
        msg.textContent = "⚠️ " + (d.error || "Could not schedule the timed shutdown.");
        msg.style.color = "#f87171";
      }
    } catch { /* device is powering down */ }
  });

  // ── System Image / golden clone (dpadmin only) ───────────────
  if (currentUser.username === "dpadmin") {
    const imgSec = document.getElementById("systemImageSection");
    if (imgSec) imgSec.style.display = "block";

    const fmtGB = (b) => (b > 0 ? (b / 1e9).toFixed(1) + " GB" : "—");
    const createBtn = () => document.getElementById("createImageBtn");
    const createMsg = () => document.getElementById("createImageMsg");
    let imagePoll = null;

    // Platform / space preview + readiness gate.
    fetch("/api/system/image/info").then(r => r.json()).then((d) => {
      if (!d || !d.success) return;
      const archEl = document.getElementById("sysImageArch");
      const usedEl = document.getElementById("sysImageUsed");
      const freeEl = document.getElementById("sysImageFree");
      if (archEl) archEl.textContent = (d.arch || "unknown") + (d.disk ? "  (" + d.disk + ")" : "");
      if (usedEl) usedEl.textContent = fmtGB(d.usedBytes);
      if (freeEl) freeEl.textContent = fmtGB(d.freeBytes);
      if (!d.ready && createBtn()) {
        createBtn().disabled = true;
        createMsg().textContent = "⚠️ Not ready: missing " + (d.missing || []).join(", ");
        createMsg().style.color = "#facc15";
      }
    }).catch(() => { /* device may not support it (e.g. dev machine) */ });

    // Render the saved-images list.
    async function refreshImageList() {
      const listEl = document.getElementById("sysImageList");
      if (!listEl) return;
      let data;
      try { data = await (await fetch("/api/system/image/list")).json(); } catch { return; }
      if (!data || !data.success) return;

      // Reflect an in-progress capture in the button/message even across reloads.
      const job = data.job;
      if (job && job.running) {
        startProgressPolling();
      } else if (job && job.error) {
        createMsg().textContent = "⚠️ Last capture failed: " + job.error;
        createMsg().style.color = "#f87171";
      }

      if (!data.images.length) {
        listEl.innerHTML = '<div style="font-size:11px;color:rgba(255,255,255,0.4)">No images yet.</div>';
        return;
      }
      const jobRunning = !!(data.job && data.job.running);
      listEl.innerHTML = "";
      data.images.forEach((img) => {
        const isIso = img.kind === "iso";
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:6px 8px";
        const info = document.createElement("div");
        info.style.cssText = "flex:1;min-width:0";
        const when = new Date(img.mtime).toLocaleString();
        const state = img.partial ? (isIso ? " · ⏳ building…" : " · ⏳ capturing…") : "";
        info.innerHTML =
          '<div style="font-size:11px;color:#e2e8f0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + (isIso ? "💿 " : "💾 ") + img.name + '</div>' +
          '<div style="font-size:10px;color:rgba(255,255,255,0.5)">' + (isIso ? "Recovery ISO · " : "Image · ") + fmtGB(img.bytes) + ' · ' + when + state + '</div>';
        row.appendChild(info);

        if (!img.partial) {
          // Build a bootable recovery ISO from a captured image.
          if (!isIso) {
            const build = document.createElement("button");
            build.textContent = "🏗";
            build.title = "Build a bootable ISO that installs this image automatically";
            build.disabled = jobRunning;
            build.style.cssText = "font-size:13px;padding:2px 8px;border:1px solid rgba(99,102,241,0.5);border-radius:5px;background:rgba(99,102,241,0.15);color:#c7d2fe;cursor:pointer";
            build.addEventListener("click", async () => {
              if (!confirm("Build a bootable install ISO from:\n" + img.name + "\n\n• The ISO INSTALLS ITSELF: boot a unit from it, wait, and it images the\n  internal disk and powers off — no operator, no shell, no typing.\n  (A 15s countdown and a manual-recovery entry are in the boot menu.)\n• Downloads the Ubuntu Server base ISO the first time (~2.6 GB).\n• Produces a ~7 GB .iso you flash to an 8 GB+ USB with balenaEtcher.\n• Takes several minutes; runs on the device.\n\nContinue?")) return;
              build.disabled = true;
              try {
                const r = await fetch("/api/system/image/build-iso", {
                  method: "POST", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ image: img.name }),
                });
                const d = await r.json();
                if (!r.ok || !d.success) { alert("Build failed: " + (d.error || r.status)); build.disabled = false; return; }
                startProgressPolling();
              } catch (e) { alert("Build failed: " + e.message); build.disabled = false; }
            });
            row.appendChild(build);
          }

          const dl = document.createElement("a");
          dl.href = "/api/system/image/file/" + encodeURIComponent(img.name);
          dl.textContent = "⬇︎";
          dl.title = "Download";
          dl.setAttribute("download", "");
          dl.style.cssText = "text-decoration:none;font-size:14px;padding:2px 8px;border:1px solid rgba(16,185,129,0.5);border-radius:5px;color:#4ade80";
          row.appendChild(dl);

          const del = document.createElement("button");
          del.textContent = "🗑";
          del.title = "Delete";
          del.disabled = jobRunning;
          del.style.cssText = "font-size:13px;padding:2px 8px;border:1px solid rgba(220,38,38,0.5);border-radius:5px;background:rgba(220,38,38,0.15);color:#fca5a5;cursor:pointer";
          del.addEventListener("click", async () => {
            if (!confirm("Delete " + img.name + "?")) return;
            del.disabled = true;
            try {
              const r = await fetch("/api/system/image/file/" + encodeURIComponent(img.name), { method: "DELETE" });
              if (!r.ok) { const e = await r.json().catch(() => ({})); alert("Delete failed: " + (e.error || r.status)); }
            } catch (e) { alert("Delete failed: " + e.message); }
            refreshImageList();
          });
          row.appendChild(del);
        }
        listEl.appendChild(row);
      });
    }

    // While a capture OR ISO build runs, poll progress and update the message.
    function startProgressPolling() {
      const btn = createBtn(), msg = createMsg();
      if (btn) { btn.disabled = true; btn.textContent = "⏳ Working…"; }
      if (imagePoll) return;
      imagePoll = setInterval(async () => {
        let data;
        try { data = await (await fetch("/api/system/image/list")).json(); } catch { return; }
        const job = data && data.job;
        if (job && job.running) {
          if (msg) {
            if (job.kind === "iso") {
              msg.textContent = "💿 Building recovery ISO — " + (job.phase || "working") + " (" + fmtGB(job.bytes) + "). Runs on the device; you can leave this page.";
            } else {
              msg.textContent = "💾 Capturing… " + fmtGB(job.bytes) + " written so far. Runs on the device; you can leave this page.";
            }
            msg.style.color = "#facc15";
          }
          refreshImageList();  // reflect the ⏳ row + keep other buttons disabled
        } else {
          clearInterval(imagePoll); imagePoll = null;
          if (btn) { btn.disabled = false; btn.textContent = "💾 Create Image"; }
          if (msg) {
            if (job && job.error) { msg.textContent = "⚠️ " + (job.kind === "iso" ? "ISO build" : "Capture") + " failed: " + job.error; msg.style.color = "#f87171"; }
            else if (job && job.kind === "iso") { msg.textContent = "✅ Install ISO ready — download it, flash it to a USB stick, and boot a unit from it."; msg.style.color = "#4ade80"; }
            else { msg.textContent = "✅ Image ready — download it, or click 🏗 to build a self-installing ISO."; msg.style.color = "#4ade80"; }
          }
          refreshImageList();
        }
      }, 2000);
    }

    createBtn()?.addEventListener("click", async () => {
      if (!confirm(
        "Create a full system image?\n\n" +
        "• Any active stream will be STOPPED.\n" +
        "• The image is saved on the device (a few minutes), then you download it from the list.\n\n" +
        "Continue?"
      )) return;
      createBtn().disabled = true;
      createBtn().textContent = "⏳ Starting…";
      createMsg().textContent = "";
      try {
        const r = await fetch("/api/system/image/create", { method: "POST" });
        const d = await r.json();
        if (!r.ok || !d.success) {
          createBtn().disabled = false; createBtn().textContent = "💾 Create Image";
          createMsg().textContent = "⚠️ " + (d.error || ("HTTP " + r.status)); createMsg().style.color = "#f87171";
          return;
        }
        startProgressPolling();
      } catch (e) {
        createBtn().disabled = false; createBtn().textContent = "💾 Create Image";
        createMsg().textContent = "⚠️ " + e.message; createMsg().style.color = "#f87171";
      }
    });

    refreshImageList();
  }

  // ── Software update (dpadmin only) ───────────────────────────
  if (currentUser.username !== "dpadmin") {
    document.getElementById("updateSoftwareBtn")?.closest("div")?.remove();
  }

  // Shared helper: POST /api/update, poll until server comes back, then reload.
  async function runUpdate(commit = "latest", labelForConfirm = "latest") {
    const msg    = document.getElementById("updateSoftwareMsg");
    const output = document.getElementById("updateSoftwareOutput");

    if (!confirm(`This will deploy version "${labelForConfirm}" and restart the camera service. Continue?`)) return false;

    msg.textContent = "";
    output.style.display = "none";

    const pollUntilBack = () => {
      const poll = async () => {
        try {
          const pr = await fetch("/api/status");
          if (pr.ok) {
            msg.textContent = "✅ Deploy complete — reloading…";
            msg.style.color = "#4ade80";
            setTimeout(() => window.location.reload(), 1500);
            return;
          }
        } catch { /* still restarting */ }
        setTimeout(poll, 2000);
      };
      setTimeout(poll, 3000);
    };

    try {
      const r = await fetch("/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commit }),
      });
      const d = await r.json();

      if (!d.success) {
        msg.textContent = `❌ ${d.error}`;
        msg.style.color = "#f87171";
        return false;
      }

      output.textContent = d.output + (d.migrations ? "\n\n── Host migrations ──\n" + d.migrations : "");
      output.style.display = "block";
      msg.textContent = "🔄 Restarting service…";
      msg.style.color = "#facc15";
      showRestartingModal("Restarting Software…", "Deploying update — this page will reload automatically.", d.update);
      pollUntilBack();
    } catch {
      // Server already restarted before it could respond — just poll
      msg.textContent = "🔄 Restarting service…";
      msg.style.color = "#facc15";
      showRestartingModal("Restarting Software…", "Deploying update — this page will reload automatically.");
      pollUntilBack();
    }
    return true;
  }

  document.getElementById("updateSoftwareBtn")?.addEventListener("click", async () => {
    const btn = document.getElementById("updateSoftwareBtn");
    btn.disabled = true;
    btn.textContent = "⏳ Updating…";
    const ok = await runUpdate("latest", "latest (origin/main)");
    if (!ok) {
      btn.disabled = false;
      btn.textContent = "⬆️ Update to Latest";
    }
  });

  // ── Load version history ──────────────────────────────────────
  document.getElementById("loadCommitsBtn")?.addEventListener("click", async () => {
    const btn     = document.getElementById("loadCommitsBtn");
    const section = document.getElementById("commitListSection");
    const select  = document.getElementById("commitSelect");
    const msg     = document.getElementById("updateSoftwareMsg");

    btn.disabled = true;
    btn.textContent = "⏳ Loading…";
    msg.textContent = "";

    try {
      const r = await fetch("/api/commits");
      const d = await r.json();

      if (!d.success) {
        msg.textContent = `❌ ${d.error}`;
        msg.style.color = "#f87171";
        btn.disabled = false;
        btn.textContent = "📋 Load Version History";
        return;
      }

      select.innerHTML = "";
      d.commits.forEach(({ hash, date, subject }) => {
        const opt = document.createElement("option");
        opt.value = hash;
        const isCurrent = hash === d.current;
        opt.textContent = `${hash.slice(0, 8)}  ${date}  ${subject}${isCurrent ? "  ◀ current" : ""}`;
        if (isCurrent) opt.style.color = "#4ade80";
        select.appendChild(opt);
      });

      section.style.display = "block";
      btn.textContent = "🔄 Refresh Version History";
    } catch (e) {
      msg.textContent = `❌ ${e.message}`;
      msg.style.color = "#f87171";
      btn.textContent = "📋 Load Version History";
    }
    btn.disabled = false;
  });

  document.getElementById("deployCommitBtn")?.addEventListener("click", async () => {
    const btn    = document.getElementById("deployCommitBtn");
    const select = document.getElementById("commitSelect");
    const hash   = select?.value;
    if (!hash) return;

    const label = select.options[select.selectedIndex]?.textContent || hash.slice(0, 8);
    btn.disabled = true;
    btn.textContent = "⏳ Deploying…";
    const ok = await runUpdate(hash, label);
    if (!ok) {
      btn.disabled = false;
      btn.textContent = "🚀 Deploy Selected Version";
    }
  });

  // ── helper: show a temporary status message ─────────────────
  function showMsg(el, text, isError = false) {
    if (!el) return;
    el.textContent = text;
    el.style.color = isError ? "#f87171" : "#4ade80";
    setTimeout(() => { el.textContent = ""; }, 5000);
  }

  // ── Change own password ──────────────────────────────────────
  document.getElementById("changePasswordBtn")?.addEventListener("click", async () => {
    const msg     = document.getElementById("changePasswordMsg");
    const oldPw   = document.getElementById("oldPassword")?.value;
    const newPw   = document.getElementById("newPassword")?.value;
    const confirm = document.getElementById("confirmPassword")?.value;

    if (!newPw || newPw.length < 8) { showMsg(msg, "Password must be at least 8 characters", true); return; }
    if (newPw !== confirm)           { showMsg(msg, "Passwords do not match", true); return; }

    try {
      const r = await fetch(`/api/users/${currentUser.username}/password`, {
        method:  "PUT",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ oldPassword: oldPw, newPassword: newPw }),
      });
      const d = await r.json();
      if (d.success) {
        showMsg(msg, "✅ Password changed successfully");
        document.getElementById("oldPassword").value     = "";
        document.getElementById("newPassword").value     = "";
        document.getElementById("confirmPassword").value = "";
        document.getElementById("changePasswordDetails")?.removeAttribute("open");
        const banner = document.getElementById("forcePasswordBanner");
        if (banner) banner.style.display = "none";
      } else {
        showMsg(msg, `❌ ${d.error}`, true);
      }
    } catch (e) {
      showMsg(msg, `❌ ${e.message}`, true);
    }
  });

  // ── User management (admin only) ─────────────────────────────
  async function loadUserList() {
    const container = document.getElementById("userList");
    if (!container) return;
    try {
      const r    = await fetch("/api/users");
      const data = await r.json();
      container.innerHTML = "";
      (data.users || []).forEach(u => {
        const row = document.createElement("div");
        row.className = "user-row";
        row.innerHTML = `
          <span class="user-row-name">${u.username}</span>
          <span class="user-row-role ${u.role}">${u.role}</span>
          ${u.username === currentUser.username
            ? `<span class="user-row-you">(you)</span>`
            : (u.locked || u.username === "admin")
              ? `<span class="user-row-locked" title="Built-in account — cannot be deleted or modified">🔒</span>`
              : `<button class="btn-user-delete" data-user="${u.username}" title="Delete user">🗑</button>`}
        `;
        container.appendChild(row);
      });
      // Bind delete buttons
      container.querySelectorAll(".btn-user-delete").forEach(btn => {
        btn.addEventListener("click", async () => {
          if (!confirm(`Delete user "${btn.dataset.user}"?`)) return;
          const r = await fetch(`/api/users/${btn.dataset.user}`, { method: "DELETE" });
          const d = await r.json();
          if (d.success) loadUserList();
          else alert(d.error);
        });
      });
    } catch (e) {
      container.innerHTML = `<div style="color:#fca5a5;font-size:12px">Failed to load users: ${e.message}</div>`;
    }
  }

  document.getElementById("addUserBtn")?.addEventListener("click", async () => {
    const msg  = document.getElementById("addUserMsg");
    const body = {
      username: document.getElementById("newUserUsername")?.value.trim(),
      password: document.getElementById("newUserPassword")?.value,
      role:     document.getElementById("newUserRole")?.value,
    };
    if (!body.username) { showMsg(msg, "Username is required", true); return; }
    if (!body.password || body.password.length < 8) { showMsg(msg, "Password must be 8+ characters", true); return; }
    try {
      const r = await fetch("/api/users", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(body),
      });
      const d = await r.json();
      if (d.success) {
        showMsg(msg, `✅ User "${d.user.username}" added`);
        document.getElementById("newUserUsername").value = "";
        document.getElementById("newUserPassword").value = "";
        document.getElementById("addUserDetails")?.removeAttribute("open");
        loadUserList();
      } else {
        showMsg(msg, `❌ ${d.error}`, true);
      }
    } catch (e) {
      showMsg(msg, `❌ ${e.message}`, true);
    }
  });

  // ── Default overlay (dpadmin, read-only) ─────────────────────
  // What a no-plan stream carries. Shown, not set: the overlay is edited on
  // digitalpool.com, and whether it applies is DigitalPool's answer.
  async function initDefaultOverlay() {
    const section = document.getElementById("defaultOverlaySection");
    if (!section) return;
    try {
      const r = await fetch("/api/overlay/default");
      if (!r.ok) return;
      const d = await r.json();
      const nameEl = document.getElementById("defaultOverlayName");
      const inUseEl = document.getElementById("defaultOverlayInUse");
      const camsEl = document.getElementById("defaultOverlayCameras");
      const editEl = document.getElementById("defaultOverlayEdit");
      if (nameEl) nameEl.textContent = d.name || "DUOCAST Scoreboard";
      if (inUseEl) {
        inUseEl.textContent = d.required
          ? "Yes — this account has no plan"
          : "No — this account's own overlays are used";
        inUseEl.style.color = d.required ? "#fbbf24" : "rgba(255,255,255,0.6)";
      }
      if (camsEl) {
        camsEl.textContent = "";
        for (const cam of d.cameras || []) {
          const row = document.createElement("div");
          row.className = "wifi-info-row";
          const label = document.createElement("span");
          label.className = "wifi-label";
          label.textContent = `Camera ${cam.camera}`;
          const value = document.createElement("code");
          value.className = "wifi-value remote-ip-value";
          value.textContent = (d.required ? cam.drawing : cam.url) || "—";
          row.append(label, value);
          camsEl.appendChild(row);
        }
      }
      if (editEl) editEl.href = d.editUrl || "https://digitalpool.com/overlay-builder";
      section.style.display = "block";
    } catch { /* leave hidden */ }
  }

  // ── Subscription ─────────────────────────────────────────────
  // Runs for every signed-in role, unlike initRegistration() which is admin
  // only: an operator still needs to be told why Start is disabled.
  async function initSubscription() {
    const msg       = document.getElementById("subscriptionMsg");
    const panelBtn  = document.getElementById("subscriptionCheckBtn");
    const bannerBtn = document.getElementById("subscriptionBannerCheckBtn");
    const both      = [panelBtn, bannerBtn];

    try {
      const r = await fetch("/api/subscription/status");
      if (r.ok) applySubscriptionStatus(await r.json());
    } catch { /* leave the optimistic default — the server still refuses */ }

    for (const btn of both)
      btn?.addEventListener("click", () => recheckSubscription(msg, both));

    // The plan panel, reachable from the header chip on every page view.
    const planModal   = document.getElementById("planModal");
    const planCheck   = document.getElementById("planCheckNowBtn");
    const planMsg     = document.getElementById("planCheckMsg");
    const openPlan = ({ keepMsg = false } = {}) => {
      if (planMsg && !keepMsg) planMsg.textContent = "";
      if (subscriptionStatus) renderPlanUi(subscriptionStatus);
      if (planModal) planModal.style.display = "flex";
    };
    const closePlan = () => { if (planModal) planModal.style.display = "none"; };

    document.getElementById("planChip")?.addEventListener("click", openPlan);
    document.getElementById("planModalClose")?.addEventListener("click", closePlan);
    planModal?.addEventListener("click", (e) => { if (e.target === planModal) closePlan(); });
    planCheck?.addEventListener("click", () => recheckSubscription(planMsg, [planCheck]));

    // "Upgraded? Check now" sits inside each lock note, where the limit is felt.
    for (const btn of document.querySelectorAll("[data-plan-recheck]")) {
      btn.addEventListener("click", async () => {
        const all = Array.from(document.querySelectorAll("[data-plan-recheck]"));
        const label = btn.textContent;
        btn.textContent = "Checking…";
        // Write the outcome into the plan panel, then open it: whatever the
        // answer, the operator sees it spelled out next to the upgrade link
        // rather than being left to guess why nothing changed.
        const d = await recheckSubscription(planMsg, all);
        btn.textContent = label;
        if (d) openPlan({ keepMsg: true });
      });
    }
  }

  // ── Device Registration ──────────────────────────────────────
  async function initRegistration() {
    const noInternetArea = document.getElementById("regNoInternetArea");
    const formArea       = document.getElementById("regFormArea");
    const statusArea     = document.getElementById("regStatusArea");
    const nameInput      = document.getElementById("regDeviceName");
    const emailInput     = document.getElementById("regOwnerEmail");
    const passwordInput  = document.getElementById("regOwnerPassword");
    const passwordToggle = document.getElementById("regPasswordToggle");
    const registerBtn    = document.getElementById("registerDeviceBtn");
    const venueArea      = document.getElementById("regVenueArea");
    const venueSelect    = document.getElementById("regVenueSelect");
    const venueConfirmBtn= document.getElementById("regVenueConfirmBtn");
    const noVenueArea    = document.getElementById("regNoVenueArea");
    const regMsg         = document.getElementById("regMsg");
    const regCheckMsg    = document.getElementById("regCheckMsg");
    const regStatusName  = document.getElementById("regStatusName");
    const regStatusEmail = document.getElementById("regStatusEmail");
    const regStatusVenue = document.getElementById("regStatusVenue");
    const regStatusDate  = document.getElementById("regStatusDate");
    const regStatusIp    = document.getElementById("regStatusIp");
    // DigitalPool credentials held in memory only for the multi-step venue flow;
    // never persisted anywhere.
    let pendingEmail = "", pendingPassword = "";
    const regBadge       = document.getElementById("regRequiredBadge");
    const regDetails     = document.getElementById("registrationDetails");
    const regModal       = document.getElementById("regModal");
    const regModalMount  = document.getElementById("regModalMount");
    const regModalClose  = document.getElementById("regModalClose");
    const regOpenBtn     = document.getElementById("regOpenModalBtn");
    const unregPrompt    = document.getElementById("regUnregisteredPrompt");
    const registeredExtras = document.getElementById("regRegisteredExtras");
    const registeredBadge  = document.getElementById("regRegisteredBadge");
    let   noInternetPoll = null;  // interval handle for auto-retry

    // Relocate the registration process UI (offline blocker + credential/venue
    // form) into the centered modal so it's front-and-center rather than a
    // hard-to-notice sidebar panel.  IDs and event bindings are preserved.
    if (regModalMount && noInternetArea && formArea) {
      regModalMount.appendChild(noInternetArea);
      regModalMount.appendChild(formArea);
    }

    function openRegModal()  { if (regModal) regModal.style.display = "flex"; }
    function closeRegModal() { if (regModal) regModal.style.display = "none"; }

    // ── First-run wizard ──────────────────────────────────────────────────────
    // An unregistered camera is two steps from working, and neither is apparent
    // from a settings page: it needs a route to the internet (its own hotspot is
    // not one), and then a registration. This walks through them in that order,
    // because doing them in the other order simply fails.
    const welcomeModal = document.getElementById("welcomeModal");
    let wizardStep = 0;          // 0 = not showing
    let wizardReconnect = false; // opened because a registered camera went offline
    let outageDismissed = false; // they closed it during this outage

    function setWizardStep(n) {
      wizardStep = n;
      for (const i of [1, 2, 3, 4]) {
        const tab  = document.getElementById(`wizTab${i}`);
        const pane = document.getElementById(`wizPane${i}`);
        if (pane) pane.classList.toggle("active", i === n);
        if (tab) {
          tab.classList.toggle("active", i === n);
          tab.classList.toggle("done", i < n);
        }
      }
      if (n === 2) refreshWizardNetwork();
      // Step 3 can be arrived at directly (the poll opens it when a network
      // appears while the operator is on the WiFi panel), so it names the
      // connection itself rather than relying on step 2 having run.
      if (n === 3) {
        describeUplink().then((how) => {
          const el = document.getElementById("wizOnlineText");
          if (el) el.textContent = how;
        });
      }
      if (n === 4) {
        showAccessUrls();
        // After a reconnect the useful headline is which network it came back
        // on, not the venue it was registered to months ago.
        if (wizardReconnect) {
          describeUplink().then((how) => {
            const el = document.getElementById("wizDoneText");
            if (el) el.textContent = how;
          });
        }
      }
    }

    /**
     * Where to find this page again once the operator leaves the camera's WiFi.
     *
     * Shown as text rather than links on purpose: while they are still on the
     * hotspot there is no route to these addresses, and a link that fails when
     * tapped teaches them the address is wrong when it is the network that is.
     *
     * The hotspot's own 192.168.50.1 is left out — that is the address they are
     * on now, and the whole point of this step is the one that works afterwards.
     * So is the NetBird address, which answers only from inside the VPN.
     */
    async function showAccessUrls() {
      const box  = document.getElementById("wizUrls");
      const hint = document.getElementById("wizUrlHint");
      if (!box) return;
      let addresses = [];
      try {
        const r = await fetch("/api/network");
        const d = await r.json();
        addresses = (d.addresses || [])
          .filter((a) => !String(a.address).startsWith("192.168.50."))
          .filter((a) => !/^wt/.test(a.interface));
      } catch { /* leave the list empty and say so below */ }

      if (!addresses.length) {
        box.textContent = "http://<the camera's address on your network>:3000";
        if (hint) {
          hint.textContent = "The camera has no address on your network yet. Once it is on "
            + "your WiFi or plugged into your router, its address appears here and under "
            + "Network & WiFi Setup.";
        }
        return;
      }
      box.innerHTML = "";
      for (const a of addresses) {
        const row = document.createElement("div");
        row.className = "wiz-url";
        row.textContent = `http://${a.address}:3000`;
        const how = /^(en|eth)/.test(a.interface) ? "network cable" : /^wl/.test(a.interface) ? "WiFi" : a.interface;
        const tag = document.createElement("span");
        tag.className = "wiz-url-tag";
        tag.textContent = how;
        row.appendChild(tag);
        box.appendChild(row);
      }
    }

    /**
     * @param {number} step
     * @param {{reconnect?: boolean}} [opts] reconnect: the camera is already
     *        registered and has lost its connection, so this is not a welcome —
     *        the steps either side of "network" do not apply and the title says
     *        what actually happened.
     */
    function openWizard(step = 1, { reconnect = false } = {}) {
      if (!welcomeModal) return false;
      closeRegModal();
      wizardReconnect = reconnect;
      const title = welcomeModal.querySelector(".reg-modal-title");
      if (title) title.textContent = reconnect ? "📡 Camera is offline" : "👋 Welcome to DuoCast";
      const tabs = welcomeModal.querySelector(".wiz-steps");
      if (tabs) tabs.style.display = reconnect ? "none" : "";
      const lead = document.querySelector("#wizPane2 .wiz-lead");
      if (lead) lead.textContent = reconnect ? "Reconnect the camera to a network" : "Connect the camera to a network";
      setWizardStep(step);
      welcomeModal.style.display = "flex";
      return true;
    }
    function closeWizard() {
      if (welcomeModal) welcomeModal.style.display = "none";
      // Closing during an outage is an answer: stop reopening it until the
      // camera has been online again. Nagging somebody who knows the venue WiFi
      // is down helps nobody.
      if (wizardReconnect && wizardStep) outageDismissed = true;
      wizardStep = 0;
    }

    /**
     * How this camera is reaching the world, in the operator's terms.
     *
     * The gate is hasInternet — a real probe, not a cable in a socket — because
     * a venue LAN with no route out still cannot register. The interface list is
     * only there to name what worked ("Ethernet", "WiFi"), and the camera's own
     * hotspot address is excluded from it: that one is how the operator is
     * talking to the camera, never how the camera talks to DigitalPool.
     */
    async function describeUplink() {
      try {
        const r = await fetch("/api/network");
        const d = await r.json();
        const up = (d.addresses || []).filter((a) => !String(a.address).startsWith("192.168.50."));
        const wired = up.find((a) => /^(en|eth)/.test(a.interface));
        if (wired) return `Connected by network cable (${wired.address}).`;
        const wifi = up.find((a) => /^wl/.test(a.interface));
        if (wifi) return `Connected over WiFi (${wifi.address}).`;
      } catch { /* fall through to the generic wording */ }
      return "The camera is online.";
    }

    async function refreshWizardNetwork() {
      const dot  = document.getElementById("wizNetDot");
      const text = document.getElementById("wizNetText");
      const box  = document.getElementById("wizNetStatus");
      if (text) text.textContent = "Checking…";
      let online = false;
      try {
        const r = await fetch("/api/setup/status?fresh=1");
        const d = await r.json();
        online = !!d.hasInternet;
        // During a reconnect the camera IS registered — that is not a reason to
        // close the thing helping them get it back online.
        if (d.registered && !wizardReconnect) { closeWizard(); showRegistered(d); return; }
      } catch { /* treat as offline */ }
      if (box) box.classList.toggle("online", online);
      if (dot) dot.textContent = online ? "🟢" : "🔴";
      if (text) text.textContent = online ? await describeUplink() : "No internet connection yet.";
      if (online) {
        if (wizardReconnect) {
          // Back on a network, and most likely a different one — so the address
          // to reach this page has changed. Step 4 is exactly that answer.
          setWizardStep(4);
          return;
        }
        const onlineText = document.getElementById("wizOnlineText");
        if (onlineText) onlineText.textContent = await describeUplink();
        setWizardStep(3);
      }
    }

    /**
     * Watch for a registered camera losing its connection.
     *
     * These cameras travel: a venue's WiFi changes, a box is carried to another
     * room, a cable is pulled. Until now the page only ever asked about the
     * network before registration, so a camera that went offline afterwards sat
     * there looking fine and saying nothing.
     *
     * Deliberately quiet in two cases: while a stream is running, because the
     * operator is working and a venue LAN with no route out is still carrying
     * the match; and after they close it, until the camera has been online again.
     */
    const CONNECTIVITY_POLL_MS = 20000;
    async function checkConnectivity() {
      let d;
      try {
        d = await (await fetch("/api/setup/status")).json();
      } catch {
        return;   // the box itself is unreachable; the page has bigger problems
      }
      if (!d.registered) return;   // the first-run flow owns this case

      if (d.hasInternet) {
        outageDismissed = false;
        if (wizardReconnect && wizardStep === 2) refreshWizardNetwork();
        return;
      }
      if (typeof isCurrentlyStreaming !== "undefined" && isCurrentlyStreaming) return;
      if (outageDismissed || wizardStep) return;
      openWizard(2, { reconnect: true });
    }
    setInterval(checkConnectivity, CONNECTIVITY_POLL_MS);

    document.getElementById("wizStartBtn")?.addEventListener("click", () => setWizardStep(2));
    document.getElementById("wizRecheckBtn")?.addEventListener("click", () => refreshWizardNetwork());
    document.getElementById("welcomeClose")?.addEventListener("click", () => closeWizard());
    welcomeModal?.addEventListener("click", (e) => { if (e.target === welcomeModal) closeWizard(); });
    document.getElementById("wizWifiBtn")?.addEventListener("click", () => {
      // The WiFi picker lives in the settings panel; sending them there beats a
      // second copy of it that could drift from the first.
      goToNetworkSetup(true);
    });
    document.getElementById("wizStreamBtn")?.addEventListener("click", () => {
      // Same reasoning as the WiFi button: the real control is one card down the
      // page, and a new operator has no idea it is there.
      goToPanel("streamServerToggle", "streamServerBody", "streamServerChevron");
    });
    document.getElementById("wizRegisterBtn")?.addEventListener("click", () => {
      closeWizard();
      openRegModal();
    });
    document.getElementById("wizDoneBtn")?.addEventListener("click", () => closeWizard());
    // The address this step prints is the one that just changed under it.
    document.addEventListener("dp:address-changed", () => {
      if (wizardStep === 4) showAccessUrls();
    });

    /**
     * Send the operator to "Network & WiFi Setup": close the modal so the panel
     * is reachable, expand it if collapsed, and scroll to it.
     *
     * `explain` adds the banner saying why they are here, for the case where
     * they were sent rather than came — a device with no network cannot be
     * registered, and asking for a DigitalPool password first only teaches them
     * that the box is broken.
     */
    function goToNetworkSetup(explain = false) {
      const notice = document.getElementById("netFirstNotice");
      if (notice) notice.style.display = explain ? "" : "none";
      goToPanel("wifiPanelToggle", "wifiPanelBody", "wifiChevron");
    }

    /** Close whatever is covering the page, open that settings card, scroll to it. */
    function goToPanel(toggleId, bodyId, chevronId) {
      closeRegModal();
      closeWizard();
      const toggle  = document.getElementById(toggleId);
      const body    = document.getElementById(bodyId);
      const chevron = document.getElementById(chevronId);
      if (!toggle || !body) return;
      if (body.style.display === "none") {
        body.style.display = "block";
        if (chevron) chevron.textContent = "▼";
      }
      // Wait a tick so layout reflows before scrolling.
      requestAnimationFrame(() => {
        toggle.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }

    function showRegMsg(text, isError = false) {
      if (!regMsg) return;
      regMsg.textContent = text;
      regMsg.style.color = isError ? "#f87171" : "#4ade80";
      if (!isError) setTimeout(() => { regMsg.textContent = ""; }, 6000);
    }

    /**
     * "DuoCast Camera Control - Ariakon Table 2", or "… Table 2 and
     * Table 5" when the cameras cover two tables. `tables` comes from
     * /api/setup/status (each present camera's table, without repeats). A
     * label that is only a number ("7") reads as "Table 7". With no venue
     * (unregistered, or a reply that predates `tables`) it stays the plain
     * product name.
     */
    function setPageHeading(venueName, tables) {
      const h1 = document.getElementById("pageHeading");
      if (!h1) return;
      const base = "DuoCast Camera Control";
      const labels = (Array.isArray(tables) ? tables : [])
        .map((t) => String(t || "").trim())
        .filter(Boolean)
        .map((t) => (/^\d+$/.test(t) ? `Table ${t}` : t))
        .filter((t, i, all) => all.indexOf(t) === i);
      const where = [venueName, labels.join(" and ")].filter(Boolean).join(" ");
      h1.textContent = venueName ? `${base} - ${where}` : base;
      document.title = venueName ? `${base} - ${where}` : `${base} - DigitalPool`;
    }

    function showRegistered(data) {
      deviceRegistered = true;
      // A register reply carries no `tables`; the status poll that follows does
      if (Array.isArray(data.tables) || data.venueName) setPageHeading(data.venueName || "", data.tables);
      clearInterval(noInternetPoll);
      closeRegModal();
      if (unregPrompt)      unregPrompt.style.display      = "none";
      if (registeredExtras) registeredExtras.style.display = "";
      if (registeredBadge)  registeredBadge.style.display  = "";
      if (noInternetArea)   noInternetArea.style.display   = "none";
      if (formArea)         formArea.style.display         = "none";
      if (statusArea)       statusArea.style.display       = "";
      // Prefer the product spelling (DP-DuoCast-XXXX); fall back to the
      // hostname on a box whose app predates displayName.
      if (regStatusName)  regStatusName.textContent    = data.displayName || data.deviceName || "—";
      if (regStatusEmail) regStatusEmail.textContent   = data.ownerEmail  || "—";
      if (regStatusVenue) {
        const vName = data.venueName || "";
        const vSlug = data.venueSlug || "";
        if (vName && vSlug) {
          // Link the venue name to its page on digitalpool.com.
          regStatusVenue.textContent = "";
          const a = document.createElement("a");
          a.href = `https://digitalpool.com/venues/${encodeURIComponent(vSlug)}`;
          a.target = "_blank";
          a.rel = "noopener";
          a.textContent = vName;
          a.style.color = "#4ade80";
          regStatusVenue.appendChild(a);
        } else {
          regStatusVenue.textContent = vName || "—";
        }
      }
      if (regStatusDate && data.registeredAt)
        regStatusDate.textContent = new Date(data.registeredAt).toLocaleDateString();
      if (regStatusIp) regStatusIp.textContent = data.netbirdIp || data.ip || "—";
      if (regBadge) regBadge.style.display = "none";
      if (data.subscription) applySubscriptionStatus(data.subscription);
      if (startStreamBtn && startStreamBtn.disabled && canStartStream())
        startStreamBtn.disabled = false;
    }

    function showUnregistered(hasInternet) {
      deviceRegistered = false;
      setPageHeading("", []);
      if (statusArea)       statusArea.style.display       = "none";
      if (registeredExtras) registeredExtras.style.display = "none"; // hide status + De-Register
      if (registeredBadge)  registeredBadge.style.display  = "none"; // hide "✓ Registered" tag
      if (unregPrompt)      unregPrompt.style.display       = "";   // sidebar prompt + Register button
      if (regBadge)         regBadge.style.display          = "";
      if (startStreamBtn) startStreamBtn.disabled = true;

      // Set the correct view inside the modal (form vs offline blocker).  The
      // modal itself is opened by the caller so a status refresh/poll doesn't
      // reopen a modal the operator deliberately closed.
      if (hasInternet) {
        // Internet available — show the registration form
        clearInterval(noInternetPoll);
        if (noInternetArea) noInternetArea.style.display = "none";
        if (formArea)       formArea.style.display       = "";
      } else {
        // No internet — hide the form, show the blocker
        if (formArea)       formArea.style.display       = "none";
        if (noInternetArea) noInternetArea.style.display = "";
        // Auto-poll every 15 s so the section unlocks as soon as network comes up
        if (!noInternetPoll) {
          noInternetPoll = setInterval(async () => {
            try {
              const r = await fetch("/api/setup/status");
              const d = await r.json();
              if (d.registered) {
                clearInterval(noInternetPoll); noInternetPoll = null;
                showRegistered(d);
              } else if (d.hasInternet) {
                // A network arrived. NOW is the moment to ask them to register:
                // the step is finally possible, and they are still at the box.
                clearInterval(noInternetPoll); noInternetPoll = null;
                const notice = document.getElementById("netFirstNotice");
                if (notice) notice.style.display = "none";
                showUnregistered(true);
                // Don't interrupt somebody already filling in the form; this is
                // for the operator who is still on the WiFi panel they were sent
                // to, and has just watched it connect.
                const regOpen = regModal && regModal.style.display === "flex";
                if (!regOpen && !openWizard(3)) openRegModal();
              }
            } catch { /* ignore — keep polling */ }
          }, 15000);
        }
      }
    }

    // Fetch current registration state
    try {
      const r = await fetch("/api/setup/status");
      const d = await r.json();
      // Device name is fixed to this unit's hostname — display only, never editable.
      if (nameInput  && (d.displayName || d.deviceName))  nameInput.textContent = d.displayName || d.deviceName;
      if (emailInput && d.ownerEmail)  emailInput.value      = d.ownerEmail;
      if (d.registered) {
        showRegistered(d);
      } else {
        showUnregistered(d.hasInternet);
        // The wizard is the front door for an unregistered camera. A box fresh
        // out of its packaging has no network — the operator is on its hotspot,
        // which routes nowhere — so a registration form would be a password
        // prompt that cannot succeed. The wizard names the two steps and their
        // order instead. showUnregistered(false) has already started the 15 s
        // poll that picks things up the moment a network appears.
        if (!openWizard(1)) {
          if (d.hasInternet) openRegModal();
          else goToNetworkSetup(true);
        }
      }
    } catch {
      // Could not even ask this box: treat it as the no-network case.
      showUnregistered(false);
      if (!openWizard(1)) goToNetworkSetup(true);
    }

    // Sidebar "Register Device" button — (re)opens the modal with fresh state.
    regOpenBtn?.addEventListener("click", async () => {
      try {
        const r = await fetch("/api/setup/status");
        const d = await r.json();
        if (nameInput  && (d.displayName || d.deviceName)) nameInput.textContent = d.displayName || d.deviceName;
        if (emailInput && d.ownerEmail) emailInput.value      = d.ownerEmail;
        if (d.registered) { showRegistered(d); return; }
        showUnregistered(d.hasInternet);
      } catch {
        showUnregistered(false);
      }
      openRegModal();
    });

    // Close controls: ✕ button and clicking the dimmed backdrop.
    regModalClose?.addEventListener("click", closeRegModal);
    regModal?.addEventListener("click", (e) => { if (e.target === regModal) closeRegModal(); });

    // Show/hide the password (eye icon inside the field).
    passwordToggle?.addEventListener("click", () => {
      if (!passwordInput) return;
      const hidden = passwordInput.type === "password";
      passwordInput.type = hidden ? "text" : "password";
      passwordToggle.textContent = hidden ? "🙈" : "👁";
      const label = hidden ? "Hide password" : "Show password";
      passwordToggle.title = label;
      passwordToggle.setAttribute("aria-label", label);
    });

    // "Go to Network Settings" — the operator asked to go, so no banner needed.
    document.getElementById("regGoToNetworkBtn")?.addEventListener("click", () => goToNetworkSetup());

    // "Check Again" — re-probe internet and update the UI
    document.getElementById("regCheckAgainBtn")?.addEventListener("click", async () => {
      const btn = document.getElementById("regCheckAgainBtn");
      if (btn) btn.disabled = true;
      if (regCheckMsg) { regCheckMsg.textContent = "⏳ Checking…"; regCheckMsg.style.color = ""; }
      try {
        const r = await fetch("/api/setup/status");
        const d = await r.json();
        if (d.registered) {
          showRegistered(d);
        } else if (d.hasInternet) {
          showUnregistered(true);
        } else {
          if (regCheckMsg) { regCheckMsg.textContent = "Still no internet connection."; regCheckMsg.style.color = "#f87171"; }
        }
      } catch {
        if (regCheckMsg) { regCheckMsg.textContent = "Could not reach server."; regCheckMsg.style.color = "#f87171"; }
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    function hideVenueSteps() {
      if (venueArea)   venueArea.style.display   = "none";
      if (noVenueArea) noVenueArea.style.display = "none";
    }

    // Interpret a response from /api/setup/register or /api/setup/register/venue.
    function handleRegResponse(d) {
      // Whatever the answer is, the waiting is over — every branch below writes
      // its own message, and none of them want a counter still ticking under it.
      regWorkDone();
      if (d.success) {
        pendingPassword = "";
        if (passwordInput) passwordInput.value = "";
        hideVenueSteps();
        showRegMsg(`✅ Registered — NetBird IP: ${d.ip}`);
        showRegistered(d);
        refreshNetbirdStatus?.();
        // Last thing the wizard does: the operator is about to leave the
        // camera's hotspot, and nothing has told them how to get back to this
        // page from their own computer.
        const venue = d.venueName || d.venue || "";
        const done = document.getElementById("wizDoneText");
        if (done) done.textContent = venue ? `Registered to ${venue}.` : "This camera is registered and ready.";
        openWizard(4);
        return;
      }
      if (d.needVenue) {
        hideVenueSteps();
        if (noVenueArea) noVenueArea.style.display = "";
        showRegMsg("⚠️ Your DigitalPool account has no venue yet.", true);
        registerBtn.disabled = false;
        return;
      }
      if (d.chooseVenue && Array.isArray(d.venues)) {
        if (venueSelect) {
          venueSelect.innerHTML = "";
          for (const v of d.venues) {
            const opt = document.createElement("option");
            opt.value = v.id;
            opt.textContent = v.name || v.id;
            if (v.slug) opt.dataset.slug = v.slug;
            venueSelect.appendChild(opt);
          }
        }
        if (noVenueArea) noVenueArea.style.display = "none";
        if (venueArea)   venueArea.style.display   = "";
        showRegMsg("Select which venue this camera belongs to, then Confirm.");
        registerBtn.disabled = false;
        return;
      }
      // Registering a camera no longer depends on a plan (Tim, 2026-11-11), so
      // the server never sends subscriptionRequired from the register steps and
      // the no-subscription block that used to show here has been removed.
      // Subscription state still governs STREAMING — see streamStartGate().
      // Error
      showRegMsg(`❌ ${d.error || "Registration failed"}`, true);
      registerBtn.disabled = false;
    }

    // ── "still working" indicator ────────────────────────────────────────────
    // The register call reaches a cloud function that authenticates, looks up
    // venues and writes device records, and it can take most of a minute. A
    // disabled button and a static hourglass look exactly like a page that has
    // died, so the button spins and the message counts seconds: a number that
    // changes is the only honest proof that something is still happening.
    let _regWorkTimer = null, _regWorkRestore = null;

    function regWorking(btn, what, write = showRegMsg) {
      const started = Date.now();
      if (btn) {
        const original = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span class="btn-spinner"></span>${what}…`;
        _regWorkRestore = () => { btn.innerHTML = original; btn.disabled = false; };
      }
      const tick = () => {
        const secs = Math.round((Date.now() - started) / 1000);
        write(`${what}… ${secs}s — talking to DigitalPool, this can take up to a minute`);
      };
      tick();
      clearInterval(_regWorkTimer);
      _regWorkTimer = setInterval(tick, 1000);
    }

    /** Stop the indicator. Safe to call when it was never started. */
    function regWorkDone() {
      clearInterval(_regWorkTimer);
      _regWorkTimer = null;
      if (_regWorkRestore) { _regWorkRestore(); _regWorkRestore = null; }
    }

    // Registration step 1 — verify credentials, list venues.  Shared by the
    // Register button and the "I've Subscribed — Try Again" button, so a retry
    // after buying a plan is the identical request rather than a near-copy.
    async function runRegisterStep1() {
      const email    = emailInput?.value.trim() || pendingEmail;
      const password = passwordInput?.value || pendingPassword;
      if (!email)    { showRegMsg("❌ DigitalPool email is required", true); return; }
      if (!password) { showRegMsg("❌ DigitalPool password is required", true); return; }
      pendingEmail = email; pendingPassword = password;
      hideVenueSteps();
      regWorking(registerBtn, "Registering");
      try {
        const r = await fetch("/api/setup/register", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        const d = await r.json();
        handleRegResponse(d);
      } catch (e) {
        regWorkDone();
        showRegMsg(`❌ ${e.message}`, true);
        registerBtn.disabled = false;
      }
    }

    registerBtn?.addEventListener("click", runRegisterStep1);

    // Confirm Venue button — step 2 (assign the picked venue)
    venueConfirmBtn?.addEventListener("click", async () => {
      const venueId = venueSelect?.value;
      const venueName = venueSelect?.selectedOptions?.[0]?.textContent || "";
      const venueSlug = venueSelect?.selectedOptions?.[0]?.dataset?.slug || "";
      if (!venueId) { showRegMsg("❌ Select a venue", true); return; }
      if (!pendingEmail || !pendingPassword) {
        showRegMsg("❌ Session expired — enter your credentials and click Register again.", true);
        hideVenueSteps();
        return;
      }
      regWorking(venueConfirmBtn, "Attaching this camera to the venue");
      try {
        const r = await fetch("/api/setup/register/venue", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: pendingEmail, password: pendingPassword, venueId, venueName, venueSlug }),
        });
        const d = await r.json();
        handleRegResponse(d);
      } catch (e) {
        regWorkDone();
        showRegMsg(`❌ ${e.message}`, true);
      } finally {
        regWorkDone();
        venueConfirmBtn.disabled = false;
      }
    });

    // Re-register button: wipe identity, show the form again with existing values
    const reregBtn = document.getElementById("remoteReregisterBtn");
    reregBtn?.addEventListener("click", async () => {
      const currentName  = document.getElementById("regStatusName")?.textContent  || "";
      const currentEmail = document.getElementById("regStatusEmail")?.textContent || "";
      if (!confirm(
        `De-register this device?\n\n` +
        `This removes it from the VPN and clears its registration. ` +
        `You will need to re-register before streaming can resume.`
      )) return;

      const msg = document.getElementById("remoteMsg");
      const showMsg = (t, isError = false) => {
        if (!msg) return;
        msg.textContent = t;
        msg.style.color = isError ? "#f87171" : "#4ade80";
      };

      regWorking(reregBtn, "Removing this camera", showMsg);

      try {
        // /api/remote/wipe: deletes the peer from the NetBird server (if
        // NETBIRD_API_TOKEN is set) AND wipes /var/lib/netbird/ locally.
        // It does NOT run netbird up — that is handled by /api/setup/register
        // when the user submits the form below.
        const r = await fetch("/api/remote/wipe", { method: "POST" });
        const d = await r.json();
        regWorkDone();
        if (d.success) {
          showMsg("✅ Old peer removed. Re-register in the pop-up to resume streaming.");
        } else {
          showMsg(`❌ Wipe failed: ${d.error}`, true);
          reregBtn.disabled = false;
          return;
        }
      } catch (e) {
        regWorkDone();
        showMsg(`❌ ${e.message}`, true);
        reregBtn.disabled = false;
        return;
      }

      // Show the registration form (in the modal) with existing values pre-filled.
      deviceRegistered = false;
      if (startStreamBtn) startStreamBtn.disabled = true;
      if (unregPrompt)      unregPrompt.style.display      = "";
      if (registeredExtras) registeredExtras.style.display = "none";
      if (registeredBadge)  registeredBadge.style.display  = "none";
      if (statusArea)       statusArea.style.display       = "none";
      if (regBadge)         regBadge.style.display         = "";
      if (noInternetArea)   noInternetArea.style.display   = "none";
      if (formArea)         formArea.style.display         = "";
      hideVenueSteps();
      // Device name is fixed to the hostname — display only, not editable.
      if (nameInput  && currentName)  nameInput.textContent = currentName;
      if (emailInput && currentEmail) emailInput.value      = currentEmail;
      openRegModal();
      reregBtn.disabled = false;
    });
  }

  // ── Remote Access (NetBird) — connection status panel ────────
  function initRemoteAccess() {
    const statusDot  = document.getElementById("remoteStatusDot");
    const statusText = document.getElementById("remoteStatusText");
    const ipRow      = document.getElementById("remoteIpRow");
    const ipValue    = document.getElementById("remoteIpValue");

    function setConnected(ip) {
      if (statusDot)  statusDot.className    = "remote-status-dot remote-dot-on";
      if (statusText) statusText.textContent = "Connected to DigitalPool VPN";
      if (ipRow)      ipRow.style.display    = "flex";
      if (ipValue)    ipValue.textContent    = ip;
    }

    function setDisconnected() {
      if (statusDot)  statusDot.className    = "remote-status-dot remote-dot-off";
      if (statusText) statusText.textContent = "Not connected";
      if (ipRow)      ipRow.style.display    = "none";
    }

    async function refreshStatus() {
      try {
        const r = await fetch("/api/remote/status");
        const d = await r.json();
        if (d.enabled && d.ip) setConnected(d.ip);
        else setDisconnected();
      } catch { setDisconnected(); }
    }
    // Expose so initRegistration can trigger a refresh after registering
    window.refreshNetbirdStatus = refreshStatus;

    refreshStatus();
  }

  // ── NetBird SSH (dpadmin only) ───────────────────────────────
  async function initRemoteSsh() {
    const block      = document.getElementById("remoteSshBlock");
    const dot        = document.getElementById("remoteSshDot");
    const text       = document.getElementById("remoteSshText");
    const hintRow    = document.getElementById("remoteSshHintRow");
    const hint       = document.getElementById("remoteSshHint");
    const enableBtn  = document.getElementById("remoteSshEnableBtn");
    const disableBtn = document.getElementById("remoteSshDisableBtn");
    const msg        = document.getElementById("remoteSshMsg");
    if (!block || !enableBtn || !disableBtn) return;

    function showMsg(el, t, isError = false) {
      if (!el) return;
      el.textContent = t;
      el.style.color = isError ? "#f87171" : "#4ade80";
      setTimeout(() => { el.textContent = ""; }, 5000);
    }

    function render(d) {
      if (!d.canToggleSsh && !d.isDpAdmin) { block.style.display = "none"; return; }
      block.style.display = "block";
      if (d.active) {
        dot.className = "remote-status-dot remote-dot-on";
        text.textContent = "SSH: enabled";
        enableBtn.style.display  = "none";
        disableBtn.style.display = "";
        if (d.ip) {
          hint.textContent = `ssh ubuntu@${d.ip}`;
          hintRow.style.display = "flex";
        } else {
          hintRow.style.display = "none";
        }
      } else {
        dot.className = "remote-status-dot remote-dot-off";
        text.textContent = "SSH: disabled";
        hintRow.style.display = "none";
        enableBtn.style.display  = "";
        disableBtn.style.display = "none";
      }
    }

    async function refresh() {
      try {
        const r = await fetch("/api/remote/ssh/status");
        if (!r.ok) { block.style.display = "none"; return; }
        render(await r.json());
      } catch { block.style.display = "none"; }
    }

    enableBtn.addEventListener("click", async () => {
      showMsg(msg, "⏳ Enabling SSH…");
      enableBtn.disabled = true;
      try {
        const r = await fetch("/api/remote/ssh/enable", { method: "POST" });
        const d = await r.json();
        if (d.success) { showMsg(msg, "✅ SSH enabled"); await refresh(); }
        else showMsg(msg, `❌ ${d.error}`, true);
      } catch (e) { showMsg(msg, `❌ ${e.message}`, true); }
      finally { enableBtn.disabled = false; }
    });

    disableBtn.addEventListener("click", async () => {
      showMsg(msg, "⏳ Disabling SSH…");
      disableBtn.disabled = true;
      try {
        const r = await fetch("/api/remote/ssh/disable", { method: "POST" });
        const d = await r.json();
        if (d.success) { showMsg(msg, "✅ SSH disabled"); await refresh(); }
        else showMsg(msg, `❌ ${d.error}`, true);
      } catch (e) { showMsg(msg, `❌ ${e.message}`, true); }
      finally { disableBtn.disabled = false; }
    });

    await refresh();
  }

})();

// ═══════════════════════════════════════════════════════════════
//  Collapsible Settings Cards (PTZ, Overlay, Camera Settings, Stream Server)
// ═══════════════════════════════════════════════════════════════
(function initSettingsCards() {
  const cards = [
    { toggleId: "ptzToggle",            bodyId: "ptzBody",            chevronId: "ptzChevron" },
    { toggleId: "overlayToggle",        bodyId: "overlayBody",        chevronId: "overlayChevron" },
    { toggleId: "cameraSettingsToggle", bodyId: "cameraSettingsBody", chevronId: "cameraSettingsChevron" },
    { toggleId: "streamServerToggle",   bodyId: "streamServerBody",   chevronId: "streamServerChevron" },
    { toggleId: "recordingsToggle",      bodyId: "recordingsBody",      chevronId: "recordingsChevron" },
    { toggleId: "adminSettingsToggle",  bodyId: "adminSettingsBody",  chevronId: "adminSettingsChevron" },
  ];

  cards.forEach(({ toggleId, bodyId, chevronId }) => {
    const toggleEl  = document.getElementById(toggleId);
    const bodyEl    = document.getElementById(bodyId);
    const chevronEl = document.getElementById(chevronId);
    if (!toggleEl || !bodyEl) return;

    // Start collapsed
    bodyEl.style.display = "none";
    if (chevronEl) chevronEl.textContent = "▶";

    toggleEl.addEventListener("click", () => {
      const isOpen = bodyEl.style.display !== "none";
      bodyEl.style.display = isOpen ? "none" : "block";
      if (chevronEl) chevronEl.textContent = isOpen ? "▶" : "▼";
    });
  });
})();



// ═══════════════════════════════════════════════════════════════
//  Recording — local match capture, armed by a remote RTSP reader
// ═══════════════════════════════════════════════════════════════
//
// There is deliberately no "start recording" button. Recording follows the
// consumer: it begins when an off-box RTSP client (Wowza) starts pulling and
// ends after the configured hold-open window. This card configures that
// behaviour and retrieves what it produced. The one manual control is "Save &
// Start New", which closes the running set at a match boundary and carries on
// in new files — it never starts recording that wasn't already happening.
// See recordingManager.js.

let _recState = null;
let _recTimer = null;

// Inline rather than left to style.css. `body` sets no colour, so anything that
// does not declare one inherits the browser default black and vanishes against
// the dark panel — which is exactly what happened to this card twice. A rule on
// #recordingsBody covers the static markup, but markup built here has to stand
// on its own: it renders identically whether or not a stale stylesheet is
// cached, and a future restructure of the card cannot orphan it.
const TXT      = "color:rgba(255,255,255,0.92)";
const TXT_DIM  = "color:rgba(255,255,255,0.6)";

// Bare icons, not .btn-wifi-action. That class is a full-width solid-cyan form
// button; a 🗑 glyph sitting on that fill is genuinely hard to make out, and its
// `width:100%` also has to be undone for every inline use. The user list already
// does per-row actions as unfilled icons (.btn-user-delete), so follow it.
//
// Written inline rather than as classes because these are the pieces that decide
// whether the control is visible at all, and this card has lost its contents to
// a stylesheet twice already. The :hover tints in style.css are the only part
// that needs CSS, and losing those costs nothing.
const ICON = "background:none;border:none;cursor:pointer;font-size:16px;line-height:1;" +
             "padding:6px 8px;border-radius:4px;flex:none;text-decoration:none;display:inline-block";
const ICON_DL  = `${ICON};color:rgba(18,199,255,0.95)`;   // primary action, app accent
const ICON_DEL = `${ICON};color:rgba(255,255,255,0.45)`;  // recessed until hovered

function _recFmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function _recFmtDuration(sec) {
  if (sec == null) return "—";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function _recFmtTime(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

// Whether this session may delete comes from the server (/api/recordings sets
// `canDelete` with the same predicate requireAdmin uses), not from inspecting a
// role string here. Inferring it client-side meant the button could disappear
// for someone the endpoint would have accepted, with nothing on screen to say
// why. Socket-driven re-renders reuse the last answer.
let _recPerms = { canDelete: false, known: false };
function _recCanDelete() { return _recPerms.canDelete; }

function _recRender(st) {
  _recState = st;

  const badge = document.getElementById("recordingsLiveBadge");
  if (badge) badge.style.display = st.active?.length ? "inline-block" : "none";

  // ── Status summary ──
  const statusEl = document.getElementById("recordingsStatus");
  if (statusEl) {
    const free = st.freeGB == null ? "—" : `${st.freeGB.toFixed(1)} GB`;
    const lowFree = st.freeGB != null && st.freeGB < st.config.minFreeGB;
    const parts = [
      st.config.enabled
        ? `<span style="color:rgba(34,197,94,0.95)">● Enabled</span> — recording while a remote RTSP client pulls`
        : `<span style="opacity:0.6">○ Disabled</span> — nothing is being recorded`,
      `Stored: <strong>${_recFmtBytes(st.totalBytes)}</strong> of ${st.config.maxTotalGB} GB cap · ${st.recordings.length} file(s)`,
      `Free disk: <strong${lowFree ? ' style="color:rgba(239,68,68,0.95)"' : ""}>${free}</strong>` +
        (lowFree ? ` — below the ${st.config.minFreeGB} GB floor, recording is blocked` : ""),
    ];
    // `=== false` on purpose: a null means "not checked yet", and treating that
    // as a failure is what made this warning flash on every restart.
    if (st.dirOk === false) {
      parts.push(`<span style="color:rgba(239,68,68,0.95)">⚠️ ${st.dir} is not writable — run migration 0011</span>`);
    }
    statusEl.style.color = "rgba(255,255,255,0.75)";
    statusEl.innerHTML = parts.join("<br>");
  }

  // ── In-flight recordings ──
  const activeEl = document.getElementById("recordingsActive");
  if (activeEl) {
    activeEl.innerHTML = (st.active || []).map((a) => {
      const secs = Math.round((Date.now() - a.startedAt) / 1000);
      const grace = a.graceRemainingSec != null
        ? `<div style="font-size:11px;color:rgba(245,158,11,0.95);margin-top:4px">
             ⏳ Reader disconnected — holding ${a.graceRemainingSec}s for a reconnect
           </div>`
        : "";
      return `
        <div style="background:rgba(239,68,68,0.10);border:1px solid rgba(239,68,68,0.35);border-radius:6px;padding:8px 10px;margin-bottom:6px">
          <div style="${TXT};font-size:12px;font-weight:600">● Recording ${a.label} — ${_recFmtDuration(secs)}</div>
          <div style="${TXT_DIM};font-size:11px;margin-top:2px">
            ${a.name} · ${_recFmtBytes(a.bytes)} · reader ${a.readerIp || "—"}
          </div>
          ${grace}
        </div>`;
    }).join("");
  }

  const splitBtn = document.getElementById("recSplitBtn");
  if (splitBtn) {
    const n = (st.active || []).length;
    splitBtn.style.display = n ? "" : "none";
    if (!splitBtn.disabled) {
      splitBtn.textContent = n > 1 ? "✂️ Save & Start New Recordings" : "✂️ Save & Start New Recording";
    }
  }

  // ── Stored files ──
  const listEl = document.getElementById("recordingsList");
  if (listEl) {
    if (!st.recordings.length) {
      listEl.innerHTML = `<div style="${TXT_DIM};font-size:12px;padding:6px 2px">No recordings yet. One starts automatically when a remote RTSP client connects.</div>`;
    } else {
      listEl.innerHTML = st.recordings.map((r) => {
        const live = r.recording;
        const warn = r.interrupted
          ? ` <span title="The service stopped while this was being written; the file is playable up to its last fragment" style="color:rgba(245,158,11,0.95)">⚠︎</span>`
          : "";
        // Lead with when it was recorded — that is how an operator finds the
        // match they just ran. Size and filename are the follow-up detail.
        const when = live
          ? `<span style="color:rgba(239,68,68,0.95)">● recording now</span>`
          : _recFmtTime(r.startedAt);
        return `
          <div class="rec-row" style="display:flex;align-items:center;gap:8px;padding:6px 8px">
            <div style="flex:1;min-width:0">
              <div style="${TXT};font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                ${r.label}${warn} · ${when}
              </div>
              <div style="${TXT_DIM};font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                ${_recFmtDuration(r.durationSec)} · ${_recFmtBytes(r.bytes)} · ${r.name}
              </div>
            </div>
            <a class="rec-icon rec-icon-dl" style="${ICON_DL};${live ? "opacity:0.3;pointer-events:none" : ""}"
               href="/api/recordings/file/${encodeURIComponent(r.name)}" download
               title="${live ? "Available when the recording finishes" : "Download"}">⬇</a>
            ${_recCanDelete() ? `<button class="rec-icon rec-icon-del" data-rec-delete="${r.name}"
                    title="${live ? "Cannot delete while recording" : "Delete"}"
                    style="${ICON_DEL};${live ? "opacity:0.3;pointer-events:none" : ""}">🗑</button>` : ""}
          </div>`;
      }).join("");
    }
  }

  // Clear All lives in the heading, so it stays put while the list scrolls.
  // Hidden unless there is something it could actually do: no admin rights, or
  // nothing but in-progress recordings, and the button would only mislead.
  const clearBtn = document.getElementById("recordingsClearAll");
  if (clearBtn) {
    const deletable = st.recordings.filter((r) => !r.recording).length;
    clearBtn.style.display = (_recCanDelete() && deletable > 0) ? "" : "none";
    clearBtn.textContent = `🗑 Clear All (${deletable})`;
    clearBtn.dataset.count = String(deletable);
  }

  // Outside #recordingsList on purpose: the list scrolls, and a note that
  // scrolls out of view is a note nobody reads.
  const noteEl = document.getElementById("recordingsNote");
  if (noteEl) {
    noteEl.innerHTML = (_recPerms.known && !_recPerms.canDelete && st.recordings.length)
      ? `<div style="${TXT_DIM};font-size:11px;padding:6px 2px">
           Deleting recordings requires an admin account. Old ones are removed automatically by the retention settings.
         </div>`
      : "";
  }

  // Only poll while something is actually being written — the size and elapsed
  // time change every second, but an idle box has nothing to redraw.
  const needsTick = (st.active || []).length > 0;
  if (needsTick && !_recTimer) {
    _recTimer = setInterval(() => { if (_recState) _recRender(_recState); }, 1000);
  } else if (!needsTick && _recTimer) {
    clearInterval(_recTimer);
    _recTimer = null;
  }
}

async function _recRefresh() {
  try {
    const r = await fetch("/api/recordings");
    const d = await r.json();
    if (d.success) {
      _recPerms = { canDelete: !!d.canDelete, known: true };
      _recRender(d);
    }
  } catch (_) { /* transient — the socket event will catch us up */ }
}

function _recFillForm(cfg) {
  const set = (id, v) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.value = v; };
  const chk = document.getElementById("recEnabled");
  if (chk && document.activeElement !== chk) chk.checked = !!cfg.enabled;
  set("recGraceSeconds",  cfg.graceSeconds);
  set("recSplitMinutes",  cfg.splitMinutes);
  set("recRetentionDays", cfg.retentionDays);
  set("recMaxTotalGB",    cfg.maxTotalGB);
  set("recMinFreeGB",     cfg.minFreeGB);
  set("recIgnoredNetworks", (cfg.ignoredNetworks || []).join(", "));
}

function initRecordings() {
  const msgEl = document.getElementById("recSettingsMsg");
  const say = (text, ok) => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.style.color = ok ? "rgba(34,197,94,0.95)" : "rgba(239,68,68,0.95)";
    setTimeout(() => { if (msgEl.textContent === text) msgEl.textContent = ""; }, 4000);
  };

  document.getElementById("recSaveBtn")?.addEventListener("click", async () => {
    const num = (id) => Number(document.getElementById(id)?.value);
    try {
      const r = await fetch("/api/recordings/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled:       !!document.getElementById("recEnabled")?.checked,
          graceSeconds:  num("recGraceSeconds"),
          splitMinutes:  num("recSplitMinutes"),
          retentionDays: num("recRetentionDays"),
          maxTotalGB:    num("recMaxTotalGB"),
          minFreeGB:     num("recMinFreeGB"),
          ignoredNetworks: document.getElementById("recIgnoredNetworks")?.value || "",
        }),
      });
      const d = await r.json();
      if (!d.success) return say(d.error || "Save failed", false);
      // The server clamps out-of-range values, so echo back what it stored
      // rather than what was typed.
      _recFillForm(d.config);
      say("Saved", true);
      _recRefresh();
    } catch (err) {
      say(err.message, false);
    }
  });

  document.getElementById("recSweepBtn")?.addEventListener("click", async () => {
    try {
      const r = await fetch("/api/recordings/sweep", { method: "POST" });
      const d = await r.json();
      if (!d.success) return say(d.error || "Cleanup failed", false);
      say(d.deleted.length ? `Removed ${d.deleted.length} recording(s)` : "Nothing to remove", true);
      _recRefresh();
    } catch (err) {
      say(err.message, false);
    }
  });

  document.getElementById("recSplitBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const msg = document.getElementById("recSplitMsg");
    const show = (text, ok) => {
      if (!msg) return;
      msg.textContent = text;
      msg.style.color = ok ? "rgba(34,197,94,0.95)" : "rgba(239,68,68,0.95)";
      setTimeout(() => { if (msg.textContent === text) msg.textContent = ""; }, 6000);
    };
    if (!confirm("Save the current recording and continue in a new file?\n\n" +
                 "Use this between matches. Every camera that is recording is split together.")) return;
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = "Saving…";
    try {
      const r = await fetch("/api/recordings/split", { method: "POST" });
      const d = await r.json();
      if (!d.success) return show(d.error || "Split failed", false);
      const saved = `Saved ${d.saved.length} file${d.saved.length === 1 ? "" : "s"}`;
      show(d.started.length ? `${saved} — new recording started`
           : d.lowSpace ? `${saved} — not restarted, free space is below the floor`
           : `${saved} — reader is gone, not restarted`,
           d.started.length > 0);
      _recRefresh();
    } catch (err) {
      show(err.message, false);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Delegated so the handler survives every re-render of the list.
  document.getElementById("recordingsList")?.addEventListener("click", async (e) => {
    const name = e.target?.dataset?.recDelete;
    if (!name) return;
    if (!confirm(`Delete ${name}? This cannot be undone.`)) return;
    try {
      const r = await fetch(`/api/recordings/file/${encodeURIComponent(name)}`, { method: "DELETE" });
      const d = await r.json();
      if (!d.success) return say(d.error || "Delete failed", false);
      _recRefresh();
    } catch (err) {
      say(err.message, false);
    }
  });

  document.getElementById("recordingsClearAll")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const count = parseInt(btn.dataset.count || "0", 10);
    if (!count) return;
    // Name the number and the finality: this is the one destructive control in
    // the recordings card that isn't scoped to a single file.
    if (!confirm(`Delete all ${count} stored recording${count === 1 ? "" : "s"}?\n\n` +
                 `This cannot be undone. A recording in progress is kept.`)) return;
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = "Deleting…";
    try {
      const r = await fetch("/api/recordings", { method: "DELETE" });
      const d = await r.json();
      if (!d.success) return say(d.error || "Clear failed", false);
      const parts = [`Deleted ${d.deleted.length} recording${d.deleted.length === 1 ? "" : "s"}`];
      if (d.skipped.length) parts.push(`${d.skipped.length} still recording, kept`);
      if (d.errors.length)  parts.push(`${d.errors.length} could not be deleted`);
      say(parts.join(" · "), d.errors.length === 0);
      _recRefresh();
    } catch (err) {
      say(err.message, false);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Pushed from the server so a recording that started because Wowza connected
  // shows up here without anyone touching this browser.
  socket.on("recordingState",   (st) => { _recRender(st); _recFillForm(st.config); });
  socket.on("recordingStarted", ()   => _recRefresh());
  socket.on("recordingStopped", ()   => _recRefresh());

  _recRefresh().then(() => { if (_recState) _recFillForm(_recState.config); });
}
