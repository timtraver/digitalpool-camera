#!/usr/bin/env bash
# 0039-audio-music-filter-reinstall.sh — install the background-music filter
# on boxes where 0020 and 0021 recorded success without installing it.
#
# install-ladspa.sh never fails its caller (a missing filter must not stop a
# box updating), so a box whose install failed still had 0020 and 0021 marked
# applied and was never asked again. 76ff (Ariakon table 5) ran both on
# 2026-10-22 while unattended-upgrades held the dpkg lock: no LADSPA headers,
# no build, and its Camera 1 streamed stereo, unfiltered audio — music
# included — with the setting reading "on". The app logs it as
# "background-music filter ON but unusable (plugin not installed)".
#
# install-ladspa.sh now waits up to ten minutes for the dpkg lock. A box that
# already has the plugin is left alone. Like 0020, this never fails: a
# failure here would block every later migration for the sake of a filter.
#
# The app looks for the plugin once per process, so the filter takes effect
# when the app restarts — which an update does straight after migrations.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN=/usr/lib/ladspa/dp_percussive.so

if [[ -f "$PLUGIN" || -f /usr/local/lib/ladspa/dp_percussive.so ]]; then
  echo "   music filter already installed — nothing to do"
  exit 0
fi

echo "   music filter missing — installing"
bash "$REPO_DIR/audio/install-ladspa.sh"
if [[ -f "$PLUGIN" ]]; then
  echo "   music filter installed: $PLUGIN"
else
  echo "   ⚠️  music filter still missing — streams stay unfiltered on this box"
fi
