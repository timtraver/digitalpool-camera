#!/usr/bin/env bash
# 0041-clock-sync-saves-rtc.sh — dp-clock-sync now saves the corrected time to
# the hardware clock itself.
#
# 0040's dp-clock-sync tried `hwclock --systohc` after stepping the clock, but
# hwclock is not installed on these boxes (Ubuntu 24.04 moved it to
# util-linux-extra), so the step never reached the RTC: f014 logged
# "No such file or directory: 'hwclock'" on 2026-12-27. The script now uses the
# RTC driver's own ioctl, the same call hwclock makes.
#
# Reinstalls the script and units by running 0040 again, then saves the clock
# into the RTC once on boxes whose clock is synchronised, so an RTC still
# holding an old date (4704's read Oct 12 at every power-on) starts from now.
# Whether that date then survives a power cut is the CMOS battery's business.
#
# Idempotent; never fails on the RTC write.
set -euo pipefail

DIR="$(dirname "${BASH_SOURCE[0]}")"
bash "$DIR/0040-clock-sync.sh"

/usr/bin/python3 /usr/local/sbin/dp-clock-sync --save-rtc 2>&1 | sed 's/^/   /' || true
if [[ -r /sys/class/rtc/rtc0/date ]]; then
  echo "   RTC now: $(cat /sys/class/rtc/rtc0/date) $(cat /sys/class/rtc/rtc0/time) UTC (system: $(date -u '+%F %T'))"
fi
