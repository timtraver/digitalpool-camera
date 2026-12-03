#!/bin/bash
# Copy the OBSBOT SDK from this machine's vendor/obsbot-sdk/ to a camera box.
#
# The SDK is licensed to us on application and is git-ignored, so `git pull`
# never brings it to a box. Run this from the Mac after unpacking the SDK into
# vendor/obsbot-sdk/ (include/, linux/{x86_64,arm64}-release/, VERSION):
#
#   tools/obsbot/install-sdk.sh dp@100.122.38.98 [-J dp@192.168.1.10]
#
# Only the box's own architecture is copied. The app builds obsbot-ctl from
# it the next time it sets a camera up (or run tools/obsbot/build.sh there).
set -euo pipefail

HOST="${1:?usage: install-sdk.sh user@host [ssh options...]}"
shift
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SDK="$REPO/vendor/obsbot-sdk"
[ -f "$SDK/include/dev/devs.hpp" ] || { echo "No SDK at $SDK" >&2; exit 1; }

ARCH=$(ssh "$@" "$HOST" 'uname -m')
case "$ARCH" in
  x86_64) LIBDIR=linux/x86_64-release ;;
  aarch64) LIBDIR=linux/arm64-release ;;
  *) echo "Unsupported architecture on $HOST: $ARCH" >&2; exit 1 ;;
esac

# COPYFILE_DISABLE keeps macOS from adding ._ files and xattr headers.
COPYFILE_DISABLE=1 tar czf - -C "$SDK/.." --no-xattrs \
    obsbot-sdk/include obsbot-sdk/"$LIBDIR" obsbot-sdk/VERSION 2>/dev/null \
  | ssh "$@" "$HOST" 'set -e; D=~/digitalpool-camera/vendor; mkdir -p "$D"; rm -rf "$D/obsbot-sdk/include" "$D/obsbot-sdk/linux"; tar xzf - -C "$D"; rm -f "$D/obsbot-sdk/bin/obsbot-ctl"; bash ~/digitalpool-camera/tools/obsbot/build.sh'
echo "SDK installed on $HOST ($ARCH). Restart the app (or reconnect the camera) to apply."
