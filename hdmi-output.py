#!/usr/bin/env python3
"""
hdmi-output.py — show each camera's composited frames on the box's HDMI ports.

What reaches the screen is the stream as it leaves the overlay stage: overlays
drawn, not yet encoded.  gst-overlay-pipeline.py publishes those frames in
shared memory per camera (shmsink) (see "HDMI tap" there); this process reads them and
drives the HDMI connectors directly with kmssink — no X, no Wayland.

Why a separate process: only one process may drive the display.  DRM master is
exclusive, and a second process's kmssink fails with EACCES on drmModeSetPlane,
so the two camera pipelines cannot each own a port.  This process opens the
card ONCE and hands that fd to every kmssink it builds (kmssink does not close
an fd it was given), so both ports share one master.

Spawned and supervised by hdmiOutput.js — one instance per box, alive only
while at least one port is set to a camera.  When it exits the kernel gets the
display back and the text console reappears.

Protocol
  stdin   one JSON object per line.  {"ports": {"1": "2", "2": "off"}} maps
          HDMI port → camera number or "off" (merged into the current map).
          {"cmd": "status"} forces a status line.  EOF → exit.
  stdout  one JSON object per line: {"type": "status", ...} (see emit_status).
  stderr  human-readable log.

Per port the screen shows one of:
  live   the camera's frames
  slate  black with "Camera N — no picture" while neither that camera's stream
         nor its idle preview is publishing (unplugged, or mid-switch)
  —      nothing we drew (port off, or no monitor plugged in)

Known limitations (exploratory build):
  • Switching between slate and live rebuilds the port's pipeline, and kmssink
    restores the console's mode on stop, so the monitor blanks for ~1-2 s.
  • While this process holds the card, a port set to "off" keeps whatever the
    console last drew; the console only comes back when every port is off.
  • kmssink cannot be told which CRTC to use, so ports are lit on a free CRTC
    by ensure_own_crtc() first (see there) — otherwise a monitor plugged in
    after we took the card shares HDMI 1's CRTC and both ports fail.
"""

import ctypes
import glob
import json
import os
import signal
import sys
import threading
import time

import gi
gi.require_version('Gst', '1.0')
from gi.repository import Gst, GLib  # noqa: E402

Gst.init(None)

RUN_DIR          = os.environ.get('DP_RUN_DIR', '/run/digitalpool-camera')
CAMERAS          = ('1', '2')
POLL_MS          = 2000      # connector status / reconcile cadence
STALL_S          = 6         # live port with no new frame this long → slate
BACKOFF_MAX_S    = 30


def log(msg):
    print(f"🖥️  {msg}", file=sys.stderr, flush=True)


def tap_socket(cam):
    return os.path.join(RUN_DIR, f'hdmi-cam{cam}.sock')


def socket_alive(path):
    """True when a camera pipeline is listening on the tap socket, not just a
    stale file from a crashed one.  Read from /proc/net/unix rather than by
    connecting: shmsink treats a client that connects and drops before the
    handshake as an error and stops serving readers altogether."""
    if not os.path.exists(path):
        return False
    try:
        with open('/proc/net/unix') as f:
            for line in f:
                parts = line.split()
                # Num RefCount Protocol Flags Type St Inode Path; Flags 00010000 = listening
                if len(parts) >= 8 and parts[7] == path and parts[3] == '00010000':
                    return True
    except OSError:
        return True            # cannot tell — let the connect attempt decide
    return False


def discover():
    """(device path, [port info]) for the first DRM card that has HDMI connectors."""
    for card in sorted(glob.glob('/sys/class/drm/card[0-9]*')):
        name = os.path.basename(card)
        if '-' in name:
            continue
        conns = glob.glob(f'{card}-HDMI-A-*')
        if not conns:
            continue
        ports = []
        for c in sorted(conns, key=lambda p: int(p.rsplit('-', 1)[1])):
            try:
                with open(f'{c}/connector_id') as f:
                    cid = int(f.read().strip())
            except (OSError, ValueError):
                cid = None
            ports.append({
                'num': int(c.rsplit('-', 1)[1]),
                'connector': os.path.basename(c).split('-', 1)[1],   # "HDMI-A-1"
                'sysfs': c,
                'connector_id': cid,
            })
        return f'/dev/dri/{name}', ports
    return None, []


