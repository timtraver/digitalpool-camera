// Stream Destinations on the admin page: where the selected camera's matches go.
//
// DigitalPool Datacenter records each match and restreams it to the YouTube
// channel and Facebook Page connected here. Those are kept on DigitalPool —
// the same settings the DigitalPool app shows on its box screen — and read
// fresh from it through the box (/api/restream, restream.js on the server)
// whenever this panel draws. Signing in is by device code: the person enters a
// code on Google's or Facebook's own page while this asks whether it's done.
//
// Reads two things from app.js: `activeCamIndex` (the selected camera; a
// `dp:camera-switched` event says when it changes) and the Output Mode select.
(function () {
  "use strict";

  const panel = document.getElementById("restreamPanel");
  const rowsEl = document.getElementById("restreamRows");
  const noteEl = document.getElementById("restreamNote");
  const protocolSelect = document.getElementById("streamProtocol");
  const reloadButton = document.getElementById("restreamReload");
  if (!panel || !rowsEl) return;

  const YOUTUBE_RED = "#FF0000";
  const FACEBOOK_BLUE = "#1877F2";
  const PRIVACY = [["public", "Public"], ["unlisted", "Unlisted"], ["private", "Private"]];

  // The box's cameras on DigitalPool (null until read), and what's open in the panel
  let cameras = null;
  let loadError = null;
  let busy = null;          // "youtube" | "facebook" | "settings" | "load"
  let signIn = null;        // { service, user_code, verification_url, status }
  let choosingPage = null;  // { pages, login }
  let settings = null;      // { service, title, description, privacy }
  let pollTimer = null;

  const selectedCamera = () => (typeof activeCamIndex === "number" ? activeCamIndex : 1);
  const current = () => (cameras || []).find((camera) => camera.camera === selectedCamera()) || null;

  // ── requests ────────────────────────────────────────────────────────────────

  async function request(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok || data.ok === false) {
      const err = new Error((data.error && data.error.message) || (res.status === 403 ? "Only an admin can change Stream Destinations." : `Request failed (${res.status})`));
      err.status = res.status;
      err.code = data.error && data.error.code;
      throw err;
    }
    return data;
  }

  const act = (action, body) => request("POST", `/api/restream/${action}`, body);

  // A change answers with the camera as it is now
  function replaceCamera(updated) {
    if (!updated) return;
    cameras = (cameras || []).map((camera) => (camera.id === updated.id ? updated : camera));
  }

  // Reads the box's cameras from DigitalPool again. A sign-in, Page choice or
  // settings form that's open stays open: only what DigitalPool holds is replaced.
  async function load() {
    if (busy) return;
    busy = "load";
    if (reloadButton) {
      reloadButton.disabled = true;
      reloadButton.classList.add("spinning");
    }
    render();
    try {
      const data = await request("GET", "/api/restream");
      cameras = data.cameras || [];
      loadError = null;
    } catch (err) {
      cameras = [];
      loadError = err;
    } finally {
      busy = null;
      if (reloadButton) {
        reloadButton.disabled = false;
        reloadButton.classList.remove("spinning");
      }
      render();
    }
  }

  function toast(message, ok = true) {
    noteEl.textContent = message;
    noteEl.className = `restream-note ${ok ? "restream-note-ok" : "restream-note-error"}`;
    noteEl.style.display = "";
    clearTimeout(toast.timer);
    // An error says what to change on the account, which takes longer to read
    toast.timer = setTimeout(() => { noteEl.style.display = "none"; }, ok ? 6000 : 15000);
  }

  // ── signing in ──────────────────────────────────────────────────────────────

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  async function beginSignIn(service) {
    const camera = current();
    if (!camera) return;
    stopPolling();
    settings = null;
    choosingPage = null;
    busy = service;
    render();
    try {
      const begun = await act(`${service}_begin`, { device_id: camera.id });
      signIn = { service, user_code: begun.user_code, verification_url: begun.verification_url, status: "pending" };
      const until = Date.now() + (Number(begun.expires_in) || 600) * 1000;
      poll(service, begun.pending, Math.max(5, Number(begun.interval) || 5), until);
    } catch (err) {
      toast(err.message, false);
    } finally {
      busy = null;
      render();
    }
  }

  function poll(service, pending, intervalSeconds, until) {
    pollTimer = setTimeout(async () => {
      if (!signIn || signIn.service !== service) return;
      if (Date.now() > until) {
        signIn = null;
        toast("The code ran out before it was entered. Try again.", false);
        render();
        return;
      }
      try {
        const result = await act(`${service}_poll`, { pending });
        if (result.status === "pending") return poll(service, pending, intervalSeconds, until);
        if (result.status === "slow_down") return poll(service, pending, intervalSeconds + 5, until);
        signIn = null;
        if (result.status === "denied") toast(`${label(service)} access wasn't allowed.`, false);
        else if (result.status === "expired") toast("The code ran out before it was entered. Try again.", false);
        else if (result.status === "done" && service === "youtube") {
          replaceCamera(result.camera);
          toast("YouTube connected");
        } else if (result.status === "done" && service === "facebook") {
          if (!result.pages || !result.pages.length) {
            toast("No Pages came back that you can post live video to. Choose the Pages to share on Facebook's screen when you log in.", false);
          } else {
            choosingPage = { pages: result.pages, login: result.login };
          }
        }
      } catch (err) {
        signIn = null;
        toast(err.message, false);
      }
      render();
    }, intervalSeconds * 1000);
  }

  async function choosePage(page) {
    const login = choosingPage && choosingPage.login;
    busy = `page:${page.id}`;
    render();
    try {
      const result = await act("facebook_save", { login, page_id: page.id });
      replaceCamera(result.camera);
      choosingPage = null;
      toast("Facebook connected");
    } catch (err) {
      toast(err.message, false);
    } finally {
      busy = null;
      render();
    }
  }

  async function remove(service, account) {
    const camera = current();
    if (!camera) return;
    if (!window.confirm(`Stop streaming to ${label(service)}?\n\nThis camera's matches will no longer go live on ${account}. DigitalPool keeps recording them.`)) return;
    busy = service;
    render();
    try {
      const result = await act("remove", { device_id: camera.id, service });
      replaceCamera(result.camera);
      if (settings && settings.service === service) settings = null;
      toast(`${label(service)} removed`);
    } catch (err) {
      toast(err.message, false);
    } finally {
      busy = null;
      render();
    }
  }

  function openSettings(service) {
    const stream = (current() && current()[service] && current()[service].stream) || {};
    choosingPage = null;
    settings = { service, title: stream.title || "", description: stream.description || "", privacy: stream.privacy || "public" };
    render();
  }

  async function saveSettings() {
    const camera = current();
    if (!camera || !settings) return;
    busy = "settings";
    render();
    try {
      const { service, title, description, privacy } = settings;
      const result = await act("update_stream", { device_id: camera.id, service, title, description, ...(service === "youtube" ? { privacy } : {}) });
      replaceCamera(result.camera);
      settings = null;
      toast("Stream settings saved");
    } catch (err) {
      toast(err.message, false);
    } finally {
      busy = null;
      render();
    }
  }

  // ── drawing ─────────────────────────────────────────────────────────────────

  const label = (service) => (service === "youtube" ? "YouTube" : "Facebook");

  // An element, with text set as text (names from YouTube and Facebook are never HTML)
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "className") node.className = value;
      else if (key === "style") Object.assign(node.style, value);
      else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const ICONS = {
    datacenter: '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M4 4h16v6H4zm0 10h16v6H4zm3-8.5A1.5 1.5 0 1 0 7 8.5 1.5 1.5 0 0 0 7 5.5zm0 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"/></svg>',
    youtube: '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="#FF0000" d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2C0 8.1 0 12 0 12s0 3.9.5 5.8a3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1c.5-1.9.5-5.8.5-5.8s0-3.9-.5-5.8zM9.5 15.6V8.4l6.3 3.6-6.3 3.6z"/></svg>',
    facebook: '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="#1877F2" d="M24 12.1C24 5.4 18.6 0 12 0S0 5.4 0 12.1C0 18.1 4.4 23.1 10.1 24v-8.4H7.1v-3.5h3V9.4c0-3 1.8-4.7 4.5-4.7 1.3 0 2.7.2 2.7.2v3h-1.5c-1.5 0-2 .9-2 1.9v2.3h3.3l-.5 3.5h-2.8V24C19.6 23.1 24 18.1 24 12.1z"/></svg>',
  };
  const icon = (name, color) => {
    const well = el("span", { className: "restream-icon", style: { background: `${color}26`, color } });
    well.innerHTML = ICONS[name];
    return well;
  };

  // on (green ✓), off (grey ○), bypassed (amber ⚠)
  function badge(status) {
    const look = {
      active: ["✓ Active", "restream-badge-on"],
      on: ["✓ Connected", "restream-badge-on"],
      off: ["○ Not set up", "restream-badge-off"],
      bypassed: ["⚠ Bypassed", "restream-badge-warn"],
    }[status];
    return el("span", { className: `restream-badge ${look[1]}` }, look[0]);
  }

  const link = (text, onClick, { danger = false, disabled = false } = {}) =>
    el("button", { type: "button", className: `restream-link${danger ? " restream-link-danger" : ""}`, disabled: disabled || Boolean(busy), onClick }, text);

  function row({ key, iconEl, name, status, detail, actions }) {
    return el(
      "div",
      { className: `restream-row${status === "off" ? " restream-row-off" : ""}`, "data-key": key },
      iconEl,
      el("div", { className: "restream-row-text" }, el("div", { className: "restream-row-name" }, el("span", {}, name), badge(status)), detail ? el("div", { className: "restream-row-detail" }, detail) : null),
      el("div", { className: "restream-row-actions" }, actions)
    );
  }

  function signInBox(service) {
    if (!signIn || signIn.service !== service) return null;
    return el(
      "div",
      { className: "restream-signin", style: { borderLeftColor: service === "youtube" ? YOUTUBE_RED : FACEBOOK_BLUE } },
      el("div", { className: "restream-row-detail" }, `On your phone or computer, open the page below and enter this code to let DigitalPool stream to your ${label(service)}.`),
      el("div", { className: "restream-code" }, signIn.user_code),
      el(
        "div",
        { className: "restream-signin-actions" },
        el("a", { href: signIn.verification_url, target: "_blank", rel: "noopener", className: "restream-link" }, signIn.verification_url.replace(/^https?:\/\//, "")),
        el("button", { type: "button", className: "restream-link", onClick: () => navigator.clipboard && navigator.clipboard.writeText(signIn.user_code).then(() => toast("Code copied")) }, "Copy code"),
        el("button", { type: "button", className: "restream-link restream-link-muted", onClick: () => { stopPolling(); signIn = null; render(); } }, "Cancel")
      ),
      el("div", { className: "restream-waiting" }, el("span", { className: "restream-spinner" }), "Waiting for the code to be entered…")
    );
  }

  function pageChooser() {
    if (!choosingPage) return null;
    return el(
      "div",
      { className: "restream-signin", style: { borderLeftColor: FACEBOOK_BLUE } },
      el("div", { className: "restream-form-label" }, "Choose a Page"),
      choosingPage.pages.map((page) =>
        el("button", { type: "button", className: "restream-page", disabled: Boolean(busy), onClick: () => choosePage(page) }, busy === `page:${page.id}` ? "Saving…" : page.name)
      ),
      el("button", { type: "button", className: "restream-link restream-link-muted", onClick: () => { choosingPage = null; render(); } }, "Cancel")
    );
  }

  function settingsForm(service) {
    if (!settings || settings.service !== service) return null;
    const title = el("input", { type: "text", className: "restream-input", maxlength: "100", placeholder: "The match's players", value: settings.title, onInput: (e) => { settings.title = e.target.value; } });
    const description = el("textarea", { className: "restream-input restream-textarea", maxlength: "5000", placeholder: "Optional, shown under each stream", onInput: (e) => { settings.description = e.target.value; } });
    description.value = settings.description;
    return el(
      "div",
      { className: "restream-signin", style: { borderLeftColor: service === "youtube" ? YOUTUBE_RED : FACEBOOK_BLUE } },
      el("label", { className: "restream-form-label" }, "Stream title"),
      title,
      el("label", { className: "restream-form-label" }, "Description"),
      description,
      service === "youtube"
        ? [
            el("label", { className: "restream-form-label" }, "Who can watch"),
            el(
              "div",
              { className: "restream-chips" },
              PRIVACY.map(([value, text]) =>
                el("button", { type: "button", className: `restream-chip${settings.privacy === value ? " restream-chip-on" : ""}`, onClick: () => { settings.privacy = value; render(); } }, text)
              )
            ),
          ]
        : null,
      el("div", { className: "restream-row-detail" }, "Each match on this camera's table goes out with this title and description. Leave the title blank to use the players' names."),
      el(
        "div",
        { className: "restream-form-buttons" },
        el("button", { type: "button", className: "restream-link restream-link-muted", onClick: () => { settings = null; render(); } }, "Cancel"),
        el("button", { type: "button", className: "restream-save", disabled: busy === "settings", onClick: saveSettings }, busy === "settings" ? "Saving…" : "Save")
      )
    );
  }

  function accountRow(service, camera) {
    const info = camera && camera[service];
    const name = info ? (service === "youtube" ? info.channel_title || info.account || "YouTube" : info.page_name || "Facebook") : null;
    const kind = service === "youtube" ? "Channel" : "Page";
    const title = info && info.stream && info.stream.title ? ` · “${info.stream.title}”` : "";
    const canChange = Boolean(camera);
    let actions = null;
    if (busy === service) actions = el("span", { className: "restream-spinner" });
    else if (!canChange) actions = null;
    else if (info) {
      actions = [
        link(settings && settings.service === service ? "Close" : "Settings", () => (settings && settings.service === service ? ((settings = null), render()) : openSettings(service))),
        link("Remove", () => remove(service, name), { danger: true }),
      ];
    } else if (!(signIn && signIn.service === service) && !(service === "facebook" && choosingPage)) {
      actions = link("Set up", () => beginSignIn(service));
    }
    return [
      row({
        key: service,
        iconEl: icon(service, service === "youtube" ? YOUTUBE_RED : FACEBOOK_BLUE),
        name: label(service),
        status: info ? "on" : "off",
        detail: info ? `${kind} - ${name}${title}` : service === "youtube" ? "Each match goes live on your channel" : "Each match goes live on one of your Pages",
        actions,
      }),
      signInBox(service),
      service === "facebook" ? pageChooser() : null,
      settingsForm(service),
    ];
  }

  function render() {
    const camera = current();
    // RTSP and SRT server modes are DigitalPool's datacenter pulling the stream; RTMP Push sends it elsewhere
    const bypassed = protocolSelect && protocolSelect.value === "rtmp";
    const children = [
      row({
        key: "datacenter",
        iconEl: icon("datacenter", "#12C7FF"),
        name: "DigitalPool Datacenter",
        status: bypassed ? "bypassed" : "active",
        detail: bypassed
          ? "Not receiving: this camera pushes straight to the RTMP destination in Output Mode, so DigitalPool can't record or restream it."
          : "Records every match, ready for watching and clips",
        actions: null,
      }),
      accountRow("youtube", camera),
      accountRow("facebook", camera),
    ];
    if (busy === "load" && cameras === null) children.push(el("div", { className: "restream-row-detail" }, "Reading Stream Destinations from DigitalPool…"));
    else if (loadError) children.push(el("div", { className: "restream-row-detail restream-error" }, loadError.message));
    else if (cameras && !camera) children.push(el("div", { className: "restream-row-detail" }, "This camera isn't registered on DigitalPool yet, so YouTube and Facebook can't be set up for it."));
    rowsEl.replaceChildren(...children.flat().filter(Boolean));
  }

  // ── wiring ──────────────────────────────────────────────────────────────────

  document.addEventListener("dp:camera-switched", () => {
    stopPolling();
    signIn = null;
    choosingPage = null;
    settings = null;
    render();
  });
  if (protocolSelect) protocolSelect.addEventListener("change", render);
  document.addEventListener("dp:stream-config-loaded", render);
  if (reloadButton) reloadButton.addEventListener("click", () => load());

  load();
})();
