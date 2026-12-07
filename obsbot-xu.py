#!/usr/bin/env python3
"""
OBSBOT vendor controls over the camera's UVC extension unit.

v4l2-ctl cannot do this. The AI tracking mode, auto-sleep and the rest live
behind a vendor-specific UVC Extension Unit (bUnitID 2, GUID
{9a1e7291-6843-4683-6d92-39bc7906ee49}) that the kernel does not map to any
V4L2 control. We talk to it directly with UVCIOC_CTRL_QUERY on the capture
node, which needs nothing beyond the `video` group the service already runs in.

Wire format (written independently from the public protocol notes of
github.com/cgevans/tiny2 and github.com/lxman/obsbot-mcp; verified on a
Tiny 2 Lite, 3564:fef9):

  selector 6, 60 bytes, zero padded
    SET  [tag, len, value...]          simple tagged settings
    GET  status block:
           0x09  device status (1 run, 3 sleep, 4 privacy)
           0x0a  auto-sleep seconds, int16 LE (0 = never)
           0x18 / 0x1c  AI mode code (m, n); (0, 0) = no tracking
  selector 2, 60 bytes: checksummed frames (only used here to wake the camera)
    0xAA, flags, seq u16, 12 u16, hdrCRC u16, sender 0x0A, receiver, cmd u16,
    [len u16, payloadCRC u16, payload]   CRC-16/USB, little-endian throughout

Usage:
  obsbot-xu.py identify <device>   is this an OBSBOT, and which one
  obsbot-xu.py status   <device>   identify + decoded status block
  obsbot-xu.py apply    <device>   full policy (boot / reconnect): wake if
                                   asleep, AI off now and at power-on, never
                                   auto-sleep, no sleeping without a stream
  obsbot-xu.py enforce  <device>   cheap periodic check: re-fix only what has
                                   drifted (AI mode, auto-sleep, asleep)
  obsbot-xu.py zoom     <device> <0-100>
                                   set zoom and re-send until the camera has
                                   really applied it (see zoom_to)

Always prints one JSON object on stdout. Exit 0 on success (including "not an
OBSBOT", which reports obsbot:false), 1 on error.
"""
import ctypes
import fcntl
import json
import os
import sys
import time

VENDOR_ID = "3564"
# Models whose selector-6 layout has been verified. Other OBSBOT models are
# recognised and reported, but left alone: the same tag could mean something
# else on different firmware.
VERIFIED_PRODUCTS = {
    "fef8": "OBSBOT Tiny 2",
    "fef9": "OBSBOT Tiny 2 Lite",
}
# The extension unit GUID as it appears in the raw USB descriptors.
XU_GUID_RAW = bytes([0x91, 0x72, 0x1E, 0x9A, 0x43, 0x68, 0x83, 0x46,
                     0x6D, 0x92, 0x39, 0xBC, 0x79, 0x06, 0xEE, 0x49])

XU_UNIT = 2
SEL_FRAME = 2
SEL_COMMAND = 6
FRAME_LEN = 60

TAG_SUSPEND_TIME = 0x0B
TAG_NO_SLEEP_WITHOUT_STREAM = 0x12
TAG_AI_MODE = 0x16
TAG_BOOT_AI_MODE = 0x19

AI_MODES = {
    (0, 0): "off", (2, 0): "normal", (2, 1): "upper-body", (2, 2): "close-up",
    (2, 3): "headless", (2, 4): "lower-body", (5, 0): "desk",
    (4, 0): "whiteboard", (3, 0): "hand", (1, 0): "group",
}
DEV_STATUS = {1: "run", 3: "sleep", 4: "privacy"}

UVC_GET_CUR, UVC_SET_CUR, UVC_GET_LEN = 0x81, 0x01, 0x85
UVCIOC_CTRL_QUERY = 0xC0107521  # _IOWR('u', 0x21, struct uvc_xu_control_query)


class _Query(ctypes.Structure):
    _fields_ = [("unit", ctypes.c_uint8), ("selector", ctypes.c_uint8),
                ("query", ctypes.c_uint8), ("size", ctypes.c_uint16),
                ("data", ctypes.c_void_p)]


def _xu(fd, selector, query, data):
    buf = (ctypes.c_uint8 * len(data))(*data)
    q = _Query(XU_UNIT, selector, query, len(data),
               ctypes.cast(buf, ctypes.c_void_p).value)
    fcntl.ioctl(fd, UVCIOC_CTRL_QUERY, q)
    return bytes(buf)


