#!/usr/bin/env bash
# 0034-keep-shm-on-logout.sh — stop logging out from deleting the app's overlay.
#
# systemd-logind's RemoveIPC (default yes) deletes every file a user owns in
# /dev/shm when that user's last login session ends. The app runs as `dp` and
# keeps its overlay frames there (/dev/shm/graphics-overlay[-2].png and .bgra),
# and `dp` is also the account people SSH in as. So every SSH login to a box
# that ended while nobody else was logged in took the overlay off the stream
# until the renderer noticed, up to ~20 s later, and redrew it.
#
# Found 2026-12-09 on 85E4: an ssh -J hop through it every 30 s made the overlay
# blink out and back on the same cadence. A support login to a venue box does
# the same thing to a live broadcast.
#
# RemoveIPC=no is the documented setting for a box whose services run as a
# regular user. Idempotent.
set -euo pipefail

D=/etc/systemd/logind.conf.d
mkdir -p "$D"
cat > "$D/zz-dp-keep-shm.conf" <<'CONF'
# Written by migrations/0034-keep-shm-on-logout.sh — see it for why.
# digitalpool-camera runs as dp and keeps its overlay frames in /dev/shm; a dp
# SSH session ending must not delete them.
[Login]
RemoveIPC=no
CONF

# logind re-reads its configuration only on restart. Restarting it does not end
# any session on systemd 255 (Ubuntu 24.04): sessions are re-attached from
# /run/systemd.
systemctl restart systemd-logind

echo "── Effective RemoveIPC (last value wins) ────────────────────────────────"
systemd-analyze cat-config systemd/logind.conf 2>/dev/null | grep -E '^RemoveIPC=' | tail -1 | sed 's/^/   /'
