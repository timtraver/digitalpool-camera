#!/usr/bin/env bash
# 0037-close-network-services.sh — stop listening where nothing needs us to
# (security review, 2026-12-24).
#
# 1. MediaMTX's control API listened on every interface (:9997). It runs as root
#    and can rewrite the config, including the runOn* commands it executes, and
#    the auth hook allowed every caller — so anyone on a venue LAN, or any box
#    over NetBird, could take a box over. The app's hook now refuses the API to
#    anyone without the app's per-run token (server.js, mediamtxApi.js); this
#    also takes the port off the network. Everything that calls the API runs on
#    the box. MediaMTX reloads its config by itself when the file changes, so
#    nothing is restarted and streams carry on.
#
# 2. CUPS (snap) listened on :631 with cups-browsed alongside it — a print
#    server on an appliance that never prints, and cups-browsed was the entry
#    point of the 2024 remote-code-execution chain. Stopped and disabled, not
#    removed: the snap may be a dependency of something, and this is reversible
#    with `snap start --enable cups`.
#
# 3. ModemManager probes every new serial/USB device as a possible modem. These
#    boxes have no modem. Masked.
#
# Idempotent: each step checks before it changes anything.
set -euo pipefail

CONFIG=/etc/mediamtx.yml
if [[ -f "$CONFIG" ]]; then
  if grep -qE '^apiAddress:[[:space:]]*:9997[[:space:]]*$' "$CONFIG"; then
    sed -i 's|^apiAddress:[[:space:]]*:9997[[:space:]]*$|apiAddress: 127.0.0.1:9997|' "$CONFIG"
    echo "   mediamtx: API now listens on 127.0.0.1:9997 only"
  else
    echo "   mediamtx: apiAddress already $(grep -E '^apiAddress:' "$CONFIG" | sed 's/^apiAddress:[[:space:]]*//')"
  fi
else
  echo "   mediamtx: no $CONFIG — skipped"
fi

if command -v snap >/dev/null && snap list cups >/dev/null 2>&1; then
  snap stop --disable cups >/dev/null 2>&1 || true
  echo "   cups (snap): stopped and disabled"
else
  echo "   cups (snap): not installed"
fi
for unit in cups.service cups.socket cups-browsed.service; do
  if systemctl list-unit-files "$unit" --no-legend 2>/dev/null | grep -q .; then
    systemctl disable --now "$unit" >/dev/null 2>&1 || true
    echo "   $unit: disabled"
  fi
done

if systemctl list-unit-files ModemManager.service --no-legend 2>/dev/null | grep -q .; then
  systemctl disable --now ModemManager.service >/dev/null 2>&1 || true
  systemctl mask ModemManager.service >/dev/null 2>&1 || true
  echo "   ModemManager: stopped and masked"
fi

echo "── Still listening on all interfaces ─────────────────────────────────────"
ss -tlnH 2>/dev/null | awk '$4 ~ /^(0\.0\.0\.0|\*|\[::\]):/ {print "   " $4}' | sort -u
