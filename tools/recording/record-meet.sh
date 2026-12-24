#!/usr/bin/env bash
# record-meet.sh — start/stop a meeting recording.
#
# System audio is captured via Apple's ScreenCaptureKit (no BlackHole, no
# Multi-Output Device). The bundled `coreaudio-tap` helper streams 16 kHz
# mono float32 PCM to stdout; we pipe it through a FIFO to ffmpeg, which
# joins it with the microphone into a STEREO m4a in ~/Recordings/yCal/ —
# left channel = mic (you), right channel = system audio (everyone else).
# post-meet.sh exploits this for speaker-aware transcription. Pre-stereo
# recordings (mono) still transcribe correctly via the legacy single-pass
# path.
#
# The mic leg has two modes:
#   * raw (default) — ffmpeg opens the mic directly via avfoundation.
#   * VPIO (YCAL_MIC_VPIO=1) — the mic is captured by the bundled
#     `voiceproc-mic` helper through Apple's Voice-Processing I/O (AEC /
#     noise-suppression / AGC) and streamed as 48 kHz mono float32 PCM to
#     a second FIFO. This echo-cancels speaker bleed so an open mic with no
#     headphones doesn't leak the meeting onto the "you" channel. Falls
#     back to raw automatically if the helper binary is missing.
#
# Usage:
#   record-meet.sh start <event_id> <title> [max_seconds]
#   record-meet.sh stop  <event_id>
#   record-meet.sh status <event_id>
#   record-meet.sh list-devices
#
# `max_seconds` is a safety net: if yCal crashes (or quits without
# polling), ffmpeg's `-t` self-terminates at that boundary rather than
# recording the user's life. Set to ~event_duration + 10min slack.
#
# Env overrides:
#   YCAL_RECORDING_DIR     output directory (default ~/Recordings/yCal)
#   YCAL_MIC_NAME          substring match for mic. In raw mode selects the
#                          avfoundation device (default: the macOS default
#                          input device, falling back to the first audio
#                          device when that lookup fails); in VPIO mode pins
#                          voiceproc-mic's input device.
#   YCAL_MIC_VPIO          set to 1 to capture the mic via voiceproc-mic
#                          (Apple Voice Processing) instead of raw avfoundation.
#   YCAL_COREAUDIO_TAP     path to the coreaudio-tap binary
#                          (default: ~/.ycal/bin/coreaudio-tap)
#   YCAL_VPIO_BIN          path to the voiceproc-mic binary
#                          (default: ~/.ycal/bin/voiceproc-mic)
#   YCAL_MIC_FEEDER       set to 1 for the opt-in mic layout that survives
#                          the mic going away mid-meeting (see "Mic feeder").
#                          yCal sets it when "Switch microphones when one
#                          disappears" is on (Settings, off by default).
#                          Needs perl.
#   YCAL_MIC_GONE_SECS     (feeder layout) seconds without mic data after
#                          which the feeder is replaced IF its microphone
#                          has left the device list (default 3)
#   YCAL_MIC_FREEZE_SECS   (feeder layout) seconds without mic data after
#                          which it is replaced whatever the list says
#                          (default 20)
#   YCAL_MIC_OPEN_SECS     (feeder layout) how long a new feeder may take to
#                          deliver its first audio before another device is
#                          tried (default 8)
#   YCAL_MIC_MAX_RESTARTS  (feeder layout) how many feeders that worked and
#                          then died are replaced per recording (default 20)
#   YCAL_MIC_RETRY_SECS    (feeder layout) how often to look again for an
#                          input device while there is none (default 10)
#   YCAL_MIC_START_SECS    (feeder layout) how long start waits for the
#                          first mic audio, per device (default 5; the
#                          first device gets twice that)
#   YCAL_OUTPUT_FREEZE_SECS  output-not-growing time after which the
#                          recording is ended (default 240)
#   YCAL_WATCH_POLL_SECS   watcher poll interval (default 10; 1 in the
#                          feeder layout)
#   YCAL_RECORDER_FFMPEG   the ffmpeg that records (default
#                          ~/.ycal/bin/ycal-ffmpeg, else `ffmpeg` on PATH;
#                          one older than 9.1 loses 10-20% of the sound)
#   YCAL_FFMPEG_PROBE_SECS how long that one may take to say its version
#                          before the one on PATH is used (default 5)
#   YCAL_RECORDER_LOG      where the capture lines go
#                          (default ~/Library/Logs/yCal/recorder.log)
#   YCAL_SYSTEM_PROFILER   system_profiler binary used to find the default
#                          input device (default /usr/sbin/system_profiler)
#   YCAL_RECORD_MEET_LIB   set to 1 to source this file for its functions
#                          without creating directories or running a command.
#
# State (PIDs + audio path) lives in ~/.ycal/recordings/ keyed by event id.

set -euo pipefail

YCAL_DIR="${HOME}/.ycal"
STATE_DIR="${YCAL_DIR}/recordings"
OUT_DIR="${YCAL_RECORDING_DIR:-${HOME}/Recordings/yCal}"
TAP_BIN="${YCAL_COREAUDIO_TAP:-${YCAL_DIR}/bin/coreaudio-tap}"
# Voice-Processing mic helper (Apple AEC/NS/AGC). Used for the mic leg
# instead of raw avfoundation when YCAL_MIC_VPIO=1 and the binary exists —
# cancels speaker bleed so an open mic (no headphones) doesn't pollute the
# "you" channel. Falls back to raw avfoundation otherwise.
VPIO_BIN="${YCAL_VPIO_BIN:-${YCAL_DIR}/bin/voiceproc-mic}"
RECORDER_LOG="${YCAL_RECORDER_LOG:-${HOME}/Library/Logs/yCal/recorder.log}"
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
[[ "${YCAL_RECORD_MEET_LIB:-}" == "1" ]] || mkdir -p "$STATE_DIR" "$OUT_DIR"

# One line to stderr and one to yCal's recorder.log. yCal drops this
# script's stderr when `start` succeeds, and the watcher runs detached with
# no stderr at all — so without the file, which mic a recording used and
# every mid-meeting mic restart would leave no trace. Same line shape as
# recorderLog.ts (`<ISO time> <message>`). Never fails the caller.
rec_log() {
  local event_id="$1"; shift
  echo "[record-meet] $*" >&2
  {
    mkdir -p "$(dirname "$RECORDER_LOG")" \
      && printf '%s record-meet(%s) %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$event_id" "$*" >> "$RECORDER_LOG"
  } 2>/dev/null || true
}

# `ffmpeg version X …` → succeeds when X is known to overwrite microphone
# buffers it has not read yet (every release before 9.1). A development
# build has no comparable number and is given the benefit of the doubt.
ffmpeg_drops_mic_audio() {
  [[ "$1" =~ ^n?([0-9]+)\.([0-9]+) ]] || return 1
  (( BASH_REMATCH[1] < 9 || (BASH_REMATCH[1] == 9 && BASH_REMATCH[2] < 1) ))
}

# The version of the ffmpeg $1, on stdout. Fails when it does not run, with 124
# when it has not answered in time: a program can hang as it starts (seen with
# the Intel half under a broken Rosetta, where not even SIGKILL ended it), so
# past the limit it is left behind, never waited for.
FFMPEG_PROBE_SECS="${YCAL_FFMPEG_PROBE_SECS:-5}"
ffmpeg_version() {
  local out pid began=$SECONDS rc=0
  out="$(mktemp "${TMPDIR:-/tmp}/ycal-ffmpeg.XXXXXX" 2>/dev/null)" || return 1
  "$1" -version > "$out" 2>/dev/null < /dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if (( SECONDS - began >= FFMPEG_PROBE_SECS )); then
      disown "$pid" 2>/dev/null || true
      kill -KILL "$pid" 2>/dev/null || true
      rm -f "$out"
      return 124
    fi
    sleep 0.02
  done
  wait "$pid" 2>/dev/null || rc=$?
  if [[ $rc -eq 0 ]]; then awk 'NR == 1 { print $3 }' "$out"; fi
  rm -f "$out"
  return "$rc"
}

# Choose the ffmpeg that opens the mic and writes the recording: yCal's own
# build (native/recorder-ffmpeg/build.sh says why), and the one on PATH only
# when that is missing or does not run on this Mac. Sets REC_FFMPEG, once.
# Only what records or lists devices asks: `stop` and `status` must work
# whatever state an ffmpeg is in.
REC_FFMPEG="" REC_FFMPEG_VERSION="" REC_FFMPEG_NOT_OWN=""
pick_recorder_ffmpeg() {
  [[ -z "$REC_FFMPEG" ]] || return 0
  local own="${YCAL_RECORDER_FFMPEG:-${YCAL_DIR}/bin/ycal-ffmpeg}" rc=0
  if [[ -x "$own" ]]; then
    REC_FFMPEG_VERSION="$(ffmpeg_version "$own")" || rc=$?
    if [[ $rc -eq 0 ]]; then REC_FFMPEG="$own"; return 0; fi
    REC_FFMPEG_NOT_OWN="$own does not run (exit $rc)"
    if [[ $rc -eq 124 ]]; then REC_FFMPEG_NOT_OWN="$own did not answer in ${FFMPEG_PROBE_SECS}s"; fi
  else
    REC_FFMPEG_NOT_OWN="$own is missing"
  fi
  REC_FFMPEG="ffmpeg"
  REC_FFMPEG_VERSION="$(ffmpeg_version ffmpeg)" || REC_FFMPEG_VERSION=""
  return 0
}

# Which ffmpeg records, as one line: `recording with …`, or `WARNING recording
# with …` when it is not our own. yCal reads it (@shared/recorderFfmpeg):
# nothing else shows a loss, the file is as long as the meeting.
recorder_ffmpeg_line() {
  pick_recorder_ffmpeg
  local what="recording with ${REC_FFMPEG} ${REC_FFMPEG_VERSION:-(version unknown)}" loses=""
  if [[ -z "$REC_FFMPEG_NOT_OWN" ]]; then echo "$what"; return 0; fi
  if ffmpeg_drops_mic_audio "$REC_FFMPEG_VERSION"; then
    loses=", which drops 10-20% of the sound (fixed in ffmpeg 9.1)"
    # The loss is in ffmpeg's own microphone input, and voice processing hands
    # the mic over through a pipe instead.
    if [[ "${YCAL_MIC_VPIO:-}" == "1" && -x "$VPIO_BIN" ]]; then
      loses=", older than 9.1 but not the one opening the mic (voice processing is)"
    fi
  fi
  echo "WARNING ${what}${loses}: ${REC_FFMPEG_NOT_OWN}"
}

# LIST_LIMIT (the feeder layout's watcher only): seconds a listing may take. One
# that hangs would keep the watcher from everything else it looks after.
LIST_LIMIT=""
RUN_LIMITED='alarm shift; exec @ARGV; exit 1'
list_devices() {
  pick_recorder_ffmpeg
  # ffmpeg exits non-zero when given an empty input — expected. We strip
  # to just the audio-device lines so callers can grep. From 9.1 on a line
  # ends in `  [uid:…]` (and `[serial:…]` for some devices), which is not
  # part of the name the pickers compare.
  { ${LIST_LIMIT:+perl -e "$RUN_LIMITED" "$LIST_LIMIT"} "$REC_FFMPEG" -hide_banner -f avfoundation -list_devices true -i "" 2>&1 || true; } \
    | awk '
        /AVFoundation audio devices:/ { flag=1; next }
        /AVFoundation video devices/  { flag=0; next }
        flag && /\[[0-9]+\] / {
          while (sub(/[ \t]+\[(uid|serial):[^]]*\][ \t\r]*$/, "")) { }
          print
        }
      '
}

# macOS ships BSD awk, which lacks gawk's 3-arg match($0, /regex/, m).
# We use POSIX match() + substr() + index() instead. Each device line
# looks like `[AVFoundation indev @ 0xNNN] [N] Name`; match() returns the
# LEFTMOST `[digits] ` segment, which is the index — the log prefix before
# it is never digits-only, and a device NAME containing `[2] ` comes after.
#
# The pickers below read `list_devices` output on stdin and take the wanted
# name through the environment (awk -v would eat its backslashes), so
# tests/recorder/check.mjs can drive them with canned listings.

# Index of the first device whose name CONTAINS $1, case-insensitively.
# This is what a pinned YCAL_MIC_NAME has always meant.
pick_device_index_substring() {
  YCAL_PICK="$1" awk '
    BEGIN { want = tolower(ENVIRON["YCAL_PICK"]) }
    {
      if (want != "" && match($0, /\[[0-9]+\] /)) {
        idx  = substr($0, RSTART+1, RLENGTH-3)
        rest = substr($0, RSTART+RLENGTH)
        if (index(tolower(rest), want) > 0) { print idx; exit }
      }
    }'
}

