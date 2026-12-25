#!/usr/bin/env python3
"""
GStreamer pipeline with dynamic PNG overlay using gdkpixbufoverlay.
Unlike gst-launch-1.0, this script can dynamically reload the PNG
by updating the gdkpixbufoverlay 'location' property at runtime.
It polls the PNG file's modification time and reloads when it changes.
"""

import sys
import os
import time
import json
import threading
import urllib.request
import gi
gi.require_version('Gst', '1.0')
gi.require_version('GLib', '2.0')
from gi.repository import Gst, GLib

# Cairo is needed for cairooverlay PNG rendering.
# On Ubuntu 24.04, gdkpixbufoverlay uses the glycin sandboxed loader (bwrap)
# which requires D-Bus and fails in systemd service environments.
# pycairo bypasses the sandbox entirely — install with: apt-get install python3-cairo
try:
    import cairo as _cairo
    _CAIRO_OK = True
except ImportError:
    _cairo = None
    _CAIRO_OK = False

# GstVideo provides GstVideoOverlayComposition / VideoOverlayRectangle, which let
# the PNG be attached to each frame as METADATA instead of being painted into it.
# The blend then happens in C inside overlaycomposition, on whatever format the
# frame already is — so the NV12→BGRA→NV12 round-trip disappears AND there is no
# per-frame Python call.  Measured cost of the old cairooverlay path on the N97:
# 89.5% of a core in the compositing thread at 1080p60, essentially all of it
# PyGObject marshalling + pycairo, since textoverlay/clockoverlay benchmarked at
# zero and the conversions were only 29%/18% in their own threads.
try:
    gi.require_version('GstVideo', '1.0')
    from gi.repository import GstVideo
    _GSTVIDEO_OK = True
except (ValueError, ImportError):
    GstVideo = None
    _GSTVIDEO_OK = False

Gst.init(None)

# ── Force the global system clock to CLOCK_REALTIME immediately after init ──
# This MUST happen before any pipeline is created, because Gst.parse_launch()
# may internally query the system clock and cache its clockid.
# GstSystemClock is a singleton — obtain() always returns the same instance.
_system_clock = Gst.SystemClock.obtain()
_clock_type_before = _system_clock.get_property("clock-type")
_system_clock.set_property("clock-type", Gst.ClockType.REALTIME)
_clock_type_after = _system_clock.get_property("clock-type")

# Verify by comparing GStreamer clock time against wall time.
# CLOCK_REALTIME returns epoch-based nanoseconds (~1.7e18), while
# CLOCK_MONOTONIC returns uptime-based nanoseconds (typically < 1e15).
_gst_time_ns = _system_clock.get_time()
_wall_time_ns = int(time.time() * 1e9)
_delta_s = abs(_gst_time_ns - _wall_time_ns) / 1e9

print(f"🕒 SystemClock clock-type: before={_clock_type_before}, after={_clock_type_after}", file=sys.stderr)
print(f"🕒 GStreamer clock time : {_gst_time_ns / 1e9:.3f} s", file=sys.stderr)
print(f"🕒 Wall clock time      : {_wall_time_ns / 1e9:.3f} s", file=sys.stderr)
print(f"🕒 Delta                : {_delta_s:.3f} s", file=sys.stderr)

if _delta_s > 60:
    print("⚠️  WARNING: GStreamer clock is NOT using CLOCK_REALTIME — delta too large!", file=sys.stderr)
    print("⚠️  The clock-type property change may have been ignored by this GStreamer version.", file=sys.stderr)
else:
    print("✅ CLOCK_REALTIME confirmed — GStreamer and wall clock are within 60 s", file=sys.stderr)



# ── Background-music filter ────────────────────────────────────────────────
# Pool halls play music, and a stream carrying it clearly gets flagged by
# Facebook's and YouTube's content matching. audio/dp_percussive.c keeps the
# room's sudden sounds and removes what is sustained; it is installed as a
# LADSPA plugin by migrations/0020-audio-music-filter.sh.
#
# This file only handles audio that arrives EMBEDDED in a source (NDI, RTSP,
# RTMP). On the USB camera path audio belongs to ffmpeg, which applies the same
# plugin itself — see audioFilter.js.
#
# Settings arrive in the environment rather than as more positional arguments,
# because the argument order here is a contract with streamController.js that
# has to be edited in two places at once.
#
# Two differences from the ffmpeg side, both deliberate:
#   • ffmpeg instantiates a LADSPA plugin per channel; GStreamer's element is
#     whatever the plugin is, and this plugin is mono. Embedded audio is
#     therefore folded to mono through the filter and spread back afterwards.
#     A pool hall is not a stereo recording, and losing the image is a smaller
#     price than carrying the music.
#   • the filter's look-ahead is taken off its own src pad with set_offset(),
#     which is the GStreamer equivalent of the shift streamController folds
#     into the A/V alignment.
_MUSIC_FILTER_LATENCY_NS = 6144 * Gst.SECOND // 48000   # DP_PERCUSSIVE_LATENCY at 48 kHz
_music_filter_factory_cache = []


def _music_filter_wanted():
    if os.environ.get("DP_AUDIO_FILTER", "1") != "1":
        return 0.0
    try:
        strength = float(os.environ.get("DP_AUDIO_FILTER_STRENGTH", "1"))
    except ValueError:
        strength = 1.0
    return max(0.0, min(1.0, strength))


def _music_filter_factory():
    """The element name GStreamer gave the plugin, or None if it is not installed.

    GStreamer builds that name from the file and the plugin's label, and the
    exact mangling has changed between versions, so the known spellings are
    tried first and then the registry is searched rather than trusting one.
    """
    if _music_filter_factory_cache:
        return _music_filter_factory_cache[0]
    candidates = [
        "ladspa-dp-percussive-so-dp-percussive",
        "ladspa-dp_percussive-so-dp_percussive",
    ]
    found = None
    for name in candidates:
        if Gst.ElementFactory.find(name):
            found = name
            break
    if found is None:
        try:
            for feature in Gst.Registry.get().get_feature_list(Gst.ElementFactory):
                name = feature.get_name()
                if name.startswith("ladspa") and "percussive" in name:
                    found = name
                    break
        except Exception:
            found = None
    _music_filter_factory_cache.append(found)
    return found


def _music_filter_chain(element_name="musicfilter"):
    """The filter as a piece of pipeline string, or "" when it is off/missing."""
    strength = _music_filter_wanted()
    if strength <= 0:
        return ""
    factory = _music_filter_factory()
    if not factory:
        print("⚠️  Background-music filter requested but no LADSPA plugin found — "
              "embedded audio will be unfiltered (run migrations/0020-audio-music-filter.sh)",
              file=sys.stderr)
        return ""
    print(f"🎚️  Background-music filter on embedded audio ({factory}, strength {strength:.2f})",
          file=sys.stderr)
    return (
        f"! audioconvert ! audioresample "
        f"! audio/x-raw,format=F32LE,rate=48000,channels=1 "
        f"! {factory} name={element_name} strength={strength:.3f} "
        f"! audioconvert "
    )


def _music_filter_make_elements():
    """The filter as loose elements, in link order, for the pad-added chains.

    Returns [] when the filter is off or the plugin is missing, which the
    callers splice in as nothing at all. The look-ahead is taken off the
    filter's own src pad here, so a chain built at runtime needs no more
    thought about it than one built from a pipeline string.
    """
    strength = _music_filter_wanted()
    if strength <= 0:
        return []
    factory = _music_filter_factory()
    if not factory:
        print("⚠️  Background-music filter requested but no LADSPA plugin found — "
              "embedded audio will be unfiltered", file=sys.stderr)
        return []
    convert_in = Gst.ElementFactory.make("audioconvert", None)
    resample = Gst.ElementFactory.make("audioresample", None)
    caps = Gst.ElementFactory.make("capsfilter", None)
    filt = Gst.ElementFactory.make(factory, None)
    convert_out = Gst.ElementFactory.make("audioconvert", None)
    if not all([convert_in, resample, caps, filt, convert_out]):
        print("⚠️  Could not build the music filter chain — embedded audio unfiltered", file=sys.stderr)
        return []
    caps.set_property("caps", Gst.Caps.from_string("audio/x-raw,format=F32LE,rate=48000,channels=1"))
    try:
        filt.set_property("strength", strength)
    except Exception:
        # An older plugin build without the control port still filters, just
        # always at full strength.
        print("⚠️  Music filter has no strength control — running at full", file=sys.stderr)
    src_pad = filt.get_static_pad("src")
    if src_pad is not None:
        src_pad.set_offset(-_MUSIC_FILTER_LATENCY_NS)
    print(f"🎚️  Background-music filter on embedded audio ({factory}, strength {strength:.2f})",
          file=sys.stderr)
    return [convert_in, resample, caps, filt, convert_out]


def _music_filter_compensate(pipeline, element_name="musicfilter"):
    """Take the filter's look-ahead off its own pad, so sound keeps its time."""
    el = pipeline.get_by_name(element_name)
    if el is None:
        return
    pad = el.get_static_pad("src")
    if pad is not None:
        pad.set_offset(-_MUSIC_FILTER_LATENCY_NS)
        print(f"🎚️  Music filter latency compensated ({_MUSIC_FILTER_LATENCY_NS / Gst.MSECOND:.0f} ms)",
              file=sys.stderr)


# ── A/V sync: video frames carry the time they were captured ────────────────
# The offset a venue used to dial in by hand ("A/V Offset (ms)") was never about
# the microphone or the camera. It was the video pipeline's own latency: ffmpeg
# stamped the MPEG-TS pipe with av_gettime() AT THE MOMENT THE READ RETURNED —
# after capture, encode, mux and pipe transit — while the ALSA input carried the
# hardware's capture time. Audio and video were measured from two different
# instants, so somebody had to type in the difference.
#
# These two classes remove the need for that number entirely:
#
#   _CaptureClockAnchor keeps the video timestamps on the wall clock's RATE, and
#   _announce_first_mux_frame prints the wall-clock INSTANT that the muxer's
#   first frame was captured, which is what lets streamController line the ALSA
#   input up with the video timeline without anyone measuring anything.
#
# AVSYNC_LEGACY=1 in the environment turns both off and restores the old
# stamp-at-read behaviour, as a way back if a box misbehaves.
_AVSYNC_LEGACY = os.environ.get("AVSYNC_LEGACY") == "1"


class _CaptureClockAnchor:
    """Hold video timestamps to CLOCK_REALTIME's rate, whatever the driver stamps.

    v4l2src derives its timestamps from the kernel capture time, which is
    CLOCK_MONOTONIC — the raw hardware oscillator. On the RK3588 that runs
    ~764 us/s slower than NTP-adjusted CLOCK_REALTIME, so over an evening the
    video timeline slides seconds away from the audio timeline no matter how
    well the two were aligned at the start. Forcing the pipeline clock is not
    enough: the PTS the driver supplies still advance at the oscillator's rate.

    Rather than rewrite every buffer from Python — 30 callbacks a second that
    have to make each buffer writable — this watches how far behind the clock
    each frame's timestamp arrives and corrects the whole branch once a second
    with gst_pad_set_offset(). The baseline is the smallest delay seen in the
    first few seconds, which is the genuine capture-to-pipeline latency; from
    then on, anything that delay GROWS by is drift, and the offset absorbs it.

    Taking the MINIMUM rather than the average is deliberate: scheduling jitter
    can only ever make a frame look late, never early, so the floor of the
    distribution is the honest measurement.
    """

    # Delay samples are bucketed into windows and only two are kept, so the
    # "recent minimum" costs two comparisons per frame instead of a deque scan.
    WINDOW_NS = 2 * Gst.SECOND
    # How long to watch before fixing the baseline. Long enough to see the floor
    # of the arrival distribution, short enough that drift has not yet moved it.
    BASELINE_NS = 5 * Gst.SECOND
    # The most the correction may move in one second. Real drift is sub-ms/s; a
    # bigger jump means an NTP step or a stalled capture, and following it
    # instantly would put a visible seam in the timeline.
    MAX_STEP_NS = 10 * Gst.MSECOND
    # Correcting a RATE error with a position offset means the offset grows for
    # as long as the stream runs — that is the arithmetic, not a leak: 764 us/s
    # is 22 s over an evening and 66 s over a day, and these boxes stream for
    # days at a time. So the ceiling is only here to stop a runaway, and is set
    # where no genuine drift can reach it (an hour of correction is about 54
    # days of streaming). The real guard against a jump is MAX_STEP_NS.
    MAX_OFFSET_NS = 3600 * Gst.SECOND
    # How far below the baseline the floor has to fall before the baseline is
    # treated as wrong rather than as noise.
    REBASELINE_NS = 5 * Gst.MSECOND
    # A delay reading beyond this is not a late frame or accumulated drift, it
    # is a timestamp from another clock domain — those are wrong by decades,
    # not by minutes. Ignored rather than learned from.
    MAX_DELAY_NS = 3600 * Gst.SECOND

    def __init__(self, pipeline, pad):
        self._pipeline = pipeline
        # Measure on the source's own pad; correct on the pad DOWNSTREAM of it.
        #
        # They have to be different pads. Whether a probe on a pad sees an
        # offset set on that same pad is a GStreamer implementation detail, and
        # getting it wrong is not a small error: if the measurement includes
        # the correction, the loop converges on half the drift and silently
        # leaves the other half (simulated, and it does exactly that). Reading
        # upstream of where the correction is applied removes the question.
        self._pad = pad.get_peer()
        self._measure_only = self._pad is None
        if self._measure_only:
            # Nothing is linked downstream yet, which should not happen after
            # parse_launch. Measure and report, but do not correct half-blind.
            self._pad = pad
            print("⚠️  A/V sync — no pad downstream of the camera to correct on; "
                  "drift will be reported but not corrected", file=sys.stderr)
        self._window_end = 0
        self._cur_min = None
        self._prev_min = None
        self._baseline_ns = None
        self._baseline_deadline = None
        self._offset_ns = 0
        self.frames = 0
        self.last_delay_ns = 0
        self.saturated = False
        pad.add_probe(Gst.PadProbeType.BUFFER, self._on_buffer)

    def _on_buffer(self, pad, info):
        # Read-only: the probe measures, the 1 Hz tick corrects. Nothing here
        # touches the buffer, so there is no writability dance and no copy.
        #
        # Whether the stamp read here already has the pad offset applied
        # depends on where GStreamer applies it relative to probes, and the
        # loop below converges either way: without it this is feed-forward,
        # with it a closed loop, and both settle on the same correction. The
        # one test that must not depend on it is the re-baseline, which is why
        # that one has a deadband.
        buf = info.get_buffer()
        if buf is None or buf.pts == Gst.CLOCK_TIME_NONE:
            return Gst.PadProbeReturn.OK
        clock = self._pipeline.get_clock()
        base = self._pipeline.get_base_time()
        if clock is None or base <= 0:
            return Gst.PadProbeReturn.OK
        now_rt = clock.get_time() - base
        delay = now_rt - buf.pts
        # A frame cannot have been captured in the future, and one that claims
        # to be minutes old is a stamp from another clock domain rather than a
        # late frame. Either way there is nothing to learn from it.
        if delay < 0 or delay > self.MAX_DELAY_NS:
            return Gst.PadProbeReturn.OK
        self.frames += 1
        self.last_delay_ns = delay
        if now_rt >= self._window_end:
            self._prev_min = self._cur_min
            self._cur_min = delay
            self._window_end = now_rt + self.WINDOW_NS
            if self._baseline_deadline is None:
                self._baseline_deadline = now_rt + self.BASELINE_NS
        elif self._cur_min is None or delay < self._cur_min:
            self._cur_min = delay
        return Gst.PadProbeReturn.OK

    def _recent_min(self):
        mins = [m for m in (self._cur_min, self._prev_min) if m is not None]
        return min(mins) if mins else None

    def tick(self):
        """Once a second: move the branch's offset to cancel the drift so far."""
        recent = self._recent_min()
        if recent is None:
            return
        clock = self._pipeline.get_clock()
        base = self._pipeline.get_base_time()
        now_rt = (clock.get_time() - base) if (clock and base > 0) else 0
        if self._baseline_ns is None:
            if self._baseline_deadline is None or now_rt < self._baseline_deadline:
                return
            self._baseline_ns = recent
            print(f"🕒 A/V sync — capture latency baseline {self._baseline_ns / 1e6:.1f} ms", file=sys.stderr)
            return
        target = recent - self._baseline_ns
        if target < 0:
            # The floor moved down. A little is ordinary jitter, or the
            # correction doing its job; a lot means the first seconds were
            # unlucky and the baseline itself is wrong. Only the second is
            # worth re-anchoring for — re-baselining on every small negative
            # would walk the timeline a millisecond at a time for no reason.
            if -target > self.REBASELINE_NS:
                self._baseline_ns = recent
            target = 0
        if target > self.MAX_OFFSET_NS:
            if not self.saturated:
                self.saturated = True
                print(f"⚠️  A/V sync — capture delay grew to {target / 1e6:.0f} ms; "
                      f"holding the offset at {self._offset_ns / 1e6:.0f} ms", file=sys.stderr)
            return
        self.saturated = False
        step = max(-self.MAX_STEP_NS, min(self.MAX_STEP_NS, target - self._offset_ns))
        if step == 0:
            return
        self._offset_ns += step
        if not self._measure_only:
            self._pad.set_offset(self._offset_ns)

    def status(self):
        if self._baseline_ns is None:
            return "avsync=settling"
        mode = "measured" if self._measure_only else "corrected"
        return (f"avsync={mode} +{self._offset_ns / 1e6:.1f}ms "
                f"(latency {self._baseline_ns / 1e6:.0f}ms, now {self.last_delay_ns / 1e6:.0f}ms)")


