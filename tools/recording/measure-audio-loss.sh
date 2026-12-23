#!/usr/bin/env bash
# measure-audio-loss.sh — how much sound a recording is missing. Read-only.
#
#   measure-audio-loss.sh [--max <percent>] <recording.m4a> [more…]
#
# One line per file: `wall` is the time the file covers, `audio` the sound
# that is really in it. Exits 1 when a file lost more than --max (default 1),
# 2 when a file could not be measured.
#
# The file's own duration cannot show this: a packet that follows a hole
# carries a later timestamp, so the length is right and the sound is not
# there. Decoders then close the holes up, and every time in the transcript
# comes out early. So: count the packets (1024 samples each) and compare
# with the time between the first and the last.
#
# It cannot tell sound from silence. A recorder that filled the holes with
# silence would read 0% here; ours does not (record-meet.sh's default layout
# writes only what the mic delivered).
set -euo pipefail

max=1
if [[ "${1:-}" == "--max" ]]; then max="${2:?--max needs a number}"; shift 2; fi
[[ $# -gt 0 ]] || { echo "usage: $0 [--max <percent>] <recording.m4a> [more…]" >&2; exit 2; }

rc=0
for f in "$@"; do
  one=0
  rate="$(ffprobe -v error -select_streams a:0 -show_entries stream=sample_rate -of csv=p=0 "$f" </dev/null | tr -d ',')" || rate=""
  { ffprobe -v error -select_streams a:0 -show_entries packet=pts_time -of csv=p=0 "$f" </dev/null || true; } \
    | tr -d ',' \
    | LC_ALL=C awk -v rate="${rate:-0}" -v max="$max" -v name="$(basename "$f")" '
        $1 ~ /^-?[0-9.]+$/ {
          if (n == 0) first = $1
          else {
            hole = $1 - last - 1024 / rate
            if (hole > 0.001) { holes++; if (hole > worst) worst = hole }
          }
          last = $1; n++
        }
        END {
          if (rate <= 0 || n < 2) { printf "%s: cannot be measured\n", name; exit 2 }
          audio = n * 1024 / rate
          wall = last - first + 1024 / rate
          lost = 100 * (wall - audio) / wall
          if (lost < 0) lost = 0
          printf "%s: wall=%.2fs audio=%.2fs lost=%.2f%% holes=%d (%.1f/s, longest %.1f ms)%s\n",
            name, wall, audio, lost, holes, holes / wall, worst * 1000, (lost > max ? "  TOO MUCH" : "")
          exit (lost > max) ? 1 : 0
        }' || one=$?
  (( one > rc )) && rc=$one
done
exit "$rc"