# Index of the device whose name IS $1 — exact first, then ignoring case.
# Never a substring: a system default called "Microphone" must not select
# "External Microphone" just because that one is listed first. Two devices
# with the same name (two identical USB mics) resolve to the first.
pick_device_index_exact() {
  YCAL_PICK="$1" awk '
    BEGIN { want = ENVIRON["YCAL_PICK"]; lwant = tolower(want) }
    {
      if (want != "" && exact == "" && match($0, /\[[0-9]+\] /)) {
        idx  = substr($0, RSTART+1, RLENGTH-3)
        rest = substr($0, RSTART+RLENGTH)
        sub(/[ \t\r]+$/, "", rest)
        if (rest == want) exact = idx
        else if (loose == "" && tolower(rest) == lwant) loose = idx
      }
    }
    END { if (exact != "") print exact; else if (loose != "") print loose }'
}

pick_first_device_index() {
  awk '
    {
      if (!done && match($0, /\[[0-9]+\] /)) {
        print substr($0, RSTART+1, RLENGTH-3); done = 1
      }
    }'
}

# Name of the device at index $1.
device_name_at() {
  YCAL_PICK="$1" awk '
    {
      if (!done && match($0, /\[[0-9]+\] /)) {
        if (substr($0, RSTART+1, RLENGTH-3) == ENVIRON["YCAL_PICK"]) {
          rest = substr($0, RSTART+RLENGTH)
          sub(/[ \t\r]+$/, "", rest)
          print rest; done = 1
        }
      }
    }'
}

# The listing on stdin without the devices named in $1 (one per line).
drop_devices() {
  YCAL_PICK="$1" awk '
    BEGIN { n = split(ENVIRON["YCAL_PICK"], names, "\n"); for (i = 1; i <= n; i++) skip[names[i]] = 1 }
    {
      if (match($0, /\[[0-9]+\] /)) {
        rest = substr($0, RSTART+RLENGTH)
        sub(/[ \t\r]+$/, "", rest)
        if (rest in skip) next
      }
      print
    }'
}

# The names in the listing on stdin, sorted, one per line.
device_names() {
  awk '
    match($0, /\[[0-9]+\] /) {
      rest = substr($0, RSTART+RLENGTH)
      sub(/[ \t\r]+$/, "", rest)
      print rest
    }' | LC_ALL=C sort
}

# Succeeds when a name in $1 is missing from $2 (both from device_names; two
# mics of one name are two entries).
device_left() {
  [[ -n "$(LC_ALL=C comm -23 <(printf '%s\n' "$1") <(printf '%s\n' "$2"))" ]]
}

# Has the microphone being recorded left the list? $1 = the names when it was
# opened, $2 = now. Without its name (voiceproc-mic picks it itself) any name
# that is missing counts. An empty $2 does not: that may be a listing that
# failed, and there would be nothing to switch to.
mic_left() {
  local before="$1"
  [[ -n "$2" ]] || return 1
  if [[ -n "$FEED_NAME" ]]; then before="$(printf '%s\n' "$1" | grep -Fx -- "$FEED_NAME")" || return 1; fi
  device_left "$before" "$2"
}

device_index()    { list_devices | pick_device_index_substring "$1"; }
first_mic_index() { list_devices | pick_first_device_index; }

