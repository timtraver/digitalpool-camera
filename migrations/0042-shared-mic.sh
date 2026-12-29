#!/usr/bin/env bash
# 0042-shared-mic.sh — let both cameras record from one USB mic.
#
# A sound card can be opened by one program at a time. With one USB mic and
# two cameras, whichever stream started first took it and the other found it
# busy and streamed silence (anullsrc — the two-bar meter). Installs
# audio/60-dp-share.conf as /etc/alsa/conf.d/60-dp-share.conf, which defines
# `dpshare`: ALSA's dsnoop under a plug, so the card is opened once and every
# stream reading it gets the same sound.
#
# The app uses it only when this file exists (streamController
# _sharedAlsaDevice), so a box without this migration keeps the old behaviour.
#
# Every program on the box that uses ALSA reads this directory, so a file that
# does not parse would break all audio. It is checked straight after install
# and removed again if ALSA complains. Never fails.
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST=/etc/alsa/conf.d/60-dp-share.conf

install -d -o root -g root -m 0755 /etc/alsa/conf.d
install -o root -g root -m 0644 "$REPO_DIR/audio/60-dp-share.conf" "$DEST"

errs="$(arecord -L 2>&1 >/dev/null | grep -i "ALSA lib" || true)"
if [[ -n "$errs" ]]; then
  echo "   ALSA rejected $DEST — removing it, cameras keep unshared audio:"
  echo "$errs" | sed 's/^/     /'
  rm -f "$DEST"
  exit 0
fi
echo "   installed $DEST — a USB mic can now feed both cameras"
echo "   (takes effect as each stream next starts)"
exit 0
