#!/bin/bash
# Build obsbot-ctl against the OBSBOT SDK committed in vendor/obsbot-sdk/
# (included with OBSBOT's permission). Only the built binary, in
# vendor/obsbot-sdk/bin/, is git-ignored: it is compiled on each box.
#
# Expects the SDK laid out as:
#   vendor/obsbot-sdk/include/dev/devs.hpp
#   vendor/obsbot-sdk/linux/{x86_64,arm64}-release/libdev.so*
# and writes vendor/obsbot-sdk/bin/obsbot-ctl, which finds libdev through a
# relative rpath, so the SDK directory can live wherever the repo does.
#
# Run on the box (g++ is on the image). Safe to re-run; no root needed.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SDK="$REPO/vendor/obsbot-sdk"

case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "obsbot-ctl: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
LIB="$SDK/linux/$ARCH-release"

if [ ! -f "$SDK/include/dev/devs.hpp" ] || [ ! -f "$LIB/libdev.so.1.0.0" ]; then
  echo "obsbot-ctl: OBSBOT SDK not installed at $SDK — skipping (obsbot-xu.py still covers AI tracking and auto-sleep)" >&2
  exit 0
fi

# The SDK zip stores libdev.so / libdev.so.1 as tiny text files rather than
# symlinks; put the links back so the linker and loader find the library.
for link in libdev.so.1 libdev.so; do
  if [ ! -L "$LIB/$link" ]; then
    rm -f "$LIB/$link"
    [ "$link" = libdev.so.1 ] && ln -s libdev.so.1.0.0 "$LIB/$link" || ln -s libdev.so.1 "$LIB/$link"
  fi
done

mkdir -p "$SDK/bin"
g++ -std=c++11 -O2 -Wall -o "$SDK/bin/obsbot-ctl.tmp" "$REPO/tools/obsbot/obsbot-ctl.cpp" \
  -I"$SDK/include" -L"$LIB" -ldev -Wl,-rpath,"\$ORIGIN/../linux/$ARCH-release"
mv -f "$SDK/bin/obsbot-ctl.tmp" "$SDK/bin/obsbot-ctl"
echo "obsbot-ctl: built $SDK/bin/obsbot-ctl ($ARCH, SDK $(cat "$SDK/VERSION" 2>/dev/null || echo unknown))"