# Name of the macOS default INPUT device, read from `system_profiler
# SPAudioDataType -json` on stdin. JSON rather than the text report because
# its keys are not localised. The report is pretty-printed one key per
# line, each device a flat object, so a line scan is enough: remember the
# object's `_name`, note the default-input flag, decide at the closing
# brace. Prints nothing when no device carries the flag.
parse_default_input_name() {
  awk '
    function value(line,   v) {
      v = line
      sub(/^[^:]*:[ \t]*"/, "", v)
      sub(/"[ \t]*,?[ \t\r]*$/, "", v)
      gsub(/\\"/, "\"", v)
      gsub(/\\\//, "/", v)
      gsub(/\\\\/, "\\", v)
      return v
    }
    found { next }
    /^[ \t]*"_name"[ \t]*:[ \t]*"/ { name = value($0); next }
    /"coreaudio_default_audio_input_device"[ \t]*:[ \t]*"spaudio_yes"/ { isdef = 1; next }
    /^[ \t]*[{]/ { name = ""; isdef = 0; next }
    /^[ \t]*[}]/ {
      if (isdef && name != "") { print name; found = 1 }
      name = ""; isdef = 0
    }'
}

# The inputs in that report that nobody speaks into: virtual devices (BlackHole,
# Zoom, Teams: they carry only zeros unless something plays into them) and those
# macOS gives as "unknown", which is what it makes of aggregates and of an iPhone
# used as a microphone (Continuity). One name per line.
parse_not_mics() {
  awk '
    function value(line,   v) {
      v = line
      sub(/^[^:]*:[ \t]*"/, "", v)
      sub(/"[ \t]*,?[ \t\r]*$/, "", v)
      gsub(/\\"/, "\"", v)
      gsub(/\\\//, "/", v)
      gsub(/\\\\/, "\\", v)
      return v
    }
    /^[ \t]*"_name"[ \t]*:[ \t]*"/ { name = value($0); next }
    /"coreaudio_device_input"[ \t]*:/ { input = 1; next }
    /"coreaudio_device_transport"[ \t]*:/ { type = value($0); next }
    /^[ \t]*[{]/ { name = type = ""; input = 0; next }
    /^[ \t]*[}]/ {
      if (input && name != "" && type ~ /_(virtual|unknown|airplay)$/) print name
      name = type = ""; input = 0
    }'
}

# Ask macOS which input device is the default. Bounded at
# DEFAULT_INPUT_TIMEOUT_SECS of WALL CLOCK: nothing is recording while this
# runs, `start` is awaited by yCal with no timeout, and a recording that
# starts on the wrong mic beats one that starts late or never. (The bound
# used to be "50 naps of 0.1 s", which measured ~10 s, not 5.) Prints
# nothing on any failure; returns 124 when the lookup had to be abandoned.
DEFAULT_INPUT_TIMEOUT_SECS="${YCAL_DEFAULT_INPUT_SECS:-2}"   # the tests give a busy Mac more
default_input_name() { audio_report parse_default_input_name; }

# The same report through $1 (default: as it is).
audio_report() {
  local bin="${YCAL_SYSTEM_PROFILER:-/usr/sbin/system_profiler}" report pid began=$SECONDS timed_out=0
  command -v "$bin" >/dev/null 2>&1 || return 0
  report="$(mktemp "${TMPDIR:-/tmp}/ycal-audio.XXXXXX" 2>/dev/null)" || return 0
  "$bin" SPAudioDataType -json > "$report" 2>/dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if (( SECONDS - began >= DEFAULT_INPUT_TIMEOUT_SECS )); then timed_out=1; break; fi
    sleep 0.05
  done
  if [[ $timed_out -eq 1 ]]; then
    kill -KILL "$pid" 2>/dev/null || true
    rm -f "$report"
    return 124
  else
    wait "$pid" 2>/dev/null || true
    "${1:-cat}" < "$report" || true
  fi
  rm -f "$report"
}

# Choose the avfoundation device for the raw mic leg. Sets:
#   MIC_IDX    avfoundation audio index ("" = no input device at all)
#   MIC_LABEL  that device's name
#   MIC_HOW    pinned | system-default | first-device
#   MIC_NOTE   why a preferred choice was passed over ("" when it wasn't)
#
# Order: the pinned name (YCAL_MIC_NAME) → the macOS default input device →
# the first listed device. Until 0.8.50 "system default" WAS the first
# listed device — avfoundation index 0, which is whatever enumerates first
# (often the built-in mic) rather than what is selected in Sound settings.
# A pinned mic that is unplugged falls through to the default instead of
# failing: mid-meeting that is the only useful answer, and at start a
# recording on the default mic beats no recording.
#
# MIC_SKIP (feeder layout only, one name per line) takes devices out of the
# running: the ones that were just tried and delivered nothing. A Mac with its
# lid closed still lists its built-in mic, and opening that one never returns.
#
# MIC_INSTEAD=1 (feeder layout only) is a choice in place of a microphone that
# was lost or gave nothing; mic_choices says what there is to choose from then.
MIC_IDX=""; MIC_LABEL=""; MIC_HOW=""; MIC_NOTE=""; MIC_SKIP=""
MIC_INSTEAD=0
resolve_mic() {
  pick_recorder_ffmpeg   # here, so the lookups below (subshells) don't each ask again
  local devices def def_rc=0 report="" skipped=""
  devices="$(list_devices)"
  MIC_IDX=""; MIC_LABEL=""; MIC_HOW=""; MIC_NOTE=""
  if [[ $MIC_INSTEAD -eq 1 ]]; then
    report="$(audio_report)" || def_rc=$?
    forget_unlisted "$devices"
    devices="$(mic_choices "$devices" "$report")"
    skipped="$(printf '%s\n' "$MIC_SKIP" "$MIC_DROPPED" "$MIC_SILENT" | LC_ALL=C sort -u | awk 'NF')"
    # Those it had to fall back on are not passed over.
    skipped="$(LC_ALL=C comm -23 <(printf '%s\n' "$skipped") <(printf '%s\n' "$devices" | device_names) | awk 'NF')"
    [[ -n "$skipped" ]] && MIC_NOTE="no audio from ${skipped//$'\n'/, }"
  fi
  if [[ -n "${YCAL_MIC_NAME:-}" ]]; then
    MIC_IDX="$(printf '%s\n' "$devices" | pick_device_index_substring "$YCAL_MIC_NAME")"
    if [[ -n "$MIC_IDX" ]]; then
      MIC_HOW="pinned"
    else
      MIC_NOTE="${MIC_NOTE:+$MIC_NOTE; }pinned mic \"${YCAL_MIC_NAME}\" not found"
    fi
  fi
  if [[ -z "$MIC_IDX" ]]; then
    if [[ $MIC_INSTEAD -eq 1 ]]; then
      def="$(printf '%s\n' "$report" | parse_default_input_name)"
    else
      def="$(default_input_name)" || def_rc=$?
    fi
    if [[ $def_rc -eq 124 ]]; then
      MIC_NOTE="${MIC_NOTE:+$MIC_NOTE; }the macOS default-input lookup did not answer within ${DEFAULT_INPUT_TIMEOUT_SECS}s"
    elif [[ -z "$def" ]]; then
      MIC_NOTE="${MIC_NOTE:+$MIC_NOTE; }could not read the macOS default input device"
    else
      MIC_IDX="$(printf '%s\n' "$devices" | pick_device_index_exact "$def")"
      if [[ -n "$MIC_IDX" ]]; then
        MIC_HOW="system-default"
      else
        MIC_NOTE="${MIC_NOTE:+$MIC_NOTE; }macOS default input \"${def}\" is not in ffmpeg's device list"
      fi
    fi
  fi
  if [[ -z "$MIC_IDX" ]]; then
    MIC_IDX="$(printf '%s\n' "$devices" | pick_first_device_index)"
    [[ -n "$MIC_IDX" ]] && MIC_HOW="first-device"
  fi
  [[ -n "$MIC_IDX" ]] || return 1
  MIC_LABEL="$(printf '%s\n' "$devices" | device_name_at "$MIC_IDX")"
  return 0
}

# What the recording knows about its microphones (feeder layout, one name per line):
MIC_DROPPED=""   # keep dropping: only when there is no other
MIC_SILENT=""    # would not open, or gave only zeros: only when there is nothing else at all
MIC_OWN=""       # the one the user chose, if the recording began with it
MIC_BEGAN=""     # the one it began with, chosen or fallen back on: never left out for its type
MIC_HEARD=""     # had sound: zeros from these mean muted
MIC_LAST_RESORT=0  # 1 at start: one that is no microphone rather than no recording

# The part of the device list $1 to choose from in place of a microphone that was
# lost or gave nothing. $2 is the audio report. Never what is on MIC_SKIP, nor
# what nobody speaks into, unless the recording began with it or it is pinned.
# Of the rest, those that neither kept dropping nor were silent; if there are
# none, one that kept dropping; if none either, a silent one again.
# $3 = "fresh": the first of these or nothing; "sound": the first two or nothing.
mic_choices() {
  local list="$1" not pinned="" out
  if [[ -n "${YCAL_MIC_NAME:-}" ]]; then
    pinned="$(printf '%s\n' "$list" | device_name_at "$(printf '%s\n' "$list" | pick_device_index_substring "$YCAL_MIC_NAME")")"
  fi
  # An iPhone goes by its name too: the report may not have come in time.
  not="$({ printf '%s\n' "$2" | parse_not_mics; printf '%s\n' "$list" | device_names | grep -E 'iPhone|iPad' || true; } \
    | BEGAN="$MIC_BEGAN" PINNED="$pinned" awk 'NF && $0 != ENVIRON["BEGAN"] && $0 != ENVIRON["PINNED"]')"
  list="$(printf '%s\n' "$list" | drop_devices "$MIC_SKIP")"
  out="$(printf '%s\n' "$list" | drop_devices "$not")"
  if [[ $MIC_LAST_RESORT -eq 0 || -n "$(printf '%s\n' "$out" | pick_first_device_index)" ]]; then list="$out"; fi
  out="$(printf '%s\n' "$list" | drop_devices "$MIC_SILENT" | drop_devices "$MIC_DROPPED")"
  if [[ "${3:-}" != "fresh" && -z "$(printf '%s\n' "$out" | pick_first_device_index)" ]]; then
    out="$(printf '%s\n' "$list" | drop_devices "$MIC_SILENT")"
    if [[ "${3:-}" != "sound" && -z "$(printf '%s\n' "$out" | pick_first_device_index)" ]]; then out="$list"; fi
  fi
  printf '%s\n' "$out"
}

# A microphone that left the list and comes back later has a clean slate: AirPods
# that could not be opened because they had just gone. The built-in one of a
# closed MacBook stays listed, and stays on MIC_SILENT. $1 = the device list.
forget_unlisted() {
  local names; names="$(printf '%s\n' "$1" | device_names)"
  [[ -n "$names" && -n "$MIC_SILENT" ]] || return 0
  MIC_SILENT="$(LC_ALL=C comm -12 <(printf '%s\n' "$MIC_SILENT" | LC_ALL=C sort -u) <(printf '%s\n' "$names"))"
}

# ── Mic feeder (opt-in: YCAL_MIC_FEEDER=1) ──────────────────────────────
# By default the mic is opened the way it always was: by the mux ffmpeg
# itself (raw), or by voiceproc-mic writing straight into the mux's FIFO
# (VPIO). That layout cannot survive the mic going away — `join` is a hard
# sync, so when the mic stops delivering the whole mux stalls and after
# OUTPUT_FREEZE_SECS the watcher ends the recording. It stays the default
# because it is the one that has recorded real meetings.
#
# With YCAL_MIC_FEEDER=1 three processes replace that one input:
#
#   feeder  opens the mic (an avfoundation ffmpeg, or voiceproc-mic) and
#           writes 48 kHz mono f32le into <id>.micsrc.fifo. Replaceable.
#   pump    reads that FIFO and writes <id>.mic.fifo, which the mux reads.
#           It lives as long as the recording and emits audio at WALL-CLOCK
#           rate whatever the feeder does: the feeder's samples while they
#           arrive, silence while they don't.
#   watcher replaces a feeder that exited or went quiet, on whatever the
#           input device is at that moment, and writes down in
#           <id>.mic-gap.log since when the mic has been missing (`lost
#           <since>`) and when it was back (`gap <since> <to>`), which
#           meetRecorder.ts reads as it does <id>.system-audio.log.
#
# How long "quiet" is depends on the device list. A mic that went away has
# left it, and MIC_GONE_SECS is enough. While it is still there the
# silence may be a hiccup, so it takes MIC_FREEZE_SECS: opening the mic again
# costs a gap of its own.
#
# The pump is the point. The system-audio tap is wall-clock paced too — it
# pads silence and, after being blocked, back-fills up to a second per tick
# — so a mic stream that merely PAUSED while its feeder was swapped would
# leave the two channels sliding apart for good: the tap makes up the lost
# time, the mic never does. Measured that way, sys−mic grew to ~5.6 s after
# a few swaps. Filling the gap with silence keeps both channels on the same
# clock, keeps the timeline whole, and means the mux never stalls on the
# mic at all — a mic that is gone for the rest of the meeting costs the mic
# channel, not the recording.
#
# The pump runs the mic stream a fixed distance behind the wall clock and
# returns it to that distance after every gap, so a swap moves the mic
# channel by tens of milliseconds at most.

# When system audio began, noted by a process that does nothing else and is
# looking before the tap runs. The pump cannot be the one to look: on a busy Mac
# it may be held up just then, and what it finds afterwards does not say when.
#   argv: <the tap's log> <the note> <a file that is there while recording>
# The note is empty once this is looking (`start` waits for that), then
#   <epoch, with fractions> <by how many seconds at most that is too early>
# The tap's clock starts as it writes the first line of its log. The time of the
# log is that of the line as long as there is no other; when there is (this
# process was held up too), the first came after the last look at an empty log.
tap_clock_program() {
  cat <<'PERL'
use strict; use warnings; use Time::HiRes qw(time stat);
my ($log, $note, $while) = @ARGV;
my $looked = my $began = time;
open(my $ready, '>', $note) or die "tap clock: $note: $!\n"; close $ready;
while (-e $while && time - $began < 86400) {
  my ($now, $lines) = (time, 0);
  my @log = stat($log);
  if (@log && $log[7] > 0 && open(my $l, '<', $log)) { $lines++ while (<$l>); }
  if ($lines) {
    my ($t, $by) = $lines == 1 ? ($log[9], 0) : ($looked, $log[9] - $looked);
    open(my $n, '>', "$note.tmp") or die "tap clock: $note: $!\n";
    printf $n "%.4f %.2f\n", $t, $by; close $n;
    rename "$note.tmp", $note; exit 0;
  }
  $looked = $now;
  select(undef, undef, undef, $now - $began < 60 ? 0.005 : 0.05);
}
PERL
}

# The pump, as a perl program (perl ships with macOS; start() falls back to
# the direct layout without it). Kept inside this file so that the three
# files yCal syncs into ~/.ycal stay three.
#   argv: <source fifo> <mux fifo> <state file> <the note of tap_clock_program>
#         <the tap's log> <the tap's fifo>
#   env:  PUMP_LATE_MS (default 150), PUMP_KEEP_MS (default 60),
#         PUMP_EARLY_MS (default 20), PUMP_QUEUE_SECS (default 30),
#         PUMP_TAP_WAIT_SECS (default 20)
# The state file is one line, rewritten about once a second:
#   <epoch of last real mic data, 0 = none yet> <real bytes> <silence bytes> <dropped bytes> <held up>
# <recording without system audio> <not on its clock> <ahead> <epoch of last data other than zeros>
# held up = 1 while the mux takes nothing and the queue is full: the feeder is
# not read then, so the first number says nothing about the microphone.
# without = 1 from PUMP_TAP_WAIT_SECS on when system audio had not begun by then,
# until it does. The mux needs both channels to write anything, so meanwhile the
# pump puts silence into the tap's fifo; it opens that at no other time.
# not on its clock = 1 when nothing noted when system audio began: the mic then
# starts as the mux opens the pipe, as up to 0.8.81.
# ahead = 1 once sound had to be dropped for being EARLY ahead of the clock: it
# came late, after silence had gone in for it, and the mic stays there.
mic_pump_program() {
  cat <<'PERL'
use strict; use warnings;
use Fcntl; use Time::HiRes qw(time);
my ($src, $out, $state, $note, $taplog, $tapfifo) = @ARGV;
my $RATE = 48000; my $BPS = 4;                       # 48 kHz mono float32
# The stream runs KEEP behind the wall clock. It is put there at the start
# and again by every fill, so a feeder that takes over after a gap lands
# where the previous one was. Further behind than LATE → silence is added;
# further ahead than EARLY → samples are dropped.
my $LATE  = int($RATE * ($ENV{PUMP_LATE_MS}  // 150) / 1000) * $BPS;
my $KEEP  = int($RATE * ($ENV{PUMP_KEEP_MS}  // 60)  / 1000) * $BPS;
my $EARLY = int($RATE * ($ENV{PUMP_EARLY_MS} // 20)  / 1000) * $BPS;
my $WARMUP = 0.25;                                   # seconds of feeder output ignored once it writes
my $starved = 1;                                     # no mic data since the last fill (or the start)
my $MAXPEND = int($RATE * ($ENV{PUMP_QUEUE_SECS} // 30)) * $BPS;   # queued for a mux that is not reading
$SIG{PIPE} = 'IGNORE';
my $run = 1; $SIG{TERM} = $SIG{INT} = sub { $run = 0 };
# O_RDWR on the source: the open never blocks and a feeder exiting is not EOF.
sysopen(my $in, $src, O_RDWR | O_NONBLOCK) or die "pump: open $src: $!\n";
# Both channels have to begin at the same moment, and the tap may start seconds
# after the mux has opened this pipe: whatever went in before would push the mic
# back by as much for the whole recording. Nothing is written until the time the
# tap began is on record, and then this clock starts at that time, however long
# ago it was. Never worked out from how the mux reads: a tap that is late and a
# mux that is stuck look the same from here.
my ($t0, $unnoted);
sub tap_began {
  open(my $n, '<', $note) or return undef;
  return (<$n> // '') =~ /^([\d.]+) / ? $1 + 0 : undef;
}
# The mux opens its end when the recording begins. Looked for rather than waited
# for, so that the log is watched meanwhile.
my $o;
while (!sysopen($o, $out, O_WRONLY | O_NONBLOCK)) {
  die "pump: open $out: $!\n" unless $!{ENXIO};
  exit 0 unless $run;
  $t0 //= tap_began();
  select(undef, undef, undef, 0.005);
}
# Whatever the feeder queued before the mux was ready is stale: drop it.
{ my $junk; 1 while (sysread($in, $junk, 65536)); }
my ($pending, $carry) = ('', '');
my ($real, $sil, $drop, $last_real, $last_state) = (0, 0, 0, 0, 0);
my ($full, $without, $written, $unsynced, $ahead) = (0, 0, 0, 0, 0);
my $last_sound = 0;                                  # 0x80: a zero may be a negative one
sub write_state {
  if (open(my $s, '>', "$state.tmp")) {
    printf $s "%d %d %d %d %d %d %d %d %d\n", $last_real, $real, $sil, $drop, $full, $without, $unsynced, $ahead, $last_sound;
    close $s; rename "$state.tmp", $state;
  }
}
write_state();
my ($sent, $opened) = (0, time);
my $TRATE = 16000;                                   # the tap's
my ($held, $heard_at, $pad, $padded, $settle) = ('', 0, undef, 0, 0);
while ($run && !defined($t0 //= tap_began())) {
  my $now = time;
  # The mic is there all the same: `start` is waiting to hear that. Kept, in
  # case it has to go without system audio.
  my $heard = 0;
  while (sysread($in, my $buf, 65536)) {
    $heard = 1; $held .= $buf if length($held) < $MAXPEND;
    $last_sound = int($now) if $buf =~ /[^\0\x80]/;
  }
  if ($heard) {
    $heard_at ||= $now;
    my $new = !$last_real; $last_real = int($now);
    if ($new || $now - $last_state >= 1) { $last_state = $now; write_state(); }
  }
  # The tap has begun and nothing says when: whatever should note it is gone, or
  # never came up.
  $unnoted //= $now if -s $taplog;
  if (defined $unnoted && ($note eq '' || $now - $unnoted > 3)) {
    print STDERR "pump: nothing noted when system audio began\n";
    ($t0, $unsynced) = ($opened, 1); last;
  }
  # No word for that long: record the mic all the same, from the beginning, with
  # silence for system audio.
  if ($now - $opened > ($ENV{PUMP_TAP_WAIT_SECS} // 20) && sysopen($pad, $tapfifo, O_WRONLY | O_NONBLOCK)) {
    print STDERR "pump: no word from system audio, going on without it\n";
    ($t0, $without, $starved) = ($opened, 1, 0);
    my $before = $heard_at ? int(($heard_at - $opened) * $RATE) * $BPS : 0;
    substr($held, length($held) - length($held) % $BPS) = '';
    $pending = ("\0" x $before) . $held;
    ($sent, $sil, $real) = (length $pending, $before, length $held);
    write_state(); last;
  }
  # Awake as soon as there is more: a nap here takes longer than the pipe lasts.
  my $rin = ''; vec($rin, fileno($in), 1) = 1;
  select($rin, undef, undef, 0.01);
}
$held = '';
my $from = time;                                     # may be long after $t0
while ($run) {
  # Begun, and nothing noted it (see above): when this saw it has to do.
  $unnoted //= time if $without && -s $taplog;
  if ($without && defined(my $t = tap_began() // (defined $unnoted && time - $unnoted > 3 ? $unnoted : undef))) {
    $unsynced = 1 unless defined tap_began();
    # There it is after all. Its first sample lands behind the silence, so that is
    # where the mic of that moment has to be: what is queued beyond goes.
    close $pad;
    my $keep = $padded * $RATE / $TRATE - $written;
    my $half = -$written % $BPS;                     # a sample may be half written
    $keep = $half if $keep < $half;
    $pending = substr($pending, 0, $keep) if $keep < length $pending;
    $carry = '';
    $sent = $written + length $pending;
    ($t0, $without, $settle) = ($t - $padded / $BPS / $TRATE, 0, 1);
    print STDERR "pump: system audio has begun, on its clock now\n";
    write_state();
  }
  if ($without && !defined $unnoted) {
    # In pieces a pipe takes whole or not at all: the tap may begin any moment.
    my $due = int((time - $t0) * $TRATE) * $BPS - 512;
    while ($padded <= $due) { syswrite($pad, "\0" x 512) or last; $padded += 512; }
  }
  my $now = time;
  my $target = int(($now - $t0) * $RATE) * $BPS;     # bytes that should exist by now
  my $first = !$last_real;
  # A mux that is not reading (the tap side stalled) gets no more queued
  # than MAXPEND: leave the feeder's data in its pipe and add no silence.
  # $sent stops with it, so the backlog is made up by the wall clock once
  # the mux reads again — the same catch-up the tap does on its side.
  $full = length($pending) >= $MAXPEND ? 1 : 0;
  while (!$full) {
    my $n = sysread($in, my $buf, 65536);
    last unless $n;
    $last_sound = int($now) if $buf =~ /[^\0\x80]/;
    $carry .= $buf;
  }
  # At the very start the feeder hands over a burst: what queued while the
  # mux was getting ready, then its catch-up. Taking it would park the
  # stream at the EARLY edge instead of KEEP behind, and the first swap
  # would then move it. Ignore the feeder until that has passed; the fill
  # below puts the stream at KEEP meanwhile.
  if (!$without && $now - $from < $WARMUP && length $carry) { $carry = ''; $last_real = int($now); }
  # Likewise when system audio begins late: ahead of KEEP, it waits there.
  if ($settle) {
    if ($sent > $target - $KEEP) { $carry = ''; } else { ($settle, $starved) = (0, 1); }
  }
  my $usable = length($carry) - (length($carry) % $BPS);
  if ($usable) {
    my $chunk = substr($carry, 0, $usable, '');
    my $room = $target + $EARLY - $sent;             # do not run ahead of the clock
    $room = 0 if $room < 0; $room -= $room % $BPS;
    if ($room < length $chunk) { $drop += length($chunk) - $room; $chunk = substr($chunk, 0, $room); $ahead = 1; }
    if (length $chunk) { $pending .= $chunk; $sent += length $chunk; $real += length $chunk; $starved = 0; }
    $last_real = int($now);
  }
  # The mic is not keeping up: silence, up to KEEP behind the clock. Once
  # that has started it continues on every pass until mic data returns, so
  # the stream is AT KEEP when it does — not somewhere between KEEP and
  # LATE, which is what would decide where the next feeder lands.
  if (!$full && ($target - $sent > $LATE || ($starved && $target - $sent > $KEEP))) {
    $starved = 1;
    my $fill = $target - $sent - $KEEP;
    $fill = $RATE * $BPS if $fill > $RATE * $BPS;    # at most 1 s per pass, like the tap
    $fill -= $fill % $BPS;
    $pending .= "\0" x $fill; $sent += $fill; $sil += $fill;
    $carry = '';                                     # a partial sample from a dead feeder
  }
  while (length $pending) {
    my $w = syswrite($o, $pending);
    if (defined $w) { substr($pending, 0, $w, ''); $written += $w; next; }
    $run = 0 if $!{EPIPE};                           # the mux is gone
    last;                                            # EAGAIN: the pipe is full
  }
  if (($first && $last_real) || $now - $last_state >= 1) { $last_state = $now; write_state(); }
  # Sleep on the file descriptors, not on the clock alone: wake as soon as
  # the feeder has data or the mux has room. With a plain 10 ms nap this
  # loop was measured at ~14 passes a second, each writing 8 KiB — 0.6x
  # real time, with the mux starving.
  my ($rin, $win) = ('', '');
  vec($rin, fileno($in), 1) = 1 unless length($pending) >= $MAXPEND;
  vec($win, fileno($o), 1) = 1 if length $pending;
  select($rin, $win, undef, 0.01);
}
write_state();
PERL
}

# Start a feeder for the opt-in layout. Sets FEED_PID and records it in
# <id>.mic.pid (and <id>.vpio.pid in VPIO mode, which yCal's stale-state
# cleanup already knows). Returns 2 when there is no input device to open
# — and then leaves NO pid file behind, so nothing mistakes "never started"
# for "started and died".
# Also sets FEED_NAME (what to put on MIC_SKIP should it deliver nothing; ""
# for voiceproc-mic, which picks its device itself) and FEED_DEVICES (the
# input devices there were when it started).
FEED_PID=""; FEED_NAME=""; FEED_DEVICES=""
MIC_NO_VPIO=0      # 1 once voiceproc-mic delivered nothing: the plain mic from then on
start_mic_feeder() {
  local event_id="$1"
  local src_fifo="${STATE_DIR}/${event_id}.micsrc.fifo"
  local mic_log="${STATE_DIR}/${event_id}.mic.log"
  FEED_PID=""; FEED_NAME=""
  rm -f "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.vpio.pid"
  # Only ever write into the FIFO. If it is gone the recording is being
  # torn down, and `>` would create a plain file and fill it with PCM.
  [[ -p "$src_fifo" ]] || return 3
  pick_recorder_ffmpeg
  FEED_DEVICES="$(list_devices | device_names)"
  if [[ "${YCAL_MIC_VPIO:-}" == "1" && -x "$VPIO_BIN" && $MIC_NO_VPIO -eq 0 ]]; then
    # With no device there is nothing for it to open. Not checked at start:
    # the default layout does not either, and a listing can fail.
    [[ -n "$FEED_DEVICES" || -z "$LIST_LIMIT" ]] || { MIC_NOTE=""; return 2; }
    # YCAL_MIC_NAME (if set) is read by the helper to pin the device;
    # otherwise it opens the system default input itself.
    nohup "$VPIO_BIN" > "$src_fifo" 2>> "${STATE_DIR}/${event_id}.vpio.log" &
    FEED_PID=$!
    echo "$FEED_PID" > "${STATE_DIR}/${event_id}.mic.pid"   # before anything else: `stop` goes by it
    echo "$FEED_PID" > "${STATE_DIR}/${event_id}.vpio.pid"
    rec_log "$event_id" "mic: voiceproc-mic (${YCAL_MIC_NAME:-system default input}) feeder pid=$FEED_PID"
  else
    resolve_mic || return 2
    # -ac 1 / -ar 48000 are OUTPUT options here (the avfoundation indev
    # rejects them as input options). -flush_packets 1 keeps the FIFO fed
    # packet by packet instead of in 32 KB bursts.
    nohup "$REC_FFMPEG" -hide_banner -nostdin -loglevel warning \
      -f avfoundation -i ":${MIC_IDX}" \
      -vn -ac 1 -ar 48000 -f f32le -flush_packets 1 pipe:1 \
      > "$src_fifo" 2>> "$mic_log" &
    FEED_PID=$!
    echo "$FEED_PID" > "${STATE_DIR}/${event_id}.mic.pid"
    FEED_NAME="$MIC_LABEL"
    rec_log "$event_id" "mic: \"${MIC_LABEL}\" [avfoundation :${MIC_IDX}] via ${MIC_HOW}${MIC_NOTE:+ — $MIC_NOTE} feeder pid=$FEED_PID"
  fi
  return 0
}

# The running feeder delivered nothing: do not pick its device again until
# another one has worked or all of them have been tried, and from then on only
# when there is no other.
skip_this_mic() {
  if [[ -n "$FEED_NAME" ]]; then
    MIC_SKIP="${MIC_SKIP:+$MIC_SKIP$'\n'}$FEED_NAME"
    MIC_SILENT="${MIC_SILENT:+$MIC_SILENT$'\n'}$FEED_NAME"
  else
    MIC_NO_VPIO=1
  fi
}

# TERM, then KILL: a feeder stuck on a vanished device may not act on TERM.
kill_feeder() {
  local pid="$1"
  [[ -n "$pid" ]] || return 0
  kill -TERM "$pid" 2>/dev/null || return 0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -KILL "$pid" 2>/dev/null || true
}

# Epoch second of the last real mic data the pump saw (0 = none yet).
pump_last_real() {
  local v="" f="${STATE_DIR}/${1}.mic.state"
  if [[ -f "$f" ]]; then read -r v _ < "$f" || true; fi
  [[ "$v" =~ ^[0-9]+$ ]] || v=0
  echo "$v"
}

# The same for data other than zeros.
pump_last_sound() {
  local line=() f="${STATE_DIR}/${1}.mic.state"
  if [[ -f "$f" ]]; then read -r -a line < "$f" || true; fi
  if [[ "${line[8]:-}" =~ ^[0-9]+$ ]]; then echo "${line[8]}"; else echo 0; fi
}

# Field $2 of the pump's state (5 = held up, 6 = without system audio, 7 = not on
# its clock, 8 = ahead): 1 or 0.
pump_flag() {
  local line=() f="${STATE_DIR}/${1}.mic.state"
  if [[ -f "$f" ]]; then read -r -a line < "$f" || true; fi
  if [[ "${line[$(( $2 - 1 ))]:-0}" == "1" ]]; then echo 1; else echo 0; fi
}

# What the watcher makes of the current feeder — pure, table-tested in
# tests/recorder/check.mjs. Prints one word, or nothing when all is well.
#   $1 process alive (1/0)
#   $2 it has delivered audio since it started (1/0)
#   $3 seconds since its last audio (or since its start, if none)
#   $4 how long that may be: MIC_FREEZE_SECS, or MIC_GONE_SECS when its
#      device has left the list; MIC_OPEN_SECS for one that has delivered nothing yet
#
#   exited          it worked, then the process ended    → replace, uses budget
#   stalled         it worked, then went quiet           → replace, uses budget
#   failed-to-open  it never delivered a sample          → next device, FREE
#
# Only a feeder that actually delivered audio can use up the restart budget.
# One that never opened its device — no permission, or the device vanished
# between being listed and being opened — is the same situation as "no
# input device", and that may last an hour without costing anything.
feeder_verdict() {
  local alive="$1" delivered="$2" quiet_for="$3" threshold="$4"
  if [[ "$alive" != "1" ]]; then
    if [[ "$delivered" == "1" ]]; then echo "exited"; else echo "failed-to-open"; fi
  elif (( quiet_for >= threshold )); then
    if [[ "$delivered" == "1" ]]; then echo "stalled"; else echo "failed-to-open"; fi
  fi
}

# Seconds to wait before replacing a feeder that died, given how many have
# died in a row (1 = the first). The first is replaced at once — that is the
# AirPods case — and a device that keeps dropping is retried ever more
# slowly instead of burning the budget in a minute.
feeder_backoff_secs() {
  case "$1" in
    0|1) echo 0 ;;
    2)   echo 5 ;;
    3)   echo 10 ;;
    4)   echo 20 ;;
    5)   echo 40 ;;
    *)   echo 60 ;;
  esac
}

# What new lines of coreaudio-tap's log (stdin) say about system audio.
# Args: now (epoch s), since (epoch s it has been missing; 0 = it is not), and
# for how many seconds the tap last said it was missing. Prints
#   lost <since>        it went missing
#   gap <since> <to>    it was missing and is back
#   state <since> <n>   what to pass in next time (always the last line)
# The tap's lines carry no time of day, only "no system samples for Ns", one
# every 3 s: it can have been back for that long after the last of them.
sys_audio_scan() {
  awk -v now="$1" -v since="$2" -v n="$3" '
    /dead audio .* for [0-9]+s/ {
      match($0, /for [0-9]+s/); n = substr($0, RSTART + 4, RLENGTH - 5) + 0; missing = 1
    }
    /audio flowing/ {
      if (since == 0 && missing) since = now - n
      if (since > 0) { to = since + n + 3; if (to > now) to = now; print "gap", since, to }
      since = 0; n = 0; missing = 0
    }
    END {
      if (since == 0 && missing) { since = now - n; print "lost", since }
      print "state", since, n
    }'
}

# The names mic_choices ($1 as its $3) has for the watcher at this moment.
other_mics() {
  local list; list="$(list_devices)"
  mic_choices "$list" "$(audio_report)" "${1:-}" | device_names
}

# Background watcher with three independent triggers:
#
#   1. System audio lost: coreaudio-tap's log says it has no system samples
#      (the display is asleep, ScreenCaptureKit failed). This NEVER ends the
#      recording: the tap pads silence and keeps retrying, so the mic channel
#      is fine and system audio comes back by itself when it can. It is
#      written down in <id>.system-audio.log (sys_audio_scan's lost / gap
#      lines), which meetRecorder.ts reads to tell the user and to mark the
#      transcript and the note. Up to 0.8.79 it ended the recording on
#      `restart 10/10` + three `dead audio` lines, without looking at the
#      `audio flowing` between them: a loss of a few seconds after an earlier,
#      recovered one cost the rest of the meeting (tests/system-audio).
#
#   2. Output-freeze watchdog: catches the case the tap-log trigger CANNOT
#      see — the tap process stays ALIVE and logs nothing, but its
#      ScreenCaptureKit stream silently stops delivering samples. The
#      `join` filter (L=mic, R=sys) is a HARD sync: with the sys side
#      starved and the FIFO never EOF-ing (the keep-alive holds it open),
#      join blocks and the whole mux deadlocks — the output file stops
#      growing while ffmpeg burns the rest of the meeting producing nothing.
#      We lost ~55 min of a 100-min meeting to exactly this (2026-06-02):
#      tap.log was 108B with no error, output froze at 45 min. So we watch
#      the output file directly: if it hasn't grown for OUTPUT_FREEZE_SECS
#      while ffmpeg is alive, the mux is wedged (with -flush_packets 1 the
#      fragmented AAC grows every ~4s, dead silence included, so zero
#      growth for minutes is definitive), and we end the recording. The
#      fragmented-mp4 container (see the ffmpeg invocation) means
#      everything captured up to the freeze is already a valid, playable
#      file, transcribed normally.
#
#   3. Mic supervision — ONLY in the opt-in feeder layout (it is keyed on
#      <id>.mic.pump.pid, which the default layout never writes): replace
#      a feeder that exited or stopped delivering. See "Mic feeder".
#
# Exits when ffmpeg is gone (recording ended for any reason) or when the
# parent script explicitly SIGTERMs it. On the way out it reaps the feeder
# and the pump, so a recording that ended WITHOUT `stop` (ffmpeg's -t
# boundary, a crash) cannot leave a process holding the mic.
OUTPUT_FREEZE_SECS="${YCAL_OUTPUT_FREEZE_SECS:-240}"
MIC_GONE_SECS="${YCAL_MIC_GONE_SECS:-3}"
MIC_FREEZE_SECS="${YCAL_MIC_FREEZE_SECS:-20}"
MIC_OPEN_SECS="${YCAL_MIC_OPEN_SECS:-8}"
MIC_MAX_RESTARTS="${YCAL_MIC_MAX_RESTARTS:-20}"
MIC_RETRY_SECS="${YCAL_MIC_RETRY_SECS:-10}"
MIC_ZERO_SECS="${YCAL_MIC_ZERO_SECS:-10}"
MIC_HEALTHY_SECS="${YCAL_MIC_HEALTHY_SECS:-60}"   # after that long a loss is a first one again
MIC_MAX_DROPS=5                                   # …but from this one on in a recording, none is

watch_recording() {
  local event_id="$1"
  local ffmpeg_pid="$2"
  local out_file="$3"
  local tap_log="${STATE_DIR}/${event_id}.tap.log"
  local sys_log="${STATE_DIR}/${event_id}.system-audio.log"
  local mic_pid_file="${STATE_DIR}/${event_id}.mic.pid"
  local pump_pid_file="${STATE_DIR}/${event_id}.mic.pump.pid"
  local nap_pid=""
  # 10 s is what the default layout has always polled at. The feeder layout
  # polls faster: its checks are a stat and a kill -0, and the poll is what
  # bounds how long a dead mic goes unnoticed.
  local poll=10
  [[ -f "$pump_pid_file" ]] && poll=1
  poll="${YCAL_WATCH_POLL_SECS:-$poll}"
  # Trap so a SIGTERM from stop() exits the loop instead of leaving an
  # orphan polling the log after the recording is gone. The poll sleeps in
  # the background under `wait` so the trap runs at once rather than after
  # the sleep.
  trap '[[ -n "$nap_pid" ]] && kill "$nap_pid" 2>/dev/null; exit 0' TERM INT
  local last_size=-1 last_grow=$SECONDS
  # Trigger 1 state: tap-log lines already read, and sys_audio_scan's own.
  local tap_seen=0 tap_lines sys_since=0 sys_missing=0 ev a b
  # Trigger 3 state. feed_pid is "" while there is no feeder to supervise.
  local feed_pid="" feed_started=0 mic_restarts=0 mic_streak=0 mic_next_try=0
  local mic_gave_up=0 mic_absent_logged=0 now last_real delivered quiet_for alive verdict wait_s patience without sys_late=0 began clock_told=0 early ahead_told=0
  local gap_log="${STATE_DIR}/${event_id}.mic-gap.log" mic_lost=0 mic_what mic_dropped="" others
  # 1 while the feeder running is one opened in place of the user's own and has
  # given nothing but zeros. A muted microphone looks just the same, and to open
  # another one behind the user's back would be worse than silence. So it is not
  # asked of the one the user chose for the recording, nor of a pinned one, nor of
  # any that has had sound in this recording (MIC_HEARD).
  local unheard=0 zeros_told=0
  # One on MIC_SILENT may have failed only for a moment. When the one in use keeps
  # dropping and there is no other, one of them gets another chance, each in turn
  # (`probed` had theirs), in the time there is to wait anyway: until probe_until,
  # when the one that drops is due again.
  local probe_until=0 probed="" silent
  if [[ -f "$pump_pid_file" ]]; then
    LIST_LIMIT=5
    feed_started="$(date +%s)"; began="$feed_started"
    if [[ -f "$mic_pid_file" ]]; then
      feed_pid="$(cat "$mic_pid_file" 2>/dev/null)"
      FEED_NAME="${YCAL_WATCH_MIC:-}"
      FEED_DEVICES="$(list_devices | device_names)"
      # `start` had to give up on voiceproc-mic.
      [[ -n "$FEED_NAME" ]] && MIC_NO_VPIO=1
      MIC_SILENT="${YCAL_WATCH_SILENT:-}"; MIC_BEGAN="$FEED_NAME"
      if [[ "${YCAL_WATCH_INSTEAD:-}" == "1" ]]; then unheard=1; else MIC_OWN="$FEED_NAME"; fi
    fi
    MIC_INSTEAD=1
    # `start` went on without having heard the mic: missing from the start.
    if (( $(pump_last_real "$event_id") == 0 )); then
      mic_lost="$feed_started"; echo "lost $mic_lost" >> "$gap_log"
    fi
  fi
  while kill -0 "$ffmpeg_pid" 2>/dev/null; do
    sleep "$poll" &
    nap_pid=$!
    wait "$nap_pid" 2>/dev/null
    nap_pid=""
    kill -0 "$ffmpeg_pid" 2>/dev/null || break

    # ── Trigger 2: output-freeze watchdog ──────────────────────────────
    if [[ -n "$out_file" && -f "$out_file" ]]; then
      local sz
      sz=$(stat -f%z "$out_file" 2>/dev/null || echo 0)
      if [[ "$sz" -gt "$last_size" ]]; then
        last_size="$sz"; last_grow=$SECONDS
      elif (( SECONDS - last_grow >= OUTPUT_FREEZE_SECS )); then
        rec_log "$event_id" "output frozen ${OUTPUT_FREEZE_SECS}s (size=${sz}B) — mux wedged (tap likely stalled); ending recording"
        # No failure marker: the fragmented mp4 is valid up to the freeze.
        kill -INT "$ffmpeg_pid" 2>/dev/null || true
        sleep 5;  kill -0 "$ffmpeg_pid" 2>/dev/null && kill -TERM "$ffmpeg_pid" 2>/dev/null || true
        sleep 5;  kill -0 "$ffmpeg_pid" 2>/dev/null && kill -KILL "$ffmpeg_pid" 2>/dev/null || true
        break
      fi
    fi

    # ── Trigger 3: mic supervision (feeder layout only) ────────────────
    if [[ -f "$pump_pid_file" ]]; then
      now="$(date +%s)"
      # System audio that has not begun is system audio that is missing.
      without="$(pump_flag "$event_id" 6)"
      if (( without == 1 && sys_late == 0 )); then
        sys_late=1
        rec_log "$event_id" "system audio has not started — the microphone is recorded, with silence for the others"
        echo "lost $began" >> "$sys_log"
      elif (( without == 0 && sys_late == 1 )); then
        sys_late=0; echo "gap $began $now" >> "$sys_log"
        rec_log "$event_id" "system audio has started after $(( now - began ))s"
      fi
      if (( clock_told == 0 )); then
        if (( $(pump_flag "$event_id" 7) == 1 )); then
          clock_told=1; rec_log "$event_id" "nothing noted when system audio began — the two channels may be apart"
        elif [[ -s "${STATE_DIR}/${event_id}.tap.began" ]]; then
          clock_told=1; early="$(awk '$2 > 0.1 { print $2 }' "${STATE_DIR}/${event_id}.tap.began")" || true
          [[ -n "$early" ]] && rec_log "$event_id" "the start of system audio was noted late — the two channels may be up to ${early}s apart"
        fi
      fi
      if (( ahead_told == 0 && $(pump_flag "$event_id" 8) == 1 )); then
        ahead_told=1; rec_log "$event_id" "mic: its sound came late — from here on up to 80 ms earlier against system audio than at the start"
      fi
      # Held up: nobody is listening to the feeder, so its silence means nothing.
      if [[ -n "$feed_pid" ]] && (( $(pump_flag "$event_id" 5) == 0 )); then
        last_real="$(pump_last_real "$event_id")"
        alive=0; kill -0 "$feed_pid" 2>/dev/null && alive=1
        # Later than the second it was started in: that one may still hold
        # the last audio of the feeder before it.
        if (( last_real > feed_started )); then
          delivered=1; quiet_for=$(( now - last_real )); patience=$MIC_FREEZE_SECS
          if (( alive == 1 && quiet_for >= MIC_GONE_SECS && quiet_for < MIC_FREEZE_SECS )) \
            && mic_left "$FEED_DEVICES" "$(list_devices | device_names)"; then
            patience=$MIC_GONE_SECS
          fi
        else
          delivered=0; quiet_for=$(( now - feed_started )); patience=$MIC_OPEN_SECS
        fi
        verdict="$(feeder_verdict "$alive" "$delivered" "$quiet_for" "$patience")"
        if (( unheard == 1 )) && (( $(pump_last_sound "$event_id") > feed_started )); then
          unheard=0; MIC_HEARD="${MIC_HEARD:+$MIC_HEARD$'\n'}$FEED_NAME"
        fi
        if [[ -z "$verdict" ]] && (( unheard == 1 && delivered == 1 && now - feed_started >= MIC_ZERO_SECS )); then verdict="only-zeros"; fi
        if (( mic_lost == 0 )) && [[ -n "$verdict" || ( $delivered -eq 1 && $quiet_for -ge $MIC_GONE_SECS ) ]]; then
          mic_lost=$(( delivered == 1 && unheard == 0 ? last_real : feed_started ))
          echo "lost $mic_lost" >> "$gap_log"
        fi
        case "$verdict" in
          exited|stalled)
            mic_restarts=$(( mic_restarts + 1 ))
            mic_streak=$(( mic_streak + 1 ))
            wait_s="$(feeder_backoff_secs "$mic_streak")"
            mic_next_try=$(( now + wait_s ))
            mic_what=""
            if [[ "$verdict" == "stalled" ]]; then
              mic_what=" after ${quiet_for}s without audio, every device still listed"
              (( patience < MIC_FREEZE_SECS )) && mic_what=" after ${quiet_for}s without audio, it has left the device list"
            fi
            # The first loss opens the default input again. One that keeps
            # dropping is still that default, so from the second on it is passed
            # over, with any other that dropped since: AirPods with a bad
            # connection must not cost the user the built-in mic. With nothing
            # else to open it is the same one again, as before.
            MIC_SKIP=""; MIC_DROPPED=""; probe_until=0
            if (( mic_streak >= 2 || mic_restarts >= MIC_MAX_DROPS )); then
              if [[ -z "$FEED_NAME" ]]; then
                skip_this_mic; others="the plain microphone"   # it was voiceproc-mic
              else
                mic_dropped="${mic_dropped:+$mic_dropped$'\n'}$FEED_NAME"
                MIC_DROPPED="$mic_dropped"; others="$(other_mics fresh)"
                if [[ -z "$others" ]]; then mic_dropped="$FEED_NAME"; MIC_DROPPED="$mic_dropped"; others="$(other_mics fresh)"; fi
              fi
              if [[ -n "$others" ]]; then
                wait_s="$(feeder_backoff_secs $(( mic_streak - 1 )))"; mic_next_try=$(( now + wait_s ))
                mic_what="${mic_what}, it keeps dropping: another microphone next"
              elif [[ -n "$MIC_SILENT" ]]; then
                silent="$(MIC_SKIP="$mic_dropped"$'\n'"$probed"; other_mics)"
                if [[ -z "$silent" ]] && (( wait_s >= MIC_OPEN_SECS )); then
                  probed=""; silent="$(MIC_SKIP="$mic_dropped"; other_mics)"
                fi
                # Once each even with nothing to wait for: when the restarts are
                # used up on the one that drops, a good one must not be left untried.
                if [[ -n "$silent" ]] && (( wait_s >= MIC_OPEN_SECS || mic_restarts >= MIC_MAX_DROPS )); then
                  MIC_SKIP="$mic_dropped"$'\n'"$probed"
                  probe_until=$mic_next_try; mic_next_try=$now
                  mic_what="${mic_what}, it keeps dropping: meanwhile one that gave nothing before"
                fi
              fi
            fi
            rec_log "$event_id" "mic: feeder ${verdict}${mic_what} (${mic_restarts}/${MIC_MAX_RESTARTS} of the restart budget) — silence on the mic channel, new feeder in ${wait_s}s"
            kill_feeder "$feed_pid"; feed_pid=""; rm -f "$mic_pid_file" "${STATE_DIR}/${event_id}.vpio.pid"
            ;;
          failed-to-open)
            mic_next_try=$now   # the next device at once; none left → below
            if (( mic_absent_logged == 0 )); then
              mic_absent_logged=1
              rec_log "$event_id" "mic: feeder never delivered audio (could not open the device) — silence on the mic channel, trying the other devices, then all of them again every ${MIC_RETRY_SECS}s; not counted against the restart budget"
            fi
            kill_feeder "$feed_pid"; feed_pid=""; rm -f "$mic_pid_file" "${STATE_DIR}/${event_id}.vpio.pid"
            if (( probe_until > 0 )); then
              MIC_SKIP=""; mic_next_try=$probe_until; probe_until=0; probed="${probed:+$probed$'\n'}$FEED_NAME"
            fi
            skip_this_mic
            ;;
          only-zeros)
            # On record as missing (above). Another one if there is any, one that
            # kept dropping included; else this one stays, should it come to life.
            if (( zeros_told == 0 )); then
              zeros_told=1
              rec_log "$event_id" "mic: \"${FEED_NAME}\" has given nothing but silence for $(( now - feed_started ))s — taken for no microphone"
            fi
            # Not before the one that drops is due again (probe_until): going back
            # to it sooner would use up the restarts.
            if (( now >= mic_next_try && now >= probe_until )); then
              mic_next_try=$(( now + MIC_RETRY_SECS ))
              others="$(MIC_SKIP="$FEED_NAME"; other_mics sound)"
              if [[ -n "$others" ]]; then
                mic_next_try=$now
                kill_feeder "$feed_pid"; feed_pid=""; rm -f "$mic_pid_file"
                if (( probe_until > 0 )); then MIC_SKIP=""; probe_until=0; probed="${probed:+$probed$'\n'}$FEED_NAME"; fi
                skip_this_mic
              fi
            fi
            ;;
          *)
            # Healthy for a minute: the next death is a first one again.
            if (( delivered == 1 && unheard == 0 && now - feed_started >= MIC_HEALTHY_SECS )); then mic_streak=0; mic_dropped=""; fi
            if (( delivered == 1 && unheard == 0 && quiet_for < MIC_GONE_SECS )); then
              mic_absent_logged=0; MIC_SKIP=""; MIC_DROPPED=""; probe_until=0
              [[ -n "$MIC_SILENT" ]] && MIC_SILENT="$(printf '%s\n' "$MIC_SILENT" | grep -Fxv -- "$FEED_NAME")" || true
              if (( mic_lost > 0 )); then
                echo "gap $mic_lost $last_real" >> "$gap_log"
                rec_log "$event_id" "mic: audio again after $(( last_real - mic_lost ))s without"
                mic_lost=0
              fi
            fi
            ;;
        esac
      fi
      if [[ -z "$feed_pid" ]] && (( now >= mic_next_try )); then
        if (( mic_restarts >= MIC_MAX_RESTARTS )); then
          if (( mic_gave_up == 0 )); then
            mic_gave_up=1
            rec_log "$event_id" "mic: restart budget used up (${mic_restarts}) — the recording continues with silence on the mic channel"
          fi
        elif start_mic_feeder "$event_id"; then
          feed_pid="$FEED_PID"; feed_started="$(date +%s)"; zeros_told=0
          # Not voiceproc-mic: whether its silences are zeros is not known.
          unheard=0; [[ -n "$FEED_NAME" && "$FEED_NAME" != "$MIC_OWN" && "$MIC_HOW" != "pinned" ]] \
            && ! grep -Fxq -- "$FEED_NAME" <<< "$MIC_HEARD" && unheard=1
        else
          mic_next_try=$(( now + MIC_RETRY_SECS ))
          if (( mic_absent_logged == 0 )); then
            mic_absent_logged=1
            rec_log "$event_id" "mic: no input device to open${MIC_NOTE:+ ($MIC_NOTE)} — silence on the mic channel, looking again every ${MIC_RETRY_SECS}s; not counted against the restart budget"
          fi
          MIC_SKIP=""   # all of them were tried: begin again
        fi
      fi
    fi

    # ── Trigger 1: system audio lost / back ────────────────────────────
    [[ -f "$tap_log" ]] || continue
    tap_lines=$(wc -l < "$tap_log" | tr -d ' ')
    (( tap_lines > tap_seen )) || continue
    while read -r ev a b; do
      case "$ev" in
        lost)
          echo "lost $a" >> "$sys_log"
          rec_log "$event_id" "system audio lost — the microphone keeps recording"
          ;;
        gap)
          echo "gap $a $b" >> "$sys_log"
          rec_log "$event_id" "system audio is back after $(( b - a ))s"
          ;;
        state) sys_since="$a"; sys_missing="$b" ;;
      esac
    done < <(sed -n "$((tap_seen + 1)),${tap_lines}p" "$tap_log" | sys_audio_scan "$(date +%s)" "$sys_since" "$sys_missing")
    tap_seen=$tap_lines
  done

  # ffmpeg is gone (or going). Nothing reads the mic FIFO any more.
  if [[ -f "$pump_pid_file" ]]; then
    kill_feeder "$feed_pid"
    [[ -f "$mic_pid_file" ]] && kill_feeder "$(cat "$mic_pid_file" 2>/dev/null)"
    kill -TERM "$(cat "$pump_pid_file" 2>/dev/null)" 2>/dev/null || true
  fi
}

# `start` proper is start_once; this wrapper is the safety net for the
# default-device lookup. Choosing the macOS default input instead of
# avfoundation's first device must never make a start FAIL that would have
# succeeded before: if the mux ffmpeg dies on startup, the device came from
# that lookup (not a pinned mic), and it is not the first device anyway,
# try once more on the first device — what `main` has always opened —
# before giving up. Default layout only: the opt-in feeder layout has its
# own start check, and VPIO does not go through the lookup.
START_FAILED_AT=""
FORCE_FIRST_MIC=0
NEW_FILE=""   # what this start records into, unless it was there before
start() {
  local rc=0 first
  START_FAILED_AT=""; FORCE_FIRST_MIC=0; NEW_FILE=""
  start_once "$@" || rc=$?
  if [[ $rc -eq 3 && "$START_FAILED_AT" == "mux" && "$MIC_HOW" == "system-default" ]]; then
    first="$(first_mic_index)"
    if [[ -n "$first" && "$first" != "$MIC_IDX" ]]; then
      rec_log "${1:-?}" "mic: ffmpeg could not start on \"${MIC_LABEL}\" [avfoundation :${MIC_IDX}] (the macOS default input) — trying once more on the first device [avfoundation :${first}]"
      FORCE_FIRST_MIC=1; rc=0
      start_once "$@" || rc=$?
    fi
  fi
  # Feeder layout only, see start_once.
  local base="${STATE_DIR}/${1:-}" mux
  if [[ "$(cat "${base}.starting" 2>/dev/null)" == "$$" ]]; then
    if [[ $rc -ne 0 ]]; then
      # The file it had begun is no recording, and yCal would take it for one
      # (hasLocalTake). Not before ffmpeg is gone: it may be about to make it.
      if [[ -n "$NEW_FILE" ]]; then
        mux="$(cat "${base}.pid" 2>/dev/null)" || true
        if [[ -n "$mux" ]]; then wait_gone "$mux" 5; kill -KILL "$mux" 2>/dev/null || true; fi
        rm -f "$NEW_FILE"
      fi
      rm -f "${base}.pid" "${base}.tap.pid" "${base}.keep.pid" "${base}.mic.pump.pid" "${base}.mic.pid" \
        "${base}.vpio.pid" "${base}.file" "${base}.mic.state" "${base}.tap.began"
    fi
    rm -f "${base}.starting"
  fi
  return $rc
}

start_once() {
  local event_id="${1:?event_id required}"
  local title="${2:-meeting}"
  local max_seconds="${3:-}"
  START_FAILED_AT=""
  local pid_file="${STATE_DIR}/${event_id}.pid"
  local tap_pid_file="${STATE_DIR}/${event_id}.tap.pid"
  local audio_marker="${STATE_DIR}/${event_id}.file"
  local fifo="${STATE_DIR}/${event_id}.fifo"

  if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "[record-meet] already recording $event_id (pid $(cat "$pid_file"))" >&2
    [[ -f "$audio_marker" ]] && cat "$audio_marker"
    return 0
  fi

  # In the feeder layout this can take half a minute, trying one microphone
  # after the other, and `stop` may come meanwhile (the user, or yCal quitting).
  # So it says that it is at it, and every process below is written down as
  # soon as it runs, not once all of them do.
  if [[ "${YCAL_MIC_FEEDER:-}" == "1" ]]; then echo $$ > "${STATE_DIR}/${event_id}.starting"; fi

  if [[ ! -x "$TAP_BIN" ]]; then
    echo "[record-meet] coreaudio-tap not found at $TAP_BIN" >&2
    echo "                Run tools/recording/install.sh, or set YCAL_COREAUDIO_TAP." >&2
    return 2
  fi

  pick_recorder_ffmpeg
  rec_log "$event_id" "$(recorder_ffmpeg_line)"   # yCal reads this line off our stderr
  # Decide the mic capture path. VPIO (Apple Voice Processing) routes the
  # mic through a helper that echo-cancels speaker bleed; raw avfoundation
  # opens the hardware device directly. We resolve the raw device index up
  # front only when we'll actually use it.
  local use_vpio=0
  if [[ "${YCAL_MIC_VPIO:-}" == "1" && -x "$VPIO_BIN" ]]; then
    use_vpio=1
  fi
  # The opt-in feeder layout (see "Mic feeder"). Needs perl for the pump;
  # without it we record the way we always have rather than not at all.
  local use_feeder=0
  if [[ "${YCAL_MIC_FEEDER:-}" == "1" ]]; then
    if command -v perl >/dev/null 2>&1; then
      use_feeder=1
    else
      rec_log "$event_id" "mic: YCAL_MIC_FEEDER=1 but perl is not on PATH — using the direct layout"
    fi
  fi
  local mic=""
  if [[ $use_vpio -eq 0 && $use_feeder -eq 0 && $FORCE_FIRST_MIC -eq 1 ]]; then
    # The second attempt of start(): the first device, as on `main`.
    local devices_now; devices_now="$(list_devices)"
    MIC_IDX="$(printf '%s\n' "$devices_now" | pick_first_device_index)"
    if [[ -z "$MIC_IDX" ]]; then
      echo "[record-meet] no microphone device found" >&2
      return 2
    fi
    MIC_LABEL="$(printf '%s\n' "$devices_now" | device_name_at "$MIC_IDX")"
    MIC_HOW="first-device"; MIC_NOTE="the macOS default input could not be opened"
    mic="$MIC_IDX"
    rec_log "$event_id" "mic: \"${MIC_LABEL}\" [avfoundation :${MIC_IDX}] via ${MIC_HOW} — ${MIC_NOTE}"
  elif [[ $use_vpio -eq 0 && $use_feeder -eq 0 ]]; then
    if ! resolve_mic; then
      rec_log "$event_id" "mic: no input device found${MIC_NOTE:+ ($MIC_NOTE)}"
      echo "[record-meet] no microphone device found" >&2
      return 2
    fi
    mic="$MIC_IDX"
    rec_log "$event_id" "mic: \"${MIC_LABEL}\" [avfoundation :${MIC_IDX}] via ${MIC_HOW}${MIC_NOTE:+ — $MIC_NOTE}"
  elif [[ $use_feeder -eq 0 ]]; then
    rec_log "$event_id" "mic: voiceproc-mic (${YCAL_MIC_NAME:-system default input})"
  fi

  local stamp safe file
  stamp="$(date +%Y-%m-%d_%H%M)"
  safe="$(printf '%s' "$title" | LC_ALL=C tr -c 'A-Za-z0-9_\-' '-' | tr -s '-' | sed -e 's/^-//' -e 's/-$//')"
  [[ -z "$safe" ]] && safe="meeting"
  file="${OUT_DIR}/${stamp}__${safe}__${event_id}.m4a"
  # Started again within the minute: ffmpeg would write over the take there is.
  # The next minute rather than another title, so that the takes stay in order.
  if [[ $use_feeder -eq 1 ]]; then
    local later=0
    while [[ -e "$file" ]]; do
      later=$(( later + 1 ))
      file="${OUT_DIR}/$(/bin/date -v+${later}M +%Y-%m-%d_%H%M)__${safe}__${event_id}.m4a"
    done
  fi
  [[ -e "$file" ]] || NEW_FILE="$file"

  # Named pipe carries 16 kHz mono float32 PCM from coreaudio-tap to ffmpeg.
  # Recreate fresh in case a previous run left a stale node. The feeder
  # layout's files go too: the watcher's mic supervision is keyed on them,
  # and a stale one would switch it on for a default-layout recording.
  rm -f "$fifo" "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.mic.pump.pid" \
    "${STATE_DIR}/${event_id}.mic.state" "${STATE_DIR}/${event_id}.micsrc.fifo"
  mkfifo "$fifo"

  # coreaudio-tap watches its stdin for EOF as a "parent died" signal.
  # /dev/null fires that watcher immediately (read returns 0), so the
  # binary exits cleanly before recording even starts — with no stderr
  # output, which makes it look like a permission failure. Instead we
  # back stdin with a FIFO and keep the write-end pinned open by a
  # silent `sleep` running under nohup. Sleep never writes, so the
  # dispatch read source on the tap side has no data + no EOF and
  # stays dormant until we SIGTERM either process on stop.
  #
  # This is the tap's ORPHAN signal, and it is the one teardown path that
  # still works when the tap's own control path is wedged. Killing keep_pid
  # (stop() does, and so does anything that takes down our process group)
  # closes the write end, the tap reads EOF and exits. Don't back the tap's
  # stdin with anything that can't signal EOF.
  local stdin_fifo="${STATE_DIR}/${event_id}.stdin"
  rm -f "$stdin_fifo"; mkfifo "$stdin_fifo"
  local began_note="${STATE_DIR}/${event_id}.tap.began"
  if [[ $use_feeder -eq 1 ]]; then
    # The pump goes by when this log begins (one from an earlier take must not
    # count), and what looks for that has to be looking before the tap runs.
    rm -f "${STATE_DIR}/${event_id}.tap.log" "$began_note"
    nohup perl -e "$(tap_clock_program)" "${STATE_DIR}/${event_id}.tap.log" "$began_note" "$stdin_fifo" \
      >/dev/null 2>> "${STATE_DIR}/${event_id}.mic.log" &
    local clock_pid=$! asked=$SECONDS
    # By the clock, 2 to 3 s: nothing is recorded yet, and 200 naps of 0.01 s
    # take 15 s.
    while [[ ! -e "$began_note" ]] && kill -0 "$clock_pid" 2>/dev/null && (( SECONDS - asked <= 2 )); do
      sleep 0.01
    done
    if [[ ! -e "$began_note" ]]; then
      # Without it nothing is worked out: the mic starts as it did up to 0.8.81.
      kill -KILL "$clock_pid" 2>/dev/null || true
      began_note=""
    fi
  fi
  nohup bash -c "exec sleep 86400 > '$stdin_fifo'" >/dev/null 2>&1 &
  local keep_pid=$!

  # Give the tap the same wall-clock budget we give ffmpeg, so a crashed yCal
  # bounds BOTH legs of the pipe rather than just the encoder. Without it the
  # tap falls back to its own 6h ceiling.
  #
  # `env` + ${x:+"$x"} rather than an array: this script's shebang resolves to
  # /bin/bash (3.2) whenever yCal spawns it with a system PATH, and 3.2 under
  # `set -u` treats "${empty[@]}" as an unbound variable. The :+ form expands
  # to zero words when unset and exactly one when set, on both 3.2 and 5.x.
  local tap_max_env=""
  [[ -n "$max_seconds" ]] && tap_max_env="YCAL_TAP_MAX_SECONDS=$max_seconds"

  nohup env ${tap_max_env:+"$tap_max_env"} "$TAP_BIN" \
    < "$stdin_fifo" > "$fifo" 2> "${STATE_DIR}/${event_id}.tap.log" &
  local tap_pid=$!
  if [[ $use_feeder -eq 1 ]]; then
    echo "$tap_pid"  > "$tap_pid_file"
    echo "$keep_pid" > "${STATE_DIR}/${event_id}.keep.pid"
  fi

  # Mic leg. mic_input holds the ffmpeg args for input #1.
  #   default, VPIO  a second FIFO fed by voiceproc-mic (48 kHz mono
  #                  float32, already echo-cancelled).
  #   default, raw   avfoundation opens the hardware device directly.
  #   feeder layout  the same second FIFO, fed by the pump, which is fed
  #                  by a replaceable feeder through <id>.micsrc.fifo.
  local mic_fifo="" vpio_pid="" pump_pid="" feed_pid="" mic_input=()
  if [[ $use_feeder -eq 1 ]]; then
    local src_fifo="${STATE_DIR}/${event_id}.micsrc.fifo"
    mic_fifo="${STATE_DIR}/${event_id}.mic.fifo"
    rm -f "$mic_fifo"; mkfifo "$mic_fifo" "$src_fifo"
    nohup perl -e "$(mic_pump_program)" "$src_fifo" "$mic_fifo" "${STATE_DIR}/${event_id}.mic.state" \
      "$began_note" "${STATE_DIR}/${event_id}.tap.log" "$fifo" >/dev/null 2>> "${STATE_DIR}/${event_id}.mic.log" &
    pump_pid=$!
    echo "$pump_pid" > "${STATE_DIR}/${event_id}.mic.pump.pid"
    local feeder_rc=0
    start_mic_feeder "$event_id" || feeder_rc=$?
    if [[ $feeder_rc -ne 0 ]]; then
      kill -TERM "$tap_pid"  2>/dev/null || true
      kill -TERM "$keep_pid" 2>/dev/null || true
      kill -TERM "$pump_pid" 2>/dev/null || true
      rm -f "$fifo" "$stdin_fifo" "$mic_fifo" "$src_fifo" "${STATE_DIR}/${event_id}.tap.began"
      rec_log "$event_id" "mic: no input device found${MIC_NOTE:+ ($MIC_NOTE)}"
      echo "[record-meet] no microphone device found" >&2
      return 2
    fi
    feed_pid="$FEED_PID"
    mic_input=(-f f32le -ar 48000 -ac 1 -i "$mic_fifo")
  elif [[ $use_vpio -eq 1 ]]; then
    mic_fifo="${STATE_DIR}/${event_id}.mic.fifo"
    rm -f "$mic_fifo"; mkfifo "$mic_fifo"
    # YCAL_MIC_NAME (if set) is read by the helper to pin the device.
    nohup "$VPIO_BIN" > "$mic_fifo" 2> "${STATE_DIR}/${event_id}.vpio.log" &
    vpio_pid=$!
    mic_input=(-f f32le -ar 48000 -ac 1 -i "$mic_fifo")
  else
    mic_input=(-f avfoundation -i ":${mic}")
  fi

  # -t <max_seconds> self-terminates ffmpeg in case yCal stops polling.
  local ts_arg=()
  [[ -n "$max_seconds" ]] && ts_arg=(-t "$max_seconds")

  # NOTE: do NOT pass -nostdin here. We feed nothing to ffmpeg's stdin —
  # the FIFO is opened as an explicit input file, so ffmpeg's default
  # stdin behaviour is fine and won't fight the pipe ordering.
  #
  # We DON'T pass -ar / -ac before the avfoundation input. The
  # avfoundation indev only accepts a small set of input options
  # (audio_device_index, pixel_format, framerate, …) — passing -ar
  # there fails with "Option sample_rate not found" before the mic
  # even opens.
  #
  # Filter chain: the tap stream is 16 kHz mono and the mic is whatever
  # native rate / channel count the device serves (USB mics often go
  # 48 kHz stereo). We keep the two sources on SEPARATE channels of a
  # stereo output (L=mic, R=system) — post-meet.sh exploits this for
  # speaker-aware transcription (you on the mic, everyone else on the
  # system feed). Older recordings recorded as mono via amix still
  # transcribe fine; post-meet.sh detects channel count.
  #
  # Resample both inputs to 48 kHz mono first, then `join` into stereo
  # so the AAC encoder gets a clean stereo signal. dropout_transition
  # isn't relevant to `join` (no auto-ducking).
  #
  # Container: FRAGMENTED mp4, NOT +faststart. This recording can run for
  # hours and the process can be killed at any instant — by a wedged
  # filtergraph (if the system-audio tap stalls, `join` blocks and the
  # whole pipe deadlocks), by onSystemSuspend, or by a too-fast stop. With
  # +faststart the moov atom is written ONLY after a clean exit, then a
  # second relocation pass rewrites the whole file; a kill anywhere in that
  # window leaves ftyp+free+mdat with NO moov — unplayable, unseekable,
  # and only recoverable by decode-walking the raw AAC frames. We lost a
  # 45-minute meeting to exactly this (2026-06-02). Fragmented mp4 writes
  # an empty_moov up front and flushes self-describing moof+mdat fragments
  # every ~4s, so the file is valid and plays everything captured up to the
  # last flush no matter how ffmpeg dies. SIGINT-flush-the-trailer is now
  # best-effort polish, not a correctness requirement.
  #
  # -flush_packets 1 is what makes "every ~4s" true ON DISK. Without it
  # ffmpeg (8.1) holds the fragments in a 256 KiB write buffer: measured,
  # the file then grows in 256 KiB steps — every ~11 s for a tone at
  # 192 kbps, and not once in 30 s for digital silence (~0.5 kB/s, i.e.
  # one step per ~9 min). The watcher reads "the file stopped growing" as
  # "the mux is wedged", so a buffered quiet stretch looked exactly like a
  # stall, and a kill lost whatever sat in the buffer. With the flag the
  # file grows at every fragment, silence included.
  nohup "$REC_FFMPEG" -hide_banner -y \
    -f f32le -ar 16000 -ac 1 -i "$fifo" \
    "${mic_input[@]}" \
    -filter_complex "[0:a]aresample=48000,aformat=channel_layouts=mono[sys];[1:a]aresample=48000,aformat=channel_layouts=mono[mic];[mic][sys]join=inputs=2:channel_layout=stereo[a]" \
    -map "[a]" -ar 48000 -ac 2 -c:a aac -b:a 192k \
    -movflags +frag_keyframe+empty_moov+default_base_moof -frag_duration 4000000 \
    -flush_packets 1 \
    "${ts_arg[@]}" \
    "$file" \
    > "${STATE_DIR}/${event_id}.ffmpeg.log" 2>&1 &
  local pid=$!
  if [[ $use_feeder -eq 1 ]]; then
    echo "$pid"  > "$pid_file"
    echo "$file" > "$audio_marker"
  fi

  # ffmpeg fails fast if mic permission isn't granted, or if the FIFO
  # producer never opens. Give the group a short grace period; if any
  # dies during boot, surface it now instead of producing an empty m4a.
  sleep 0.8
  if ! kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$tap_pid"  2>/dev/null || true
    kill -TERM "$keep_pid" 2>/dev/null || true
    [[ -n "$vpio_pid" ]] && kill -TERM "$vpio_pid" 2>/dev/null || true
    [[ -n "$feed_pid" ]] && kill_feeder "$feed_pid"
    [[ -n "$pump_pid" ]] && kill -TERM "$pump_pid" 2>/dev/null || true
    rm -f "$fifo" "$stdin_fifo" "$mic_fifo" "${STATE_DIR}/${event_id}.micsrc.fifo" "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.tap.began"
    echo "[record-meet] ffmpeg died on startup — see ${STATE_DIR}/${event_id}.ffmpeg.log" >&2
    # Only the default layout's raw mic leg can be retried on another device.
    [[ $use_vpio -eq 0 && $use_feeder -eq 0 ]] && START_FAILED_AT="mux"
    return 3
  fi
  if ! kill -0 "$tap_pid" 2>/dev/null; then
    kill -INT  "$pid"      2>/dev/null || true
    kill -TERM "$keep_pid" 2>/dev/null || true
    [[ -n "$vpio_pid" ]] && kill -TERM "$vpio_pid" 2>/dev/null || true
    [[ -n "$feed_pid" ]] && kill_feeder "$feed_pid"
    [[ -n "$pump_pid" ]] && kill -TERM "$pump_pid" 2>/dev/null || true
    rm -f "$fifo" "$stdin_fifo" "$mic_fifo" "${STATE_DIR}/${event_id}.micsrc.fifo" "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.tap.began"
    echo "[record-meet] coreaudio-tap died on startup — see ${STATE_DIR}/${event_id}.tap.log" >&2
    echo "                Likely: Screen Recording permission not granted." >&2
    return 3
  fi
  if [[ $use_feeder -eq 0 && $use_vpio -eq 1 ]] && ! kill -0 "$vpio_pid" 2>/dev/null; then
    kill -INT  "$pid"      2>/dev/null || true
    kill -TERM "$tap_pid"  2>/dev/null || true
    kill -TERM "$keep_pid" 2>/dev/null || true
    rm -f "$fifo" "$stdin_fifo" "$mic_fifo"
    echo "[record-meet] voiceproc-mic died on startup — see ${STATE_DIR}/${event_id}.vpio.log" >&2
    echo "                Likely: Microphone permission not granted, or no input device." >&2
    return 3
  fi
  if [[ $use_feeder -eq 1 ]]; then
    # Fail fast, as the direct layout does when ffmpeg cannot open the mic.
    # "The feeder process is alive" proves nothing — only audio does. So wait
    # for the pump to report real mic data, YCAL_MIC_START_SECS per device
    # and twice that for the first — it is the one the user expects, a headset
    # can be slow to open, and once passed over it stays so for the meeting.
    # Try up to two others — except for a pinned mic, which the user chose.
    # Whatever the direct layout would have recorded must be recorded
    # here too: there an ffmpeg that is still opening the mic counts as
    # started, so here a feeder that is alive but has not delivered yet does
    # not fail the start either. The watcher takes it from there.
    local mic_ok=0 mic_tries=1 slow=0 silent="" instead=0 passed_over=""
    while :; do
      if mic_heard "$event_id" "$feed_pid" "$pump_pid" $(( mic_tries == 1 ? 2 : 1 )); then mic_ok=1; break; fi
      kill -0 "$feed_pid" 2>/dev/null && slow=1
      kill -0 "$pump_pid" 2>/dev/null || { slow=0; break; }
      [[ -n "$FEED_NAME" && "$MIC_HOW" == "pinned" ]] && break
      (( mic_tries < 3 )) || break
      mic_tries=$(( mic_tries + 1 ))
      silent="${FEED_NAME:-voiceproc-mic}"
      skip_this_mic
      MIC_INSTEAD=1; MIC_LAST_RESORT=1
      resolve_mic || break      # before letting go of a slow one: it may be all there is
      rec_log "$event_id" "mic: no audio from \"${silent}\" — trying another device"
      kill_feeder "$feed_pid"
      start_mic_feeder "$event_id" || break
      feed_pid="$FEED_PID"
      # The plain microphone after voiceproc-mic is still the one the user chose.
      if [[ "$silent" != "voiceproc-mic" ]]; then instead=1; fi
    done
    passed_over="$MIC_SILENT"
    MIC_SKIP=""; MIC_SILENT=""; MIC_INSTEAD=0; MIC_LAST_RESORT=0
    if [[ $mic_ok -eq 0 && $slow -eq 1 ]]; then
      passed_over=""
      # The last one tried may be dead and an earlier one merely slow.
      if ! kill -0 "$feed_pid" 2>/dev/null && start_mic_feeder "$event_id"; then feed_pid="$FEED_PID"; instead=0; fi
      mic_ok=1
      rec_log "$event_id" "mic: no audio yet — recording system audio, still trying the microphone"
    fi
    if [[ $mic_ok -eq 0 ]]; then
      kill -INT  "$pid"      2>/dev/null || true
      kill -TERM "$tap_pid"  2>/dev/null || true
      kill -TERM "$keep_pid" 2>/dev/null || true
      kill_feeder "$feed_pid"
      kill -TERM "$pump_pid" 2>/dev/null || true
      rm -f "$fifo" "$stdin_fifo" "$mic_fifo" "${STATE_DIR}/${event_id}.micsrc.fifo" \
        "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.vpio.pid" "${STATE_DIR}/${event_id}.mic.state" "${STATE_DIR}/${event_id}.tap.began"
      rec_log "$event_id" "mic: the feeder delivered no audio at start — not recording"
      echo "[record-meet] microphone delivered no audio on startup — see ${STATE_DIR}/${event_id}.mic.log" >&2
      echo "                Likely: Microphone permission not granted, or the input device went away." >&2
      return 3
    fi
  fi

  echo "$pid"      > "$pid_file"
  echo "$tap_pid"  > "$tap_pid_file"
  echo "$keep_pid" > "${STATE_DIR}/${event_id}.keep.pid"
  [[ -n "$vpio_pid" ]] && echo "$vpio_pid" > "${STATE_DIR}/${event_id}.vpio.pid"
  [[ -n "$pump_pid" ]] && echo "$pump_pid" > "${STATE_DIR}/${event_id}.mic.pump.pid"
  echo "$file"     > "$audio_marker"

  # Spawn the watcher AFTER the group is confirmed alive — it writes down
  # when system audio goes missing and ends a recording whose output froze.
  # It is this script again (`_watch`) so that, in the feeder layout, it
  # has the functions and environment it needs to start a new feeder.
  rm -f "${STATE_DIR}/${event_id}.system-audio.log" "${STATE_DIR}/${event_id}.mic-gap.log"   # an earlier take of this event
  if [[ $use_feeder -eq 1 ]]; then
    # The watcher opens microphones too. It is told which ffmpeg `start`
    # settled on: asking again in the middle of a meeting could end, without a
    # word, on the one on PATH that loses 10-20% of the sound.
    export YCAL_WATCH_FFMPEG="$REC_FFMPEG" YCAL_WATCH_MIC="$FEED_NAME" \
      YCAL_WATCH_INSTEAD="$instead" YCAL_WATCH_SILENT="$passed_over"
  fi
  nohup bash "$SELF" _watch "$event_id" "$pid" "$file" > /dev/null 2>&1 &
  local watch_pid=$!
  echo "$watch_pid" > "${STATE_DIR}/${event_id}.watch.pid"

  echo "[record-meet] started ffmpeg=$pid tap=$tap_pid keep=$keep_pid watch=$watch_pid${vpio_pid:+ vpio=$vpio_pid}${pump_pid:+ pump=$pump_pid feeder=$feed_pid} → $file" >&2
  printf '%s\n' "$file"
}

# Feeder layout, at start: wait for real mic data in the pump, until feeder $2
# or pump $3 dies or $4 times YCAL_MIC_START_SECS pass.
mic_heard() {
  local waited=0 limit=$(( ${YCAL_MIC_START_SECS:-5} * 10 * $4 ))
  while (( waited < limit )); do
    if (( $(pump_last_real "$1") > 0 )); then return 0; fi
    kill -0 "$2" 2>/dev/null || break
    kill -0 "$3" 2>/dev/null || break
    sleep 0.1; waited=$(( waited + 1 ))
  done
  # One last look: the feeder may have delivered and exited in between.
  (( $(pump_last_real "$1") > 0 ))
}

# Until process $1 is gone, at most $2 seconds by the clock ($SECONDS counts
# whole ones, so up to one less). Counting naps instead takes far longer than
# it says: fifty `sleep 0.1` were measured at up to 9 s.
wait_gone() {
  local began=$SECONDS
  while kill -0 "$1" 2>/dev/null && (( SECONDS - began < $2 )); do sleep 0.1; done
}

stop() {
  local event_id="${1:?event_id required}"
  local pid_file="${STATE_DIR}/${event_id}.pid"
  local tap_pid_file="${STATE_DIR}/${event_id}.tap.pid"
  local keep_pid_file="${STATE_DIR}/${event_id}.keep.pid"
  local watch_pid_file="${STATE_DIR}/${event_id}.watch.pid"
  local vpio_pid_file="${STATE_DIR}/${event_id}.vpio.pid"
  local mic_pid_file="${STATE_DIR}/${event_id}.mic.pid"
  local pump_pid_file="${STATE_DIR}/${event_id}.mic.pump.pid"
  local audio_marker="${STATE_DIR}/${event_id}.file"
  local fifo="${STATE_DIR}/${event_id}.fifo"
  local stdin_fifo="${STATE_DIR}/${event_id}.stdin"
  local mic_fifo="${STATE_DIR}/${event_id}.mic.fifo"
  local src_fifo="${STATE_DIR}/${event_id}.micsrc.fifo"
  local file=""
  [[ -f "$audio_marker" ]] && file="$(cat "$audio_marker")"

  # Feeder layout, and `start` is still at it: end that first, or it would go
  # on opening microphones behind our back. Halted, then asked what it has
  # running, then killed: something it started a moment ago may not be written
  # down yet.
  local starting="${STATE_DIR}/${event_id}.starting" start_pid="" start_kids="" kid
  if [[ -f "$starting" ]]; then
    start_pid="$(cat "$starting" 2>/dev/null)" || true
    if [[ -n "$start_pid" ]] && ps -o command= -p "$start_pid" 2>/dev/null | grep -q "record-meet.* start "; then
      kill -STOP "$start_pid" 2>/dev/null || true
      start_kids="$(pgrep -P "$start_pid")" || true
      kill -KILL "$start_pid" 2>/dev/null || true
      rec_log "$event_id" "stopped while it was still starting"
    fi
    rm -f "$starting"
  fi

  if [[ ! -f "$pid_file" && ! -f "$tap_pid_file" && -z "$start_pid" ]]; then
    echo "[record-meet] no active recording for $event_id" >&2
    [[ -n "$file" ]] && printf '%s\n' "$file"
    return 1
  fi

  # Feeder layout only: the watcher goes FIRST, and we wait for it. There
  # it is the one process that starts things — a feeder restart landing
  # after the FIFOs below are removed would write PCM into a plain file of
  # that name. It exits on SIGTERM at once (it polls under `wait`); 1s is
  # a ceiling, not a delay. The default layout skips this, so its stop
  # takes exactly as long as it always did (yCal's quit path allows 8s).
  if [[ -f "$pump_pid_file" && -f "$watch_pid_file" ]]; then
    local early_watch_pid; early_watch_pid="$(cat "$watch_pid_file")"
    if kill -TERM "$early_watch_pid" 2>/dev/null; then
      for _ in $(seq 1 10); do
        sleep 0.1; kill -0 "$early_watch_pid" 2>/dev/null || break
      done
      kill -KILL "$early_watch_pid" 2>/dev/null || true
    fi
  fi

  # SIGINT ffmpeg first — lets it write a clean closing fragment and exit
  # tidily. With the fragmented-mp4 container the file is ALREADY valid
  # (moof+mdat fragments flushed every ~4s), so this is polish, not a
  # correctness requirement — a SIGTERM/SIGKILL still leaves a playable
  # file. 5s budget; fall back to SIGTERM if it's still around.
  if [[ -f "$pid_file" ]]; then
    local pid; pid="$(cat "$pid_file")"
    if kill -0 "$pid" 2>/dev/null; then
      # An ffmpeg blocked on a mic that is gone may ignore INT and TERM, and
      # would hold the device for good if we did not get as far as KILL —
      # which has to be within the 8s yCal's quit path gives this script.
      kill -INT "$pid" 2>/dev/null || true
      wait_gone "$pid" 5
      if kill -TERM "$pid" 2>/dev/null; then
        wait_gone "$pid" 2
        kill -KILL "$pid" 2>/dev/null || true
      fi
    fi
  fi
  # Then stop coreaudio-tap. SIGTERM is what its main.swift handler
  # listens for; it exits cleanly.
  if [[ -f "$tap_pid_file" ]]; then
    local tap_pid; tap_pid="$(cat "$tap_pid_file")"
    if kill -0 "$tap_pid" 2>/dev/null; then
      kill -TERM "$tap_pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        sleep 0.1; kill -0 "$tap_pid" 2>/dev/null || break
      done
      kill -KILL "$tap_pid" 2>/dev/null || true
    fi
  fi
  # Then the VPIO mic helper (when this recording used it). It also exits
  # on its own once ffmpeg closes the mic FIFO (broken pipe), but SIGTERM
  # makes teardown deterministic. Its signal handler stops the engine
  # cleanly.
  if [[ -f "$vpio_pid_file" ]]; then
    local vpio_pid; vpio_pid="$(cat "$vpio_pid_file")"
    if kill -0 "$vpio_pid" 2>/dev/null; then
      kill -TERM "$vpio_pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        sleep 0.1; kill -0 "$vpio_pid" 2>/dev/null || break
      done
      kill -KILL "$vpio_pid" 2>/dev/null || true
    fi
  fi
  # Feeder layout: the feeder, then the pump.
  if [[ -f "$mic_pid_file" ]]; then
    kill_feeder "$(cat "$mic_pid_file")"
  fi
  if [[ -f "$pump_pid_file" ]]; then
    kill -TERM "$(cat "$pump_pid_file")" 2>/dev/null || true
  fi
  # Finally the stdin keeper (the silent `sleep` that held the FIFO
  # write-end open). Untouched by either SIGINT or SIGTERM up to this
  # point — if we orphaned it on a crash it would idle for 24h until
  # the script's exec'd sleep timed out, which is annoying but bounded.
  if [[ -f "$keep_pid_file" ]]; then
    local keep_pid; keep_pid="$(cat "$keep_pid_file")"
    kill -TERM "$keep_pid" 2>/dev/null || true
  fi
  # And the tap-health watcher — exits on its own when ffmpeg dies, but
  # SIGTERM ensures it doesn't outlive an unusual shutdown path.
  if [[ -f "$watch_pid_file" ]]; then
    local watch_pid; watch_pid="$(cat "$watch_pid_file")"
    kill -TERM "$watch_pid" 2>/dev/null || true
  fi
  for kid in $start_kids; do kill -TERM "$kid" 2>/dev/null || true; done
  rm -f "$pid_file" "$tap_pid_file" "$keep_pid_file" "$watch_pid_file" "$vpio_pid_file" "$audio_marker" "$fifo" "$stdin_fifo" "$mic_fifo" \
    "$mic_pid_file" "$pump_pid_file" "$src_fifo" "${STATE_DIR}/${event_id}.mic.state" "${STATE_DIR}/${event_id}.tap.began"
  echo "[record-meet] stopped $event_id" >&2
  [[ -z "$file" && -n "$start_pid" ]] && return 0   # ended before there was one
  [[ -n "$file" ]] && printf '%s\n' "$file"
}

status() {
  local event_id="${1:?event_id required}"
  local pid_file="${STATE_DIR}/${event_id}.pid"
  if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "running"; return 0
  fi
  echo "stopped"; return 1
}

# Sourced for its functions (tests): stop before the command dispatch.
if [[ "${YCAL_RECORD_MEET_LIB:-}" == "1" ]]; then
  return 0 2>/dev/null || exit 0
fi

cmd="${1:-}"; shift || true
case "$cmd" in
  start)        start "$@" ;;
  stop)         stop  "$@" ;;
  status)       status "$@" ;;
  list-devices) list_devices ;;
  # Which ffmpeg would record, and its version. yCal logs it at launch.
  which-ffmpeg) recorder_ffmpeg_line ;;
  # Internal: the detached watcher `start` spawns. Not under `set -e` — a
  # failed probe inside the loop must not end the supervision. The explicit
  # `exit` matters: this process lives as long as the meeting, and yCal may
  # overwrite this file meanwhile (an update re-syncs ~/.ycal on launch).
  # bash reads a script as it goes, so without it the watcher would resume
  # reading at its old offset in the NEW file once the loop returned.
  _watch)       set +e; REC_FFMPEG="${YCAL_WATCH_FFMPEG:-}"; watch_recording "$@"; exit 0 ;;
  *) echo "usage: $0 {start|stop|status|list-devices|which-ffmpeg} ..." >&2; exit 2 ;;
esac
