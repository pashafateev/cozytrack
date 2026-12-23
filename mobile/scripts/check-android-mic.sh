#!/usr/bin/env bash
# Confirm on a real phone that the guest app is not recording through call mode.
# Join a room in the app first (the mic opens on join), then run this.
#   scripts/check-android-mic.sh                       # attached device, via adb
#   scripts/check-android-mic.sh audio.txt flinger.txt # saved dumpsys output
set -euo pipefail

if [ $# -eq 2 ]; then
  audio=$(cat "$1"); flinger=$(cat "$2")
else
  audio=$(adb shell dumpsys audio); flinger=$(adb shell dumpsys media.audio_flinger)
fi

mode=$(awk '/^- Actual mode = /{print $5; exit}' <<<"$audio")
# The input thread that has a mic routed to it is the one recording.
capture=$(awk '
  /^Input thread /{device=""}
  /^  Input device: /{device=$4; gsub(/[()]/, "", device)}
  /^  Audio source: / && device != "" && device != "AUDIO_DEVICE_NONE" {
    source=$4; gsub(/[()]/, "", source); print device, source; exit
  }' <<<"$flinger")
read -r device source <<<"$capture" || true

echo "mode:   ${mode:-unknown}"
echo "mic:    ${device:-none open}"
echo "source: ${source:-none open}"

failed=0
[ -n "${device:-}" ] || { echo "FAIL: no mic is open; join a room in the app first"; exit 1; }
[ "$mode" = MODE_NORMAL ] || { echo "FAIL: expected MODE_NORMAL, not call mode"; failed=1; }
[ "$device" != AUDIO_DEVICE_IN_BACK_MIC ] || { echo "FAIL: recording from the back mic only"; failed=1; }
[ "$source" = AUDIO_SOURCE_CAMCORDER ] || { echo "FAIL: expected AUDIO_SOURCE_CAMCORDER"; failed=1; }
[ "$failed" -eq 0 ] && echo "OK"
exit "$failed"