# ── CRTC assignment (libdrm via ctypes) ──────────────────────────────────────
# kmssink has no crtc-id property.  For a connector that is not lit it takes the
# FIRST CRTC the connector could use — on these boxes pipe A, which is already
# driving the other HDMI port — and the two pipelines then fight over it (both
# ports fail every second or two).  The console avoids that only for monitors
# that were plugged in before we took the card.  So before kmssink touches a
# connector, light it ourselves on a CRTC nobody else is using, with a black
# dumb buffer; kmssink then finds that CRTC as the connector's active one.
class _ModeInfo(ctypes.Structure):
    _fields_ = [('clock', ctypes.c_uint32)] + \
               [(n, ctypes.c_uint16) for n in ('hdisplay', 'hsync_start', 'hsync_end', 'htotal', 'hskew',
                                               'vdisplay', 'vsync_start', 'vsync_end', 'vtotal', 'vscan')] + \
               [('vrefresh', ctypes.c_uint32), ('flags', ctypes.c_uint32), ('type', ctypes.c_uint32),
                ('name', ctypes.c_char * 32)]


class _Res(ctypes.Structure):
    _fields_ = [('count_fbs', ctypes.c_int), ('fbs', ctypes.POINTER(ctypes.c_uint32)),
                ('count_crtcs', ctypes.c_int), ('crtcs', ctypes.POINTER(ctypes.c_uint32)),
                ('count_connectors', ctypes.c_int), ('connectors', ctypes.POINTER(ctypes.c_uint32)),
                ('count_encoders', ctypes.c_int), ('encoders', ctypes.POINTER(ctypes.c_uint32)),
                ('min_width', ctypes.c_uint32), ('max_width', ctypes.c_uint32),
                ('min_height', ctypes.c_uint32), ('max_height', ctypes.c_uint32)]


class _Conn(ctypes.Structure):
    _fields_ = [('connector_id', ctypes.c_uint32), ('encoder_id', ctypes.c_uint32),
                ('connector_type', ctypes.c_uint32), ('connector_type_id', ctypes.c_uint32),
                ('connection', ctypes.c_int), ('mmWidth', ctypes.c_uint32), ('mmHeight', ctypes.c_uint32),
                ('subpixel', ctypes.c_int), ('count_modes', ctypes.c_int), ('modes', ctypes.POINTER(_ModeInfo)),
                ('count_props', ctypes.c_int), ('props', ctypes.c_void_p), ('prop_values', ctypes.c_void_p),
                ('count_encoders', ctypes.c_int), ('encoders', ctypes.POINTER(ctypes.c_uint32))]


class _Enc(ctypes.Structure):
    _fields_ = [('encoder_id', ctypes.c_uint32), ('encoder_type', ctypes.c_uint32), ('crtc_id', ctypes.c_uint32),
                ('possible_crtcs', ctypes.c_uint32), ('possible_clones', ctypes.c_uint32)]


class _CreateDumb(ctypes.Structure):
    _fields_ = [('height', ctypes.c_uint32), ('width', ctypes.c_uint32), ('bpp', ctypes.c_uint32),
                ('flags', ctypes.c_uint32), ('handle', ctypes.c_uint32), ('pitch', ctypes.c_uint32),
                ('size', ctypes.c_uint64)]