def _usb_dir(device):
    """The sysfs USB *device* directory behind a /dev/videoN node."""
    node = os.path.basename(os.path.realpath(device))
    d = os.path.realpath(f"/sys/class/video4linux/{node}/device")
    # .../usbX/X-Y/X-Y:1.0 -> the interface; its parent has idVendor.
    for cand in (d, os.path.dirname(d)):
        if os.path.exists(os.path.join(cand, "idVendor")):
            return cand
    return None


def _read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        return b""


def identify(device):
    usb = _usb_dir(device)
    if not usb:
        return {"obsbot": False, "reason": "no USB device behind node"}
    vendor = _read(os.path.join(usb, "idVendor")).decode().strip()
    product = _read(os.path.join(usb, "idProduct")).decode().strip()
    name = _read(os.path.join(usb, "product")).decode(errors="replace").strip()
    if vendor != VENDOR_ID:
        return {"obsbot": False, "usbId": f"{vendor}:{product}", "name": name}
    has_xu = XU_GUID_RAW in _read(os.path.join(usb, "descriptors"))
    return {
        "obsbot": True,
        "usbId": f"{vendor}:{product}",
        "model": VERIFIED_PRODUCTS.get(product) or name or "OBSBOT (unknown model)",
        "hasVendorControls": has_xu,
        "supported": has_xu and product in VERIFIED_PRODUCTS,
    }


def _status(fd):
    b = _xu(fd, SEL_COMMAND, UVC_GET_CUR, bytes(FRAME_LEN))
    code = (b[0x18], b[0x1C])
    return {
        "aiMode": AI_MODES.get(code, f"unknown({code[0]},{code[1]})"),
        "aiCode": list(code),
        "device": DEV_STATUS.get(b[0x09], f"unknown({b[0x09]})"),
        "autoSleepSecs": int.from_bytes(b[0x0A:0x0C], "little", signed=True),
        "hdr": bool(b[0x06]),
        "faceAutoExposure": bool(b[0x07]),
    }


def _send(fd, *cmd):
    _xu(fd, SEL_COMMAND, UVC_SET_CUR, bytes(cmd) + bytes(FRAME_LEN - len(cmd)))


def crc16_usb(data):
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc ^ 0xFFFF


def build_frame(seq, cmd, receiver, payload):
    f = bytearray(FRAME_LEN)
    f[0], f[1] = 0xAA, 0x25
    f[2:4] = seq.to_bytes(2, "little")
    f[4:6] = (12).to_bytes(2, "little")
    f[8], f[9] = 0x0A, receiver
    f[10:12] = cmd.to_bytes(2, "little")
    f[6:8] = crc16_usb(f[:12]).to_bytes(2, "little")
    if payload:
        n = len(payload)
        f[12:14] = n.to_bytes(2, "little")
        f[16:16 + n] = payload
        f[14:16] = crc16_usb(f[12:16 + n]).to_bytes(2, "little")
    return bytes(f)


CAM_SET_DEV_STATUS = 0xA0C2
RECV_CAMERA = 0x02


def _wake(fd, timeout=4.0):
    """Wake from auto-sleep. Asleep, the camera ignores most settings."""
    seq = int(time.time() * 1000) & 0xFFFF
    _xu(fd, SEL_FRAME, UVC_SET_CUR,
        build_frame(seq, CAM_SET_DEV_STATUS, RECV_CAMERA, (0).to_bytes(4, "little")))
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.2)
        if _status(fd)["device"] != "sleep":
            time.sleep(0.5)  # firmware still drops commands for a moment
            return True
    return False


V4L2_CID_ZOOM_ABSOLUTE = 0x009A090D
VIDIOC_S_CTRL = 0xC008561C  # _IOWR('V', 28, struct v4l2_control)


def _zoom_now(fd):
    """The zoom the camera has actually applied, in zoom_absolute units."""
    b = _xu(fd, SEL_COMMAND, UVC_GET_CUR, bytes(FRAME_LEN))
    return int.from_bytes(b[0x04:0x06], "little")


def _set_zoom(fd, value):
    fcntl.ioctl(fd, VIDIOC_S_CTRL, (V4L2_CID_ZOOM_ABSOLUTE).to_bytes(4, "little")
                + int(value).to_bytes(4, "little", signed=True))