def _announce_first_mux_frame(pipeline):
    """Print the wall-clock capture time of the first frame handed to the muxer.

    streamController pairs this with the PTS it reads out of the first video PES
    packet, and the two together say exactly how the MPEG-TS timeline maps onto
    the wall clock — which is all it needs to drop the ALSA input onto the same
    timeline. Measured AT THE MUXER on purpose: if anything upstream dropped a
    frame, this is still the frame that produced that first packet.
    """
    mux = pipeline.get_by_name("mux")
    if mux is None:
        return
    pads = []
    it = mux.iterate_sink_pads()
    while True:
        res, pad = it.next()
        if res != Gst.IteratorResult.OK:
            break
        pads.append(pad)
    if len(pads) != 1:
        # Audio in the same muxer means the hybrid split is not in use, so
        # nothing downstream is waiting to be told where the timeline starts.
        return

    def _on_first(pad, info):
        buf = info.get_buffer()
        if buf is None or buf.pts == Gst.CLOCK_TIME_NONE:
            return Gst.PadProbeReturn.OK
        running = buf.pts
        ev = pad.get_sticky_event(Gst.EventType.SEGMENT, 0)
        if ev is not None:
            seg = ev.parse_segment()
            converted = seg.to_running_time(Gst.Format.TIME, buf.pts)
            if converted != Gst.CLOCK_TIME_NONE:
                running = converted
        epoch_ns = pipeline.get_base_time() + running
        # Parsed by streamController._startFfmpegMux(); keep the name and the
        # shape of this line in step with the regex there.
        print(f"AVSYNC_FIRST_FRAME_EPOCH_NS={epoch_ns}", file=sys.stderr, flush=True)
        return Gst.PadProbeReturn.REMOVE

    pads[0].add_probe(Gst.PadProbeType.BUFFER, _on_first)