_DRM_IOCTL_MODE_CREATE_DUMB = 0xC02064B2
try:
    _drm = ctypes.CDLL('libdrm.so.2', use_errno=True)
    _drm.drmModeGetResources.restype = ctypes.POINTER(_Res)
    _drm.drmModeGetConnector.restype = ctypes.POINTER(_Conn)
    _drm.drmModeGetEncoder.restype = ctypes.POINTER(_Enc)
    _drm.drmModeFreeResources.argtypes = [ctypes.POINTER(_Res)]
    _drm.drmModeFreeConnector.argtypes = [ctypes.POINTER(_Conn)]
    _drm.drmModeFreeEncoder.argtypes = [ctypes.POINTER(_Enc)]
    _drm.drmIoctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p]
    _drm.drmModeAddFB.argtypes = [ctypes.c_int, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint8, ctypes.c_uint8,
                                  ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
    _drm.drmModeSetCrtc.argtypes = [ctypes.c_int, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32,
                                    ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_int,
                                    ctypes.POINTER(_ModeInfo)]
except OSError:
    _drm = None


def _active_crtc(fd, conn):
    if not conn.encoder_id:
        return None
    e = _drm.drmModeGetEncoder(fd, conn.encoder_id)
    if not e:
        return None
    crtc = e.contents.crtc_id or None
    _drm.drmModeFreeEncoder(e)
    return crtc


def ensure_own_crtc(fd, connector_id, width, height, fbs, force=False):
    """Make sure the connector is lit on a CRTC no other connector uses, in the
    wanted mode (force=True re-lights it even when it already has its own CRTC,
    which is how the mode gets set — kmssink no longer sets it).
    Returns (crtc_id, note).  `fbs` collects framebuffers we created: they must
    stay alive while scanned out (removing one switches its CRTC off)."""
    if _drm is None:
        return None, 'libdrm not available'
    r = _drm.drmModeGetResources(fd)
    if not r:
        return None, 'drmModeGetResources failed'
    res = r.contents
    crtcs = [res.crtcs[i] for i in range(res.count_crtcs)]
    conns, me = [], None
    for i in range(res.count_connectors):
        c = _drm.drmModeGetConnector(fd, res.connectors[i])
        if not c:
            continue
        conns.append(c)
        if c.contents.connector_id == connector_id:
            me = c
    try:
        if me is None:
            return None, 'connector not found'
        mine = _active_crtc(fd, me.contents)
        used = {_active_crtc(fd, c.contents) for c in conns if c is not me} - {None}
        if mine is not None and mine not in used and not force:
            return mine, 'already lit'
        possible = 0
        for j in range(me.contents.count_encoders):
            e = _drm.drmModeGetEncoder(fd, me.contents.encoders[j])
            if e:
                possible |= e.contents.possible_crtcs
                _drm.drmModeFreeEncoder(e)
        free = [cid for k, cid in enumerate(crtcs) if possible >> k & 1 and cid not in used]
        if mine is not None and mine not in used:
            free = [mine] + [c for c in free if c != mine]     # keep the CRTC it has
        if not free:
            return None, f'no free CRTC (in use: {sorted(used)})'
        mode = None
        for k in range(me.contents.count_modes):
            m = me.contents.modes[k]
            if m.hdisplay == width and m.vdisplay == height:
                mode = _ModeInfo.from_buffer_copy(m)
                break
        if mode is None and me.contents.count_modes:
            mode = _ModeInfo.from_buffer_copy(me.contents.modes[0])
        if mode is None:
            return None, 'connector reports no modes'
        dumb = _CreateDumb(height=mode.vdisplay, width=mode.hdisplay, bpp=32)
        if _drm.drmIoctl(fd, _DRM_IOCTL_MODE_CREATE_DUMB, ctypes.byref(dumb)) != 0:
            return None, f'create dumb buffer failed (errno {ctypes.get_errno()})'
        fb = ctypes.c_uint32(0)
        if _drm.drmModeAddFB(fd, mode.hdisplay, mode.vdisplay, 24, 32, dumb.pitch, dumb.handle,
                             ctypes.byref(fb)) != 0:
            return None, f'add framebuffer failed (errno {ctypes.get_errno()})'
        fbs.append(fb.value)
        cid = ctypes.c_uint32(connector_id)
        if _drm.drmModeSetCrtc(fd, free[0], fb.value, 0, 0, ctypes.byref(cid), 1, ctypes.byref(mode)) != 0:
            return None, f'set CRTC {free[0]} failed (errno {ctypes.get_errno()})'
        return free[0], f'lit on CRTC {free[0]} ({mode.hdisplay}x{mode.vdisplay})'
    finally:
        for c in conns:
            _drm.drmModeFreeConnector(c)
        _drm.drmModeFreeResources(r)


class _Crtc(ctypes.Structure):
    _fields_ = [('crtc_id', ctypes.c_uint32), ('buffer_id', ctypes.c_uint32), ('x', ctypes.c_uint32),
                ('y', ctypes.c_uint32), ('width', ctypes.c_uint32), ('height', ctypes.c_uint32),
                ('mode_valid', ctypes.c_int), ('mode', _ModeInfo), ('gamma_size', ctypes.c_int)]


class _FB(ctypes.Structure):
    _fields_ = [('fb_id', ctypes.c_uint32), ('width', ctypes.c_uint32), ('height', ctypes.c_uint32),
                ('pitch', ctypes.c_uint32), ('bpp', ctypes.c_uint32), ('depth', ctypes.c_uint32),
                ('handle', ctypes.c_uint32)]


if _drm is not None:
    _drm.drmModeGetCrtc.restype = ctypes.POINTER(_Crtc)
    _drm.drmModeFreeCrtc.argtypes = [ctypes.POINTER(_Crtc)]
    _drm.drmModeGetFB.restype = ctypes.POINTER(_FB)
    _drm.drmModeFreeFB.argtypes = [ctypes.POINTER(_FB)]


def snapshot_console(fd):
    """What each lit connector shows when we take the card — the console.
    Returns {connector_id: (crtc_id, fb_id, x, y, mode)}."""
    snap = {}
    if _drm is None:
        return snap
    r = _drm.drmModeGetResources(fd)
    if not r:
        return snap
    try:
        for i in range(r.contents.count_connectors):
            c = _drm.drmModeGetConnector(fd, r.contents.connectors[i])
            if not c:
                continue
            crtc_id = _active_crtc(fd, c.contents)
            if crtc_id:
                cr = _drm.drmModeGetCrtc(fd, crtc_id)
                if cr:
                    if cr.contents.buffer_id and cr.contents.mode_valid:
                        snap[c.contents.connector_id] = (crtc_id, cr.contents.buffer_id, cr.contents.x,
                                                         cr.contents.y, _ModeInfo.from_buffer_copy(cr.contents.mode))
                    _drm.drmModeFreeCrtc(cr)
            _drm.drmModeFreeConnector(c)
    finally:
        _drm.drmModeFreeResources(r)
    return snap


def restore_console(fd, snap, connectors):
    """Put the console's framebuffer back before letting go of the card.

    Closing the card removes our framebuffers, which leaves every CRTC we used
    running with NOTHING attached — and the kernel did not reattach the console
    on 85E4 (both monitors stayed black).  So reattach it ourselves: connectors
    the console was on get exactly what they had; ones it never lit (plugged in
    after we took the card) get the console's framebuffer in a matching mode."""
    if _drm is None or not snap:
        return
    console_fb = next(iter(snap.values()))[1]
    fbi = _drm.drmModeGetFB(fd, console_fb)
    fb_w, fb_h = (fbi.contents.width, fbi.contents.height) if fbi else (0, 0)
    if fbi:
        _drm.drmModeFreeFB(fbi)
    for conn_id in connectors:
        if conn_id in snap:
            crtc_id, fb_id, x, y, mode = snap[conn_id]
        else:
            c = _drm.drmModeGetConnector(fd, conn_id)
            if not c:
                continue
            crtc_id, mode = _active_crtc(fd, c.contents), None
            for k in range(c.contents.count_modes):
                m = c.contents.modes[k]
                if m.hdisplay <= fb_w and m.vdisplay <= fb_h:
                    mode = _ModeInfo.from_buffer_copy(m)
                    break
            _drm.drmModeFreeConnector(c)
            if not crtc_id or mode is None:
                continue
            fb_id, x, y = console_fb, 0, 0
        cid = ctypes.c_uint32(conn_id)
        rc = _drm.drmModeSetCrtc(fd, crtc_id, fb_id, x, y, ctypes.byref(cid), 1, ctypes.byref(mode))
        if rc != 0:
            log(f"console restore on connector {conn_id} failed ({rc})")


class Port:
    def __init__(self, info):
        self.num          = info['num']
        self.connector    = info['connector']
        self.sysfs        = info['sysfs']
        self.connector_id = info['connector_id']
        self.source       = 'off'
        self.connected    = False
        self.modes        = []
        self.pipeline     = None
        self.bus_handler  = None
        self.kind         = None        # 'live' | 'slate' | None
        self.state        = 'off'
        self.detail       = ''
        self.retry_at     = 0.0
        self.backoff      = 2.0
        self.started_at   = 0.0
        self.last_pts     = None
        self.last_progress = 0.0

    def read_connector(self):
        try:
            with open(f'{self.sysfs}/status') as f:
                self.connected = f.read().strip() == 'connected'
        except OSError:
            self.connected = False
        try:
            with open(f'{self.sysfs}/modes') as f:
                self.modes = [l.strip() for l in f if l.strip()]
        except OSError:
            self.modes = []

    def display_size(self):
        # 1080p whenever the monitor offers it: some panels list an odd
        # "preferred" mode first (the test monitor on 85E4 prefers 800x480).
        if '1920x1080' in self.modes:
            return 1920, 1080
        for m in self.modes:
            try:
                w, h = m.split('x')
                return int(w), int(''.join(ch for ch in h if ch.isdigit()))
            except ValueError:
                continue
        return 1920, 1080


class HdmiOutput:
    def __init__(self):
        self.device, infos = discover()
        self.ports = [Port(i) for i in infos]
        self.fd = None
        self.fbs = []                    # black framebuffers we lit ports with (freed with the fd)
        self.lit = {}                    # port → (w, h) we set its mode to, this fd
        self.console = {}                # what the console showed when we took the card
        self.loop = GLib.MainLoop()
        self.paused_until = 0.0          # hot-plug settle: build nothing until then
        self.last_status = None

    # ── card ownership ───────────────────────────────────────────────────
    def ensure_fd(self):
        if self.fd is None:
            self.fd = os.open(self.device, os.O_RDWR | os.O_CLOEXEC)
            self.console = snapshot_console(self.fd)
            log(f"opened {self.device} (console on connectors {sorted(self.console)})")
        return self.fd

    def release_fd_if_idle(self, force=False):
        """Give the display back once no port needs it.  Not on a mere failure:
        reopening the card while anything still holds the old handle leaves the
        new one without master, and every later pipeline fails."""
        needed = any(p.source != 'off' and p.connected for p in self.ports)
        if self.fd is not None and all(p.pipeline is None for p in self.ports) and (force or not needed):
            restore_console(self.fd, self.console,
                            [p.connector_id for p in self.ports if p.connected and p.connector_id])
            os.close(self.fd)            # also frees self.fbs
            self.fd = None
            self.fbs = []
            self.lit = {}
            log(f"released {self.device} — console restored")

    # ── per-port pipelines ───────────────────────────────────────────────
    def start(self, p, kind):
        self.stop(p)
        w, h = p.display_size()
        cam = p.source
        # No force-modesetting: ensure_own_crtc() has already set the port's mode
        # on its own CRTC, so kmssink only puts frames on a plane (SetPlane).
        #   • With force-modesetting kmssink shows frames by PAGE FLIP and waits
        #     for the flip event — and both ports' kmssinks share one fd, which
        #     receives every CRTC's events, so one could eat the other's event
        #     and block in drm_read forever (seen on 85E4 with two monitors).
        #   • skip-vsync with force-modesetting is worse: the flip lives in the
        #     vsync step, so nothing but the black modeset frame ever shows.
        # On i915 legacy SetPlane already waits for vblank in the kernel, so
        # skip-vsync costs no tearing.  The mode also stays put across
        # slate↔live switches now, instead of blinking through the console's.
        sink = (f'kmssink name=sink connector-id={p.connector_id} '
                f'skip-vsync=true sync=false')
        if kind == 'live':
            # The tap emits fixed caps (see "HDMI tap" in gst-overlay-pipeline.py);
            # shmsrc cannot learn them, so they are restated here.
            desc = (f'shmsrc socket-path={tap_socket(cam)} is-live=true do-timestamp=true '
                    f'! video/x-raw,format=NV12,width=1920,height=1080,framerate=0/1,pixel-aspect-ratio=1/1 '
                    f'! queue max-size-buffers=2 max-size-time=0 max-size-bytes=0 leaky=downstream '
                    f'! videoscale ! video/x-raw,width={w},height={h},pixel-aspect-ratio=1/1 '
                    f'! {sink}')
        else:
            desc = (f'videotestsrc is-live=true pattern=black '
                    f'! video/x-raw,format=NV12,width={w},height={h},framerate=1/1 '
                    f'! textoverlay name=label font-desc="Sans Bold 40" '
                    f'valignment=center halignment=center '
                    f'! {sink}')
        if self.lit.get(p.num) != (w, h):
            crtc, note = ensure_own_crtc(self.ensure_fd(), p.connector_id, w, h, self.fbs, force=True)
            if crtc is None:
                self.fail(p, f'cannot light {p.connector}: {note}')
                return
            self.lit[p.num] = (w, h)
            log(f"HDMI {p.num} ({p.connector}) {note}")
        try:
            pipe = Gst.parse_launch(desc)
            pipe.get_by_name('sink').set_property('fd', self.fd)
            if kind == 'slate':
                pipe.get_by_name('label').set_property(
                    'text', f'Camera {cam}\n{p.detail or "no picture"}')
        except (GLib.Error, OSError) as e:
            self.fail(p, f'build failed: {e}')
            return
        bus = pipe.get_bus()
        bus.add_signal_watch()
        # Handler is disconnected in stop(): a handler holding the pipeline would
        # keep a failed one (and kmssink's hold on the card) alive forever.
        p.bus_handler = bus.connect('message', self.on_message, p)
        p.pipeline, p.kind = pipe, kind
        p.started_at = p.last_progress = time.monotonic()
        p.last_pts = None
        p.state = kind
        if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self.fail(p, 'could not start')
            return
        log(f"HDMI {p.num} ({p.connector}) → camera {cam} [{kind} {w}x{h}]")

    def stop(self, p):
        if p.pipeline is not None:
            pipe, p.pipeline, p.kind = p.pipeline, None, None
            bus = pipe.get_bus()
            if p.bus_handler:
                bus.disconnect(p.bus_handler)
                p.bus_handler = None
            bus.remove_signal_watch()
            pipe.set_state(Gst.State.NULL)
            del pipe, bus

    def fail(self, p, why, slate_text='no picture'):
        was_live = p.kind == 'live'
        self.stop(p)
        log(f"HDMI {p.num}: {why}")
        p.retry_at = time.monotonic() + p.backoff
        p.backoff = min(p.backoff * 2, BACKOFF_MAX_S)
        if was_live:
            p.state, p.detail = 'slate', slate_text    # reconcile shows the slate
        else:
            p.state, p.detail = 'error', why

    def on_message(self, bus, msg, p):
        if p.pipeline is None or bus is not p.pipeline.get_bus():
            return
        if msg.type == Gst.MessageType.ERROR:
            err, dbg = msg.parse_error()
            log(f"HDMI {p.num}: {msg.src.get_name() if msg.src else '?'}: {(dbg or '').splitlines()[-1:] }")
            self.fail(p, err.message)
            self.reconcile(p)
            self.emit_status()
        elif msg.type == Gst.MessageType.EOS:
            self.fail(p, 'camera stopped')
            self.reconcile(p)
            self.emit_status()

    def check_progress(self, p):
        """Live port whose frames stopped arriving (camera wedged) → slate."""
        sample = p.pipeline.get_by_name('sink').get_property('last-sample')
        buf = sample.get_buffer() if sample else None
        pts = buf.pts if buf else None
        now = time.monotonic()
        if pts is not None and pts != p.last_pts:
            p.last_pts, p.last_progress = pts, now
            p.backoff = 2.0                 # healthy: reset the retry backoff
            p.detail = ''
        elif now - p.last_progress > STALL_S:
            self.fail(p, f'no frames for {STALL_S}s', slate_text='no video')

    # ── desired state ────────────────────────────────────────────────────
    def reconcile(self, p):
        now = time.monotonic()
        if p.source == 'off' or p.connector_id is None:
            self.stop(p)
            p.state, p.detail = 'off', ''
            return
        if not p.connected:
            self.stop(p)
            p.state, p.detail = 'no-monitor', ''
            return
        if now < self.paused_until:
            return
        if p.state == 'error' and now < p.retry_at:
            return                               # the slate itself failed: back off
        if p.kind == 'live':
            self.check_progress(p)
            if p.kind == 'live':
                return
        if now >= p.retry_at and socket_alive(tap_socket(p.source)):
            self.start(p, 'live')
        elif p.kind != 'slate':
            self.start(p, 'slate')

    def reconcile_all(self):
        for p in self.ports:
            self.reconcile(p)
        self.release_fd_if_idle()
        self.update_want_flags()
        self.emit_status()

    def update_want_flags(self):
        """<socket>.want opens the matching camera pipeline's HDMI valve."""
        wanted = {p.source for p in self.ports if p.source != 'off' and p.connected}
        for cam in CAMERAS:
            flag = tap_socket(cam) + '.want'
            try:
                if cam in wanted and not os.path.exists(flag):
                    open(flag, 'w').close()
                elif cam not in wanted and os.path.exists(flag):
                    os.unlink(flag)
            except OSError as e:
                log(f"want flag {flag}: {e}")

    def tick(self):
        for p in self.ports:
            was = p.connected
            p.read_connector()
            if p.connected != was:
                log(f"HDMI {p.num} monitor {'connected' if p.connected else 'disconnected'}")
                p.retry_at, p.backoff = 0.0, 2.0
                self.lit.pop(p.num, None)        # re-light (and re-mode) on reconnect
        # A hot-plug needs nothing special: ensure_own_crtc() gives a newly
        # connected port its own CRTC, so the other port keeps running.
        self.reconcile_all()
        return True

    # ── commands / status ────────────────────────────────────────────────
    def apply(self, cmd):
        for k, v in (cmd.get('ports') or {}).items():
            v = str(v)
            for p in self.ports:
                if str(p.num) == str(k) and v in ('off',) + CAMERAS and v != p.source:
                    p.source = v
                    p.retry_at, p.backoff, p.detail = 0.0, 2.0, ''
                    self.stop(p)
        if cmd.get('cmd') == 'status':
            self.last_status = None
        self.reconcile_all()
        return False

    def emit_status(self):
        status = {
            'type': 'status',
            'device': self.device,
            'ports': [{
                'port': p.num,
                'connector': p.connector,
                'connected': p.connected,
                'source': p.source,
                'state': p.state,
                'detail': p.detail,
                'size': '%dx%d' % p.display_size() if p.connected else None,
            } for p in self.ports],
        }
        line = json.dumps(status)
        if line != self.last_status:
            self.last_status = line
            print(line, flush=True)

    def read_stdin(self):
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                GLib.idle_add(self.apply, json.loads(line))
            except ValueError:
                log(f"bad command: {line[:120]}")
        GLib.idle_add(self.quit)          # parent went away

    def quit(self, *_):
        for p in self.ports:
            self.stop(p)
            p.source = 'off'
        self.update_want_flags()
        self.release_fd_if_idle(force=True)
        self.loop.quit()
        return False

    def run(self):
        if not self.device:
            print(json.dumps({'type': 'status', 'device': None, 'ports': []}), flush=True)
            log("no DRM card with HDMI connectors — nothing to do")
            return
        log(f"{self.device}: " + ', '.join(
            f"HDMI {p.num}={p.connector}#{p.connector_id}" for p in self.ports))
        for p in self.ports:
            p.read_connector()
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, self.quit)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, self.quit)
        threading.Thread(target=self.read_stdin, name='stdin', daemon=True).start()
        GLib.timeout_add(POLL_MS, self.tick)
        self.reconcile_all()
        self.loop.run()


if __name__ == '__main__':
    HdmiOutput().run()
