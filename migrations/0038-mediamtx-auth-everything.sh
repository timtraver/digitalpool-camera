#!/usr/bin/env bash
# 0038-mediamtx-auth-everything.sh — send every MediaMTX action through the app's
# auth hook (security review, 2026-12-24).
#
# /etc/mediamtx.yml carried MediaMTX's default `authHTTPExclude` (api, metrics,
# pprof) plus `publish`. Excluded actions are allowed outright without asking the
# hook, so:
#   - the control API (runs as root, can set runOn* shell commands) answered
#     anyone who could reach it, token or not, and
#   - anyone could publish over the box's own paths (live, preview, …); with
#     overridePublisher on, that replaces the venue's broadcast.
# With the list empty, the hook decides everything: the API needs the app's
# per-run token (mediamtxApi.js), publishing to the box's own paths needs to
# come from the box, and local publishers are allowed straight through as before.
#
# Trade-off: while the app is down, MediaMTX cannot reach the hook and refuses
# new publishers. Every publisher is a child of the app, so none exists then.
#
# MediaMTX reloads its config when the file changes; nothing is restarted.
# Idempotent: the block is rewritten only when it is not already empty.
set -euo pipefail

CONFIG=/etc/mediamtx.yml
[[ -f "$CONFIG" ]] || { echo "   no $CONFIG — skipped"; exit 0; }

python3 - "$CONFIG" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path).read()
# The key, then any list items (`- action: …`) directly under it.
pattern = re.compile(r'^authHTTPExclude:[^\n]*\n(?:[ \t]*-[^\n]*\n|[ \t]+[^\n]*\n)*', re.M)
m = pattern.search(text)
if not m:
    text = text.rstrip("\n") + "\n\nauthHTTPExclude: []\n"
    print("   authHTTPExclude: added as []")
elif m.group(0).strip() == "authHTTPExclude: []":
    print("   authHTTPExclude: already []")
    sys.exit(0)
else:
    print("   authHTTPExclude: was " + " ".join(l.strip() for l in m.group(0).splitlines()[1:]) + " → []")
    text = text[:m.start()] + "authHTTPExclude: []\n" + text[m.end():]
tmp = path + ".dp-tmp"
open(tmp, "w").write(text)
import os
os.chmod(tmp, os.stat(path).st_mode & 0o7777)
os.replace(tmp, path)
PY