def zoom_to(fd, target, per_try=2.2):
    """
    Set zoom and make sure it lands.

    The Tiny 2 Lite (firmware 6.2.8.1) silently drops some zoom requests — over
    V4L2 and the vendor SDK alike: the picture does not move, and the status
    block reports 100. Which request is dropped is not a fixed set of values
    (0 -> 25 failed three times running, then took on the fourth). The status
    block's zoom does match the picture (checked against preview frames), so
    watch it and send again until it arrives; on the third try go via a
    neighbouring value first, which unsticks the cases a plain resend doesn't.
    """
    history = []
    for attempt in range(1, 5):
        if attempt == 3:
            _set_zoom(fd, target + 1 if target < 100 else target - 1)
            time.sleep(0.6)
        _set_zoom(fd, target)
        deadline = time.time() + per_try
        at_100 = 0
        z = None
        while time.time() < deadline:
            time.sleep(0.15)
            z = _zoom_now(fd)
            if z == target:
                history.append(z)
                return {"ok": True, "target": target, "final": z, "attempts": attempt, "seen": history}
            # A dropped request shows up as a steady 100. A real move from 100
            # downwards leaves 100 within a couple of polls.
            at_100 = at_100 + 1 if (z == 100 and target != 100) else 0
            if at_100 >= 4:
                break
        history.append(z)
    return {"ok": False, "target": target, "final": z, "attempts": 4, "seen": history}


def _self_test():
    # Golden wake frame captured from hardware (published by cgevans/tiny2).
    want = bytes([0xAA, 0x25, 0xA5, 0x00, 0x0C, 0x00, 0x5F, 0xEF, 0x0A, 0x02,
                  0xC2, 0xA0, 0x04, 0x00, 0xBE, 0x07, 0x00, 0x00, 0x00, 0x00])
    got = build_frame(0xA5, CAM_SET_DEV_STATUS, RECV_CAMERA, bytes(4))
    assert got[:20] == want and not any(got[20:]), got.hex()


def run(action, device):
    info = identify(device)
    out = {"device": device, **info}
    if not info["obsbot"] or action == "identify":
        return out
    if not info["hasVendorControls"]:
        out["note"] = "no vendor extension unit on this model"
        return out

    fd = os.open(device, os.O_RDWR | os.O_NONBLOCK)
    try:
        before = _status(fd)
        out["status"] = before
        if action == "status" or not info["supported"]:
            if action != "status":
                out["note"] = "model not verified — settings left alone"
            return out

        changed = []
        if before["device"] == "sleep":
            changed.append("woke" if _wake(fd) else "wake-failed")

        cur = _status(fd)
        full = action == "apply"
        if full or cur["aiCode"] != [0, 0]:
            _send(fd, TAG_AI_MODE, 0x02, 0x00, 0x00)
            if cur["aiCode"] != [0, 0]:
                changed.append(f"ai {cur['aiMode']}->off")
        if full or cur["autoSleepSecs"] != 0:
            _send(fd, TAG_SUSPEND_TIME, 0x02, 0x00, 0x00)
            if cur["autoSleepSecs"] != 0:
                changed.append(f"auto-sleep {cur['autoSleepSecs']}s->never")
        if full:
            # Neither shows in the status block, so they are only (re)written
            # on a full apply — once per boot or reconnect, not every minute,
            # since the power-on mode is kept in the camera's flash.
            _send(fd, TAG_BOOT_AI_MODE, 0x02, 0x00, 0x00)
            _send(fd, TAG_NO_SLEEP_WITHOUT_STREAM, 0x01, 0x01)

        time.sleep(0.3)
        after = _status(fd)
        out["status"] = after
        out["changed"] = changed
        out["ok"] = after["aiCode"] == [0, 0] and after["autoSleepSecs"] == 0 \
            and after["device"] != "sleep"
        return out
    finally:
        os.close(fd)


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "selftest":
        _self_test()
        print(json.dumps({"selftest": "ok"}))
        return 0
    if len(sys.argv) == 4 and sys.argv[1] == "zoom":
        try:
            info = identify(sys.argv[2])
            if not info.get("supported"):
                print(json.dumps({"device": sys.argv[2], "error": "not a supported OBSBOT"}))
                return 1
            fd = os.open(sys.argv[2], os.O_RDWR | os.O_NONBLOCK)
            try:
                print(json.dumps(zoom_to(fd, max(0, min(100, int(sys.argv[3]))))))
            finally:
                os.close(fd)
            return 0
        except Exception as e:  # noqa: BLE001
            print(json.dumps({"device": sys.argv[2], "error": f"{type(e).__name__}: {e}"}))
            return 1
    if len(sys.argv) != 3 or sys.argv[1] not in ("identify", "status", "apply", "enforce"):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        print(json.dumps(run(sys.argv[1], sys.argv[2])))
        return 0
    except Exception as e:  # noqa: BLE001 — report, never crash the caller
        print(json.dumps({"device": sys.argv[2], "error": f"{type(e).__name__}: {e}"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
