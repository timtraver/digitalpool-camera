#!/usr/bin/env python3
"""dp-clock-sync — set the clock on a box whose time service never tries.

Installed as /usr/local/sbin/dp-clock-sync by migrations/0040-clock-sync.sh and
run as root by dp-clock-sync.timer (20 s after boot, then every 15 min) and by
a NetworkManager dispatcher hook whenever a network comes up.

Why it exists (2026-12-27):
  * systemd-timesyncd only asks a time server when systemd-networkd says the
    box is online. networkd manages Ethernet; WiFi belongs to NetworkManager
    and networkd ignores it. So on WiFi alone networkd reports "offline" and
    timesyncd never sends a packet: f014 (WiFi-only at Harrah's) ran 25 days
    with zero NTP packets and drifted 108 s.
  * These boards' hardware clocks do not keep time unplugged, so a box starts
    at the last time it saved. 4704 sat at "Dec 20" for a week, rejected
    vpn.digitalpool.com's certificate (renewed Dec 25) as not yet valid, lost
    NetBird and reported itself offline.

What it does, only while timedatectl says the clock is NOT synchronised:
  1. Asks several NTP servers directly (UDP 123), whatever networkd thinks.
  2. If none answers (networks that block NTP), reads the Date header of a
     plain-HTTP response, which needs no certificate and so no correct clock.
  3. Steps the clock when it is off, then saves it to the hardware clock and
     timesyncd's timestamp file so the next boot starts closer.

Streams take their timing from the wall clock (the audio ffmpeg aligns to it
with an absolute -itsoffset), so a step under a live stream knocks A/V sync.
While a stream runs it steps only errors big enough to break HTTPS (> 30 s);
smaller drift waits for the stream to stop. Idle, anything over 1 s (NTP) or
5 s (HTTP, which only has whole seconds) is corrected.

Never fails its unit: every problem is logged and it exits 0.
"""
import email.utils
import os
import socket
import statistics
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request

NTP_SERVERS = ["ntp.ubuntu.com", "time.google.com", "time.cloudflare.com", "pool.ntp.org"]
HTTP_SOURCES = ["http://www.google.com/generate_204", "http://cloudflare.com/cdn-cgi/trace"]
NTP_EPOCH_DELTA = 2208988800          # 1900-01-01 → 1970-01-01
STEP_IDLE_NTP_S = 1.0
STEP_IDLE_HTTP_S = 5.0
STEP_STREAMING_S = 30.0
TIMESYNC_STAMP = "/var/lib/systemd/timesync/clock"


def log(msg):
    print(msg, flush=True)


def clock_synchronised():
    try:
        out = subprocess.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"],
                             capture_output=True, text=True, timeout=5).stdout.strip()
        return out == "yes"
    except Exception:
        return False


def streaming():
    """A live stream runs gst-overlay-pipeline.py; the idle preview is gst-idle-preview.py."""
    try:
        return subprocess.run(["pgrep", "-f", "gst-overlay-pipeline.py"],
                              capture_output=True, timeout=5).returncode == 0
    except Exception:
        return True          # unsure: be careful


def _ntp_time(sec, frac):
    return sec - NTP_EPOCH_DELTA + frac / 2**32


def sntp_offset(host, timeout=2.0):
    """(offset, delay) in seconds from one SNTP exchange, or raises."""
    family, socktype, proto, _, addr = socket.getaddrinfo(host, 123, type=socket.SOCK_DGRAM)[0]
    with socket.socket(family, socktype, proto) as s:
        s.settimeout(timeout)
        packet = bytearray(48)
        packet[0] = 0x23                      # LI 0, version 4, mode 3 (client)
        t1 = time.time()
        s.sendto(bytes(packet), addr)
        data, _ = s.recvfrom(512)
        t4 = time.time()
    if len(data) < 48:
        raise ValueError("short reply")
    mode, stratum = data[0] & 0x7, data[1]
    if mode != 4 or not 1 <= stratum <= 15:
        raise ValueError(f"bad reply (mode {mode}, stratum {stratum})")
    t2 = _ntp_time(*struct.unpack("!II", data[32:40]))
    t3 = _ntp_time(*struct.unpack("!II", data[40:48]))
    return ((t2 - t1) + (t3 - t4)) / 2, (t4 - t1) - (t3 - t2)


def http_offset(url, timeout=5.0):
    """Offset from an HTTP Date header (whole seconds, so +0.5 s mid-point)."""
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "dp-clock-sync"})
    t1 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            date = resp.headers.get("Date")
    except urllib.error.HTTPError as e:
        # A 404 or 405 to a HEAD still carries the server's Date.
        date = e.headers.get("Date") if e.headers else None
    t4 = time.time()
    if not date:
        raise ValueError("no Date header")
    server = email.utils.parsedate_to_datetime(date).timestamp() + 0.5
    return server - (t1 + t4) / 2


def measure():
    """(offset, source, threshold_idle) or (None, None, None)."""
    offsets = []
    for host in NTP_SERVERS:
        try:
            off, delay = sntp_offset(host)
            if delay < 1.0:
                offsets.append(off)
                log(f"ntp {host}: offset {off:+.3f} s (delay {delay * 1000:.0f} ms)")
            else:
                log(f"ntp {host}: ignored, delay {delay:.2f} s")
        except Exception as e:
            log(f"ntp {host}: {type(e).__name__}: {e}")
    if offsets:
        return statistics.median(offsets), f"ntp ({len(offsets)} server{'s' if len(offsets) > 1 else ''})", STEP_IDLE_NTP_S

    for url in HTTP_SOURCES:
        try:
            off = http_offset(url)
            log(f"http {url}: offset {off:+.1f} s")
            return off, f"http Date ({url})", STEP_IDLE_HTTP_S
        except Exception as e:
            log(f"http {url}: {type(e).__name__}: {e}")
    return None, None, None


def step(offset):
    target = time.time() + offset
    time.clock_settime(time.CLOCK_REALTIME, target)
    try:
        subprocess.run(["hwclock", "--systohc", "--utc"], capture_output=True, timeout=10)
    except Exception as e:
        log(f"hwclock: {e}")
    try:
        if os.path.exists(TIMESYNC_STAMP):
            os.utime(TIMESYNC_STAMP)
    except Exception as e:
        log(f"timesync stamp: {e}")


def main():
    if clock_synchronised():
        return 0
    offset, source, idle_threshold = measure()
    if offset is None:
        log("no time source answered — clock left as it is")
        return 0
    live = streaming()
    threshold = STEP_STREAMING_S if live else idle_threshold
    if abs(offset) <= threshold:
        log(f"clock off by {offset:+.3f} s via {source}: within {threshold:g} s"
            f"{' (a stream is live)' if live else ''} — left as it is")
        return 0
    before = time.strftime("%Y-%m-%d %H:%M:%S %Z")
    step(offset)
    log(f"clock stepped {offset:+.3f} s via {source}: {before} → {time.strftime('%Y-%m-%d %H:%M:%S %Z')}"
        f"{' (stream live; error was large enough to break HTTPS)' if live else ''}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:      # never fail the unit
        log(f"dp-clock-sync failed: {type(e).__name__}: {e}")
        sys.exit(0)