def main():
    if len(sys.argv) < 8:
        print(f"Usage: {sys.argv[0]} CAMERA_DEVICE WIDTH HEIGHT FRAMERATE BITRATE PROTOCOL DESTINATION [PNG_PATH] [OVERLAY_TEXT] [SHOW_TIMESTAMP] [FONT_SIZE] [COLOR] [BACKGROUND] [TIMESTAMP_FORMAT] [TITLE_POS] [TIMESTAMP_POS]", file=sys.stderr)
        sys.exit(1)

    camera_device = sys.argv[1]
    width = int(sys.argv[2])
    height = int(sys.argv[3])
    framerate = int(sys.argv[4])
    bitrate = int(sys.argv[5])
    protocol = sys.argv[6]        # 'srt' or 'rtmp'
    destination = sys.argv[7]     # Full destination URL
    png_path = sys.argv[8] if len(sys.argv) > 8 else "/dev/shm/graphics-overlay.png"
    overlay_text = sys.argv[9] if len(sys.argv) > 9 else ""
    show_timestamp = sys.argv[10] if len(sys.argv) > 10 else "false"
    font_size = sys.argv[11] if len(sys.argv) > 11 else "48"
    overlay_color = sys.argv[12] if len(sys.argv) > 12 else "4294967295"
    overlay_background = sys.argv[13] if len(sys.argv) > 13 else "transparent"
    timestamp_format = sys.argv[14] if len(sys.argv) > 14 else "%Y-%m-%d %H:%M:%S"
    title_position = sys.argv[15] if len(sys.argv) > 15 else "top-left"
    timestamp_position = sys.argv[16] if len(sys.argv) > 16 else "bottom-right"
    audio_device = sys.argv[17] if len(sys.argv) > 17 else ""
    # Per-element timestamp formatting (new args, optional for backward compat)
    ts_font_size = sys.argv[18] if len(sys.argv) > 18 else font_size
    ts_color = sys.argv[19] if len(sys.argv) > 19 else overlay_color
    ts_background = sys.argv[20] if len(sys.argv) > 20 else overlay_background
    # H.265 is incompatible with RTMP (FLV container only supports H.264)
    requested_codec = sys.argv[21] if len(sys.argv) > 21 else "h264"
    codec = "h264" if protocol == "rtmp" else requested_codec
    # Input source type and stream URL (optional — default to USB v4l2src)
    # arg 23 is the stream URL for both "rtsp" and "rtmp" input types.
    input_type     = sys.argv[22] if len(sys.argv) > 22 else "usb"
    input_stream_url = sys.argv[23] if len(sys.argv) > 23 else ""
    input_rtsp_url = input_stream_url if input_type == "rtsp" else ""
    input_rtmp_url = input_stream_url if input_type == "rtmp" else ""
    # NDI source name (arg 24, optional — only used when input_type == "ndi")
    input_ndi_name = sys.argv[24] if len(sys.argv) > 24 else ""
    # Video orientation (args 25-26, optional — default to no flip)
    flip_horizontal = sys.argv[25].lower() == "true" if len(sys.argv) > 25 else False
    flip_vertical   = sys.argv[26].lower() == "true" if len(sys.argv) > 26 else False
    # Camera capture format (arg 27) — 'mjpeg' (OBSBOT etc.) or 'yuyv' (YUYV-only cameras)
    capture_format  = sys.argv[27] if len(sys.argv) > 27 else "mjpeg"
    # MediaMTX RTMP preview path (arg 28) — e.g. rtmp://localhost:1935/preview or /preview2
    preview_rtmp_url = sys.argv[28] if len(sys.argv) > 28 else "rtmp://localhost:1935/preview"
    # Active encoder (arg 29) — e.g. mpph264enc (Rockchip), vaapih264enc (Intel), x264enc (soft)
    # Passed from streamController.js so this script can select the matching JPEG decoder and
    # H.264/H.265 encoder without any platform-detection logic here.
    encoder = sys.argv[29] if len(sys.argv) > 29 else "mpph264enc"
    # Keyframe (IDR) interval in seconds (arg 30) — converted to a frame count against
    # the framerate in arg 4.  Set from the "Keyframe Interval" stream setting.
    keyframe_secs = float(sys.argv[30]) if len(sys.argv) > 30 else 1.0
    # Rate the camera captures at (arg 31).  Equals arg 4 unless the camera has no
    # mode at the output rate — e.g. a 15/20/30 fps camera streaming at 25 fps
    # captures at 30 and videorate drops one frame in six.  Only the v4l2src caps
    # use it; everything downstream of videorate runs at the output rate.
    capture_rate = int(sys.argv[31]) if len(sys.argv) > 31 and sys.argv[31] else framerate
    # JPEG decoder selected to match the encoder family:
    #   mppjpegdec  : Rockchip MPP hardware (mpp* encoders) — requires jpegparse upstream
    #   vajpegdec   : Intel VA-API hardware (vah264enc / vah265enc, Ubuntu 24.04 va plugin)
    #                 Same gstreamer1.0-plugins-bad va plugin as vah264enc; no jpegparse needed.
    #                 Hardware JPEG decode cuts CPU by ~4x vs software jpegdec at 1080p@60fps.
    #   jpegdec     : software fallback (vaapih264enc legacy, x264enc, anything else)
    jpeg_decoder = ('mppjpegdec' if encoder.startswith('mpp')
                    else 'vajpegdec' if encoder in ('vah264enc', 'vah265enc')
                    else 'jpegdec')

    # GStreamer videoflip method:
    #   0 = identity (none), 2 = rotate-180, 4 = horizontal-flip, 5 = vertical-flip
    if flip_horizontal and flip_vertical:
        flip_method = 2   # 180° rotation is equivalent to H+V flip
    elif flip_horizontal:
        flip_method = 4
    elif flip_vertical:
        flip_method = 5
    else:
        flip_method = 0
    flip_str = f'! videoflip method={flip_method} ' if flip_method != 0 else ''

    # Whether videoflip can be handed NV12 directly.  The "unreliable on NV12"
    # finding came from the Rockchip stack (mppjpegdec output); on Intel the
    # frames reaching videoflip are plain system-memory NV12 (the video/x-raw
    # capsfilter after vajpegdec downloads them), and GStreamer 1.24's videoflip
    # handles that correctly.  Verified on an N97: rotate-180 and vertical flip
    # match the BGRA path to within the half-pixel chroma shift at hard colour
    # edges, at ~1.9 ms/frame vs ~25 ms/frame for the BGRA round-trip.
    # Leaving NV12 for a flip also forced the PNG overlay onto cairooverlay
    # (per-frame Python), so a flipped camera cost ~1.6 cores at 1080p30.
    # Rockchip is unmeasured and keeps the old behaviour.
    flip_nv12_ok = encoder in ('vah264enc', 'vah265enc')
    flip_needs_bgra = bool(flip_str) and not flip_nv12_ok

    bitrate_kbps = bitrate // 1000

    # Parse positions (format: "top-left" -> valignment=top, halignment=left)
    def parse_position(pos_str):
        parts = pos_str.split("-")
        vpos = parts[0] if len(parts) > 0 else "bottom"
        hpos = parts[1] if len(parts) > 1 else "left"
        valign = {"top": "top", "center": "center", "bottom": "bottom"}.get(vpos, "bottom")
        halign = {"left": "left", "center": "center", "right": "right"}.get(hpos, "left")
        return valign, halign

    # Shaded background properties (per-element)
    title_shaded_bg = "shaded-background=true " if overlay_background != "transparent" else ""
    ts_shaded_bg = "shaded-background=true " if ts_background != "transparent" else ""

    # All diagnostic output goes to stderr so stdout is reserved for clean binary
    # MPEG-TS data when running in hybrid SRT+audio mode (fdsink fd=1 → ffmpeg pipe).
    print(f"🎨 Starting stream with dynamic PNG overlay (Python GStreamer)...", file=sys.stderr)
    print(f"Camera: {camera_device}", file=sys.stderr)
    print(f"Resolution: {width}x{height}@{framerate}fps"
          + (f" (camera captures at {capture_rate}fps)" if capture_rate != framerate else ""), file=sys.stderr)
    print(f"Protocol: {protocol}", file=sys.stderr)
    print(f"Destination: {destination}", file=sys.stderr)
    print(f"PNG Overlay: {png_path} (auto-reload on change)", file=sys.stderr)
    print(f"Text Overlay: {overlay_text}", file=sys.stderr)
    print(f"Show Timestamp: {show_timestamp}", file=sys.stderr)
    print(f"Title: color={overlay_color}, size={font_size}, bg={overlay_background}", file=sys.stderr)
    print(f"Timestamp: color={ts_color}, size={ts_font_size}, bg={ts_background}", file=sys.stderr)
    print(f"Timestamp Format: {timestamp_format}", file=sys.stderr)

    # Build pipeline string - same as the shell script but with named overlay element
    text_overlay = ""
    if overlay_text:
        t_valign, t_halign = parse_position(title_position)
        text_overlay = f'! textoverlay text="{overlay_text}" valignment={t_valign} halignment={t_halign} font-desc="Sans Bold {font_size}" color={overlay_color} xpad=20 ypad=10 {title_shaded_bg}'

    timestamp_overlay = ""
    if show_timestamp == "true":
        ts_valign, ts_halign = parse_position(timestamp_position)
        timestamp_overlay = f'! clockoverlay valignment={ts_valign} halignment={ts_halign} font-desc="Sans Bold {ts_font_size}" color={ts_color} time-format="{timestamp_format}" xpad=20 ypad=10 {ts_shaded_bg}'

    # Detect RTSP audio passthrough sentinel set by streamController.js.
    # When input_type is "rtsp" and audioEnabled is true, Node.js passes "rtsp"
    # as the audio_device arg instead of an ALSA device name.  In this mode we:
    #   1. Name the decodebin so we can tap its audio pad via pad-added.
    #   2. Clear audio_device so the output_sink uses direct GStreamer mode
    #      (srtsink / rtmpsink) rather than the ffmpeg fdsink hybrid.
    #   3. After Gst.parse_launch() we attach a pad-added handler that links
    #      the audio pad to audioconvert → audioresample → avenc_aac → mux.
    use_rtsp_audio = (audio_device == "rtsp")
    if use_rtsp_audio:
        audio_device = ""  # treat as no-ALSA for output_sink selection below

    # Detect RTMP audio passthrough sentinel — same mechanism as RTSP audio.
    # rtmpsrc ! decodebin emits dynamic audio pads identical to rtspsrc ! decodebin,
    # so we reuse the same pad-added handler (use_rtmp_audio follows use_rtsp_audio).
    use_rtmp_audio = (audio_device == "rtmp")
    if use_rtmp_audio:
        audio_device = ""  # treat as no-ALSA for output_sink selection below

    # Detect NDI audio passthrough sentinel set by streamController.js.
    # When input_type is "ndi" and audioEnabled is true, Node.js passes "ndi"
    # as the audio_device arg.  ndisrcdemux exposes an "audio" src pad (dynamic,
    # but referenced by name in the pipeline string — gst-parse waits for it).
    # No ALSA device or pad-added callback is needed.
    use_ndi_audio = (audio_device == "ndi")
    if use_ndi_audio:
        audio_device = ""  # treat as no-ALSA for output_sink selection below

    # Build protocol-specific output sink
    if protocol == "srt":
        srt_uri = destination if destination else "srt://:8891"
        if audio_device:
            # Hybrid mode: GStreamer outputs VIDEO-ONLY MPEG-TS to stdout (fdsink fd=1).
            # ffmpeg (spawned by Node.js) captures ALSA audio and muxes it with the
            # incoming video before forwarding to SRT.
            #
            # Why no audio in the GStreamer mux:
            # mpegtsmux stalls video output whenever a USB mic underrun creates a gap
            # in the audio timestamp stream — even a 10 ms stall produces pixelation.
            # With video as the only mux input there is nothing to wait for and video
            # flows uninterrupted.
            # Clock strategy: GStreamer uses CLOCK_REALTIME (set below) and ffmpeg
            # uses -use_wallclock_as_timestamps 1 (av_gettime), both reading the
            # same system wall clock — no drift can accumulate regardless of how
            # long the session runs. aresample=async=1000 is a safety net for
            # sub-frame ALSA buffer boundary jitter only.
            print(f"🎤 SRT hybrid mode — video-only GStreamer mux, audio via ffmpeg ALSA", file=sys.stderr)
            output_sink = (
                f'! mpegtsmux name=mux alignment=7 '
                f'! fdsink fd=1 sync=false async=false '
            )
            audio_mux_target = None  # No audio in GStreamer mux — ffmpeg handles it
        else:
            # No audio — GStreamer handles SRT directly (stable, no muxer sync issue)
            output_sink = (
                f'! mpegtsmux name=mux alignment=7 '
                f'! srtsink uri="{srt_uri}" wait-for-connection=false latency=500 sync=false async=false '
            )
            audio_mux_target = 'mux.'
    elif protocol == "rtsp":
        # RTSP publish into the local MediaMTX — the HEVC-capable publish transport.
        # streamController.js only selects protocol 'rtsp' (rather than translating it
        # to 'rtmp') when the codec is h265, because FLV cannot carry HEVC but RTP can.
        # MediaMTX then re-serves the stream as RTSP to remote and local consumers.
        rtsp_url = destination if destination else "rtsp://localhost:8554/live"
        if audio_device:
            # Same hybrid split as the SRT and RTMP paths: GStreamer emits video-only
            # MPEG-TS on stdout and ffmpeg (spawned by Node.js) captures ALSA audio,
            # muxes it in, and performs the RTSP ANNOUNCE/RECORD publish.  Both
            # processes stamp from CLOCK_REALTIME so no A/V drift can accumulate.
            print(f"🎤 RTSP hybrid mode — video-only GStreamer mux, audio via ffmpeg ALSA → RTSP", file=sys.stderr)
            output_sink = (
                f'! mpegtsmux name=mux alignment=7 '
                f'! fdsink fd=1 sync=false async=false '
            )
            audio_mux_target = None  # No audio in GStreamer mux — ffmpeg handles it
        else:
            # Pure GStreamer.  rtspclientsink takes the encoded elementary stream
            # directly — it does its own RTP payloading, so there is no mux element
            # and no separate audio mux target.
            # protocols=tcp: the publish is over loopback, so interleaved TCP costs
            # nothing and rules out local UDP socket-buffer loss before MediaMTX.
            print(f"📡 RTSP publish mode — rtspclientsink → {rtsp_url}", file=sys.stderr)
            output_sink = (
                f'! rtspclientsink location="{rtsp_url}" protocols=tcp latency=0 '
            )
            audio_mux_target = None
    elif protocol == "rtmp":
        rtmp_url = destination if destination else "rtmp://localhost:1935/stream"
        if audio_device:
            # Hybrid mode: GStreamer outputs VIDEO-ONLY MPEG-TS to stdout (fdsink fd=1).
            # ffmpeg (spawned by Node.js) captures ALSA audio and muxes it with the
            # incoming video before pushing to the RTMP server as FLV.
            #
            # Clock strategy: GStreamer uses CLOCK_REALTIME (set below) and ffmpeg
            # uses -use_wallclock_as_timestamps 1 (av_gettime), both reading the
            # same NTP-corrected system wall clock. The USB mic oscillator runs
            # ~0.12% faster than the system clock (~764 µs/s drift), but since
            # both processes share CLOCK_REALTIME as their time base, their PTS
            # streams stay aligned indefinitely — no accumulation possible.
            # aresample=async=1000 is a safety net for sub-frame jitter only.
            print(f"🎤 RTMP hybrid mode — video-only GStreamer mux, audio via ffmpeg ALSA → RTMP", file=sys.stderr)
            output_sink = (
                f'! mpegtsmux name=mux alignment=7 '
                f'! fdsink fd=1 sync=false async=false '
            )
            audio_mux_target = None  # No audio in GStreamer mux — ffmpeg handles it
        else:
            # No ALSA audio — GStreamer handles RTMP directly via flvmux.
            # For NDI audio: a static audiotestsrc→audiomixer→avenc_aac chain is
            # wired to mux.audio in the pipeline string so flvmux always has audio
            # data flowing (silence until NDI audio arrives).  The pad-added
            # callback then mixes real NDI audio into the audiomixer.
            # For RTSP/RTMP audio: the pad-added callback requests mux.audio directly.
            output_sink = (
                f'! video/x-h264,stream-format=avc,alignment=au '
                f'! flvmux name=mux streamable=true '
                f'! rtmpsink location={rtmp_url} sync=false async=false '
            )
            if use_ndi_audio:
                audio_mux_target = 'mux.audio'  # static chain references it
            else:
                audio_mux_target = None  # RTSP/RTMP audio / video-only: pad-added or nothing
    else:
        print(f"❌ Unsupported protocol: {protocol}", file=sys.stderr)
        sys.exit(1)

    # Determine whether a PNG overlay element is needed.
    # An empty png_path means the pipeline is being routed through Python purely
    # for CLOCK_REALTIME (audio sync) — skip gdkpixbufoverlay entirely.
    # A path here means "an overlay may be composited", not "there is one now".
    # streamController passes it whenever the overlay could be switched on while
    # the stream runs, so the element has to exist up front — a pipeline cannot
    # grow one later, which is what used to force a restart.
    overlay_path_given = bool(png_path)
    def _overlay_file_present():
        for p in (png_path + ".bgra", png_path):
            try:
                if os.path.exists(p) and os.path.getsize(p) > 100:
                    return True
            except OSError:
                pass
        return False
    has_png_overlay = overlay_path_given

    # Determine if ANY overlay is active. When none are, skip the expensive
    # software NV12→BGRA→NV12 round-trip entirely — the hardware encoder
    # (mpph264enc) accepts NV12 directly from mppjpegdec. This is critical
    # for high-resolution streams (e.g. 4K@30fps) where the colorspace
    # conversion is the primary CPU/memory-bandwidth bottleneck.
    has_any_overlay = has_png_overlay or bool(overlay_text) or show_timestamp == "true"

    # Maximum resolution at which overlay compositing runs in software.
    # NV12↔BGRA conversion scales with pixel count — at 4K@30fps it requires
    # ~2 GB/s of memory bandwidth, which stalls the pipeline on this hardware.
    # Anything above 1080p is downscaled proportionally before compositing and
    # then encoded at that lower resolution (the encode resolution = overlay
    # resolution, not the original capture resolution).
    # Benefit: 4K→1080p downsampling still looks sharper than a native 1080p
    # capture because the full-sensor readout is used.
    OVERLAY_MAX_WIDTH  = 1920
    OVERLAY_MAX_HEIGHT = 1080

    if has_any_overlay and (width > OVERLAY_MAX_WIDTH or height > OVERLAY_MAX_HEIGHT):
        scale_factor   = min(OVERLAY_MAX_WIDTH / width, OVERLAY_MAX_HEIGHT / height)
        overlay_width  = int(width  * scale_factor)
        overlay_height = int(height * scale_factor)
        # Codec requirement: dimensions must be even
        overlay_width  = overlay_width  - (overlay_width  % 2)
        overlay_height = overlay_height - (overlay_height % 2)
        print(f"📐 Overlays active — scaling {width}x{height} → {overlay_width}x{overlay_height} before compositing", file=sys.stderr)
    else:
        overlay_width  = width
        overlay_height = height

    # prescale is now empty — resolution normalisation is folded into bgra_convert
    # below as a single combined format+size capsfilter (see explanation there).
    prescale = ''

    # On Ubuntu 24.04, gdkpixbufoverlay uses the glycin sandboxed loader (bwrap)
    # which requires D-Bus and fails in a systemd service.  Use cairooverlay
    # instead — Cairo draws the PNG via a Python callback, bypassing the broken
    # sandbox entirely.  Falls back to gdkpixbufoverlay only when pycairo is absent.
    # Compositing backend for the PNG overlay:
    #
    #   'composition' (default) — overlaycomposition + a GstVideoOverlayComposition
    #     rebuilt only when the PNG's mtime changes.  The per-frame draw callback
    #     returns that cached object and the blend runs in C, so the frame never
    #     leaves NV12: no BGRA round-trip, no per-frame Python.
    #   'cairo' — the previous path.  Correct, but costs ~89% of a core at 1080p60
    #     because every frame crosses into Python and drives pycairo under the GIL.
    #
    # The fast path needs cairo (only to DECODE the PNG, once per change), GstVideo,
    # and no flip that needs BGRA: videoflip is unreliable on NV12 on Rockchip, and
    # the cairo path only got away with it by flipping on BGRA (see flip_nv12_ok).
    # Set OVERLAY_MODE=cairo to revert.
    overlay_mode    = os.environ.get('OVERLAY_MODE', 'composition').lower()
    use_composition = (overlay_path_given and _CAIRO_OK and _GSTVIDEO_OK
                       and overlay_mode == 'composition' and not flip_needs_bgra)

    # overlaycomposition costs nothing while there is nothing to draw — the draw
    # callback just hands back None — so it is always worth having in place. The
    # fallbacks are not free (cairooverlay crosses into Python every frame), so
    # those are only built when an overlay actually exists right now.
    if not use_composition:
        has_png_overlay = overlay_path_given and _overlay_file_present()

    png_overlay_element = (
        f'! overlaycomposition name=pngoverlay '
        if use_composition else
        f'! cairooverlay name=pngoverlay '
        if has_png_overlay and _CAIRO_OK else
        f'! gdkpixbufoverlay name=overlay location={png_path} '
        f'overlay-width={overlay_width} overlay-height={overlay_height} '
        if has_png_overlay else ''
    )
    if has_png_overlay:
        print(f"🎨 Overlay compositing backend: "
              f"{'overlaycomposition (NV12, cached)' if use_composition else 'cairooverlay (BGRA, per-frame Python)'}",
              file=sys.stderr)

    # When overlays are present we must convert to BGRA for compositing, then
    # back to NV12 for the hardware encoder. When there are no overlays, skip
    # both conversions — mppjpegdec already emits NV12 which mpph264enc accepts.
    #
    # Flip placement: videoflip does NOT reliably handle NV12 (the format emitted
    # by mppjpegdec) on all Rockchip GStreamer builds — the pipeline enters
    # PLAYING state but stalls and produces zero frames.  The safe solution is to
    # apply the flip only after a colorspace conversion to a format that videoflip
    # fully supports on this hardware:
    #
    #   • Overlay path  → flip on BGRA  (we're converting to BGRA anyway)
    #   • No-overlay    → flip on I420  (minimal round-trip: NV12→I420→flip→NV12)
    if has_any_overlay:
        # Pre-overlay NV12→BGRA colorspace conversion.
        #
        # For Intel VA-API encoders (vah264enc/vah265enc) we use vapostproc instead
        # of software videoconvert.  On Intel N97 (and all Intel iGPU systems) VA-API
        # uses unified / shared system memory — there is no discrete VRAM.  A VA-API
        # buffer is a normal system memory allocation with VA surface metadata attached.
        # GStreamer's gst_buffer_map(MAP_WRITE) returns a valid CPU pointer into that
        # allocation, so cairooverlay can write into it via Cairo exactly as it would
        # into a software-allocated buffer.
        #
        # On discrete GPUs (AMD, NVIDIA, or Intel Arc with dedicated VRAM) this would
        # fail because VA-API buffers would live in VRAM.  This code path is only
        # reached when encoder == vah264enc which implies Intel iGPU.
        #
        # Benefit: the NV12→BGRA conversion is offloaded to the Intel GPU video engine,
        # saving ~480 MB/s of CPU memory bandwidth per stream at 1080p@60fps.
        #
        # Resolution normalisation strategy:
        #   A combined format+size capsfilter after videoscale is the only reliable
        #   way to enforce output dimensions.  Two separate capsfilters (one for
        #   format, one for size) allow GStreamer's back-negotiation from a tee's
        #   720p preview branch to "win" over the upstream size constraint, leaving
        #   cairooverlay seeing a 1280×720 canvas even when 1920×1080 was requested.
        #   A single caps string with BOTH constraints is unambiguous: GStreamer
        #   must satisfy both simultaneously or fail cleanly — no silent downgrade.
        #
        #   For Rockchip (NV12 HW buffers) we must go through a software videoconvert
        #   first so that videoscale has access to system-memory buffers.
        #   For Intel VA-API we use vapostproc which handles format+scale natively.
        # ── Conversion backend: measured, not assumed ────────────────────────
        # The rationale above (offload to the GPU, save CPU memory bandwidth) is
        # sound in isolation but optimises the wrong resource on this hardware.
        # The Intel iGPU has ONE fixed-function video-processing unit, and
        # vah264enc is already using that same GPU to encode.  Two 1080p
        # conversions plus an encode per frame serialise through it and cap the
        # pipeline at ~30 fps — measured directly: 1080p60 with the overlay
        # enabled delivered 28.7 fps, with it disabled 58.3 fps.  Splitting the
        # work across threads changed nothing (431 → 433 frames) and freeing a
        # whole core changed nothing, which is the signature of a single
        # serialised hardware unit rather than a CPU shortage.
        #
        # Benchmarked on the N97 (600 frames, 1080p, videotestsrc → fakesink):
        #   baseline, no conversion ............  1.99 s
        #   videoconvert n-threads=4, both ways   4.49 s  → 4.2 ms/frame
        #   vapostproc, both ways ..............  crashed in negotiation
        #
        # 4.2 ms/frame against a 16.7 ms budget, costing ~0.9 of one core, on a
        # box with three cores idle.  Software conversion parallelises across
        # those cores; the VPP cannot be parallelised at all.
        #
        # OVERLAY_CONVERT=gpu restores the vapostproc path if a future device
        # has a faster VPP or a slower CPU.  Rockchip is untouched — its
        # videoconvert is RGA-backed and has not been measured here.
        convert_threads = int(os.environ.get('VIDEOCONVERT_THREADS', '4'))
        use_gpu_convert = os.environ.get('OVERLAY_CONVERT', 'cpu').lower() == 'gpu'
        va_encoder      = encoder in ('vah264enc', 'vah265enc')

        # ── NV12 fast path: no colour conversion at all ──────────────────────
        # Reachable when nothing in the overlay chain needs BGRA:
        #   • the PNG goes through overlaycomposition (metadata, blends in NV12), or
        #     there is no PNG overlay at all, AND
        #   • no flip, or one videoflip can do on NV12 (see flip_nv12_ok).
        # textoverlay and clockoverlay both accept NV12 directly — verified by
        # negotiation test, and benchmarked at zero measurable cost either way.
        # This removes ~23 MB/frame of memory traffic (1.4 GB/s at 1080p60).
        nv12_overlay_path = (has_any_overlay and not flip_needs_bgra
                             and (use_composition or not has_png_overlay))

        if nv12_overlay_path:
            # Only normalise the size, and only if the source needs it (>1080p).
            bgra_convert = (
                f'! videoscale '
                f'! video/x-raw,format=NV12,width={overlay_width},height={overlay_height} '
                if (overlay_width, overlay_height) != (width, height) else ''
            )
        elif has_any_overlay:
            if va_encoder and use_gpu_convert:
                bgra_convert = (
                    f'! vapostproc ! videoscale '
                    f'! video/x-raw,format=BGRA,width={overlay_width},height={overlay_height} '
                )
            elif va_encoder:
                bgra_convert = (
                    f'! videoconvert n-threads={convert_threads} ! videoscale '
                    f'! video/x-raw,format=BGRA,width={overlay_width},height={overlay_height} '
                )
            else:
                bgra_convert = (
                    f'! videoconvert ! videoscale '
                    f'! video/x-raw,format=BGRA,width={overlay_width},height={overlay_height} '
                )
        else:
            if encoder in ('vah264enc', 'vah265enc'):
                bgra_convert = '! vapostproc ! video/x-raw,format=BGRA '
            else:
                bgra_convert = '! videoconvert ! video/x-raw,format=BGRA '

        # Post-overlay BGRA→NV12 (feeds the encoder).
        # Same backend choice as bgra_convert above — threaded software convert by
        # default on Intel, vapostproc only under OVERLAY_CONVERT=gpu.  Note that
        # the zero-copy argument for vapostproc never actually applied here: the
        # explicit 'video/x-raw,format=NV12' capsfilter forces system memory, so
        # vah264enc re-uploaded to the GPU regardless.
        if nv12_overlay_path:
            encode_convert = ''          # already NV12 — nothing to convert
        elif va_encoder and use_gpu_convert:
            encode_convert = '! vapostproc ! video/x-raw,format=NV12 '
        elif va_encoder:
            encode_convert = f'! videoconvert n-threads={convert_threads} ! video/x-raw,format=NV12 '
        else:
            encode_convert = '! videoconvert ! video/x-raw,format=NV12 '

        overlay_section = (
            f'{prescale}'
            f'{bgra_convert}'
            # Flip after BGRA conversion so videoflip always receives a format it
            # fully supports (BGRA) — or, on the NV12 path, straight on NV12 (only
            # reachable when flip_nv12_ok).  Overlays drawn after the flip are correct
            # orientation because flip_str is empty when flip_method == 0.
            f'{flip_str}'
            # ── Thread boundary between colour conversion and compositing ──
            # Measured on an Intel N97 at 1080p60: with the overlay enabled the
            # stream delivered 28.7 fps; with it disabled, 58.3 fps.  Everything
            # from bgra_convert through the last overlay element ran in a SINGLE
            # thread (the one created by the upstream queue), so the per-frame
            # budget was 16.67 ms for the full NV12→BGRA conversion plus Cairo
            # compositing plus the text/clock overlays.  It did not fit, and the
            # leaky queues silently dropped every other frame.
            #
            # This queue splits that work across two cores: conversion upstream,
            # compositing downstream.  Kept small and leaky for the same reason as
            # the other queues — never block the capture chain, since a stalled
            # v4l2src causes kernel-level buffer overflows.
            f'! queue max-size-buffers=2 max-size-time=0 max-size-bytes=0 leaky=downstream '
            f'{png_overlay_element}'
            f'{text_overlay}'
            f'{timestamp_overlay}'
        )
    else:
        overlay_section = ''
        encode_convert = ''

    # Build the capture/decode source section based on input type.
    # All paths end with raw video at the configured framerate, ready for
    # overlay compositing and encoding by the common downstream pipeline.
    if input_type == "ndi" and input_ndi_name:
        print(f"📡 Input source: NDI → {input_ndi_name}", file=sys.stderr)
        # ndisrc outputs application/x-ndi (proprietary).  ndisrcdemux splits that
        # into separate "video" (video/x-raw) and "audio" (audio/x-raw) src pads.
        # Both pads are "Sometimes" (dynamic) — gst-parse handles the named-pad
        # references automatically, waiting for the pads to appear at PLAYING time.
        # Name the demux "ndi_demux" so the audio chain below can reference
        # "ndi_demux.audio" without a separate pad-added callback.
        source_str = (
            # timestamp-mode=receive-time stamps each frame with the Pi's own
            # CLOCK_REALTIME at the moment the frame arrives over the network.
            f'ndisrc ndi-name="{input_ndi_name}" connect-timeout=5000 timestamp-mode=receive-time '
            f'! ndisrcdemux name=ndi_demux '
            # ── Intentional chain break (space, not !) ────────────────────────
            # The video processing elements (videoconvert → videoscale →
            # capsfilter → videorate) are built and linked DYNAMICALLY in
            # on_ndi_video_pad_added when ndisrcdemux creates its video pad.
            #
            # If those elements were in the parse string they would be in PAUSED
            # when the pipeline starts and the downstream caps (1920×1080 @60fps)
            # would back-propagate into ndi_in_q.sink, making pad.link() return
            # NOT_NEGOTIATED when the NDI source sends a different resolution.
            #
            # ndi_in_q is the static injection point for the dynamic chain and
            # also serves as the thread-boundary queue that non-NDI sources get
            # from the "! queue" line in pipeline_str (which is skipped for NDI).
            f'queue name=ndi_in_q max-size-buffers=3 max-size-time=0 max-size-bytes=0 leaky=downstream '
        )
    elif input_type == "rtsp" and input_rtsp_url:
        print(f"📡 Input source: RTSP → {input_rtsp_url}", file=sys.stderr)
        # decodebin emits dynamic caps — videoconvert + videoscale normalise them
        # to a fixed resolution/format before videorate enforces the target fps.
        #
        # When use_rtsp_audio is True we name the decodebin "dec" so that the
        # pad-added handler below can tap its audio pad at runtime.  We also
        # explicitly start the video chain with "dec. ! videoconvert" so GStreamer
        # knows to connect the video pad here (rather than auto-selecting any pad).
        dec_name = "name=dec " if use_rtsp_audio else ""
        dec_ref  = "dec. "    if use_rtsp_audio else ""
        source_str = (
            f'rtspsrc location={input_rtsp_url} latency=200 protocols=tcp '
            f'! decodebin {dec_name}'
            f'{dec_ref}! videoconvert '
            # Do NOT force width×height here: the RTSP camera delivers at its own
            # native resolution (e.g. 1920×1080).  Forcing a scale to the configured
            # stream resolution (e.g. 3840×2160) only to downscale again in the
            # overlay compositor wastes CPU/GPU and adds 10+ seconds of startup
            # latency that causes MediaMTX to drop the RTMP connection before the
            # first frame arrives.  The overlay/encode pipeline already contains a
            # videoscale to the correct output resolution.
            f'! videorate ! video/x-raw,framerate={framerate}/1 '
        )
    elif input_type == "rtmp" and input_rtmp_url:
        print(f"📡 Input source: RTMP → {input_rtmp_url}", file=sys.stderr)
        # rtmpsrc pulls an RTMP/FLV stream; decodebin auto-selects a video decoder
        # for the H.264 (or other) track.  decodebin emits dynamic caps —
        # videoconvert normalises them before videorate enforces the target fps.
        #
        # When NOT using embedded audio (use_rtmp_audio=False) we pass
        # caps="video/x-raw" to decodebin so it only exposes a video src pad.
        # Without this, decodebin also exposes a decoded audio src pad which is
        # unlinked, causing GST_FLOW_NOT_LINKED and pipeline teardown.
        #
        # When use_rtmp_audio is True we need the audio pad to exist so the
        # pad-added handler below can route it to the mux — so caps is left ANY.
        # We also name the decodebin "dec" so the handler can find it by name.
        caps_str  = "" if use_rtmp_audio else 'caps="video/x-raw" '
        dec_name  = "name=dec " if use_rtmp_audio else ""
        dec_ref   = "dec. "     if use_rtmp_audio else ""
        source_str = (
            f'rtmpsrc location={input_rtmp_url} '
            f'! decodebin {caps_str}{dec_name}'
            f'{dec_ref}! videoconvert '
            # Normalise to the configured output resolution so the overlay PNG
            # (rendered at width×height) always fits the video canvas exactly.
            # If the RTMP source already delivers at width×height, videoscale
            # is a no-op (GStreamer skips the actual pixel scaling).
            f'! videoscale ! video/x-raw,width={width},height={height} '
            f'! videorate ! video/x-raw,framerate={framerate}/1 '
        )
    elif capture_format == "yuyv":
        # YUYV-only cameras (e.g. Minrray/Cypress): no MJPEG, use videoconvert.
        # Omit format=YUYV from caps — Rockchip's RGA-backed videoconvert doesn't
        # list YUYV in its static sink pad template.  Without the explicit format
        # constraint, GStreamer negotiates YUYV at runtime and converts to NV12.
        print(f"📹 Input source: USB v4l2src (YUYV) → {camera_device}", file=sys.stderr)
        source_str = (
            f'v4l2src name=vsrc device={camera_device} do-timestamp=true '
            f'! video/x-raw,width={width},height={height},framerate={capture_rate}/1 '
            f'! videoconvert ! video/x-raw,format=NV12 '
            f'! videorate ! video/x-raw,framerate={framerate}/1 '
        )
    else:
        # jpegparse is required before mppjpegdec (Rockchip hardware decoder needs parsed frames).
        # For software jpegdec (Intel, x86) we skip jpegparse — it is too strict and rejects
        # JPEG streams with minor header quirks (e.g. "Duplicated or bad SOF marker") that
        # jpegdec handles gracefully without the intermediary parser.
        parse_str = 'jpegparse ! ' if jpeg_decoder == 'mppjpegdec' else ''
        print(f"📹 Input source: USB v4l2src (MJPEG) → {camera_device} [{jpeg_decoder}]", file=sys.stderr)
        source_str = (
            f'v4l2src name=vsrc device={camera_device} do-timestamp=true '
            # Cap capture framerate at the source so the camera driver delivers
            # only {framerate} JPEG frames/sec over USB.  Without this, v4l2src
            # requests the camera's highest rate (e.g. 60fps), the JPEG decoder
            # decodes every frame, and videorate throws the excess away — paying
            # full decode + bandwidth cost for frames we never use.
            # Requesting framerate={framerate}/1 in the source caps cuts decode
            # work proportionally (e.g. 30fps → half the work vs 60fps).
            f'! image/jpeg,width={width},height={height},framerate={capture_rate}/1 '
            f'! {parse_str}{jpeg_decoder} '
            f'! videorate ! video/x-raw,framerate={framerate}/1 '
        )

    # Thread architecture (each queue creates a new thread boundary):
    #   Thread 1: source (v4l2src or rtspsrc+decodebin) — capture/decode
    #   Thread 2: queue → [if overlays: videoscale(if>1080p) → videoconvert(BGRA) → flip → overlays → videoconvert(NV12)] → tee
    #             (when no overlays + flip: videoconvert(I420) → flip → videoconvert(NV12) → tee)
    #             (when no overlays + no flip: queue feeds tee directly in NV12 — no conversion)
    #   Thread 3: queue → mpph264enc → h264parse → queue → mux → fdsink (encode+stream)
    #   Thread 4: queue → videorate → videoscale → jpegenc → tcpserversink (preview)
    #   Audio is handled by ffmpeg (ALSA capture) outside this pipeline.

    # ── Preview encoder gating (software x264 preview only) ──────────────────
    # The preview branch below re-encodes a 720p/15fps H.264 copy for the WebRTC
    # (WHEP) admin preview.  The preview encoder is chosen the same way as the
    # main encoder: hardware for Rockchip (mpph264enc) and legacy Intel VA-API
    # (vaapih264enc), but SOFTWARE x264enc for everything else — which on the
    # Intel N97 (vah264enc main) means the preview is x264enc burning real CPU
    # 100% of the time, even when nobody has the admin UI open.
    #
    # When the preview is software-encoded we gate it on actual viewers (see the
    # setup block after the pipeline reaches PLAYING): poll MediaMTX for readers
    # on the preview path and, when there are none, drop all but ~1 frame every
    # couple of seconds before the encoder.  videorate drop-only=true stops it
    # from duplicating those dropped frames back up to 15fps, so videoscale,
    # videoconvert and x264enc downstream all idle at ~0.5fps.  The keepalive
    # frame keeps the RTMP publisher registered in MediaMTX (well within its
    # read timeout) so a viewer can still connect, at which point the poller
    # snaps the branch back to full 15fps.  Hardware-preview hosts skip all of
    # this — their preview encode is nearly free.
    _preview_viewers        = [0]     # reader count from MediaMTX (poller thread writes)
    _preview_idle_last_pass = [0.0]   # monotonic time the last keepalive frame passed
    PREVIEW_KEEPALIVE_SEC   = 2.0     # idle: pass ~1 frame this often (< MediaMTX read timeout)
    PREVIEW_POLL_SEC        = 2.0     # how often to poll MediaMTX for viewers
    preview_gating_enabled  = encoder not in ('mpph264enc', 'vaapih264enc')
    preview_videorate_opts  = 'drop-only=true ' if preview_gating_enabled else ''
    preview_path_name       = preview_rtmp_url.rstrip('/').rsplit('/', 1)[-1] or 'preview'

    # Preview size/rate/bitrate — env-tunable so weaker hardware (e.g. Intel N100)
    # can dial the WHEP monitor preview down without a code change. On the N97 the
    # preview is software x264enc (VA-API can't run a 2nd session without corrupting
    # the main stream), so at full 720p/15fps two of them dominate CPU whenever the
    # admin UI is open. Keep 720p for a sharp operator view but drop the frame rate:
    # encode cost scales with pixels × fps, so 720p@10 is ~⅓ cheaper than 720p@15
    # with no loss of clarity. On an N100, lower PREVIEW_FPS (e.g. 6-8) or the
    # resolution via env before touching anything else.
    preview_w    = int(os.environ.get('PREVIEW_WIDTH',       '1280'))
    preview_h    = int(os.environ.get('PREVIEW_HEIGHT',       '720'))
    preview_fps  = int(os.environ.get('PREVIEW_FPS',           '10'))
    preview_kbps = int(os.environ.get('PREVIEW_BITRATE_KBPS', '2000'))
    preview_gop  = max(10, preview_fps * 3)  # keyframe ~every 3s

    # ── HDMI tap (raw frames for hdmi-output.py) ─────────────────────────────
    # A third branch off tee t publishes the composited frames — overlays drawn,
    # not yet encoded — over shared memory, so hdmi-output.py can put them on a
    # physical HDMI port.  It is a separate process because only one process may
    # drive the display (DRM master is exclusive): two camera pipelines each
    # running their own kmssink fail with EACCES on drmModeSetPlane.
    #
    # shmsink, not unixfdsink: on GStreamer 1.24.2 unixfdsink refuses any buffer
    # that is not already fd-backed ("Expecting buffers with FD memories") and
    # does not copy.  Behind a tee upstream allocates plain system memory, so
    # the sink returns a flow error — and the tee hands that error to the source,
    # which took the whole stream down on 85E4 the moment an HDMI port opened.
    # shmsink always copies (one 3 MB memcpy per 1080p frame) and cannot fail
    # that way.  It carries no caps, so the branch emits a FIXED format the
    # reader knows in advance: NV12 1920x1080, letterboxed if the aspect differs
    # (the tee is already 1080p NV12 whenever an overlay is on).
    #
    # The valve keeps the branch shut unless hdmi-output.py has a port showing
    # this camera (it creates <socket>.want), so a box with no monitor pays
    # nothing.  The queue is leaky: a stalled reader drops frames here, never at
    # the encoder.  Enabled only when streamController sets HDMI_TAP_SOCKET.
    hdmi_tap_socket = os.environ.get('HDMI_TAP_SOCKET', '')
    hdmi_tap_str = ''
    if hdmi_tap_socket:
        try:
            os.unlink(hdmi_tap_socket)          # stale socket from a crashed run
        except FileNotFoundError:
            pass
        except OSError as e:
            print(f"⚠️  HDMI tap: could not remove stale socket: {e}", file=sys.stderr)
        hdmi_tap_str = (
            f' t. ! queue name=hdmi_q max-size-buffers=2 max-size-time=0 max-size-bytes=0 leaky=downstream '
            f'! valve name=hdmi_valve drop=true '
            f'! videoconvert name=hdmi_convert ! videoscale name=hdmi_scale '
            f'! video/x-raw,format=NV12,width=1920,height=1080,pixel-aspect-ratio=1/1 '
            # 6 frames of 1080p NV12 (3.1 MB each)
            f'! shmsink name=hdmi_sink socket-path={hdmi_tap_socket} shm-size=20000000 '
            f'wait-for-connection=false sync=false async=false'
        )

    # Main-stream keyframe (IDR) interval — derived from the actual framerate.
    #
    # This was previously hard-coded to 15 frames (mpp: gop=5), a value chosen back
    # when the target was 30 fps.  At 60 fps that becomes an IDR every 250 ms — four
    # per second — and on the MPP path gop=5 meant twelve per second.  An IDR costs
    # roughly 5-10x a P-frame, so at low bitrates most of the budget was being spent
    # re-sending whole frames instead of detail, which shows up as blockiness and
    # periodic quality pulsing on the client.
    #
    # The interval comes from the "Keyframe Interval" stream setting (arg 30, seconds).
    # It is a genuine trade-off, not a free win: a new RTSP/SRT reader shows nothing
    # until the next IDR arrives, so 1 s costs up to a second of join latency while
    # still being 4x cheaper than the old 15-frame constant at 60 fps.  Raise it to 2 s
    # if a downstream HLS packager wants 2 s segments and join latency doesn't matter.
    gop_frames = max(1, round(framerate * keyframe_secs))

    # Rate control for the Intel VA-API encoders (vah264enc / vah265enc).
    #
    # The va plugin defaults to CBR, which is the wrong shape for billiards: the
    # table is near-static for most of a match, so CBR spends the full bitrate on
    # frames that need almost none, then has nothing banked when the break happens
    # and crushes the quantizer exactly when detail matters.
    #
    # In VBR mode 'bitrate' is the ceiling and 'target-percentage' sets the average
    # as a fraction of it, so 80% keeps the average near the configured number while
    # leaving 25% burst headroom for high-motion frames.  (mpph26xenc and the legacy
    # vaapih26xenc paths below already run VBR with their own burst headroom.)
    #
    # NOTE: verify the achieved average with the bitrate readout after changing this
    # — if the va plugin on a given build treats 'bitrate' as the target rather than
    # the ceiling, the average lands ~25% above the configured value instead of at it.
    va_target_pct   = int(os.environ.get('VA_TARGET_PERCENTAGE', '80'))
    VA_RATE_CONTROL = f'rate-control=vbr target-percentage={va_target_pct}'
    print(f"Keyframe interval: {gop_frames} frames ({keyframe_secs}s @ {framerate}fps)", file=sys.stderr)

    pipeline_str = (
        f'{source_str}'
        # Thread boundary: isolate overlay compositing (or just buffering) from capture.
        # NDI skips this queue — ndi_in_q (the chain-break queue in source_str) already
        # acts as the thread boundary AND the dynamic-video injection point.
        + ('' if input_type == 'ndi' else
           '! queue max-size-buffers=3 max-size-time=0 max-size-bytes=0 leaky=downstream ')
        # No-overlay + flip: insert a format-safe round-trip so videoflip never
        # receives NV12 where that is unreliable (Rockchip); on Intel flip NV12
        # in place.  Overlay path skips this because flip_str is already
        # embedded inside overlay_section.
        + ((flip_str if flip_nv12_ok else
            f'! videoconvert ! video/x-raw,format=I420 {flip_str}! videoconvert ! video/x-raw,format=NV12 ')
           if flip_str and not has_any_overlay else '')
        + f'{overlay_section}'
        f'! tee name=t '
        # Encode branch (own thread)
        f't. ! queue max-size-buffers=2 max-size-time=0 max-size-bytes=0 leaky=downstream '
        f'{encode_convert}'
        # Constrained VBR: bps_max=1.6x target allows the encoder to burst for high-motion
        # frames (fast pool shots) rather than raising quantizer and pixelating.
        # SRT latency=500ms absorbs the short bursts; average bitrate stays near bps target.
        + (
            # H.265 (HEVC) — Rockchip MPP or Intel VA-API hardware encoder, SRT/RTSP only.
            # RTMP (FLV) only supports H.264 so codec is forced to h264 for RTMP above.
            (f'! mpph265enc bps={bitrate} bps-max={round(bitrate * 1.6)} rc-mode=vbr gop={gop_frames} header-mode=each-idr '
             if encoder.startswith('mpp') else
             f'! vah265enc bitrate={bitrate_kbps} key-int-max={gop_frames} {VA_RATE_CONTROL} '
             if encoder == 'vah264enc' else
             f'! vaapih265enc bitrate={bitrate_kbps} keyframe-period={gop_frames} ')
            + f'! video/x-h265,stream-format=byte-stream '
            + f'! h265parse config-interval=-1 '
            if codec == "h265" else
            # H.264 — encoder selected by the 'encoder' argument (arg 29):
            #   mpph264enc  : Rockchip MPP hardware (bps in bits, VBR with burst headroom)
            #   vah264enc   : Intel VA-API hardware, GStreamer va plugin (Ubuntu 24.04+)
            #   vaapih264enc: Intel VA-API hardware, GStreamer vaapi plugin (legacy)
            #   x264enc     : software fallback (bitrate in kbps, ultrafast/zerolatency)
            (f'! mpph264enc bps={bitrate} bps-max={round(bitrate * 1.6)} rc-mode=vbr gop={gop_frames} header-mode=each-idr profile=baseline '
             if encoder == 'mpph264enc' else
             f'! vah264enc bitrate={bitrate_kbps} key-int-max={gop_frames} {VA_RATE_CONTROL} '
             if encoder == 'vah264enc' else
             f'! vaapih264enc bitrate={bitrate_kbps} keyframe-period={gop_frames} '
             if encoder == 'vaapih264enc' else
             f'! x264enc bitrate={bitrate_kbps} speed-preset=ultrafast tune=zerolatency key-int-max={gop_frames} ')
            # Cap filter then h264parse.
            # RTMP+audio hybrid: config-interval=0 — SPS/PPS go only into the MPEG-TS PMT.
            # ffmpeg reads them once at startup and writes ONE AVC sequence header in FLV.
            # config-interval=0 is only needed for the ALSA hybrid mode where ffmpeg
            # reads the MPEG-TS stdout.  In that path a DTS monotonicity issue arises
            # because ffmpeg re-emits inline SPS+PPS+IDR as two buffers with the same
            # DTS, causing MediaMTX to drop the connection.
            # For pure-GStreamer paths (NDI, RTSP audio, video-only RTMP), the encoder
            # uses header-mode=each-idr which already inlines SPS+PPS before every IDR;
            # keeping config-interval=-1 lets h264parse pass them through as-is so
            # flvmux always sees the decoder configuration record alongside the keyframe.
            + f'! video/x-h264,stream-format=byte-stream '
              f'! h264parse config-interval={"0" if protocol == "rtmp" and audio_device else "-1"} '
        )
        # Thread boundary before mux to decouple encoder from network I/O.
        # flvmux / rtspclientsink paths (RTMP video-only, NDI, RTSP video-only): 2 s
        # NON-leaky queue.  flvmux requires strict DTS monotonicity — dropping frames
        # produces a DTS gap that makes MediaMTX close the connection.  rtspclientsink
        # tolerates gaps better, but a dropped encoded frame still means missing slices
        # and visible corruption until the next IDR, and the publish is over loopback
        # so the sink should never be the bottleneck.  Backpressure beats corruption.
        # mpegtsmux paths (SRT, or any +ALSA hybrid): 500 ms leaky queue is safe
        # because mpegtsmux has only one video input and never stalls on audio.
        + (f'! queue max-size-buffers=0 max-size-time=2000000000 max-size-bytes=0 '
           if protocol in ("rtmp", "rtsp") and not audio_device else
           f'! queue max-size-buffers=0 max-size-time=500000000 max-size-bytes=0 leaky=downstream ')
        + output_sink +
        (
            # ALSA audio branch: audiomixer → voaacenc → mux.
            # audiomixer runs at a fixed pipeline-clock rate and fills any USB mic gap
            # with silence — mpegtsmux always sees continuous audio → no video stall.
            # Both streams share the single pipeline clock → automatic A/V sync.
            f'audiomixer name=amix latency=200000000 '
            + _music_filter_chain("alsa_musicfilter")
            + f'! voaacenc bitrate=128000 '
            f'! aacparse '
            + f'! queue max-size-buffers=0 max-size-time=200000000 max-size-bytes=0 leaky=downstream '
            + f'! {audio_mux_target} '
            + f'alsasrc device={audio_device} provide-clock=false do-timestamp=true '
            f'buffer-time=50000 latency-time=25000 '
            f'! audio/x-raw,rate=32000,channels=2,format=S16LE '
            f'! queue max-size-buffers=2 max-size-time=0 max-size-bytes=0 leaky=downstream '
            f'! audiorate '
            f'! audioconvert ! audioresample '
            f'! audio/x-raw,rate=48000,channels=2 '
            f'! amix. '
            if audio_device and audio_mux_target else ''
        ) +
        (
            # NDI audio branch: a silent audiotestsrc feeds an audiomixer so
            # flvmux always has audio data (never stalls waiting for the first
            # NDI audio buffer).  The pad-added callback mixes real NDI audio
            # into ndi_amix when it arrives; until then only silence is encoded.
            # audioconvert + audioresample after the mixer ensure avenc_aac gets
            # a supported format (S16LE/F32LE) regardless of audiomixer's output.
            f'audiotestsrc is-live=true volume=0 '
            f'! audio/x-raw,rate=48000,channels=2 '
            f'! audiomixer name=ndi_amix '
            f'! audioconvert ! audioresample '
            f'! audio/x-raw,rate=48000,channels=2 '
            + _music_filter_chain("ndi_musicfilter")
            + f'! avenc_aac bitrate=128000 '
            f'! aacparse '
            f'! queue max-size-buffers=0 max-size-time=200000000 max-size-bytes=0 leaky=downstream '
            f'! {audio_mux_target} '
            if use_ndi_audio and audio_mux_target else ''
        ) +
        # Preview branch (own thread, low priority) — H.264 push to MediaMTX for WebRTC.
        # Taps raw video from tee t, scales to 720p, encodes at 15 fps with the MPP hardware
        # encoder, and pushes to rtmp://localhost:1935/preview.  MediaMTX serves this path as
        # WebRTC via WHEP at http://localhost:8889/preview/whep, which the Node.js server
        # proxies at /api/whep/preview so the admin browser fetches it over port 3000.
        #
        # async=false: rtmpsink must not participate in preroll (same reason as the old
        # tcpserversink — with the dynamic NDI video chain, ndi_in_q.sink is unlinked at
        # parse time, so the preview branch is not downstream of any live source at pipeline
        # construction time.  A sink with async=true would block the PAUSED→PLAYING
        # transition waiting for a preroll buffer that never arrives until PLAYING).
        # Preview branch: scale to the (env-tunable) preview size before encoding.
        # max-size-buffers=2 leaky=upstream: tight cap prevents preview latency
        # build-up when the encoder briefly stalls.  leaky=upstream drops the OLDEST
        # buffered frame (not the newest incoming one), so the encoder always
        # works on the most recent camera frame.
        f't. ! queue name=preview_q max-size-buffers=2 leaky=upstream '
        f'! videoscale ! video/x-raw,width={preview_w},height={preview_h} '
        # drop-only=true (software-preview gating only): the viewer-gate probe on
        # preview_q drops most frames when nobody is watching; drop-only stops
        # videorate from duplicating them back up to full rate so the encoder idles.
        f'! videorate {preview_videorate_opts}! video/x-raw,framerate={preview_fps}/1 '
        # Preview encoder: same hardware selection as the main stream encoder.
        # Each branch must include a videoconvert so the encoder receives its
        # required pixel format regardless of what videoscale/videorate output.
        + (f'! videoconvert ! video/x-raw,format=NV12 ! mpph264enc bps={preview_kbps * 1000} header-mode=each-idr gop={preview_gop} '
           if encoder == 'mpph264enc' else
           f'! videoconvert ! video/x-raw,format=NV12 ! vaapih264enc bitrate={preview_kbps} keyframe-period={preview_gop} '
           if encoder == 'vaapih264enc' else
           f'! videoconvert ! video/x-raw,format=I420 '
           f'! x264enc bitrate={preview_kbps} speed-preset=ultrafast tune=zerolatency key-int-max={preview_gop} ')
        + f'! h264parse config-interval=-1 '
        f'! queue max-size-buffers=0 max-size-time=500000000 max-size-bytes=0 leaky=downstream '
        f'! flvmux streamable=true '
        f'! rtmpsink location={preview_rtmp_url} sync=false async=false'
        + hdmi_tap_str
    )

    print(f"\nPipeline: {pipeline_str}\n", file=sys.stderr)

    pipeline = Gst.parse_launch(pipeline_str)

    # ── Programmatically disable element clock provision ───────────────────
    # v4l2src defaults to offering its USB-oscillator / kernel CLOCK_MONOTONIC
    # clock to the pipeline (via the provide_clock() virtual function).  When
    # GStreamer auto-selects the "best" clock, it can pick that instead of our
    # forced CLOCK_REALTIME, producing ~700+ ppm drift over long sessions.
    #
    # The "provide-clock" pipeline-string property is not available on all
    # GStreamer versions (hence not used in the parse string above).  Instead
    # we try to set it programmatically here — silently skipping any element
    # that doesn't support the property.  pipeline.use_clock() below is the
    # primary defence; this is a belt-and-suspenders supplement.
    _el_iter = pipeline.iterate_elements()
    while True:
        _res, _el = _el_iter.next()
        if _res != Gst.IteratorResult.OK:
            break
        try:
            _el.set_property("provide-clock", False)
            print(f"🕒 Disabled clock provision on element: {_el.get_name()}", file=sys.stderr)
        except Exception:
            pass  # Element doesn't expose the property on this GStreamer version — skip

    # ── RTSP audio passthrough ─────────────────────────────────────────────
    # When the input is an RTSP source that carries audio, decodebin creates an
    # audio pad dynamically at PLAYING time.  We connect a pad-added handler to
    # route that pad through: audioconvert → audioresample → avenc_aac → mux.
    # If the RTSP stream has no audio track the callback simply never fires for
    # an audio pad and the pipeline runs silently as video-only — no error.
    if use_rtsp_audio:
        dec_element = pipeline.get_by_name("dec")
        mux_element = pipeline.get_by_name("mux")

        if dec_element and mux_element:
            # Guard flag: ensures we only build the audio chain once even if
            # decodebin fires pad-added multiple times (e.g. RTSP reconnects).
            # Without this, each reconnect leaks 5 new GStreamer elements that
            # are added to the pipeline but never cleaned up.
            _rtsp_audio_linked = [False]

            def on_rtsp_pad_added(element, pad, mux):
                # Only handle audio pads — video is already wired in the string.
                pad_caps = pad.get_current_caps() or pad.query_caps(None)
                if not pad_caps:
                    return
                struct = pad_caps.get_structure(0)
                if not struct or not struct.get_name().startswith("audio/"):
                    return

                if _rtsp_audio_linked[0]:
                    print("🔊 RTSP audio pad fired again — already linked, skipping", file=sys.stderr)
                    return
                _rtsp_audio_linked[0] = True

                print("🔊 RTSP audio pad detected — linking passthrough to mux", file=sys.stderr)

                audioqueue   = Gst.ElementFactory.make("queue",          None)
                audioconv    = Gst.ElementFactory.make("audioconvert",   None)
                audiores     = Gst.ElementFactory.make("audioresample",  None)
                aacenc       = Gst.ElementFactory.make("avenc_aac",      None)
                aacparse_el  = Gst.ElementFactory.make("aacparse",       None)

                if not all([audioqueue, audioconv, audiores, aacenc, aacparse_el]):
                    print("❌ Could not create audio passthrough elements", file=sys.stderr)
                    return

                aacenc.set_property("bitrate", 128000)

                # The whole chain in link order, with the background-music
                # filter spliced in ahead of the encoder when it is on.
                chain = ([audioqueue, audioconv, audiores]
                         + _music_filter_make_elements()
                         + [aacenc, aacparse_el])

                # Step 1: add all elements (stay in NULL state).
                for elem in chain:
                    pipeline.add(elem)

                # Step 2: link fully so caps are known before state sync.
                pad.link(chain[0].get_static_pad("sink"))
                for upstream, downstream in zip(chain, chain[1:]):
                    if not upstream.link(downstream):
                        print(f"❌ Could not link {upstream.get_name()} → {downstream.get_name()}",
                              file=sys.stderr)
                        return

                # Request the audio sink pad from the mux.
                # flvmux (RTMP) uses "audio"; mpegtsmux (SRT) uses "audio_%u".
                mux_factory = mux.get_factory().get_name() if mux.get_factory() else ""
                pad_name = "audio" if mux_factory == "flvmux" else "audio_%u"
                mux_sink = mux.request_pad_simple(pad_name)
                if mux_sink:
                    aacparse_el.get_static_pad("src").link(mux_sink)
                    print(f"🔊 RTSP audio linked to {mux_factory}.{pad_name}", file=sys.stderr)
                else:
                    print(f"⚠️  Could not get {mux_factory} audio request pad", file=sys.stderr)

                # Step 3: sync state after full linking.
                for elem in chain:
                    elem.sync_state_with_parent()

            dec_element.connect("pad-added", on_rtsp_pad_added, mux_element)
            print("🔊 RTSP audio passthrough: pad-added handler installed", file=sys.stderr)
        else:
            print("⚠️  RTSP audio: could not find 'dec' or 'mux' element — audio disabled", file=sys.stderr)

    # ── RTSP audio-disabled guard ──────────────────────────────────────────────
    # rtspsrc always creates BOTH a video and an audio RTP src pad for streams
    # that carry audio (like /main/av).  The static "rtspsrc ! decodebin" link
    # only connects the video RTP pad to decodebin's single sink; the audio RTP
    # pad has no peer.  When rtspsrc pushes audio buffers on the unlinked pad,
    # GStreamer returns GST_FLOW_NOT_LINKED which rtspsrc treats as a fatal error
    # and tears down the entire pipeline.
    #
    # Fix: install a permanent DROP probe on every audio RTP src pad emitted by
    # rtspsrc so those pushes return GST_FLOW_OK before GStreamer checks linkage.
    # This is identical in spirit to the NDI audio guard above.
    if input_type == "rtsp" and not use_rtsp_audio:
        # gst-parse-launch names the first rtspsrc element "rtspsrc0".
        rtsp_guard_el = pipeline.get_by_name("rtspsrc0")
        if not rtsp_guard_el:
            # Fallback: iterate all elements and find by factory name.
            it = pipeline.iterate_elements()
            while True:
                res, el = it.next()
                if res != Gst.IteratorResult.OK:
                    break
                if el.get_factory() and el.get_factory().get_name() == "rtspsrc":
                    rtsp_guard_el = el
                    break

        if rtsp_guard_el:
            def _on_rtsp_src_pad_guard(element, pad):
                pad_caps = pad.get_current_caps() or pad.query_caps(None)
                if not pad_caps or pad_caps.get_size() == 0:
                    return
                struct = pad_caps.get_structure(0)
                # RTP audio pads have caps: application/x-rtp, media=(string)audio
                if struct and struct.get_string("media") == "audio":
                    pad.add_probe(
                        Gst.PadProbeType.BUFFER,
                        lambda p, info: Gst.PadProbeReturn.DROP,
                    )
                    print("🔇 RTSP audio RTP pad: DROP probe installed (audio not used)", file=sys.stderr)

            rtsp_guard_el.connect("pad-added", _on_rtsp_src_pad_guard)
            print("🔇 RTSP audio guard: pad-added handler installed on rtspsrc", file=sys.stderr)
        else:
            print("⚠️  RTSP audio guard: rtspsrc element not found in pipeline", file=sys.stderr)

    # ── RTMP audio passthrough ─────────────────────────────────────────────────
    # Mirrors the RTSP audio passthrough: rtmpsrc ! decodebin emits dynamic audio
    # pads at PLAYING time.  We tap the audio pad and route it through:
    #   audioconvert → audioresample → avenc_aac → aacparse → mux.audio
    # If the RTMP stream has no audio track the callback never fires and the
    # pipeline runs video-only — no error.
    if use_rtmp_audio:
        dec_element = pipeline.get_by_name("dec")
        mux_element = pipeline.get_by_name("mux")

        if dec_element and mux_element:
            _rtmp_audio_linked = [False]

            def on_rtmp_pad_added(element, pad, mux):
                # Only handle audio pads — video is already wired in the string.
                pad_caps = pad.get_current_caps() or pad.query_caps(None)
                if not pad_caps:
                    return
                struct = pad_caps.get_structure(0)
                if not struct or not struct.get_name().startswith("audio/"):
                    return

                if _rtmp_audio_linked[0]:
                    print("🔊 RTMP audio pad fired again — already linked, skipping", file=sys.stderr)
                    return
                _rtmp_audio_linked[0] = True

                print("🔊 RTMP audio pad detected — linking passthrough to mux", file=sys.stderr)

                audioqueue  = Gst.ElementFactory.make("queue",         None)
                audioconv   = Gst.ElementFactory.make("audioconvert",  None)
                audiores    = Gst.ElementFactory.make("audioresample",  None)
                aacenc      = Gst.ElementFactory.make("avenc_aac",     None)
                aacparse_el = Gst.ElementFactory.make("aacparse",      None)

                if not all([audioqueue, audioconv, audiores, aacenc, aacparse_el]):
                    print("❌ Could not create RTMP audio passthrough elements", file=sys.stderr)
                    return

                aacenc.set_property("bitrate", 128000)

                # The whole chain in link order, with the background-music
                # filter spliced in ahead of the encoder when it is on.
                chain = ([audioqueue, audioconv, audiores]
                         + _music_filter_make_elements()
                         + [aacenc, aacparse_el])

                # Step 1: add all elements (stay in NULL state).
                for elem in chain:
                    pipeline.add(elem)

                # Step 2: link fully so caps are known before state sync.
                pad.link(chain[0].get_static_pad("sink"))
                for upstream, downstream in zip(chain, chain[1:]):
                    if not upstream.link(downstream):
                        print(f"❌ Could not link {upstream.get_name()} → {downstream.get_name()}",
                              file=sys.stderr)
                        return

                # Request the audio sink pad from the mux.
                # flvmux (RTMP output) uses "audio"; mpegtsmux (SRT) uses "audio_%u".
                mux_factory = mux.get_factory().get_name() if mux.get_factory() else ""
                pad_name = "audio" if mux_factory == "flvmux" else "audio_%u"
                mux_sink = mux.request_pad_simple(pad_name)
                if mux_sink:
                    aacparse_el.get_static_pad("src").link(mux_sink)
                    print(f"🔊 RTMP audio linked to {mux_factory}.{pad_name}", file=sys.stderr)
                else:
                    print(f"⚠️  Could not get {mux_factory} audio request pad", file=sys.stderr)

                # Step 3: sync state after full linking.
                for elem in chain:
                    elem.sync_state_with_parent()

            dec_element.connect("pad-added", on_rtmp_pad_added, mux_element)
            print("🔊 RTMP audio passthrough: pad-added handler installed", file=sys.stderr)
        else:
            print("⚠️  RTMP audio: could not find 'dec' or 'mux' element — audio disabled", file=sys.stderr)

    # ── RTMP (input) audio-disabled guard ─────────────────────────────────────
    # rtmpsrc ! decodebin may emit an audio pad even when we don't want it.
    # An unlinked decodebin audio pad causes GST_FLOW_NOT_LINKED and pipeline
    # teardown.  Install a DROP probe so those buffers are silently discarded.
    if input_type == "rtmp" and not use_rtmp_audio:
        dec_guard_el = pipeline.get_by_name("decodebin0")
        if not dec_guard_el:
            it = pipeline.iterate_elements()
            while True:
                res, el = it.next()
                if res != Gst.IteratorResult.OK:
                    break
                if el.get_factory() and el.get_factory().get_name() == "decodebin":
                    dec_guard_el = el
                    break

        if dec_guard_el:
            def _on_rtmp_dec_pad_guard(element, pad):
                pad_caps = pad.get_current_caps() or pad.query_caps(None)
                if not pad_caps or pad_caps.get_size() == 0:
                    return
                struct = pad_caps.get_structure(0)
                if struct and struct.get_name().startswith("audio/"):
                    pad.add_probe(
                        Gst.PadProbeType.BUFFER,
                        lambda p, info: Gst.PadProbeReturn.DROP,
                    )
                    print("🔇 RTMP audio pad: DROP probe installed (audio not used)", file=sys.stderr)

            dec_guard_el.connect("pad-added", _on_rtmp_dec_pad_guard)
            print("🔇 RTMP audio guard: pad-added handler installed on decodebin", file=sys.stderr)
        else:
            print("⚠️  RTMP audio guard: decodebin element not found in pipeline", file=sys.stderr)

    # ── NDI audio passthrough ──────────────────────────────────────────────────
    # The static pipeline string contains:
    #   audiotestsrc is-live=true volume=0 ! audiomixer name=ndi_amix ! avenc_aac ! … ! mux.audio
    # This keeps flvmux fed with audio at all times (silence until real NDI audio
    # arrives) so it never stalls waiting for the first audio buffer.  When
    # ndisrcdemux creates its "audio" pad we only add two lightweight converter
    # elements (audioconvert + audioresample) and link them to the already-running
    # audiomixer — avenc_aac is static so no encoder state-sync during transitions.
    if use_ndi_audio:
        ndi_demux_el = pipeline.get_by_name("ndi_demux")
        ndi_amix_el  = pipeline.get_by_name("ndi_amix")

        if ndi_demux_el and ndi_amix_el:
            _ndi_audio_linked = [False]

            def _do_link_ndi_audio_to_amix(pad, amix):
                """Mix real NDI audio into ndi_amix (runs on GLib main loop).
                Only adds audioconvert + audioresample — no encoder state-syncing."""
                if _ndi_audio_linked[0]:
                    return False

                audioconv = Gst.ElementFactory.make("audioconvert",  None)
                audiores  = Gst.ElementFactory.make("audioresample", None)

                if not all([audioconv, audiores]):
                    print("❌ Could not create NDI audio converter elements", file=sys.stderr)
                    return False

                # Step 1: add (stay in NULL).
                for elem in [audioconv, audiores]:
                    pipeline.add(elem)

                # Step 2: link — ndi_demux.audio → audioconvert → audioresample → amix.
                pad.link(audioconv.get_static_pad("sink"))
                audioconv.link(audiores)
                amix_sink = amix.request_pad_simple("sink_%u")
                if amix_sink:
                    audiores.get_static_pad("src").link(amix_sink)
                else:
                    print("⚠️  Could not get audiomixer sink pad — NDI audio skipped", file=sys.stderr)
                    return False

                # Step 3: sync state after linking.
                for elem in [audioconv, audiores]:
                    elem.sync_state_with_parent()

                _ndi_audio_linked[0] = True
                print("🔊 NDI audio mixed into audiomixer", file=sys.stderr)
                return False  # run once

            def on_ndi_pad_added(element, pad, amix):
                if pad.get_name() != "audio":
                    return
                if _ndi_audio_linked[0]:
                    return
                print("🔊 NDI audio pad detected — dropping frames until chain linked", file=sys.stderr)

                # Use a DROP probe (not BLOCK) to silently discard audio frames
                # until the downstream chain is set up on the main loop.
                #
                # BLOCK_DOWNSTREAM would deadlock: the probe suspends the
                # streaming thread, but idle_add calls sync_state_with_parent()
                # which needs that same thread free to ack the state change.
                #
                # DROP returns GST_FLOW_OK to ndisrcdemux before GStreamer even
                # checks whether the pad is linked, so NOT_LINKED is never
                # returned.  The handful of audio frames dropped during the
                # < 50 ms setup window are inaudible.
                probe_id = pad.add_probe(
                    Gst.PadProbeType.BUFFER,
                    lambda p, info: Gst.PadProbeReturn.DROP,
                )

                def _do_link_then_stop_dropping(pad, amix):
                    _do_link_ndi_audio_to_amix(pad, amix)
                    pad.remove_probe(probe_id)   # stop dropping — audio flows
                    return False

                GLib.idle_add(_do_link_then_stop_dropping, pad, amix)

            ndi_demux_el.connect("pad-added", on_ndi_pad_added, ndi_amix_el)
            print("🔊 NDI audio: silent baseline + pad-added handler installed", file=sys.stderr)
        else:
            print("⚠️  NDI audio: could not find 'ndi_demux' or 'ndi_amix' — audio disabled", file=sys.stderr)

    # ── NDI video pad: NOT_LINKED race guard ──────────────────────────────────
    # gst_parse_launch registers its own pad-added listener to link
    # "ndi_demux.video → ndi_vq" but the Teltek ndisrcdemux can push its first
    # buffer before that link completes, returning NOT_LINKED which kills the
    # whole pipeline.
    #
    # Fix: install a BUFFER DROP probe the instant the video pad appears (before
    # any push).  On the GLib main loop we then confirm the link is established
    # (or do it manually if gst_parse lost the race), then remove the probe so
    # video flows normally.  The handful of frames dropped during the <50 ms
    # setup window are imperceptible.
    if input_type == "ndi":
        _ndi_vdmx_el = pipeline.get_by_name("ndi_demux")
        if _ndi_vdmx_el:
            _ndi_video_linked = [False]

            def on_ndi_video_pad_added(element, pad, pl):
                # ── Audio pad: always guard, even when use_ndi_audio=False ──
                # When use_ndi_audio is False the audio pad-added handler above
                # is never installed.  ndisrcdemux still creates an "audio" src
                # pad and immediately starts pushing buffers.  Without a sink the
                # push returns NOT_LINKED which propagates back through ndisrc and
                # kills the whole pipeline.  Install a permanent DROP probe so
                # those buffers are silently discarded before GStreamer checks
                # whether the pad is linked.
                if pad.get_name() == "audio" and not use_ndi_audio:
                    pad.add_probe(
                        Gst.PadProbeType.BUFFER,
                        lambda p, info: Gst.PadProbeReturn.DROP,
                    )
                    print("🔇 NDI audio pad: DROP probe installed (audio not used)", file=sys.stderr)
                    return

                if pad.get_name() != "video":
                    return
                if _ndi_video_linked[0]:
                    return

                print("🎥 NDI video pad detected — installing DROP probe", file=sys.stderr)
                probe_id_box = [None]
                probe_id_box[0] = pad.add_probe(
                    Gst.PadProbeType.BUFFER,
                    lambda p, info: Gst.PadProbeReturn.DROP,
                )

                def _build_chain_and_unblock():
                    if _ndi_video_linked[0]:
                        return False

                    ndi_in_q = pl.get_by_name("ndi_in_q")
                    if not ndi_in_q:
                        print("⚠️  ndi_in_q not found — NDI video may stall", file=sys.stderr)
                        _ndi_video_linked[0] = True
                        return False

                    # ── Detect NDI HX3 (compressed) vs standard (raw) ──────────
                    # ndisrcdemux sets caps on the video pad at add-time.
                    # Standard NDI → video/x-raw   (UYVY, 4:2:2, various sizes)
                    # NDI HX / HX2  → video/x-h264
                    # NDI HX3       → video/x-h265
                    # For compressed formats we insert parse + hardware decoder
                    # before the raw-video processing chain.
                    pad_caps = pad.get_current_caps() or pad.query_caps(None)
                    media_type = ""
                    if pad_caps and pad_caps.get_size() > 0:
                        media_type = pad_caps.get_structure(0).get_name()
                    print(f"🎥 NDI video media type: {media_type}", file=sys.stderr)

                    is_h264 = media_type.startswith("video/x-h264")
                    is_h265 = media_type.startswith("video/x-h265")
                    is_compressed = is_h264 or is_h265

                    # ── Create elements ────────────────────────────────────────
                    parse_el  = None
                    decode_el = None
                    if is_h264:
                        parse_el  = Gst.ElementFactory.make("h264parse",  None)
                        # The Rockchip GStreamer plugin exposes a single generic
                        # hardware decoder named "mppvideodec" (handles H.264,
                        # H.265, JPEG, VP8, VP9).  Format-specific names like
                        # "mpph264dec" do NOT exist — always try mppvideodec first
                        # and fall back to the libav software decoder.
                        decode_el = (Gst.ElementFactory.make("mppvideodec", None)
                                     or Gst.ElementFactory.make("avdec_h264", None))
                        hw = decode_el.get_factory().get_name() if decode_el else "none"
                        print(f"🎥 NDI HX/HX2 (H.264) — decoder: {hw}", file=sys.stderr)
                    elif is_h265:
                        parse_el  = Gst.ElementFactory.make("h265parse",  None)
                        decode_el = (Gst.ElementFactory.make("mppvideodec", None)
                                     or Gst.ElementFactory.make("avdec_h265", None))
                        hw = decode_el.get_factory().get_name() if decode_el else "none"
                        print(f"🎥 NDI HX3 (H.265) — decoder: {hw}", file=sys.stderr)

                    vconv  = Gst.ElementFactory.make("videoconvert", None)
                    vscale = Gst.ElementFactory.make("videoscale",   None)
                    vcaps  = Gst.ElementFactory.make("capsfilter",   None)

                    base_elements = [vconv, vscale, vcaps]
                    decode_elements = ([parse_el, decode_el] if is_compressed else [])
                    all_elements = decode_elements + base_elements

                    if not all(all_elements):
                        missing = [n for n, e in zip(
                            (["h26Xparse", "decoder"] if is_compressed else []) + ["vconv", "vscale", "vcaps"],
                            all_elements) if not e]
                        print(f"❌ Could not create NDI video chain elements: {missing}", file=sys.stderr)
                        _ndi_video_linked[0] = True
                        return False

                    # Deliberately NO framerate constraint:
                    #   videorate drop-only cannot bridge fractional NDI framerates
                    #   (29.97, 59.94…) to integer targets and causes NOT_NEGOTIATED.
                    #   The muxer/encoder use buffer timestamps; framerate in caps is
                    #   not required.  The preview branch has its own videorate(1fps).
                    vcaps.set_property("caps",
                        Gst.Caps.from_string(f"video/x-raw,width={width},height={height}"))

                    for el in all_elements:
                        pl.add(el)

                    # Chain: [parse → decoder →] vconv → vscale → capsfilter(W×H) → ndi_in_q
                    #
                    # Use link_full(CHECK_NOTHING) throughout: freshly-created elements
                    # have no negotiated caps yet, and GStreamer's link-time template
                    # check can spuriously return NOFORMAT when upstream elements have
                    # already fixed some fields.  Real negotiation happens on first buffer.
                    def _link(src_pad, sink_pad, label):
                        ret = src_pad.link_full(sink_pad, Gst.PadLinkCheck.NOTHING)
                        if ret != Gst.PadLinkReturn.OK:
                            print(f"❌ NDI video link FAILED [{label}]: {ret}", file=sys.stderr)
                        else:
                            print(f"🔗 NDI video link OK  [{label}]", file=sys.stderr)
                        return ret

                    first_sink = (parse_el.get_static_pad("sink") if is_compressed
                                  else vconv.get_static_pad("sink"))
                    entry_label = "demux→parse" if is_compressed else "demux→vconv"
                    _link(pad, first_sink, entry_label)

                    if is_compressed:
                        _link(parse_el.get_static_pad("src"),  decode_el.get_static_pad("sink"), "parse→decoder")
                        _link(decode_el.get_static_pad("src"), vconv.get_static_pad("sink"),     "decoder→vconv")

                    _link(vconv.get_static_pad("src"),  vscale.get_static_pad("sink"),    "vconv→vscale")
                    _link(vscale.get_static_pad("src"), vcaps.get_static_pad("sink"),     "vscale→vcaps")
                    _link(vcaps.get_static_pad("src"),  ndi_in_q.get_static_pad("sink"),  "vcaps→ndi_in_q")

                    for el in all_elements:
                        el.sync_state_with_parent()

                    mode = "HX3 (H.265)" if is_h265 else "HX/HX2 (H.264)" if is_h264 else "standard (raw)"
                    print(f"🎥 NDI video chain built and linked dynamically [{mode}]", file=sys.stderr)

                    if probe_id_box[0] is not None:
                        pad.remove_probe(probe_id_box[0])
                        probe_id_box[0] = None
                    _ndi_video_linked[0] = True
                    return False  # run once

                GLib.idle_add(_build_chain_and_unblock)

            _ndi_vdmx_el.connect("pad-added", on_ndi_video_pad_added, pipeline)
            print("🎥 NDI video: DROP probe race-guard installed", file=sys.stderr)
        else:
            print("⚠️  NDI video guard: could not find 'ndi_demux'", file=sys.stderr)

    # Attach the global CLOCK_REALTIME system clock to this pipeline.
    # The clock-type was already set to REALTIME at module load (above Gst.init).
    #
    # We call both set_clock() AND use_clock() for belt-and-suspenders robustness:
    #   set_clock() — distributes the clock to all existing child elements.
    #   use_clock() — sets GstPipeline's internal priv->use_clock = TRUE flag,
    #                 which disables auto-selection when the pipeline enters PLAYING.
    #                 Without this flag, GStreamer may override our clock with the
    #                 "best" clock it finds from elements (e.g. v4l2src's
    #                 USB-oscillator / CLOCK_MONOTONIC clock), causing ~700+ ppm drift.
    pipeline.set_clock(_system_clock)
    try:
        pipeline.use_clock(_system_clock)
        print(f"🕒 Pipeline clock forced via set_clock+use_clock (clock-type={_system_clock.get_property('clock-type')})", file=sys.stderr)
    except AttributeError:
        # Older GStreamer Python bindings may not expose use_clock() — set_clock()
        # and provide-clock=false on v4l2src are sufficient in that case.
        print(f"🕒 Pipeline clock attached via set_clock() (clock-type={_system_clock.get_property('clock-type')}) [use_clock() unavailable]", file=sys.stderr)

    # ── PNG overlay setup ────────────────────────────────────────────────────────
    # Three paths, in order of preference:
    #   A) overlaycomposition: PNG attached as metadata, blended in C, frame stays NV12.
    #   B) cairooverlay: Python draw callback per frame (correct but ~89% of a core).
    #   C) gdkpixbufoverlay (legacy fallback): polls mtime and sets location property.
    overlay_element = None  # kept for the overlay_msg line below

    if use_composition:
        # ── Path A: overlaycomposition + cached GstVideoOverlayComposition ────
        # The expensive part of the old path was never the pixels — it was calling
        # into Python 60x/second.  Here the composition is rebuilt ONLY when the PNG
        # changes (~every 2 s), and the per-frame callback just hands back the cached
        # object; the actual blend happens inside the element, in C, directly on NV12.
        ocomp_el = pipeline.get_by_name("pngoverlay")
        if not ocomp_el:
            print("❌ Could not find overlaycomposition element 'pngoverlay' in pipeline", file=sys.stderr)
            sys.exit(1)

        _comp        = [None]   # cached GstVideoOverlayComposition (or None)
        _comp_mtime  = [0]
        _comp_logged = [None]

        # Rows of fully transparent overlay between two bands of content are
        # still blended if the whole span is sent as one rectangle. Splitting
        # the span into runs costs one extra blend call per run and saves every
        # pixel in the gaps, which is the better trade until the runs get small:
        # a scoreboard with a top bar and a lower third covers ~25% of the frame
        # as two rectangles and ~95% as one.
        #
        # Runs closer together than this are merged, because a blend call has a
        # fixed cost and splitting hair-thin gaps is not worth it.
        COMP_MIN_GAP_ROWS = int(os.environ.get("OVERLAY_COMP_MIN_GAP", "24"))
        # Beyond this, fall back to a single band: many rectangles means the
        # overlay is scattered and the per-call overhead starts to dominate.
        COMP_MAX_RECTS = int(os.environ.get("OVERLAY_COMP_MAX_RECTS", "6"))

        # ── Raw overlay handoff ──────────────────────────────────────────────
        # The renderer can hand us premultiplied BGRA directly instead of a PNG.
        # Encoding a 1920x1080 PNG costs ~142 ms on an N97 and decoding it here
        # costs more; the same pixels as raw bytes cost ~38 ms to produce and
        # nothing to "decode". Same format cairo was producing, so everything
        # downstream is unchanged.
        #
        #   magic "DPOV" | version u8 | format u8 (1 = premultiplied BGRA)
        #   | reserved u16 | width u32le | height u32le | pixels
        RAW_PATH   = png_path + ".bgra" if png_path else ""
        RAW_MAGIC  = b"DPOV"
        RAW_HEADER = 16
        # Touched while we are consuming the raw file, so the renderer knows it
        # can skip writing the PNG. It goes stale on its own if this process
        # dies, and the renderer then resumes writing PNGs for the idle preview.
        RAW_CLAIM  = png_path + ".rawclaim" if png_path else ""
        _claim_touched = [0.0]
        # Set once the raw file has been read successfully. An overlay that is
        # not changing produces no rebuilds, so without this the claim would go
        # stale between redraws and the renderer would start encoding PNGs again
        # for a reader that does not want them.
        _raw_in_use = [False]

        def _read_raw():
            """(data, w, h, stride) from the raw sidecar, or None if unusable."""
            if not RAW_PATH or not os.path.exists(RAW_PATH):
                return None
            try:
                with open(RAW_PATH, "rb") as fh:
                    head = fh.read(RAW_HEADER)
                    if len(head) < RAW_HEADER or head[:4] != RAW_MAGIC:
                        return None
                    if head[4] != 1 or head[5] != 1:   # version, format
                        return None
                    w = int.from_bytes(head[8:12], "little")
                    h = int.from_bytes(head[12:16], "little")
                    if not (0 < w <= 8192 and 0 < h <= 8192):
                        return None
                    data = fh.read(w * h * 4)
                    if len(data) != w * h * 4:
                        return None            # torn write — try again next poll
                return data, w, h, w * 4
            except OSError:
                return None

        def _touch_claim():
            now = time.time()
            if now - _claim_touched[0] < 2.0 or not RAW_CLAIM:
                return
            _claim_touched[0] = now
            try:
                with open(RAW_CLAIM, "a"):
                    os.utime(RAW_CLAIM, None)
            except OSError:
                pass

        def _source_mtime():
            """Newest mtime across whichever overlay file is being written."""
            best = 0
            for pth in (RAW_PATH, png_path):
                try:
                    if pth and os.path.exists(pth):
                        best = max(best, os.path.getmtime(pth))
                except OSError:
                    pass
            return best

        def _content_runs(alpha, w, h):
            """Row ranges [(top, height), ...] that contain any opaque pixel."""
            rows = []
            for y in range(h):
                if alpha[y * w:(y + 1) * w].strip(b"\x00"):
                    rows.append(y)
            if not rows:
                return []
            runs = [[rows[0], rows[0]]]
            for y in rows[1:]:
                if y - runs[-1][1] - 1 <= COMP_MIN_GAP_ROWS:
                    runs[-1][1] = y
                else:
                    runs.append([y, y])
            if len(runs) > COMP_MAX_RECTS:
                runs = [[runs[0][0], runs[-1][1]]]
            return [(a, b - a + 1) for a, b in runs]

        def _build_composition():
            """Decode the PNG and build an overlay composition. Called on mtime change."""
            # Read the mtime BEFORE the contents, and cache that one. If a write
            # lands in between, the file's real mtime ends up newer than what we
            # cached and the next poll rebuilds — whereas caching the mtime after
            # the read could stamp a frame we never saw as already loaded.
            m0 = _source_mtime()
            try:
                raw = _read_raw()
                if raw is not None:
                    data, w, h, stride = raw
                    _raw_in_use[0] = True
                    _touch_claim()
                else:
                    if not os.path.exists(png_path) or os.path.getsize(png_path) < 100:
                        # No overlay file at all: the renderer was stopped, which
                        # is how switching the overlay off takes it off the stream.
                        _comp[0]       = None
                        _comp_mtime[0] = m0
                        return
                    surf   = _cairo.ImageSurface.create_from_png(png_path)
                    w, h   = surf.get_width(), surf.get_height()
                    stride = surf.get_stride()
                    data   = bytes(surf.get_data())

                # Both sources are premultiplied BGRA byte-order on little-endian,
                # so alpha is byte 3 of each pixel either way.
                alpha = data[3::4]
                runs = _content_runs(alpha, w, stride // 4 if stride % 4 == 0 else w)
                if not runs:
                    _comp[0]       = None    # fully transparent — nothing to draw
                    _comp_mtime[0] = m0      # ...and don't decode it again until it changes
                    return

                comp = None
                covered = 0
                for top, bh in runs:
                    rows = data[top * stride : (top + bh) * stride]
                    if stride != w * 4:
                        # GstVideoMeta below assumes the default tightly-packed stride.
                        rows = b"".join(rows[y * stride : y * stride + w * 4] for y in range(bh))
                    buf = Gst.Buffer.new_wrapped(rows)
                    GstVideo.buffer_add_video_meta(
                        buf, GstVideo.VideoFrameFlags.NONE,
                        GstVideo.VideoFormat.BGRA, w, bh)
                    rect = GstVideo.VideoOverlayRectangle.new_raw(
                        buf, 0, top, w, bh,
                        GstVideo.VideoOverlayFormatFlags.PREMULTIPLIED_ALPHA)
                    if comp is None:
                        comp = GstVideo.VideoOverlayComposition.new(rect)
                    else:
                        comp.add_rectangle(rect)
                    covered += bh

                _comp[0]       = comp
                _comp_mtime[0] = m0

                shape = tuple(runs)
                if shape != _comp_logged[0]:
                    _comp_logged[0] = shape
                    pct = 100.0 * covered / max(1, h)
                    where = ", ".join(f"{w}x{bh}@{top}" for top, bh in runs)
                    print(f"🧮 Overlay composition {len(runs)} rect(s) [{where}] — {pct:.0f}% of frame",
                          file=sys.stderr)
            except Exception as exc:
                # Degrade to "no overlay" rather than killing the stream.
                print(f"⚠️  Overlay composition build failed: {exc}", file=sys.stderr)
                _comp[0] = None

        _build_composition()

        def on_ocomp_draw(overlay, sample):
            """Per-frame — must stay trivial. Returns the cached composition."""
            return _comp[0]

        ocomp_el.connect("draw", on_ocomp_draw)
        overlay_element = ocomp_el

        def check_png_update_comp():
            try:
                if _raw_in_use[0]:
                    _touch_claim()        # rate-limited internally to every 2 s
                mtime = _source_mtime()
                if mtime != _comp_mtime[0]:
                    _build_composition()
            except OSError:
                pass
            return True  # keep timer running

        # How often to notice a new overlay. This is a stat() of two paths, so it
        # is close to free, and it is the floor on how quickly a score change
        # reaches the stream: at the old 2000 ms an update could sit for two
        # seconds after the renderer had already produced it.
        GLib.timeout_add(int(os.environ.get("OVERLAY_POLL_INTERVAL_MS", "250")),
                         check_png_update_comp)

    elif has_png_overlay and _CAIRO_OK:
        # ── Path A: cairooverlay + Cairo draw callback ────────────────────────
        pngoverlay_el = pipeline.get_by_name("pngoverlay")
        if not pngoverlay_el:
            print("❌ Could not find cairooverlay element 'pngoverlay' in pipeline", file=sys.stderr)
            sys.exit(1)

        # Shared mutable state (Python list used so the nested functions can write).
        # Assignment via list index is atomic under the GIL, which is sufficient:
        # the GLib main loop thread writes, the GStreamer streaming thread reads.
        _cairo_surface = [None]   # current cairo.ImageSurface for the PNG
        _cairo_mtime   = [0]      # mtime of the PNG when it was last loaded
        _cairo_bbox    = [None]   # (x,y,w,h) band to blend, or None = whole frame
        _bbox_logged   = [None]   # last bbox we logged (throttle: log only on change)

        def _compute_bbox(surface):
            """Vertical bounding band — (x, y, w, h) with full width and clipped
            height — of the overlay's non-transparent pixels. Returns (0,0,0,0)
            when fully transparent (paint nothing), or None to mean 'paint the
            whole frame'.

            Pure-Python and dependency-free: reads the ARGB32 alpha bytes and
            uses C-level bytes.lstrip/rstrip to locate the first and last
            non-transparent rows in a couple of milliseconds. Clips HEIGHT only
            (not width) — a per-column scan would need numpy, and pool
            scoreboards are typically full-width top/bottom banners, so the
            height clip already captures the bulk of the per-frame blend saving.
            Runs on the GLib main-loop thread once per screenshot."""
            try:
                surface.flush()
                w = surface.get_width()
                h = surface.get_height()
                stride = surface.get_stride()
                if w <= 0 or h <= 0 or stride != w * 4:
                    return None  # unexpected layout/padding → full-frame paint
                mv = surface.get_data()
                # Cairo FORMAT_ARGB32 on little-endian x86 stores bytes B,G,R,A,
                # so alpha is every 4th byte starting at offset 3. With stride
                # == w*4 this slice is exactly w*h alpha bytes, row-major.
                alpha = mv[3::4].tobytes()
                head = alpha.lstrip(b"\x00")
                if not head:
                    return (0, 0, 0, 0)             # fully transparent
                first = len(alpha) - len(head)      # first non-zero alpha byte
                last  = len(alpha.rstrip(b"\x00")) - 1
                top    = first // w
                bottom = last // w
                return (0, top, w, bottom - top + 1)
            except Exception as exc:
                print(f"⚠️  Overlay bbox compute failed (full-frame paint): {exc}", file=sys.stderr)
                return None

        def _load_png_surface():
            """Load (or reload) the PNG into a Cairo ImageSurface."""
            try:
                if not os.path.exists(png_path) or os.path.getsize(png_path) < 100:
                    _cairo_surface[0] = None
                    _cairo_bbox[0] = None
                    return
                surf = _cairo.ImageSurface.create_from_png(png_path)
                _cairo_surface[0] = surf
                _cairo_mtime[0] = os.path.getmtime(png_path)
                _cairo_bbox[0] = _compute_bbox(surf)
                # Log only when the band changes — not every screenshot — to keep
                # journald (and the relayed stream log) quiet on the hot path.
                if _cairo_bbox[0] is not None and _cairo_bbox[0] != _bbox_logged[0]:
                    _bbox_logged[0] = _cairo_bbox[0]
                    bx, by, bw, bh = _cairo_bbox[0]
                    pct = 100.0 * (bw * bh) / max(1, surf.get_width() * surf.get_height())
                    print(f"🧮 Overlay bbox {bw}×{bh}@({bx},{by}) — blending {pct:.0f}% of frame per tick", file=sys.stderr)
            except Exception as exc:
                print(f"⚠️  Cairo PNG load failed: {exc}", file=sys.stderr)
                _cairo_surface[0] = None
                _cairo_bbox[0] = None

        _load_png_surface()  # pre-load at startup

        # Track the last-seen canvas size so we only log on change, not every frame.
        _canvas_size = [None]

        def on_png_draw(overlay, cr, timestamp, duration):
            """Draw the PNG surface on every frame (GStreamer streaming thread)."""
            if _cairo_surface[0] is None:
                return

            # Query the TRUE canvas dimensions from the Cairo clip region.
            # This is the actual video frame size at this cairooverlay element —
            # NOT the configured overlay_width/overlay_height, which reflects
            # what the stream *should* be but may differ if the source delivers
            # a different resolution or if caps negotiation doesn't force the
            # prescale to the expected size.
            x1, y1, x2, y2 = cr.clip_extents()
            canvas_w = int(x2 - x1)
            canvas_h = int(y2 - y1)

            if _canvas_size[0] != (canvas_w, canvas_h):
                _canvas_size[0] = (canvas_w, canvas_h)
                png_w = _cairo_surface[0].get_width()
                png_h = _cairo_surface[0].get_height()
                # Also log device-space extents to detect any coordinate transform.
                dx1, dy1 = cr.user_to_device(x1, y1)
                dx2, dy2 = cr.user_to_device(x2, y2)
                dev_w = int(dx2 - dx1)
                dev_h = int(dy2 - dy1)
                print(
                    f"🖼️  cairooverlay canvas: {canvas_w}×{canvas_h} (user)  "
                    f"{dev_w}×{dev_h} (device)  "
                    f"PNG: {png_w}×{png_h}  "
                    f"configured: {overlay_width}×{overlay_height}",
                    file=sys.stderr
                )

            png_w = _cairo_surface[0].get_width()
            png_h = _cairo_surface[0].get_height()
            if png_w != canvas_w or png_h != canvas_h:
                # Size mismatch (e.g. Puppeteer DPR > 1 screenshot, or a pipeline
                # resolution mismatch): scale the PNG to fill the canvas and paint
                # the whole thing — the bbox is in unscaled PNG coordinates so we
                # don't try to clip in this (rare) path.
                cr.scale(canvas_w / png_w, canvas_h / png_h)
                cr.set_source_surface(_cairo_surface[0], 0, 0)
                cr.paint()
            else:
                # 1:1 (the normal case) — blend ONLY the non-transparent bounding
                # box computed at load time, not the whole frame. A corner/banner
                # scoreboard covers a fraction of 1920×1080, so clipping the paint
                # to its bbox cuts this per-frame software alpha-blend (the hot
                # queue0:src thread on the N97) proportionally. Falls back to a
                # full paint when bbox is None (numpy missing / compute failed).
                bbox = _cairo_bbox[0]
                if bbox is not None and (bbox[2] == 0 or bbox[3] == 0):
                    return  # fully transparent overlay — nothing to blend
                cr.set_source_surface(_cairo_surface[0], 0, 0)
                if bbox is not None:
                    cr.rectangle(bbox[0], bbox[1], bbox[2], bbox[3])
                    cr.clip()
                cr.paint()

        pngoverlay_el.connect("draw", on_png_draw)
        overlay_element = pngoverlay_el  # so overlay_msg below is correct

        def check_png_update():
            """Poll PNG mtime every 2 s and reload when Puppeteer writes a new frame."""
            try:
                mtime = os.path.getmtime(png_path) if os.path.exists(png_path) else 0
                if mtime != _cairo_mtime[0]:
                    _load_png_surface()
            except OSError:
                pass
            return True  # keep timer running

        GLib.timeout_add(2000, check_png_update)

    elif has_png_overlay:
        # ── Path B: legacy gdkpixbufoverlay (pycairo not installed) ──────────
        overlay_element = pipeline.get_by_name("overlay")
        if not overlay_element:
            print("❌ Could not find gdkpixbufoverlay element 'overlay' in pipeline", file=sys.stderr)
            sys.exit(1)

        last_mtime = 0
        try:
            last_mtime = os.path.getmtime(png_path)
        except OSError:
            pass

        def check_png_update():
            nonlocal last_mtime
            try:
                current_mtime = os.path.getmtime(png_path)
                if current_mtime != last_mtime:
                    last_mtime = current_mtime
                    overlay_element.set_property("location", png_path)
                    print(f"🔄 Overlay PNG reloaded (mtime changed)", file=sys.stderr)
            except OSError:
                pass
            return True

        GLib.timeout_add(2000, check_png_update)

    # Handle pipeline messages
    bus = pipeline.get_bus()
    bus.add_signal_watch()

    loop = GLib.MainLoop()
    _hdmi_dead = [False]          # set when the HDMI tap failed; keeps the gate shut

    def on_message(bus, message):
        t = message.type
        if t == Gst.MessageType.EOS:
            print("🛑 End of stream", file=sys.stderr)
            loop.quit()
        elif t == Gst.MessageType.ERROR:
            err, debug = message.parse_error()
            # The HDMI tap must never take the stream down.  shmsink posts an
            # error from its control thread when a reader misbehaves (e.g. one
            # that connects and drops before the handshake), after which it
            # serves no more readers — shut the tap and keep streaming.
            src_name = message.src.get_name() if message.src else ''
            if src_name.startswith('hdmi_'):
                print(f"⚠️  HDMI tap failed ({src_name}: {err.message}) — tap closed, "
                      f"stream unaffected; HDMI returns on the next stream restart", file=sys.stderr)
                _v = pipeline.get_by_name('hdmi_valve')
                if _v is not None:
                    _v.set_property('drop', True)
                _hdmi_dead[0] = True
                return
            print(f"❌ GStreamer error: {err.message}", file=sys.stderr)
            if debug:
                print(f"   Debug: {debug}", file=sys.stderr)
            loop.quit()
        elif t == Gst.MessageType.STATE_CHANGED:
            if message.src == pipeline:
                old, new, pending = message.parse_state_changed()
                print(f"Pipeline state: {old.value_nick} → {new.value_nick}", file=sys.stderr)

    bus.connect("message", on_message)

    # ── A/V sync ────────────────────────────────────────────────────────────
    # Installed before PLAYING on purpose: the announcement has to see the
    # FIRST frame the muxer gets, and with a fast encoder that frame can be
    # through before a probe added afterwards exists. Both read the clock and
    # the base time lazily, so neither needs the pipeline running yet.
    #
    # Two independent pieces, both only meaningful for the hybrid split (video
    # here, ALSA audio in ffmpeg):
    #   • the anchor keeps this branch's timestamps on the wall clock's rate
    #   • the announcement tells streamController where the timeline starts
    # A source that is not a local camera (RTSP, RTMP, NDI) carries timestamps
    # from the far end, so there is no capture latency of ours to measure —
    # the announcement still applies, and is what lines the ALSA input up.
    avsync_anchor = None
    if not _AVSYNC_LEGACY:
        _vsrc = pipeline.get_by_name("vsrc")
        if _vsrc is not None:
            _vpad = _vsrc.get_static_pad("src")
            if _vpad is not None:
                avsync_anchor = _CaptureClockAnchor(pipeline, _vpad)
                GLib.timeout_add_seconds(1, lambda: (avsync_anchor.tick(), True)[1])
                print("🕒 A/V sync — video stamped with capture time (AVSYNC_LEGACY=1 to disable)",
                      file=sys.stderr)
        _announce_first_mux_frame(pipeline)
    else:
        print("🕒 A/V sync — AVSYNC_LEGACY=1: timestamps left to ffmpeg's stamp-at-read",
              file=sys.stderr)

    # Start pipeline
    ret = pipeline.set_state(Gst.State.PLAYING)
    if ret == Gst.StateChangeReturn.FAILURE:
        print("❌ Failed to start pipeline", file=sys.stderr)
        # Check bus for the actual error message
        bus = pipeline.get_bus()
        msg = bus.timed_pop_filtered(5 * Gst.SECOND, Gst.MessageType.ERROR)
        if msg:
            err, debug = msg.parse_error()
            print(f"   Error: {err.message}", file=sys.stderr)
            if debug:
                print(f"   Debug: {debug}", file=sys.stderr)
        pipeline.set_state(Gst.State.NULL)
        sys.exit(1)

    overlay_msg = " (overlay auto-reloads on PNG change)" if overlay_element else ""
    print(f"✅ Pipeline started{overlay_msg} [CLOCK_REALTIME — no long-term A/V drift]", file=sys.stderr)

    # Take the music filter's look-ahead off the two chains built from the
    # pipeline string (the dynamic ones do it as they are built).
    for _mf in ("alsa_musicfilter", "ndi_musicfilter"):
        _music_filter_compensate(pipeline, _mf)

    # ── Verify the pipeline is using our CLOCK_REALTIME clock after PLAYING ──
    # GStreamer re-evaluates clock selection when transitioning to PLAYING.
    # If any element snuck in a different clock, catch it here and re-force ours.
    _actual_clock = pipeline.get_clock()
    if _actual_clock is None:
        print("⚠️  pipeline.get_clock() returned None — clock not yet distributed", file=sys.stderr)
    elif _actual_clock != _system_clock:
        _actual_type = _actual_clock.get_property("clock-type") if hasattr(_actual_clock, "get_property") else "unknown"
        print(f"⚠️  Clock overridden by pipeline! Got clock-type={_actual_type} — forcing back to CLOCK_REALTIME", file=sys.stderr)
        pipeline.set_clock(_system_clock)
        try:
            pipeline.use_clock(_system_clock)
        except AttributeError:
            pass
    else:
        print(f"✅ Clock verified post-PLAYING: pipeline is using our CLOCK_REALTIME system clock", file=sys.stderr)

    # ── Preview encoder gating: viewer-count probe + MediaMTX poller ───────
    # See the tuning/rationale block where preview_gating_enabled is defined.
    # Only active for software-encoded previews (e.g. Intel N97); hardware
    # previews skip this and always run at full rate.
    if preview_gating_enabled:
        _preview_q = pipeline.get_by_name("preview_q")
        if _preview_q is not None:
            _pq_srcpad = _preview_q.get_static_pad("src")

            def _preview_gate_probe(pad, info):
                # Viewer(s) connected → pass every buffer (videorate caps to 15fps).
                if _preview_viewers[0] > 0:
                    return Gst.PadProbeReturn.OK
                # Idle → pass ~1 frame every PREVIEW_KEEPALIVE_SEC (keeps the RTMP
                # publisher alive in MediaMTX), drop the rest so the software
                # encoder/scale/convert downstream run at ~0.5fps instead of 15fps.
                now = time.monotonic()
                if now - _preview_idle_last_pass[0] >= PREVIEW_KEEPALIVE_SEC:
                    _preview_idle_last_pass[0] = now
                    return Gst.PadProbeReturn.OK
                return Gst.PadProbeReturn.DROP

            _pq_srcpad.add_probe(Gst.PadProbeType.BUFFER, _preview_gate_probe)

            def _preview_viewer_poller():
                api_url = f"http://127.0.0.1:9997/v3/paths/get/{preview_path_name}"
                # The API needs the app's per-run token (mediamtxApi.js), which
                # arrives in our environment from streamController.
                import base64
                _api_req = urllib.request.Request(api_url, headers={
                    "Authorization": "Basic " + base64.b64encode(
                        ("dpapp:" + os.environ.get("DP_MEDIAMTX_API_TOKEN", "")).encode()).decode(),
                })
                while True:
                    n = 0
                    try:
                        with urllib.request.urlopen(_api_req, timeout=1.5) as resp:
                            data = json.load(resp)
                        n = len(data.get("readers") or [])
                    except Exception:
                        # Path not yet published, MediaMTX down, or transient
                        # error → treat as idle (safe default: saves CPU).
                        n = 0
                    prev = _preview_viewers[0]
                    _preview_viewers[0] = n
                    if n > 0 and prev == 0:
                        print(f"👁️  Preview viewer(s) connected ({n}) — preview encoder at full 15fps", file=sys.stderr)
                    elif n == 0 and prev > 0:
                        print("💤 No preview viewers — preview encoder throttled to keepalive rate", file=sys.stderr)
                    time.sleep(PREVIEW_POLL_SEC)

            threading.Thread(target=_preview_viewer_poller,
                             name="preview-viewer-poller", daemon=True).start()
            print(f"🎛️  Preview gating enabled (path='{preview_path_name}', keepalive={PREVIEW_KEEPALIVE_SEC}s, poll={PREVIEW_POLL_SEC}s)", file=sys.stderr)
        else:
            print("⚠️  Preview gating: 'preview_q' element not found — preview runs at full rate", file=sys.stderr)

    # ── HDMI tap gate ─────────────────────────────────────────────────────
    # Opens the valve while hdmi-output.py wants this camera (<socket>.want
    # exists).  Polled once a second on the main loop — no per-frame Python.
    if hdmi_tap_str:
        _hdmi_valve = pipeline.get_by_name("hdmi_valve")
        _hdmi_want  = hdmi_tap_socket + '.want'
        _hdmi_open  = [False]

        def _hdmi_gate():
            want = os.path.exists(_hdmi_want) and not _hdmi_dead[0]
            if want != _hdmi_open[0]:
                _hdmi_open[0] = want
                _hdmi_valve.set_property("drop", not want)
                print(f"🖥️  HDMI tap {'open' if want else 'closed'} ({hdmi_tap_socket})", file=sys.stderr)
            return True

        if _hdmi_valve is not None:
            _hdmi_gate()
            GLib.timeout_add_seconds(1, _hdmi_gate)
            print(f"🖥️  HDMI tap ready on {hdmi_tap_socket}", file=sys.stderr)

    # ── Periodic drift monitor ────────────────────────────────────────────
    # Every 60 s, logs THREE independent drift measurements:
    #
    #  1. Running-time drift (PRIMARY) — clock.get_time() - pipeline.get_base_time()
    #     This reads the pipeline's TRUE running time directly from the clock,
    #     bypassing query_position() entirely.  It is immune to the alsasrc
    #     sample-counter artifact (see below).  Should be ≈0 when CLOCK_REALTIME.
    #
    #  2. query_position drift (SECONDARY / DIAGNOSTIC) — reports what GStreamer
    #     considers the pipeline's "current position".  For video-only pipelines
    #     this matches running-time.  For pipelines that contain alsasrc, GStreamer
    #     routes the position query through the audio branch: alsasrc tracks its
    #     position by counting captured samples from the USB audio oscillator.
    #     That oscillator runs ~715 ppm fast, so query_position returns an inflated
    #     value — but the actual audio PTS in the stream are still REALTIME-based
    #     (assigned by do-timestamp=true from the pipeline clock), so the stream
    #     is fine.  Non-zero here with zero running-time drift = monitoring artifact.
    #
    #  3. Clock vs wall — raw clock value vs time.time()*1e9.
    #     CLOCK_REALTIME: delta ≈ 0 ✅.  CLOCK_MONOTONIC: huge negative ⚠️.
    _start_wall = time.time()

    def _log_drift():
        wall_elapsed = time.time() - _start_wall
        if wall_elapsed <= 0:
            return True

        active_clock = pipeline.get_clock()
        clock_vs_wall = ""
        rt_str        = ""

        if active_clock:
            clock_ns = active_clock.get_time()
            wall_ns  = int(time.time() * 1e9)
            ck_delta_s = (clock_ns - wall_ns) / 1e9

            # ── Primary: running_time = clock_now - base_time ─────────────────
            # Reads directly from the pipeline clock — unaffected by element
            # position counters (e.g. alsasrc USB oscillator sample counting).
            base_time = pipeline.get_base_time()
            if base_time > 0 and clock_ns >= base_time:
                rt_ns    = clock_ns - base_time
                rt_s     = rt_ns / 1e9
                rt_drift = rt_s - wall_elapsed
                rt_ppm   = rt_drift / wall_elapsed * 1e6
                rt_str   = f"rt={rt_s:.3f}s Δ{rt_drift:+.3f}s ({rt_ppm:+.1f} ppm)"

            # ── Clock type sanity check ───────────────────────────────────────
            if abs(ck_delta_s) < 120:
                clock_vs_wall = f"[clock≈wall Δ{ck_delta_s:+.3f}s ✅]"
            else:
                clock_vs_wall = f"[clock≠wall Δ{ck_delta_s:+.0f}s ⚠️ MONOTONIC?]"

        # ── Secondary: query_position (may reflect alsasrc USB oscillator) ─────
        _ok, position = pipeline.query_position(Gst.Format.TIME)
        pos_str = ""
        if _ok and position >= 0:
            gst_s    = position / 1e9
            pos_drift = gst_s - wall_elapsed
            pos_ppm  = pos_drift / wall_elapsed * 1e6
            pos_str  = f"  pos={gst_s:.3f}s Δ{pos_drift:+.3f}s ({pos_ppm:+.1f} ppm)"

        avsync_str = f"  {avsync_anchor.status()}" if avsync_anchor else ""

        print(
            f"🕒 Drift check — Wall: {wall_elapsed:.3f}s  "
            f"{rt_str}{pos_str}{avsync_str}  {clock_vs_wall}",
            file=sys.stderr,
        )
        return True  # keep timer running

    GLib.timeout_add_seconds(60, _log_drift)

    try:
        loop.run()
    except KeyboardInterrupt:
        print("\n🛑 Interrupted", file=sys.stderr)
    finally:
        pipeline.set_state(Gst.State.NULL)

if __name__ == "__main__":
    main()

