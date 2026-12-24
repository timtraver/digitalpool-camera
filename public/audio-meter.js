/**
 * audio-meter.js — horizontal audio level meter, shared by the admin page
 * (under the preview) and viewer.html (under the full stream).
 *
 *   DPAudioMeter.mount(rootEl, { socket, getCamera, large })
 *
 * Listens to the "audioLevel" Socket.IO event: ~15/s per streaming camera,
 * the loudest peak and RMS per channel (dBFS) since the last one, measured
 * after the music filter — what viewers hear (mono when the filter is on).
 * See streamController._spawnAudioFfmpeg(). Only getCamera()'s camera is drawn.
 *
 * Ballistics like a desk meter: rises instantly, falls at FALL_DB_S, with a
 * peak-hold tick that waits HOLD_MS. -60..0 dBFS, linear in dB: green to -18,
 * yellow to -6, red above.
 */
(function () {
  const FLOOR_DB = -60;
  const FALL_DB_S = 24;
  const HOLD_MS = 1500;
  const STALE_MS = 1500;        // no update this long → that camera's audio stopped

  const CSS = `
.dpam { display:flex; align-items:center; gap:8px; font-family:monospace; font-size:11px; color:rgba(255,255,255,.5); }
.dpam-label { font-size:12px; }
.dpam-body { flex:1; min-width:0; }
.dpam-bars { display:flex; flex-direction:column; gap:2px; }
.dpam-track { position:relative; height:6px; border-radius:1px; overflow:hidden;
  background:linear-gradient(to right,#16a34a 0%,#22c55e 68%,#eab308 72%,#facc15 88%,#ef4444 92%,#dc2626 100%); }
.dpam-track::after { content:""; position:absolute; inset:0;
  background:repeating-linear-gradient(to right,transparent 0,transparent 5px,rgba(6,16,27,.9) 5px,rgba(6,16,27,.9) 6px); }
.dpam-mask { position:absolute; top:0; right:0; bottom:0; width:100%; background:rgba(30,41,59,.95); }
.dpam-peak { position:absolute; top:0; bottom:0; width:2px; margin-left:-1px; background:#fff; opacity:0; z-index:1; }
.dpam-scale { position:relative; height:11px; margin-top:1px; font-size:8px; color:rgba(255,255,255,.3); }
.dpam-scale span { position:absolute; transform:translateX(-50%); }
.dpam-scale span:first-child { transform:none; }
.dpam-scale span:last-child { transform:translateX(-100%); }
.dpam-readout { min-width:58px; text-align:right; color:#12c7ff; font-weight:600; }
.dpam-readout.clip { color:#ef4444; }
.dpam.idle .dpam-track { opacity:.35; }
.dpam.idle .dpam-readout { color:rgba(255,255,255,.35); font-weight:400; }
.dpam.large { font-size:13px; gap:12px; }
.dpam.large .dpam-track { height:12px; }
.dpam.large .dpam-track::after { background:repeating-linear-gradient(to right,transparent 0,transparent 7px,rgba(0,0,0,.85) 7px,rgba(0,0,0,.85) 9px); }
.dpam.large .dpam-bars { gap:4px; }
.dpam.large .dpam-scale { font-size:10px; height:14px; }
.dpam.large .dpam-readout { min-width:76px; font-size:15px; }
`;

  function injectCss() {
    if (document.getElementById("dpam-css")) return;
    const style = document.createElement("style");
    style.id = "dpam-css";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function mount(root, { socket, getCamera, large = false }) {
    injectCss();
    root.classList.add("dpam", "idle");
    if (large) root.classList.add("large");
    root.title = "Audio level of this camera's stream, after the music filter (dBFS). Shows while the camera is streaming.";
    root.innerHTML = `
      <span class="dpam-label">🔊</span>
      <div class="dpam-body">
        <div class="dpam-bars"></div>
        <div class="dpam-scale">
          <span style="left:0%">-60</span><span style="left:33.3%">-40</span>
          <span style="left:66.7%">-20</span><span style="left:80%">-12</span>
          <span style="left:90%">-6</span><span style="left:100%">0</span>
        </div>
      </div>
      <span class="dpam-readout">—</span>`;
    const barsEl = root.querySelector(".dpam-bars");
    const readout = root.querySelector(".dpam-readout");

    const latest = new Map();     // cameraIndex → { peak:[], at }
    let bars = [];
    let lastFrame = performance.now();
    let readoutAt = 0;
    const pct = (db) => Math.max(0, Math.min(1, (db - FLOOR_DB) / -FLOOR_DB)) * 100;

    function ensureBars(n) {
      if (bars.length === n) return;
      barsEl.textContent = "";
      bars = [];
      for (let i = 0; i < n; i++) {
        const track = document.createElement("div");
        track.className = "dpam-track";
        const mask = document.createElement("div");
        mask.className = "dpam-mask";
        const peakEl = document.createElement("div");
        peakEl.className = "dpam-peak";
        track.append(mask, peakEl);
        barsEl.appendChild(track);
        bars.push({ mask, peakEl, level: FLOOR_DB, hold: FLOOR_DB, holdAt: 0 });
      }
    }

    socket.on("audioLevel", ({ cameraIndex, peak }) => {
      if (!peak) latest.delete(cameraIndex || 1);
      else latest.set(cameraIndex || 1, { peak, at: performance.now() });
    });

    function frame(now) {
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      const cur = latest.get(getCamera());
      const live = !!cur && now - cur.at < STALE_MS;
      root.classList.toggle("idle", !live);
      ensureBars(live ? Math.max(1, cur.peak.length) : Math.max(1, bars.length || 2));

      bars.forEach((b, i) => {
        const target = live ? (cur.peak[i] ?? FLOOR_DB) : FLOOR_DB;
        b.level = target >= b.level ? target : Math.max(target, b.level - FALL_DB_S * dt);
        if (b.level >= b.hold) { b.hold = b.level; b.holdAt = now; }
        else if (now - b.holdAt > HOLD_MS) b.hold = Math.max(b.level, b.hold - FALL_DB_S * dt);
        b.mask.style.width = `${100 - pct(b.level)}%`;
        b.peakEl.style.left = `${pct(b.hold)}%`;
        b.peakEl.style.opacity = live && b.hold > FLOOR_DB ? "1" : "0";
      });

      // Readout: the louder channel's peak hold, ~5×/s so it can be read.
      if (now - readoutAt > 200) {
        readoutAt = now;
        if (!live) {
          readout.textContent = "no audio";
          readout.classList.remove("clip");
        } else {
          const top = Math.max(...bars.map((b) => b.hold));
          readout.textContent = top <= FLOOR_DB ? "-∞ dB" : `${top.toFixed(1)} dB`;
          readout.classList.toggle("clip", top > -1);
        }
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  window.DPAudioMeter = { mount };
})();
