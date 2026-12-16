#!/usr/bin/env bash
# 0036-oc-watchdog-records-last-pet.sh — rebuild dp-oc-watchdog so it records how the
# previous boot ended, somewhere a log flood cannot erase.
#
# On 2026-12-15 85E4 froze and the OC watchdog from 0035 did not reset it (dead ~4.5 h
# until power-cycled). Nothing could say why: a BLE retry loop had logged ~530 lines/s,
# and the 1 GB journal had rotated away everything before the freeze — the watchdog's
# own lines included — and the AC power cycle cleared the watchdog's reset flag.
#
# The daemon now marks a clean stop in its heartbeat file and, at start, compares the
# previous run's last pet with this boot's start time. It logs the result and appends
# it to /var/lib/dp-oc-watchdog/history. After the next freeze that is not reset, the
# last pet tells us whether the pets stopped at the freeze (the chipset failed to reset
# the box) or carried on until the power cycle (the kernel was partly alive).
#
# 0035 already rebuilds the binary from watchdog/dp-oc-watchdog.c, rewrites the unit
# and restarts the service, idempotently, and skips non-Alder-Lake-N boxes — so this
# runs it again.
#
# It also restarts the BLE daemon, which the app's own restart does not touch, so a box
# picks up the fix for the advertisement retry loop behind that flood (9c565cf) without
# waiting for its next reboot. Onboarding only; nothing streams through it.
set -euo pipefail
bash "$(dirname "${BASH_SOURCE[0]}")/0035-oc-watchdog.sh"

if systemctl is-active --quiet digitalpool-ble.service; then
  systemctl restart digitalpool-ble.service
  echo "   digitalpool-ble restarted: $(systemctl is-active digitalpool-ble.service)"
fi
