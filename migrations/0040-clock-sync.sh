#!/usr/bin/env bash
# 0040-clock-sync.sh — keep the clock right on boxes whose time service never asks.
#
# systemd-timesyncd only contacts a time server when systemd-networkd reports the
# box online, and networkd only counts the links it manages: Ethernet. WiFi is
# NetworkManager's, so a box on WiFi alone is "offline" to networkd and timesyncd
# never sends a packet. Found 2026-12-27:
#   - f014 (WiFi-only, Harrah's): 25 days up, zero NTP packets, 108 s behind,
#     although every NTP server answered it when asked directly.
#   - 4704 (American Legion): these boards lose the time unplugged, so it booted
#     at the last saved time ("Dec 20") for a week, rejected vpn.digitalpool.com's
#     certificate (renewed Dec 25) as not yet valid, lost NetBird and showed
#     "This box isn't online". Plugging in Ethernet fixed it only because networkd
#     then said "online" and timesyncd finally asked.
#
# Installs clock/dp-clock-sync.py as a root-owned copy (a unit must not run a file
# `dp` can edit) and runs it:
#   - dp-clock-sync.timer: 20 s after boot, then every 15 min;
#   - a NetworkManager dispatcher hook: whenever a network comes up or
#     connectivity changes, so joining WiFi fixes the clock within seconds.
# It does nothing while timedatectl says the clock is synchronised, so boxes on
# Ethernet (where timesyncd works) are untouched. See the script for how it
# avoids stepping the clock under a live stream.
#
# Idempotent: files are rewritten, units re-enabled. To ship a changed script,
# add a migration that runs this one again.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN=/usr/local/sbin/dp-clock-sync
SERVICE=/etc/systemd/system/dp-clock-sync.service
TIMER=/etc/systemd/system/dp-clock-sync.timer
HOOK=/etc/NetworkManager/dispatcher.d/90-dp-clock-sync

install -o root -g root -m 0755 "$REPO_DIR/clock/dp-clock-sync.py" "$BIN"

cat > "$SERVICE" <<'EOF'
[Unit]
Description=Set the clock when timesyncd has not (WiFi-only boxes, blocked NTP) — migration 0040
After=network.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /usr/local/sbin/dp-clock-sync
TimeoutStartSec=60
EOF

cat > "$TIMER" <<'EOF'
[Unit]
Description=Check the clock 20 s after boot and every 15 min — migration 0040

[Timer]
OnBootSec=20s
OnUnitActiveSec=15min
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF

if [[ -d /etc/NetworkManager/dispatcher.d ]]; then
  cat > "$HOOK" <<'EOF'
#!/bin/sh
# A network came up: set the clock now rather than at the next 15-minute tick
# (migration 0040; timesyncd does not notice networks NetworkManager brings up).
case "$2" in
  up|connectivity-change|dhcp4-change) systemctl start --no-block dp-clock-sync.service ;;
esac
exit 0
EOF
  chown root:root "$HOOK"
  chmod 0755 "$HOOK"
  echo "   NetworkManager hook: $HOOK"
fi

systemctl daemon-reload
systemctl enable --now dp-clock-sync.timer >/dev/null 2>&1
echo "   timer: $(systemctl is-active dp-clock-sync.timer)"

# Once now, so a box that is behind is fixed by the update itself.
systemctl start dp-clock-sync.service || true
journalctl -u dp-clock-sync.service -n 8 --no-pager -o cat 2>/dev/null | sed 's/^/   /' || true
echo "   NTPSynchronized=$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
