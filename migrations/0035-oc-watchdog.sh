#!/usr/bin/env bash
# 0035-oc-watchdog.sh — a watchdog that can actually reset a frozen box.
#
# Every watchdog we armed before (0004, 0015, 0019) was the iTCO timer, and it has
# never reset an Alder Lake-N box. On 2026-12-13 we crashed 85E4 (N97 G5) and b1b5
# (N100) with kernel.panic=0 and iTCO armed and petted: both stayed dead 10-15 minutes
# until power-cycled. The registers say why — the BIOS routes the iTCO timeout to its
# own SMI handler (SMI_EN.TCO_EN=1) and locks that (TCO1_CNT.TCO_LOCK=1), so the second
# timeout that resets the board never happens. That is why boxes at Big Time and
# Ariakon sat frozen for hours to weeks with the watchdog "armed".
#
# The chipset has a second watchdog, the Intel OC watchdog, which resets the platform
# directly. The BIOS ships it disabled but NOT locked; armed from Linux and left
# unpetted it reset both boxes in 92 s, and the BIOS disarms it again at POST (no
# reboot loop). No BIOS change is needed.
#
# This builds watchdog/dp-oc-watchdog.c on the box and runs it as a service: it arms
# the OC watchdog at 180 s and pets it every 10 s, after writing and fsync'ing a small
# heartbeat file — so a dead kernel or a hung root disk both stop the pets, and the box
# resets at most ~3 minutes after it freezes. Verified end to end on b1b5: with the
# service running, kernel.panic=0 and a sysrq crash, the board reset by itself and came
# back in ~35 s (the OC watchdog fired ~10 s after the panic, well inside its timeout),
# and the next boot logged the watchdog reset. Without it, the same crash stayed dead. A clean stop (shutdown, reboot, systemctl stop)
# disarms it. At start it logs, loudly, when the previous boot ended in a watchdog reset.
#
# The iTCO setup from 0019 is left as it is: harmless, and systemd keeps using it.
#
# Only arms on PCH device IDs it has been tested on (Alder Lake-N, 8086:54a3); on
# anything else (RK3588, other Intel) the service logs and exits, and this migration
# still records as applied.
#
# Idempotent: rebuilds the binary, rewrites the unit and restarts the service.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$REPO_DIR/watchdog/dp-oc-watchdog.c"
BIN=/usr/local/sbin/dp-oc-watchdog
UNIT=/etc/systemd/system/dp-oc-watchdog.service

pch="$(cat /sys/bus/pci/devices/0000:00:1f.4/vendor 2>/dev/null || echo none):$(cat /sys/bus/pci/devices/0000:00:1f.4/device 2>/dev/null || echo none)"
if [ "$pch" != "0x8086:0x54a3" ]; then
  echo "Not an Alder Lake-N PCH ($pch) — the OC watchdog is untested here, nothing installed."
  exit 0
fi

if ! command -v gcc >/dev/null 2>&1 || [ ! -e /usr/include/x86_64-linux-gnu/sys/io.h ]; then
  echo "Installing gcc + libc6-dev to build the watchdog daemon"
  DEBIAN_FRONTEND=noninteractive apt-get install -y gcc libc6-dev
fi

# Build beside the target, flush it to disk, then rename over the old binary. A plain
# `install` left a 0-byte binary when the box froze seconds later (b1b5, 2026-12-13):
# the data was still in the page cache, and at the next boot the service could not
# start ("Exec format error") — the one time it is needed most.
tmp="$BIN.new"
gcc -O2 -Wall -Werror -o "$tmp" "$SRC"
chmod 0755 "$tmp"
sync "$tmp"
mv -f "$tmp" "$BIN"
sync "$(dirname "$BIN")"
echo "Built $BIN ($(stat -c %s "$BIN") bytes)"

cat > "$UNIT" <<'EOF'
# Written by migrations/0035-oc-watchdog.sh — see that file for why.
[Unit]
Description=Chipset watchdog (Intel OC WDT) — resets the box ~3 min after it freezes
Documentation=file:///home/dp/digitalpool-camera/migrations/0035-oc-watchdog.sh
After=local-fs.target

[Service]
Type=simple
ExecStart=/usr/local/sbin/dp-oc-watchdog 180 10
# A crash leaves the watchdog armed; come back and keep petting before it fires.
Restart=on-failure
RestartSec=5
StateDirectory=dp-oc-watchdog
OOMScoreAdjust=-1000
Nice=-10

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable dp-oc-watchdog.service
systemctl restart dp-oc-watchdog.service
sleep 2

echo "── Final state ──────────────────────────────────────────────────────────"
echo "   service: $(systemctl is-active dp-oc-watchdog.service)"
journalctl -u dp-oc-watchdog.service -n 4 --no-pager -o cat | sed 's/^/   /'
