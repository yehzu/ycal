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
#   YCAL_MIC_DIRECT        set to 1 to let the mux ffmpeg open the mic itself
#                          (the pre-feeder layout). Escape hatch: that layout
#                          cannot survive a mic change — see "Mic feeder".
#   YCAL_MIC_FREEZE_SECS   output-not-growing time after which the mic feeder
#                          is restarted (default 20)
#   YCAL_OUTPUT_FREEZE_SECS  output-not-growing time after which the
#                          recording is ended (default 240)
#   YCAL_MIC_MAX_RESTARTS  ceiling on mic feeder restarts per recording
#                          (default 20)
#   YCAL_WATCH_POLL_SECS   watcher poll interval (default 5)
#   YCAL_RECORDER_LOG      where the capture lines go
#                          (default ~/Library/Logs/yCal/recorder.log)
#   YCAL_SYSTEM_PROFILER   system_profiler binary used to find the default
#                          input device (default /usr/sbin/system_profiler)
#   YCAL_MIC_FEED_CMD      a shell command whose stdout is 48 kHz mono f32le
#                          PCM, used INSTEAD of opening a mic. For the test
#                          suite (tests/recorder/), which must not open one.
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

list_devices() {
  # ffmpeg exits non-zero when given an empty input — expected. We strip
  # to just the audio-device lines so callers can grep.
  { ffmpeg -hide_banner -f avfoundation -list_devices true -i "" 2>&1 || true; } \
    | awk '
        /AVFoundation audio devices:/ { flag=1; next }
        /AVFoundation video devices/  { flag=0; next }
        flag && /\[[0-9]+\] / { print }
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

# Ask macOS which input device is the default. Bounded at 5 s: `start` is
# awaited by yCal with no timeout, and a recording that starts on the wrong
# mic beats one that never starts. Prints nothing on any failure.
default_input_name() {
  local bin="${YCAL_SYSTEM_PROFILER:-/usr/sbin/system_profiler}" report pid
  command -v "$bin" >/dev/null 2>&1 || return 0
  report="$(mktemp "${TMPDIR:-/tmp}/ycal-audio.XXXXXX" 2>/dev/null)" || return 0
  "$bin" SPAudioDataType -json > "$report" 2>/dev/null &
  pid=$!
  for _ in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
  else
    wait "$pid" 2>/dev/null || true
    parse_default_input_name < "$report" || true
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
MIC_IDX=""; MIC_LABEL=""; MIC_HOW=""; MIC_NOTE=""
resolve_mic() {
  local devices def
  devices="$(list_devices)"
  MIC_IDX=""; MIC_LABEL=""; MIC_HOW=""; MIC_NOTE=""
  if [[ -n "${YCAL_MIC_NAME:-}" ]]; then
    MIC_IDX="$(printf '%s\n' "$devices" | pick_device_index_substring "$YCAL_MIC_NAME")"
    if [[ -n "$MIC_IDX" ]]; then
      MIC_HOW="pinned"
    else
      MIC_NOTE="pinned mic \"${YCAL_MIC_NAME}\" not found"
    fi
  fi
  if [[ -z "$MIC_IDX" ]]; then
    def="$(default_input_name)"
    if [[ -z "$def" ]]; then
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

# ── Mic feeder ──────────────────────────────────────────────────────────
# The mux ffmpeg does not open the microphone. A separate "feeder" process
# does, and streams 48 kHz mono f32le PCM into <id>.mic.fifo; the mux reads
# that FIFO as input #1. (The VPIO path always worked this way; the raw
# path now does too.)
#
# Why: `join` is a hard sync, so the moment the mic stops delivering —
# AirPods drop, a USB mic is unplugged, the input device is switched — the
# whole mux stalls, the output stops growing, and after OUTPUT_FREEZE_SECS
# the watcher used to end the recording, losing the rest of the meeting.
# An ffmpeg that owns the avfoundation device cannot be handed a new one.
# A feeder can simply be replaced: the watcher kills it and starts another
# on whatever the input device is NOW, and the mux — whose output file,
# pid and timeline never change — carries on when the stream resumes. A
# keep-alive holds the FIFO's write end open across the swap so the mux
# never sees EOF (the same trick as the tap's stdin keep-alive below).
#
# What a swap costs: the seconds between the stall and the restart are
# missing from BOTH channels (the mux was not advancing), so timestamps
# after it run early by that much. Raw PCM has no framing, so the swap
# relies on every writer emitting whole 4-byte samples — true of ffmpeg
# and voiceproc-mic.
#
# Sets FEED_PID and records it in <id>.mic.pid (plus <id>.vpio.pid in VPIO
# mode, which yCal's stale-state cleanup already knows). Returns 2 when
# there is no input device to open.
FEED_PID=""
start_mic_feeder() {
  local event_id="$1"
  local mic_fifo="${STATE_DIR}/${event_id}.mic.fifo"
  local mic_log="${STATE_DIR}/${event_id}.mic.log"
  FEED_PID=""
  # Only ever write into the FIFO. If it is gone the recording is being
  # torn down, and `>` would create a plain file and fill it with PCM.
  [[ -p "$mic_fifo" ]] || return 3
  if [[ -n "${YCAL_MIC_FEED_CMD:-}" ]]; then
    nohup bash -c "$YCAL_MIC_FEED_CMD" > "$mic_fifo" 2>> "$mic_log" &
    FEED_PID=$!
    rec_log "$event_id" "mic: feed command (YCAL_MIC_FEED_CMD) pid=$FEED_PID"
  elif [[ "${YCAL_MIC_VPIO:-}" == "1" && -x "$VPIO_BIN" ]]; then
    # YCAL_MIC_NAME (if set) is read by the helper to pin the device;
    # otherwise it opens the system default input itself.
    nohup "$VPIO_BIN" > "$mic_fifo" 2>> "${STATE_DIR}/${event_id}.vpio.log" &
    FEED_PID=$!
    echo "$FEED_PID" > "${STATE_DIR}/${event_id}.vpio.pid"
    rec_log "$event_id" "mic: voiceproc-mic (${YCAL_MIC_NAME:-system default input}) pid=$FEED_PID"
  else
    if ! resolve_mic; then
      rec_log "$event_id" "mic: no input device found${MIC_NOTE:+ ($MIC_NOTE)}"
      return 2
    fi
    # -ac 1 / -ar 48000 are OUTPUT options here (the avfoundation indev
    # rejects them as input options). -flush_packets 1 keeps the FIFO fed
    # packet by packet instead of in 32 KB bursts.
    nohup ffmpeg -hide_banner -nostdin -loglevel warning \
      -f avfoundation -i ":${MIC_IDX}" \
      -vn -ac 1 -ar 48000 -f f32le -flush_packets 1 pipe:1 \
      > "$mic_fifo" 2>> "$mic_log" &
    FEED_PID=$!
    rec_log "$event_id" "mic: \"${MIC_LABEL}\" [avfoundation :${MIC_IDX}] via ${MIC_HOW}${MIC_NOTE:+ — $MIC_NOTE} pid=$FEED_PID"
  fi
  echo "$FEED_PID" > "${STATE_DIR}/${event_id}.mic.pid"
  return 0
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

# Background watcher with three independent triggers, polled every
# WATCH_POLL_SECS:
#
#   1. Tap-log trigger: if coreaudio-tap's log shows the restart counter
#      exhaust (10/10) AND subsequent dead-audio events (the tap is
#      permanently gone, not just transiently dying), SIGINT ffmpeg and
#      write the `tap-exhausted` marker so the post-stop silence gate in
#      meetRecorder.ts attributes the failure to the tap.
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
#      while ffmpeg is alive, the mux is wedged (real audio — even dead
#      silence — keeps fragmented AAC growing every ~4s, so zero growth for
#      minutes is definitive), and we end the recording. The fragmented-mp4
#      container (see the ffmpeg invocation) means everything captured up
#      to the freeze is already a valid, playable file — NO `tap-exhausted`
#      marker here, so the gate transcribes it normally.
#
#   3. Mic supervision (only when a feeder owns the mic — see "Mic
#      feeder"): the same stall has a second cause, the MIC side starving
#      because its device went away or was switched. That one is curable,
#      so it is tried long before trigger 2 gives up: if the feeder process
#      has exited, or the output has not grown for MIC_FREEZE_SECS, the
#      feeder is replaced by a new one on the CURRENT input device. A
#      stall that was really the tap's is not helped by this and not hurt
#      either; it runs on into trigger 2 as before. MIC_FREEZE_SECS must
#      stay well under coreaudio-tap's own 120 s wedge limit, past which
#      the tap ends itself and takes the recording with it.
#
# Exits when ffmpeg is gone (recording ended for any reason) or when the
# parent script explicitly SIGTERMs it. On the way out it reaps the mic
# feeder and its keep-alive, so a recording that ended WITHOUT `stop`
# (ffmpeg's -t boundary, a crash) cannot leave a process holding the mic.
OUTPUT_FREEZE_SECS="${YCAL_OUTPUT_FREEZE_SECS:-240}"
MIC_FREEZE_SECS="${YCAL_MIC_FREEZE_SECS:-20}"
MIC_MAX_RESTARTS="${YCAL_MIC_MAX_RESTARTS:-20}"
WATCH_POLL_SECS="${YCAL_WATCH_POLL_SECS:-5}"

# Pure decision for trigger 3, so tests/recorder/check.mjs can table-test
# it. Prints the reason to restart the mic feeder, or nothing.
#   $1 feeder alive (1/0)   $2 seconds the output has not grown
#   $3 seconds since the last feeder (re)start   $4 freeze threshold
mic_restart_reason() {
  local alive="$1" frozen_for="$2" since_restart="$3" threshold="$4"
  if [[ "$alive" != "1" ]]; then
    echo "mic feeder exited"
  elif (( frozen_for >= threshold && since_restart >= threshold )); then
    echo "output frozen ${frozen_for}s"
  fi
}

watch_recording() {
  local event_id="$1"
  local ffmpeg_pid="$2"
  local out_file="$3"
  local tap_log="${STATE_DIR}/${event_id}.tap.log"
  local marker_file="${STATE_DIR}/${event_id}.tap-exhausted"
  local mic_pid_file="${STATE_DIR}/${event_id}.mic.pid"
  local mic_keep_file="${STATE_DIR}/${event_id}.mic.keep.pid"
  local nap_pid=""
  # Trap so a SIGTERM from stop() exits the loop instead of leaving an
  # orphan polling the log after the recording is gone. The poll sleeps in
  # the background under `wait` so the trap runs at once rather than after
  # the sleep — stop() waits for this process before it tears the FIFOs
  # down, so that a feeder restart can never race the teardown.
  trap '[[ -n "$nap_pid" ]] && kill "$nap_pid" 2>/dev/null; exit 0' TERM INT
  local last_size=-1 last_grow=$SECONDS frozen_for=0
  local mic_restarts=0 last_mic_start=$SECONDS mic_gave_up=0
  while kill -0 "$ffmpeg_pid" 2>/dev/null; do
    sleep "$WATCH_POLL_SECS" &
    nap_pid=$!
    wait "$nap_pid" 2>/dev/null
    nap_pid=""
    kill -0 "$ffmpeg_pid" 2>/dev/null || break

    # ── Trigger 2: output-freeze watchdog ──────────────────────────────
    frozen_for=0
    if [[ -n "$out_file" && -f "$out_file" ]]; then
      local sz
      sz=$(stat -f%z "$out_file" 2>/dev/null || echo 0)
      if [[ "$sz" -gt "$last_size" ]]; then
        last_size="$sz"; last_grow=$SECONDS
      else
        frozen_for=$(( SECONDS - last_grow ))
      fi
      if (( frozen_for >= OUTPUT_FREEZE_SECS )); then
        rec_log "$event_id" "output frozen ${frozen_for}s (size=${sz}B) — mux wedged (tap likely stalled); ending recording"
        # No failure marker: the fragmented mp4 is valid up to the freeze.
        kill -INT "$ffmpeg_pid" 2>/dev/null || true
        sleep 5;  kill -0 "$ffmpeg_pid" 2>/dev/null && kill -TERM "$ffmpeg_pid" 2>/dev/null || true
        sleep 5;  kill -0 "$ffmpeg_pid" 2>/dev/null && kill -KILL "$ffmpeg_pid" 2>/dev/null || true
        break
      fi
    fi

    # ── Trigger 3: mic supervision ─────────────────────────────────────
    if [[ -f "$mic_pid_file" ]]; then
      local feed_pid feed_alive=0 why
      feed_pid="$(cat "$mic_pid_file" 2>/dev/null)"
      [[ -n "$feed_pid" ]] && kill -0 "$feed_pid" 2>/dev/null && feed_alive=1
      why="$(mic_restart_reason "$feed_alive" "$frozen_for" "$(( SECONDS - last_mic_start ))" "$MIC_FREEZE_SECS")"
      if [[ -n "$why" ]]; then
        if (( mic_restarts >= MIC_MAX_RESTARTS )); then
          if (( mic_gave_up == 0 )); then
            mic_gave_up=1
            rec_log "$event_id" "mic: ${why}, but the feeder was already restarted ${mic_restarts} times — not trying again"
          fi
        else
          mic_restarts=$(( mic_restarts + 1 ))
          last_mic_start=$SECONDS
          rec_log "$event_id" "mic: ${why} — restarting the feeder on the current input device (${mic_restarts}/${MIC_MAX_RESTARTS})"
          kill_feeder "$feed_pid"
          start_mic_feeder "$event_id" \
            || rec_log "$event_id" "mic: feeder restart found nothing to open — will try again"
        fi
      fi
    fi

    # ── Trigger 1: tap-log exhaustion ──────────────────────────────────
    [[ -f "$tap_log" ]] || continue
    # Has the restart counter exhausted? `restart 10/10` is the LAST
    # retry attempt in coreaudio-tap's loop.
    grep -q "restart 10/10" "$tap_log" 2>/dev/null || continue
    # After that, count dead-audio events occurring AFTER the 10/10
    # restart line. A single one could be transient (the tap recovered
    # below the threshold); three across our 30s+ window means it's
    # genuinely gone.
    local exhausted_line dead_count
    exhausted_line=$(grep -n "restart 10/10" "$tap_log" | tail -1 | cut -d: -f1)
    dead_count=$(awk -v start="$exhausted_line" 'NR > start && /dead audio/' "$tap_log" | wc -l | tr -d ' ')
    if [[ "${dead_count:-0}" -ge 3 ]]; then
      rec_log "$event_id" "tap permanently dead (restart 10/10 exhausted + ${dead_count} subsequent dead-audio events) — SIGINT ffmpeg"
      printf 'tap-exhausted\n' > "$marker_file" 2>/dev/null || true
      kill -INT "$ffmpeg_pid" 2>/dev/null || true
      break
    fi
  done

  # ffmpeg is gone (or going). Nothing reads the mic FIFO any more.
  if [[ -f "$mic_pid_file" ]]; then
    kill_feeder "$(cat "$mic_pid_file" 2>/dev/null)"
  fi
  if [[ -f "$mic_keep_file" ]]; then
    kill -TERM "$(cat "$mic_keep_file" 2>/dev/null)" 2>/dev/null || true
  fi
}

start() {
  local event_id="${1:?event_id required}"
  local title="${2:-meeting}"
  local max_seconds="${3:-}"
  local pid_file="${STATE_DIR}/${event_id}.pid"
  local tap_pid_file="${STATE_DIR}/${event_id}.tap.pid"
  local audio_marker="${STATE_DIR}/${event_id}.file"
  local fifo="${STATE_DIR}/${event_id}.fifo"

  if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "[record-meet] already recording $event_id (pid $(cat "$pid_file"))" >&2
    [[ -f "$audio_marker" ]] && cat "$audio_marker"
    return 0
  fi

  if [[ ! -x "$TAP_BIN" ]]; then
    echo "[record-meet] coreaudio-tap not found at $TAP_BIN" >&2
    echo "                Run tools/recording/install.sh, or set YCAL_COREAUDIO_TAP." >&2
    return 2
  fi

  # Decide the mic capture path. VPIO (Apple Voice Processing) routes the
  # mic through a helper that echo-cancels speaker bleed; raw avfoundation
  # opens the hardware device directly. Either way a feeder process owns
  # the mic (see "Mic feeder") unless YCAL_MIC_DIRECT=1 asks for the old
  # layout, where the mux opens avfoundation itself.
  local use_vpio=0
  if [[ "${YCAL_MIC_VPIO:-}" == "1" && -x "$VPIO_BIN" ]]; then
    use_vpio=1
  fi
  local mic_direct=0
  if [[ "${YCAL_MIC_DIRECT:-}" == "1" && $use_vpio -eq 0 && -z "${YCAL_MIC_FEED_CMD:-}" ]]; then
    mic_direct=1
  fi
  local mic=""
  if [[ $mic_direct -eq 1 ]]; then
    if ! resolve_mic; then
      rec_log "$event_id" "mic: no input device found${MIC_NOTE:+ ($MIC_NOTE)}"
      echo "[record-meet] no microphone device found" >&2
      return 2
    fi
    mic="$MIC_IDX"
    rec_log "$event_id" "mic: \"${MIC_LABEL}\" [avfoundation :${MIC_IDX}] via ${MIC_HOW}${MIC_NOTE:+ — $MIC_NOTE} (YCAL_MIC_DIRECT: no feeder, a mic change will not be recovered)"
  fi

  local stamp safe file
  stamp="$(date +%Y-%m-%d_%H%M)"
  safe="$(printf '%s' "$title" | LC_ALL=C tr -c 'A-Za-z0-9_\-' '-' | tr -s '-' | sed -e 's/^-//' -e 's/-$//')"
  [[ -z "$safe" ]] && safe="meeting"
  file="${OUT_DIR}/${stamp}__${safe}__${event_id}.m4a"

  # Named pipe carries 16 kHz mono float32 PCM from coreaudio-tap to ffmpeg.
  # Recreate fresh in case a previous run left a stale node. The mic pid
  # files go too: the watcher supervises whatever <id>.mic.pid names.
  rm -f "$fifo" "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.mic.keep.pid"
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

  # Mic leg. Feeder path (default): a second FIFO fed by the mic feeder —
  # voiceproc-mic in VPIO mode, an avfoundation ffmpeg otherwise — as
  # 48 kHz mono float32, with a keep-alive pinning the write end so the
  # watcher can swap feeders without the mux seeing EOF. Direct path
  # (YCAL_MIC_DIRECT=1): the mux opens the hardware device itself.
  # mic_input holds the ffmpeg args for input #1.
  local mic_fifo="" mic_keep_pid="" feed_pid="" mic_input=()
  if [[ $mic_direct -eq 0 ]]; then
    mic_fifo="${STATE_DIR}/${event_id}.mic.fifo"
    rm -f "$mic_fifo" "${STATE_DIR}/${event_id}.mic.pid"; mkfifo "$mic_fifo"
    nohup bash -c "exec sleep 86400 > '$mic_fifo'" >/dev/null 2>&1 &
    mic_keep_pid=$!
    if ! start_mic_feeder "$event_id"; then
      kill -TERM "$tap_pid"      2>/dev/null || true
      kill -TERM "$keep_pid"     2>/dev/null || true
      kill -TERM "$mic_keep_pid" 2>/dev/null || true
      rm -f "$fifo" "$stdin_fifo" "$mic_fifo"
      echo "[record-meet] no microphone device found" >&2
      return 2
    fi
    feed_pid="$FEED_PID"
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
  nohup ffmpeg -hide_banner -y \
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

  # ffmpeg fails fast if mic permission isn't granted, or if the FIFO
  # producer never opens. Give the group a short grace period; if any
  # dies during boot, surface it now instead of producing an empty m4a.
  sleep 0.8
  local died=""
  if ! kill -0 "$pid" 2>/dev/null; then
    died="ffmpeg died on startup — see ${STATE_DIR}/${event_id}.ffmpeg.log"
  elif ! kill -0 "$tap_pid" 2>/dev/null; then
    died="coreaudio-tap died on startup — see ${STATE_DIR}/${event_id}.tap.log
                Likely: Screen Recording permission not granted."
  elif [[ -n "$feed_pid" ]] && ! kill -0 "$feed_pid" 2>/dev/null; then
    if [[ $use_vpio -eq 1 && -z "${YCAL_MIC_FEED_CMD:-}" ]]; then
      died="voiceproc-mic died on startup — see ${STATE_DIR}/${event_id}.vpio.log
                Likely: Microphone permission not granted, or no input device."
    else
      died="mic feeder died on startup — see ${STATE_DIR}/${event_id}.mic.log
                Likely: Microphone permission not granted, or the input device went away."
    fi
  fi
  if [[ -n "$died" ]]; then
    kill -INT  "$pid"      2>/dev/null || true
    kill -TERM "$tap_pid"  2>/dev/null || true
    kill -TERM "$keep_pid" 2>/dev/null || true
    kill_feeder "$feed_pid"
    [[ -n "$mic_keep_pid" ]] && kill -TERM "$mic_keep_pid" 2>/dev/null || true
    rm -f "$fifo" "$stdin_fifo" "$mic_fifo" \
      "${STATE_DIR}/${event_id}.mic.pid" "${STATE_DIR}/${event_id}.vpio.pid"
    echo "[record-meet] $died" >&2
    return 3
  fi

  echo "$pid"      > "$pid_file"
  echo "$tap_pid"  > "$tap_pid_file"
  echo "$keep_pid" > "${STATE_DIR}/${event_id}.keep.pid"
  [[ -n "$mic_keep_pid" ]] && echo "$mic_keep_pid" > "${STATE_DIR}/${event_id}.mic.keep.pid"
  echo "$file"     > "$audio_marker"

  # Spawn the watcher AFTER the group is confirmed alive — it SIGINTs
  # ffmpeg if it sees the tap exhaust its 10-retry budget AND keep dying,
  # ends a recording whose output froze, and replaces a mic feeder that
  # stopped delivering. The marker file lets meetRecorder distinguish "tap
  # permanently died" failures from generic silent-recording failures
  # when it surfaces the error in the popover. It is this script again
  # (`_watch`) so that it has the same functions and environment.
  rm -f "${STATE_DIR}/${event_id}.tap-exhausted"
  nohup bash "$SELF" _watch "$event_id" "$pid" "$file" > /dev/null 2>&1 &
  local watch_pid=$!
  echo "$watch_pid" > "${STATE_DIR}/${event_id}.watch.pid"

  echo "[record-meet] started ffmpeg=$pid tap=$tap_pid keep=$keep_pid watch=$watch_pid${feed_pid:+ mic=$feed_pid} → $file" >&2
  printf '%s\n' "$file"
}

stop() {
  local event_id="${1:?event_id required}"
  local pid_file="${STATE_DIR}/${event_id}.pid"
  local tap_pid_file="${STATE_DIR}/${event_id}.tap.pid"
  local keep_pid_file="${STATE_DIR}/${event_id}.keep.pid"
  local watch_pid_file="${STATE_DIR}/${event_id}.watch.pid"
  local vpio_pid_file="${STATE_DIR}/${event_id}.vpio.pid"
  local mic_pid_file="${STATE_DIR}/${event_id}.mic.pid"
  local mic_keep_pid_file="${STATE_DIR}/${event_id}.mic.keep.pid"
  local audio_marker="${STATE_DIR}/${event_id}.file"
  local fifo="${STATE_DIR}/${event_id}.fifo"
  local stdin_fifo="${STATE_DIR}/${event_id}.stdin"
  local mic_fifo="${STATE_DIR}/${event_id}.mic.fifo"
  local file=""
  [[ -f "$audio_marker" ]] && file="$(cat "$audio_marker")"

  if [[ ! -f "$pid_file" && ! -f "$tap_pid_file" ]]; then
    echo "[record-meet] no active recording for $event_id" >&2
    [[ -n "$file" ]] && printf '%s\n' "$file"
    return 1
  fi

  # The watcher goes FIRST, and we wait for it. It is the one process that
  # starts things — a mic feeder restart landing after the FIFOs below are
  # removed would write PCM into a plain file of that name. It exits on
  # SIGTERM at once (it polls under `wait`); 2s is a ceiling, not a delay.
  if [[ -f "$watch_pid_file" ]]; then
    local watch_pid; watch_pid="$(cat "$watch_pid_file")"
    if kill -TERM "$watch_pid" 2>/dev/null; then
      for _ in $(seq 1 20); do
        sleep 0.1; kill -0 "$watch_pid" 2>/dev/null || break
      done
      kill -KILL "$watch_pid" 2>/dev/null || true
    fi
  fi

  # SIGINT ffmpeg next — lets it write a clean closing fragment and exit
  # tidily. With the fragmented-mp4 container the file is ALREADY valid
  # (moof+mdat fragments flushed every ~4s), so this is polish, not a
  # correctness requirement — a SIGTERM/SIGKILL still leaves a playable
  # file. 5s budget; fall back to SIGTERM if it's still around.
  if [[ -f "$pid_file" ]]; then
    local pid; pid="$(cat "$pid_file")"
    if kill -0 "$pid" 2>/dev/null; then
      kill -INT "$pid" 2>/dev/null || true
      for _ in $(seq 1 50); do
        sleep 0.1; kill -0 "$pid" 2>/dev/null || break
      done
      kill -TERM "$pid" 2>/dev/null || true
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
  # Then the mic feeder — voiceproc-mic or the avfoundation ffmpeg. It
  # also exits on its own once the mux closes the mic FIFO (broken pipe),
  # but a signal makes teardown deterministic. <id>.vpio.pid names the
  # same process in VPIO mode, and is all a recording started by an older
  # copy of this script has.
  local feeder_file
  for feeder_file in "$mic_pid_file" "$vpio_pid_file"; do
    [[ -f "$feeder_file" ]] && kill_feeder "$(cat "$feeder_file")"
  done
  # Finally the keepers (the silent `sleep`s that held the FIFO write-ends
  # open). Untouched by either SIGINT or SIGTERM up to this point — if we
  # orphaned one on a crash it would idle for 24h until the script's
  # exec'd sleep timed out, which is annoying but bounded.
  local keeper_file
  for keeper_file in "$keep_pid_file" "$mic_keep_pid_file"; do
    [[ -f "$keeper_file" ]] && { kill -TERM "$(cat "$keeper_file")" 2>/dev/null || true; }
  done
  rm -f "$pid_file" "$tap_pid_file" "$keep_pid_file" "$watch_pid_file" "$vpio_pid_file" \
    "$mic_pid_file" "$mic_keep_pid_file" "$audio_marker" "$fifo" "$stdin_fifo" "$mic_fifo"
  echo "[record-meet] stopped $event_id" >&2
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
  # Internal: the detached watcher `start` spawns. Not under `set -e` — a
  # failed probe inside the loop must not end the supervision. The explicit
  # `exit` matters: this process lives as long as the meeting, and yCal may
  # overwrite this file meanwhile (an update re-syncs ~/.ycal on launch).
  # bash reads a script as it goes, so without it the watcher would resume
  # reading at its old offset in the NEW file once the loop returned.
  _watch)       set +e; watch_recording "$@"; exit 0 ;;
  *) echo "usage: $0 {start|stop|status|list-devices} ..." >&2; exit 2 ;;
esac
