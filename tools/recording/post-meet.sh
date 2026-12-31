#!/usr/bin/env bash
# post-meet.sh — transcribe + summarize a recorded meeting.
#
# Reads an .m4a recording, runs whisper-cli to produce a transcript, then
# feeds the transcript to `claude -p` with a generic meeting-notes prompt
# a markdown meeting note. All artefacts land next to the audio file.
#
# Usage: post-meet.sh <audio-file> [title]
#
# Outputs:
#   <base>.transcript.txt
#   <base>.summary.md
#   <base>.speakers.json   how speakers were separated: mode (remote | room |
#                          mono), per-channel levels, what the merge dropped,
#                          and diarization: "ok" | "disabled" | "skipped:<reason>"
#   <base>.speakers.log    every speaker-separation decision, one line each
#
# Env overrides:
#   YCAL_WHISPER_MODEL     path to ggml model (default ~/.ycal/models/ggml-large-v3-turbo.bin)
#   YCAL_WHISPER_BIN       whisper-cli binary (default: whisper-cli on PATH)
#   YCAL_CLAUDE_BIN        claude binary (default: claude on PATH)
#   YCAL_SUMMARY_PROMPT    override the prompt template; reads from this file
#   YCAL_WHISPER_PROMPT    file whose contents become whisper-cli --prompt.
#                          Used by yCal's glossary feature to bias the decoder
#                          toward known names + terms. Optional.
#   YCAL_TRANSCRIPT_FILTER JSONL file of substitution rules applied to the
#                          raw transcript before it's written to disk. Each
#                          line: {"from": "...", "to": "...", "caseSensitive": bool}
#                          Optional.
#   YCAL_SUMMARY_ONLY      when "1", skip transcription entirely and re-run
#                          ONLY the claude summarization step against the
#                          existing <base>.transcript.txt. Fails if the
#                          transcript is missing.
#   YCAL_SUMMARY_TRANSCRIPT  path to the text the summary reads instead of
#                          transcript.txt (a merged note's transcript with
#                          the user's corrections in it). transcript.txt
#                          itself is never changed.
#   YCAL_SUMMARY_HAND_LINES  path to the numbers of that text's lines the
#                          user corrected: YCAL_TRANSCRIPT_FILTER skips them.
#   YCAL_MERGE_CONTEXT     path to the joined recordings' own notes as the
#                          user left them; folded into __CONTEXT__.
#   YCAL_EXTRA_CONTEXT     path to a text file of user-supplied context
#                          (names, acronyms, what to emphasise). Appended to
#                          the __CONTEXT__ block in the summary prompt.
#                          Optional.
#   YCAL_SYSTEM_AUDIO_GAPS path to the stretches with no system audio, or no
#                          microphone, one
#                          "<second><TAB><transcript line>" each (written by
#                          yCal, @shared/systemAudioGap). The lines go into
#                          the transcript; a transcript that has any gets a
#                          notice above its summary, every time one is made.
#   YCAL_SPEAKER_AUDIO     when "0", skip every audio-level speaker step (room
#                          mode, silence gate, repeat collapse, bleed marking)
#                          and merge on text alone: the transcript is then
#                          byte-identical to what the script produced before
#                          those steps existed.
#   YCAL_SPEAKER_MODE      room | remote | auto (default). Overrides the
#                          guess about who is on the mic: "room" = everyone
#                          (no [Me]); "remote" = the user. For reprocessing a
#                          recording the guess got wrong.
#   YCAL_BLEED_DROP        when "1", mic segments the AUDIO judges to be
#                          loudspeaker playback are dropped. Default: they
#                          are kept and labelled [Me?].
#   YCAL_VOICEPRINT        set to "1" by yCal only when 記住講者的聲音 is on
#                          (with YCAL_VOICE_LIBRARY = its library snapshot).
#                          Diarization then also writes <base>.voices.json
#                          (per-speaker vectors + matches) and the summary
#                          prompt gets the voice-recognised names as fixed.
#                          Unset: nothing of this runs and no file appears.
#   YCAL_ROOM_SPEAKERS     set to "1" by yCal with YCAL_VOICEPRINT unless
#                          recorderRoomSpeakers.enabled is off. In an online
#                          meeting the mic is then diarized too: when somebody
#                          shares the user's room, their lines become
#                          [Room·n], the loudspeakers' go to the remote
#                          speaker and lines nobody can be named for are
#                          [Unsure].
#   YCAL_RELABEL_PLAYBACK  set to "1" by yCal with YCAL_VOICEPRINT when
#                          recorderRelabelPlayback.enabled is on (default
#                          off): mic lines that are the loudspeakers beyond
#                          doubt are left out of the transcript and kept in
#                          <audio>.removed.txt; with the user alone at the
#                          mic, [Me] lines that only probably are become [Me?].
#   YCAL_OWNER_ONLINE      set to "1" by yCal with YCAL_VOICEPRINT unless
#                          recorderOwnerOnline.enabled is off. In an online
#                          meeting where the room's own device is in the call,
#                          the user is heard online too: that [SPKn] becomes
#                          [Me], and mic lines somebody else said go to them.
#                          No line is taken out.
#   YCAL_PLAYBACK_REPORT   path: list those lines there as JSON, whether they
#                          are relabelled or not (`ycal recordings
#                          check-playback`).
#   YCAL_TRANSCRIPT_ONLY   when "1", stop after the transcript: no summary.
#   YCAL_INTENTS_BLOCK     file with the user's intent list (id — path) and
#                          the ask for an "intents" field in the JSON; yCal
#                          writes it only when intents exist. Substituted at
#                          the __INTENTS__ line (appended to the prompt for a
#                          custom template without it). Unset/empty: the line
#                          disappears and the prompt is exactly as before.
#   YCAL_DIARIZE_REQUESTED set to "1" by yCal whenever diarization is switched
#                          on, even when the venv is not usable and
#                          YCAL_DIARIZE_ENABLED is therefore unset — so that
#                          case is recorded as "skipped:venv-not-ready"
#                          instead of "disabled".

set -euo pipefail

audio="${1:?audio file required}"
title="${2:-$(basename "$audio" .m4a)}"

if [[ ! -f "$audio" ]]; then
  echo "[post-meet] missing $audio" >&2; exit 1
fi
base="${audio%.*}"
# YCAL_TRANSCRIBE_AUDIO: yCal's copy of the recording with long silent
# stretches cut out (meetRecorder.ts#prepareTranscribeCopy). Only what is
# DECODED for whisper comes from it; every output is still named after
# "$audio", and yCal maps the timestamps back. Unset: "$audio", as before.
transcribe_audio="${YCAL_TRANSCRIBE_AUDIO:-$audio}"
transcript="${base}.transcript.txt"
summary="${base}.summary.md"
speakers_json="${base}.speakers.json"
speakers_log="${base}.speakers.log"
removed_txt="${base}.removed.txt"      # loudspeaker lines left out of the transcript …
REMOVED_LINES_MARK='[loudspeaker lines left out: '   # … which then starts with this (@shared/playbackCheck)

MODEL="${YCAL_WHISPER_MODEL:-${HOME}/.ycal/models/ggml-large-v3-turbo.bin}"
WHISPER_BIN="${YCAL_WHISPER_BIN:-whisper-cli}"
CLAUDE_BIN="${YCAL_CLAUDE_BIN:-claude}"

command -v "$WHISPER_BIN" >/dev/null 2>&1 \
  || { echo "[post-meet] $WHISPER_BIN not on PATH (brew install whisper-cpp)" >&2; exit 2; }
command -v "$CLAUDE_BIN" >/dev/null 2>&1 \
  || { echo "[post-meet] $CLAUDE_BIN not on PATH (install Claude Code)" >&2; exit 2; }
[[ -f "$MODEL" ]] \
  || { echo "[post-meet] whisper model not found at $MODEL" >&2; exit 2; }

# Initialize every temp-file slot up front so the EXIT trap can safely
# `rm -f` all of them without worrying about which branch ran.
work=""
mic_wav=""
sys_wav=""
mic_json_base=""
sys_json_base=""
align_file=""
segs_file=""
speakers_py=""
env_prefix=""
context_block_file=""
voices_block_file=""
trap '[[ -n "$work" ]]               && rm -f "$work"; \
      [[ -n "$mic_wav" ]]            && rm -f "$mic_wav"; \
      [[ -n "$sys_wav" ]]            && rm -f "$sys_wav"; \
      [[ -n "$mic_json_base" ]]      && rm -f "${mic_json_base}.json"; \
      [[ -n "$sys_json_base" ]]      && rm -f "${sys_json_base}.json"; \
      [[ -n "$align_file" ]]         && rm -f "$align_file"; \
      [[ -n "$segs_file" ]]          && rm -f "$segs_file"; \
      [[ -n "$speakers_py" ]]        && rm -f "$speakers_py"; \
      [[ -n "$env_prefix" ]]         && rm -f "$env_prefix" "${env_prefix}.mic" "${env_prefix}.system"; \
      [[ -n "$context_block_file" ]] && rm -f "$context_block_file"; \
      [[ -n "$voices_block_file" ]]  && rm -f "$voices_block_file"; \
      true' EXIT

# YCAL_SUMMARY_ONLY=1 skips transcription entirely and re-runs only the
# summarization step against the existing transcript.txt. Used by the
# popover "Re-summarize" button when the transcript is fine but the
# summary needs to be regenerated against a different prompt / glossary.
if [[ "${YCAL_SUMMARY_ONLY:-}" == "1" ]]; then
  if [[ ! -s "$transcript" ]]; then
    echo "[post-meet] YCAL_SUMMARY_ONLY=1 but no transcript at $transcript — bailing" >&2
    exit 6
  fi
  echo "[post-meet] summary-only mode — reusing existing transcript ($(wc -c <"$transcript") bytes)" >&2
else

# Detect channel layout. Recordings made by record-meet.sh (post-stereo
# update) are 2-channel (L=mic, R=system) so we can run whisper on each
# channel separately and label the merged transcript with [Me]/[Other].
# Pre-stereo files (mono) still work via the legacy single-pass path.
channels="$(ffprobe -v error -select_streams a:0 -show_entries stream=channels -of default=nw=1:nk=1 "$transcribe_audio" 2>/dev/null || echo 1)"
[[ "$channels" =~ ^[0-9]+$ ]] || channels=1

# Shared whisper invocation builder — pulls in the glossary prompt when
# one is configured. Used by both the mono and stereo branches.
build_whisper_args() {
  local out_base="$1"
  local out_flag="$2"  # -otxt | -oj
  whisper_args=(-m "$MODEL" -l auto -t 8 "$out_flag" -of "$out_base")
  if [[ -n "${YCAL_WHISPER_PROMPT:-}" && -s "${YCAL_WHISPER_PROMPT:-/dev/null}" ]]; then
    whisper_prompt_body="$(cat "$YCAL_WHISPER_PROMPT")"
    if [[ -n "$whisper_prompt_body" ]]; then
      whisper_args+=(--prompt "$whisper_prompt_body")
    fi
  fi
}

if [[ "$channels" -ge 2 ]]; then
  # === Stereo path: per-channel diarization ================================
  # The recording is L=mic (you), R=system (everyone else). Pull each
  # channel out as its own 16-kHz mono WAV, transcribe with JSON output
  # so we have segment timestamps, then merge into a single labeled
  # transcript ordered by start time.
  mic_wav="$(mktemp -t ycal-whisper-mic).wav"
  sys_wav="$(mktemp -t ycal-whisper-sys).wav"
  mic_json_base="${base}.mic"
  sys_json_base="${base}.sys"

  echo "[post-meet] decoding stereo → mic.wav + sys.wav…" >&2
  # ffmpeg removed `-map_channel` in 7.x. Use the `channelsplit` filter
  # instead — it splits the stereo input into two independent mono streams
  # in a single decode pass. [l] is the left (mic) channel; [r] is the
  # right (system) channel. -ac 1 on each output is belt-and-suspenders;
  # channelsplit already yields mono.
  ffmpeg -hide_banner -loglevel error -y -i "$transcribe_audio" \
    -filter_complex "[0:a]channelsplit=channel_layout=stereo[l][r]" \
    -map "[l]" -ar 16000 -ac 1 "$mic_wav" \
    -map "[r]" -ar 16000 -ac 1 "$sys_wav"

  # === Speaker separation helper ===========================================
  # One python program, three steps (levels | merge | set). It lives in this
  # file — not beside it — because yCal installs a fixed list of scripts into
  # ~/.ycal and a missing sibling would silently switch all of this off.
  speakers_py="$(mktemp -t ycal-speakers)"
  env_prefix="$(mktemp -t ycal-levels)"
  cat > "$speakers_py" <<'SPEAKERS_PY'
# Speaker separation for the stereo path: which channel holds whom, which mic
# segments are the loudspeakers heard again, and which whisper lines were
# invented over silence. Stdlib only (the system python3 has no numpy); the
# audio work is 20 ms energy frames, cheap enough for a 3-hour recording.
#
#   levels  measure both channels → mode (remote | room) + whisper skip flags
#   merge   gate + mark bleed + merge the two whisper JSONs into the transcript
#   set     record one key in <base>.speakers.json
#
# A transcript is the user's record, so the rule throughout is: remove text
# only where nothing was said. Anything judged from the audio that could be
# wrong about real speech MARKS the line instead of dropping it. Every
# decision is appended to <base>.speakers.log with the numbers behind it.
import json, math, os, statistics, sys, traceback, unicodedata, wave
from array import array
from difflib import SequenceMatcher
from itertools import accumulate
from operator import mul

FRAME_MS = 20

# --- "is anyone audible here?" ------------------------------------------
# A frame is active when it is above BOTH an absolute level and the channel's
# own noise floor (10th-percentile frame) by ACTIVE_REL_DB. Used to describe
# a channel (how much speech is on it) and to find the mic frames the bleed
# check compares — never, on its own, to delete anything.
ACTIVE_ABS_DB = -55.0
ACTIVE_REL_DB = 6.0
ACTIVE_CAP_DB = -30.0     # a channel that is never quiet must not hide speech
# Digital silence: not one 20 ms frame above this in the whole file. Only
# such a channel is kept from whisper — a quiet mic (speech under −55 dBFS)
# or a call where the user said one sentence must still be transcribed.
SILENT_PEAK_DB = -70.0
# Room mode: the system channel carried no meeting — at most notification
# chimes. Judged by the busiest 5 s of the channel, not by its total or its
# share of the recording: 4 s of a remote participant talking is a remote
# meeting however long the recording, while chimes are short and scattered.
# On nine real meeting-room recordings the busiest 5 s held 0.24–1.14 s of
# audio (one 81-minute recording had 3.38 s of chimes in total, in 8 bursts
# of ≤ 0.6 s); 4 s of speech puts about 3 s into one window.
ROOM_BURST_WINDOW_MS = 5000
ROOM_SYS_BURST_S = 2.0
ROOM_LINE_MS = 30000      # room mode: start a new transcript line at least this often

# --- hallucination gate --------------------------------------------------
# A whisper segment is dropped only when there is next to nothing above
# digital silence (SILENT_PEAK_DB) within SEG_PAD_MS on either side of it —
# text invented over a dead stretch. Absolute on purpose: measured against
# the channel's own noise floor, speech a few dB above steady hiss was
# "silence" and got dropped. The window is wide because whisper's timestamps
# can be seconds early.
SEG_MIN_ACTIVE_S = 0.10
SEG_PAD_MS = 5000
# A decoder loop is long: five or more identical lines back to back (each
# starting within REPEAT_MAX_GAP_MS of the previous one's end). A round of
# "Yes." from three or four people is not a loop, and the same reply given
# minutes apart is never touched.
REPEAT_RUN = 5
REPEAT_MAX_GAP_MS = 2000
# Room mode is a guess from levels, and a remote participant who only ever
# says a word or two looks like chimes. Whisper settles it: this many
# surviving segments on the system channel, saying this many DIFFERENT
# things, means someone is talking there. Different, because whisper also
# writes lines around the chimes themselves, and those are stock phrases: on
# a real 81-minute room recording 16 segments survived the gate, and they
# were 2 sentences repeated. A count alone would have un-roomed it.
ROOM_CORRECT_SYS_SEGMENTS = 3
ROOM_CORRECT_SYS_DISTINCT = 3

# --- audio bleed ---------------------------------------------------------
LAG_MIN_MS, LAG_MAX_MS = -2000, 10000   # system minus mic, same as the text vote
LAG_STEP = 2                            # 40 ms steps over that range
MODULATION_FRAMES = 50                  # 1 s: the slow part removed before correlating
LAG_CHUNK = 3000                        # each minute votes with its own best lag
LAG_CHUNK_MIN_ACTIVE = 250              # … if both channels have ≥ 5 s of audio in it
LAG_MIN_CHUNKS = 4                      # fewer minutes than this cannot vote
LAG_CLUSTER_MS = 800                    # votes this close together count as one lag
LAG_MIN_SHARE = 0.6                     # of the voting minutes
LAG_CHUNK_MIN_CORR = 0.10               # median correlation of the agreeing minutes
LAG_MIN_CORR = 0.30                     # short recording: one correlation over the file
LAG_MIN_PROMINENCE = 0.12               # … this far above any lag ≥ 0.5 s away
LAG_AGREE_MS = 250                      # text vote and a weak audio lag this close confirm each other
LAG_LOCAL_SLACK = 3                     # ±60 ms per-segment search beyond the vote's spread
SMOOTH_FRAMES = 5                       # 100 ms levels for the level comparison
BLEED_MIN_ACTIVE_FRAMES = 25            # 0.5 s; shorter segments go to the text check
BLEED_MIN_COVER = 0.85                  # share of the mic speech with system audio under it
BLEED_MIN_CORR = 0.40                   # the two envelopes must move together
GAIN_MIN_SEGMENTS = 5                   # segments needed to learn the playback level
BLEED_MARGIN_DB = 6.0
BLEED_MAX_UNEXPLAINED = 0.15            # share louder than playback + margin
# Loudspeaker playback reaches the mic well below the system channel's own
# level (−17.6 and −19.6 dB on the two real recordings measured). A learned
# gain above this is not playback: it is the far end sending the user's own
# voice back (measured at +4 to +14 dB), and the model must not be used.
BLEED_MAX_GAIN_DB = -6.0
BLEED_LABEL = "Me?"                     # a mic line the audio says is probably playback

DEDUP_THRESHOLD = 0.5


def log_to(path):
    def log(msg, echo=False):
        if path:
            try:
                with open(path, "a", encoding="utf-8") as f:
                    f.write(msg + "\n")
            except OSError:
                pass
        if echo:
            sys.stderr.write(f"[post-meet] {msg}\n")
    return log


def read_status(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def write_status(path, d):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


# === levels ==============================================================
def frame_levels(wav_path):
    """dBFS of every FRAME_MS frame of a 16-bit mono wav."""
    out = array('f')
    with wave.open(wav_path, "rb") as w:
        if w.getsampwidth() != 2 or w.getnchannels() != 1:
            raise ValueError("expected 16-bit mono wav")
        n = w.getframerate() * FRAME_MS // 1000
        full = n * 32768.0 * 32768.0
        while True:
            buf = w.readframes(n * 500)
            if not buf:
                break
            a = array('h')
            a.frombytes(buf[:len(buf) // 2 * 2])
            if sys.byteorder == "big":
                a.byteswap()
            mv = memoryview(a)
            for i in range(0, len(a) - n + 1, n):
                fr = mv[i:i + n]
                s = sum(map(mul, fr, fr))
                out.append(10.0 * math.log10(s / full) if s > 0 else -120.0)
    return out


def channel_stats(db):
    n = len(db)
    if n == 0:
        return {"durS": 0.0, "meanDb": -120.0, "peakDb": -120.0, "floorDb": -120.0,
                "thresholdDb": ACTIVE_ABS_DB, "gateDb": SILENT_PEAK_DB, "activeS": 0.0, "burstS": 0.0,
                "digitalSilence": True}
    power = sum(10.0 ** (x / 10.0) for x in db) / n
    floor = sorted(db)[n // 10]
    thr = min(max(ACTIVE_ABS_DB, floor + ACTIVE_REL_DB), ACTIVE_CAP_DB)
    pre = active_prefix(db, thr)
    active = pre[n]
    w = ROOM_BURST_WINDOW_MS // FRAME_MS
    burst = max(pre[min(n, i + w)] - pre[i] for i in range(0, n, 5))
    peak = max(db)
    return {
        "durS": round(n * FRAME_MS / 1000.0, 2),
        "meanDb": round(10.0 * math.log10(power), 1) if power > 0 else -120.0,
        "peakDb": round(peak, 1),          # loudest 20 ms frame
        "floorDb": round(floor, 1),
        "thresholdDb": round(thr, 1),      # speech-level activity
        "gateDb": SILENT_PEAK_DB,          # "anything at all" for the silence gate
        "activeS": round(active * FRAME_MS / 1000.0, 2),
        "burstS": round(burst * FRAME_MS / 1000.0, 2),   # most activity in any 5 s
        "digitalSilence": peak < SILENT_PEAK_DB,
    }


def decide_mode(mic, system, override="auto"):
    """(mode, skip_mic, skip_sys, why) from the two channels' stats."""
    mic_dead, sys_dead = mic["digitalSilence"], system["digitalSilence"]
    if mic_dead and sys_dead:
        # Nothing anywhere: transcribe both as before rather than decide
        # from a measurement that found nothing to measure.
        skip_mic = skip_sys = False
    else:
        skip_mic, skip_sys = mic_dead, sys_dead
    if override in ("room", "remote"):
        return override, skip_mic, skip_sys, f"forced by YCAL_SPEAKER_MODE={override}"
    if mic_dead and sys_dead:
        return "remote", False, False, "both channels are digital silence — transcribing both as before"
    if system["burstS"] < ROOM_SYS_BURST_S:
        what = ("is digital silence" if sys_dead else
                f"never holds more than {system['burstS']} s of audio in any 5 s "
                f"({system['activeS']} s in total; < {ROOM_SYS_BURST_S} s reads as chimes, not speech)")
        return "room", skip_mic, skip_sys, (
            f"system channel {what} — everyone is on the mic, so the mic is not assumed to be [Me]")
    return "remote", skip_mic, skip_sys, (
        f"system channel has {system['activeS']} s of audio (up to {system['burstS']} s within 5 s)"
        + ("; mic channel is digital silence — not transcribed" if skip_mic else ""))


def cmd_levels(argv):
    mic_wav, sys_wav, env_prefix, status_path, log_path = argv
    try:
        os.remove(log_path)
    except OSError:
        pass
    log = log_to(log_path)
    override = (os.environ.get("YCAL_SPEAKER_MODE") or "auto").strip().lower()
    if override not in ("auto", "room", "remote"):
        log(f"YCAL_SPEAKER_MODE={override!r} is not room|remote|auto — using auto", echo=True)
        override = "auto"
    stats = {}
    for name, wav in (("mic", mic_wav), ("system", sys_wav)):
        db = frame_levels(wav)
        with open(f"{env_prefix}.{name}", "wb") as f:
            db.tofile(f)
        stats[name] = channel_stats(db)
        s = stats[name]
        log(f"levels {name}: mean {s['meanDb']} dB, loudest frame {s['peakDb']} dB, floor {s['floorDb']} dB, "
            f"active above {s['thresholdDb']} dB for {s['activeS']} s of {s['durS']} s"
            + (" — digital silence" if s["digitalSilence"] else ""), echo=True)
    mode, skip_mic, skip_sys, why = decide_mode(stats["mic"], stats["system"], override)
    log(f"mode {mode}: {why}", echo=True)
    sysc = stats["system"]
    write_status(status_path, {
        "mode": mode,
        "modeSource": "auto" if override == "auto" else "override",
        "systemChannel": ("digital-silence" if sysc["digitalSilence"]
                          else "chimes-only" if sysc["burstS"] < ROOM_SYS_BURST_S else "active"),
        "channels": stats,
        "whisperSkipped": [n for n, sk in (("mic", skip_mic), ("system", skip_sys)) if sk],
        "gate": not (stats["mic"]["digitalSilence"] and sysc["digitalSilence"]),
    })
    print(f"{mode} {int(skip_mic)} {int(skip_sys)}")
    return 0


# === merge ===============================================================
def normalize(s):
    s = unicodedata.normalize('NFKC', s)
    return ''.join(c for c in s.lower() if c.isalnum())


def load_segments(path, label):
    # whisper.cpp can split one CJK character's UTF-8 bytes across two
    # tokens and emit them into -oj as invalid UTF-8 — more often with a
    # --prompt (the glossary). A strict decode raised here and bailed the
    # whole merge (exit 3): 5 of 23 backfill reprocesses on 2026-10-22.
    # Decode leniently and drop the replacement characters instead.
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            data = json.load(f)
    except FileNotFoundError:
        return []
    segs = []
    for s in data.get("transcription", []):
        offsets = s.get("offsets") or {}
        off_from = offsets.get("from", 0)
        off_to = offsets.get("to", off_from)
        text = (s.get("text") or "").replace("�", "").strip()
        if not text:
            continue
        # 'raw' and 'to' stay on the channel's own clock; 'off' is what the
        # alignment below moves.
        segs.append({'off': off_from, 'raw': off_from, 'to': max(off_to, off_from),
                     'label': label, 'text': text, 'norm': normalize(text)})
    return segs


def load_env(env_prefix, name):
    a = array('f')
    try:
        with open(f"{env_prefix}.{name}", "rb") as f:
            a.frombytes(f.read())
    except OSError:
        return None
    return a


def active_prefix(db, thr):
    """prefix[i] = number of active frames before frame i."""
    return [0] + list(accumulate(1 if x > thr else 0 for x in db))


def clock(ms):
    return f"{ms // 60000:02d}:{(ms % 60000) / 1000:04.1f}"


def gate_segments(segs, db, thr, name, log):
    """Drop whisper segments with nothing audible anywhere near them."""
    pre = active_prefix(db, thr)
    n = len(db)
    kept, dropped = [], 0
    for s in segs:
        a = max(0, (s['raw'] - SEG_PAD_MS) // FRAME_MS)
        b = min(n, (s['to'] + SEG_PAD_MS) // FRAME_MS + 1)
        act = (pre[b] - pre[a]) * FRAME_MS / 1000.0 if b > a else 0.0
        if act < SEG_MIN_ACTIVE_S:
            dropped += 1
            log(f"silence-gate {name} {clock(s['raw'])} DROP: {act:.2f} s above {thr} dB within "
                f"±{SEG_PAD_MS // 1000} s of the segment (< {SEG_MIN_ACTIVE_S} s) — “{s['text'][:40]}”")
        else:
            kept.append(s)
    return kept, dropped


def collapse_repeats(segs, name, log):
    """Keep one line of a decoder loop: REPEAT_RUN+ identical lines back to back."""
    out, dropped, i = [], 0, 0
    while i < len(segs):
        j = i
        while (j + 1 < len(segs) and segs[i]['norm'] and segs[j + 1]['norm'] == segs[i]['norm']
               and segs[j + 1]['raw'] - segs[j]['to'] <= REPEAT_MAX_GAP_MS):
            j += 1
        run = j - i + 1
        out.append(segs[i])
        if run >= REPEAT_RUN:
            dropped += run - 1
            log(f"repeat-collapse {name} {clock(segs[i]['raw'])}: {run} identical lines back to back "
                f"(gaps ≤ {REPEAT_MAX_GAP_MS} ms) → 1 — “{segs[i]['text'][:40]}”")
        else:
            out.extend(segs[i + 1:j + 1])
        i = j + 1
    return out, dropped


def smooth(x, k):
    """Centred moving average over k frames."""
    n = len(x)
    pre = [0.0] + list(accumulate(x))
    h = k // 2
    return [(pre[min(n, i + h + 1)] - pre[max(0, i - h)]) / (min(n, i + h + 1) - max(0, i - h))
            for i in range(n)]


def modulation(db, floor):
    """The level track with its slow part removed (1 s moving average).

    What is left is the syllable-rate rise and fall of speech. Raw levels
    correlate across channels at every lag — people take turns — and that
    broad hump buried the real peak on a recording with a noisy mic.
    """
    x = [v if v > floor else floor for v in db]
    return [u - v for u, v in zip(x, smooth(x, MODULATION_FRAMES))]


class Correlator:
    """corr(lag, a, b): normalised correlation of m[i] with s[i + lag], i in [a, b)."""

    def __init__(self, m, s):
        self.m, self.s = m, s
        self.m2 = [0.0] + list(accumulate(x * x for x in m))
        self.s2 = [0.0] + list(accumulate(x * x for x in s))

    def corr(self, lag, a, b):
        a = max(a, 0, -lag)
        b = min(b, len(self.m), len(self.s) - lag)
        if b - a < 10:
            return 0.0
        den = (self.m2[b] - self.m2[a]) * (self.s2[b + lag] - self.s2[a + lag])
        if den <= 0:
            return 0.0
        return sum(map(mul, self.m[a:b], self.s[a + lag:b + lag])) / math.sqrt(den)

    def best(self, lags, a, b):
        scored = [(self.corr(lag, a, b), lag) for lag in lags]
        c, lag = max(scored)
        return lag, c, scored


def estimate_lag(cor, mic_active, sys_active, log):
    """How much later the system channel carries what the mic re-captured.

    Returns {'lag', 'spread', 'how', …} in frames, or None when the audio
    does not show one. Each minute of the recording votes with its own best
    lag; playback piles the votes onto one lag while minutes without bleed
    scatter over the 12 s search range, so a tight majority is the evidence —
    the same reasoning as the text vote, and it survives a lag that wanders
    by a few hundred ms (seen on a real recording). Recordings too short to
    vote fall back to one correlation over the whole file.
    """
    n = min(len(cor.m), len(cor.s))
    lags = range(LAG_MIN_MS // FRAME_MS, LAG_MAX_MS // FRAME_MS + 1, LAG_STEP)
    votes = []
    for a in range(0, n - LAG_CHUNK + 1, LAG_CHUNK):
        b = a + LAG_CHUNK
        # A minute where either side is nearly idle has nothing to compare.
        if (mic_active[b] - mic_active[a]) < LAG_CHUNK_MIN_ACTIVE or \
           (sys_active[min(b, len(sys_active) - 1)] - sys_active[a]) < LAG_CHUNK_MIN_ACTIVE:
            continue
        lag, c, _ = cor.best(lags, a, b)
        votes.append((lag, c))
    if len(votes) >= LAG_MIN_CHUNKS:
        by_lag = sorted(votes)
        width = LAG_CLUSTER_MS // FRAME_MS
        group, lo = [], 0
        for hi in range(len(by_lag)):
            while by_lag[hi][0] - by_lag[lo][0] > width:
                lo += 1
            if hi - lo + 1 > len(group):
                group = by_lag[lo:hi + 1]
        lag = int(statistics.median(g[0] for g in group))
        c = statistics.median(g[1] for g in group)
        share = len(group) / len(votes)
        ok = share >= LAG_MIN_SHARE and c >= LAG_CHUNK_MIN_CORR
        log(f"audio lag: {len(group)} of {len(votes)} minutes agree on {lag * FRAME_MS} ms "
            f"(±{(group[-1][0] - group[0][0]) * FRAME_MS // 2} ms, median correlation {c:.2f}) — "
            + ("trusted" if ok else f"NOT trusted (needs ≥ {LAG_MIN_SHARE:.0%} of minutes and ≥ {LAG_CHUNK_MIN_CORR})"),
            echo=True)
        if not ok:
            return None
        return {"lag": lag, "spread": (group[-1][0] - group[0][0]) // 2, "how": "minute-vote",
                "corr": round(c, 3), "share": round(share, 2)}
    lag, c, scored = cor.best(lags, 0, n)
    away = [x for x, l in scored if abs(l - lag) * FRAME_MS >= 500]
    prominence = c - (max(away) if away else 0.0)
    ok = c >= LAG_MIN_CORR and prominence >= LAG_MIN_PROMINENCE
    log(f"audio lag: best single lag {lag * FRAME_MS} ms (correlation {c:.2f}, {prominence:.2f} above "
        f"any lag ≥ 0.5 s away) — "
        + ("trusted" if ok else f"NOT trusted (needs ≥ {LAG_MIN_CORR} and ≥ {LAG_MIN_PROMINENCE})"), echo=True)
    est = {"lag": lag, "spread": 0, "how": "whole-file", "corr": round(c, 3), "prominence": round(prominence, 3)}
    if not ok:
        # One clear peak, only a weak one: a hint, for whoever can check it.
        return {**est, "hint": True} if prominence >= LAG_MIN_PROMINENCE else None
    return est


class BleedJudge:
    """Is a mic segment the loudspeakers heard again?

    A segment is bleed only when ALL of these hold, so the user talking
    over the far end is kept:
      cover        the system channel is playing under nearly all of it
      correlation  the two level tracks rise and fall together
      level        it is no louder than playback is at the mic (the gain is
                   learned from the segments that pass the first two)
    Each segment may sit a little off the recording's lag (it wanders), so
    it is matched at its own best lag within the spread the vote saw.
    """

    def __init__(self, cor, mic_db, mic_thr, sys_db, sys_thr, est):
        self.cor = cor
        self.lag = est["lag"]
        self.reach = est["spread"] + LAG_LOCAL_SLACK
        self.mic_thr, self.sys_thr = mic_thr, sys_thr
        self.mic_raw, self.sys_raw = mic_db, sys_db
        self.mic = smooth(mic_db, SMOOTH_FRAMES)
        self.sys = smooth(sys_db, SMOOTH_FRAMES)
        self.gain = None
        self.gain_segments = 0

    def measure(self, seg):
        """Lag, cover, correlation and level difference for one mic segment."""
        a = max(0, seg['raw'] // FRAME_MS)
        b = min(len(self.mic_raw), seg['to'] // FRAME_MS + 1)
        ns = len(self.sys_raw)
        act = [i for i in range(a, b) if self.mic_raw[i] > self.mic_thr]
        if len(act) < BLEED_MIN_ACTIVE_FRAMES:
            return None
        lag, corr, _ = self.cor.best(range(self.lag - self.reach, self.lag + self.reach + 1), a, b)
        covered, diffs = 0, []
        for i in act:
            j = i + lag
            # Room reverb keeps the mic ringing after the playback stops.
            lo, hi = max(0, j - 5), min(ns, j + 2)
            if lo < hi and max(self.sys_raw[lo:hi]) > self.sys_thr:
                covered += 1
            lo, hi = max(0, j - 2), min(ns, j + 3)
            if lo < hi:
                diffs.append(self.mic[i] - max(self.sys[lo:hi]))
        return {"lag": lag, "corr": corr, "cover": covered / len(act), "diffs": diffs, "n": len(act)}

    def learn_gain(self, measures):
        """Playback level at the mic relative to the system channel (dB)."""
        per_seg = [statistics.median(m["diffs"]) for m in measures
                   if m and m["diffs"] and m["cover"] >= BLEED_MIN_COVER and m["corr"] >= BLEED_MIN_CORR]
        self.gain_segments = len(per_seg)
        self.gain = statistics.median(per_seg) if len(per_seg) >= GAIN_MIN_SEGMENTS else None
        return self.gain

    def judge(self, m):
        """(verdict, detail). verdict: 'bleed' | 'own' | 'unknown'."""
        if m is None:
            return "unknown", f"under {BLEED_MIN_ACTIVE_FRAMES * FRAME_MS} ms audible"
        if self.gain is None:
            return "unknown", "playback level not learned"
        limit = self.gain + BLEED_MARGIN_DB
        unexpl = sum(1 for d in m["diffs"] if d > limit) / len(m["diffs"]) if m["diffs"] else 1.0
        detail = (f"system audio under {m['cover']:.0%} of it, envelope correlation {m['corr']:.2f} "
                  f"at {m['lag'] * FRAME_MS} ms, {unexpl:.0%} louder than playback could be")
        m["unexplained"] = unexpl
        if m["cover"] >= BLEED_MIN_COVER and m["corr"] >= BLEED_MIN_CORR and unexpl <= BLEED_MAX_UNEXPLAINED:
            return "bleed", detail
        return "own", detail


def cmd_merge(argv):
    """Merge with the audio checks; if they throw, merge without them.

    A bug in the audio path must cost the audio checks, never the transcript.
    """
    log = log_to(argv[7])
    text_only = os.environ.get("YCAL_SPEAKER_AUDIO", "1") == "0"
    if not text_only:
        try:
            return merge(argv, False)
        except Exception:
            log("merge: the audio path failed — re-running the merge on text alone:\n"
                + traceback.format_exc().rstrip(), echo=True)
            status = read_status(argv[6])
            status["mergeFallback"] = "text-only"
            try:
                write_status(argv[6], status)
            except OSError:
                pass
    return merge(argv, True)


def merge(argv, text_only):
    mic_path, sys_path, out_path, align_path, segs_path, env_prefix, status_path, log_path = argv
    log = log_to(log_path)
    status = read_status(status_path)
    room = status.get("mode") == "room"
    # In room mode the mic holds the whole room, so nothing on it is known to
    # be the user: lines start as [Other] and diarization names them SPKn.
    mic = load_segments(mic_path, "Other" if room else "Me")
    sys_segs = load_segments(sys_path, "Other")
    report = {"micSegments": len(mic), "systemSegments": len(sys_segs)}
    stats, mic_db, sys_db, have_audio = {}, None, None, False
    if not text_only:
        stats = status.get("channels") or {}
        mic_db = load_env(env_prefix, "mic") if env_prefix else None
        sys_db = load_env(env_prefix, "system") if env_prefix else None
        have_audio = bool(mic_db and sys_db and "mic" in stats and "system" in stats)

    # === Hallucination guard ============================================
    if have_audio and status.get("gate", True):
        mic, d1 = gate_segments(mic, mic_db, stats["mic"]["gateDb"], "mic", log)
        sys_segs, d2 = gate_segments(sys_segs, sys_db, stats["system"]["gateDb"], "system", log)
        report["silenceDropped"] = d1 + d2
        if d1 + d2:
            log(f"silence gate dropped {d1} mic + {d2} system segments transcribed over silence", echo=True)
        # === Room mode, checked against what whisper found ==============
        # Only a guess (auto) is corrected; YCAL_SPEAKER_MODE is the user's
        # word. Counted after the gate, so lines invented over the dead
        # channel do not vote.
        distinct = len({o['norm'] for o in sys_segs if o['norm']})
        if room and status.get("modeSource") == "auto" and sys_segs:
            log(f"room check: whisper left {len(sys_segs)} segments on the system channel, "
                f"{distinct} distinct (correction needs ≥ {ROOM_CORRECT_SYS_SEGMENTS} and "
                f"≥ {ROOM_CORRECT_SYS_DISTINCT} distinct)")
        if (room and status.get("modeSource") == "auto" and len(sys_segs) >= ROOM_CORRECT_SYS_SEGMENTS
                and distinct >= ROOM_CORRECT_SYS_DISTINCT):
            why = (f"whisper found {len(sys_segs)} segments on the system channel "
                   f"({distinct} distinct): someone is talking there in short bursts")
            log(f"mode room → remote: {why}", echo=True)
            room = False
            for m in mic:
                m['label'] = "Me"
            status.update({"mode": "remote", "modeSource": "auto-corrected", "modeCorrection": why})
            write_status(status_path, status)
    if not text_only:
        # Not on the room's mic: three people answering "好" one after another
        # look exactly like a loop, and who spoke is not known yet.
        r1 = 0
        if not room:
            mic, r1 = collapse_repeats(mic, "mic", log)
        sys_segs, r2 = collapse_repeats(sys_segs, "system", log)
        report["repeatsCollapsed"] = r1 + r2
        if r1 + r2:
            log(f"collapsed {r1} mic + {r2} system repeated lines (decoder loop)", echo=True)

    # === Channel-offset alignment ========================================
    # The coreaudio-tap helper writes the system channel LATE relative to the mic
    # (a tap-startup artifact: FIFO-buffered audio is read by ffmpeg before the
    # real audio + SCStream warm-up). The lag is steady within a recording but not
    # across builds: ~1.5 s when this was written (0.8.7), ~5.45 s on the Aug–Sep
    # 2026 recordings. Left uncorrected it misorders turn-taking, and once it
    # outgrows the bleed-suppression window the mic's copy of the far end comes
    # through as [Me] lines that repeat an [Other] line seconds later.
    #
    # We recover the offset from the data we already have: when the user isn't on
    # headphones the SAME far-end words land in BOTH channels (mic via acoustic
    # bleed), so a matched [Me]/[Other] pair has sys_off - mic_off ≈ the offset.
    # Each mic segment votes with the lag of its best text match; the estimate is
    # the median of the densest CLUSTER_MS-wide group of votes. Bleed piles its
    # votes onto one lag, while chance matches (stock phrases, the user repeating
    # someone) scatter across the search window — so we shift only when that
    # group is big enough both absolutely and as a share of all votes, and lies in
    # the plausible range. Otherwise timing is left untouched here (headphone
    # recordings have no bleed to measure, but also no cross-channel content to
    # misorder); the audio lag further down may still align the channels.
    SEARCH_MIN_MS, SEARCH_MAX_MS = LAG_MIN_MS, LAG_MAX_MS   # vote window (sys minus mic)
    MIN_OFFSET_MS, MAX_OFFSET_MS = 200, 9000                # offsets we will apply
    CLUSTER_MS = 1000
    MIN_VOTES = 8
    MIN_SHARE = 0.5
    deltas = []
    sys_sorted = sorted(sys_segs, key=lambda x: x['off'])
    for m in mic:
        if len(m['norm']) < 4:
            continue
        best_dt, best_r = None, 0.0
        for o in sys_sorted:
            dt = o['off'] - m['off']
            if dt < SEARCH_MIN_MS:
                continue
            if dt > SEARCH_MAX_MS:
                break
            if len(o['norm']) < 4:
                continue
            r = SequenceMatcher(None, m['norm'], o['norm']).ratio()
            if r > best_r:
                best_r, best_dt = r, dt
        if best_dt is not None and best_r >= 0.7:
            deltas.append(best_dt)

    deltas.sort()
    group, lo = [], 0
    for hi in range(len(deltas)):
        while deltas[hi] - deltas[lo] > CLUSTER_MS:
            lo += 1
        if hi - lo + 1 > len(group):
            group = deltas[lo:hi + 1]
    offset_ms = 0
    offset_source = None
    if group:
        cand = int(statistics.median(group))
        agree = f"{len(group)}/{len(deltas)} bleed matches agree on {cand}ms"
        if (len(group) >= MIN_VOTES and len(group) >= MIN_SHARE * len(deltas)
                and MIN_OFFSET_MS <= cand <= MAX_OFFSET_MS):
            offset_ms, offset_source = cand, "text"
            for o in sys_segs:
                o['off'] = max(0, o['off'] - offset_ms)
            sys_sorted = sorted(sys_segs, key=lambda x: x['off'])
            log(f"aligned system channel −{offset_ms}ms ({agree})", echo=True)
        else:
            log(f"channel offset left at 0 ({agree}; below confidence or out of range)", echo=True)

    # === Bleed suppression (text) ========================================
    # For each [Me] segment, drop it if a nearby [Other] segment is text-similar
    # (>= DEDUP_THRESHOLD): that's the mic picking up speaker bleed of the others.
    # Window: tight once we've aligned the channels (matched content now sits at
    # ~0 lag); wider as a safety net when we couldn't measure/apply an offset.
    # Unchanged, and decided before anything the audio says below.
    DEDUP_WINDOW_MS = 2000 if offset_ms else 4000
    bleed = {"lagMs": None, "textDropped": 0, "audioMarked": 0, "audioDropped": 0}
    kept_mic = []
    for m in mic:
        if len(m['norm']) < 2:
            kept_mic.append(m)  # too short to compare; keep it
            continue
        hit = None
        for o in sys_sorted:
            dt = o['off'] - m['off']
            if dt < -DEDUP_WINDOW_MS:
                continue
            if dt > DEDUP_WINDOW_MS:
                break
            if len(o['norm']) < 2:
                continue
            ratio = SequenceMatcher(None, m['norm'], o['norm']).ratio()
            if ratio >= DEDUP_THRESHOLD:
                hit = (ratio, dt)
                break
        if hit:
            bleed["textDropped"] += 1
            log(f"bleed mic {clock(m['raw'])} DROP (text): {hit[0]:.2f} similar to a system line "
                f"{hit[1]:+d} ms away — “{m['text'][:40]}”")
        else:
            kept_mic.append(m)
    if bleed["textDropped"] > 0:
        log(f"bleed suppression dropped {bleed['textDropped']} mic segments (of {len(mic)}; "
            "user is likely not on headphones)", echo=True)

    # === Audio bleed: the loudspeakers heard again by the mic =============
    # The text check only works when whisper wrote the two copies of a
    # sentence alike. The audio does not depend on that: if the mic's level
    # track is the system channel's, delayed and attenuated, the mic segment
    # is probably playback. One lag per recording, one gain, then each mic
    # segment that survived the text check is tested against what playback
    # predicts.
    #
    # The verdict is per whole whisper segment, and a segment that is mostly
    # playback can still end with the user's own short reply. So by default a
    # "bleed" verdict only MARKS the line ([Me?]) — the text stays in the
    # transcript and the summary prompt is told what the label means.
    # YCAL_BLEED_DROP=1 drops them instead.
    if have_audio and status.get("gate", True) and not room and kept_mic and sys_segs:
        drop = os.environ.get("YCAL_BLEED_DROP") == "1"
        bleed["action"] = "drop" if drop else "mark"
        mic_thr, sys_thr = stats["mic"]["thresholdDb"], stats["system"]["thresholdDb"]
        cor = Correlator(modulation(mic_db, stats["mic"]["floorDb"]),
                         modulation(sys_db, max(stats["system"]["floorDb"], -70.0)))
        est = estimate_lag(cor, active_prefix(mic_db, mic_thr), active_prefix(sys_db, sys_thr), log)
        judge = None
        if est and est.get("hint"):
            # A quiet mic: the levels alone do not prove the lag. The text vote
            # measured it independently, so the same answer twice is one.
            # Only relabelling uses it (diarize.py); nothing is marked by it.
            lag_ms, est = est["lag"] * FRAME_MS, None
            if offset_source == "text" and abs(offset_ms - lag_ms) <= LAG_AGREE_MS:
                bleed["confirmedLagMs"] = lag_ms
                log(f"audio lag: the text vote ({offset_ms} ms) says the same — good enough to relabel by", echo=True)
        if est is None:
            log("audio bleed: no lag to trust — nothing marked from the audio", echo=True)
        else:
            lag_ms = est["lag"] * FRAME_MS
            bleed.update({"lagMs": lag_ms, "lagHow": est["how"], "lagCorr": est["corr"]})
            judge = BleedJudge(cor, mic_db, mic_thr, sys_db, sys_thr, est)
            # The gain is learned from every mic segment, text-dropped ones
            # included — those are the cleanest examples of playback.
            measures = {id(m): judge.measure(m) for m in mic}
            if judge.learn_gain(measures.values()) is None:
                log(f"audio bleed: only {judge.gain_segments} mic segments track the system channel "
                    f"(needs {GAIN_MIN_SEGMENTS}) — playback level not learned, nothing marked", echo=True)
                judge = None
            else:
                bleed["gainDb"] = round(judge.gain, 1)
                if judge.gain > BLEED_MAX_GAIN_DB:
                    # The mic is (nearly) as loud as the system channel or
                    # louder: that is the user's own voice coming back from
                    # the far end, not the loudspeakers reaching the mic.
                    bleed["distrusted"] = f"gain {judge.gain:+.1f} dB > {BLEED_MAX_GAIN_DB} dB"
                    log(f"audio bleed: the mic tracks the system channel at {judge.gain:+.1f} dB — playback "
                        f"cannot be louder than {BLEED_MAX_GAIN_DB} dB, so this is the far end echoing the "
                        "user, not bleed. Model NOT trusted: nothing marked, no audio alignment", echo=True)
                    judge = None
                else:
                    log(f"audio bleed: playback reaches the mic at {judge.gain:+.1f} dB relative to the "
                        f"system channel (median of {judge.gain_segments} segments)", echo=True)
        if judge:
            if offset_ms and abs(offset_ms - lag_ms) > 1000:
                log(f"note: text vote ({offset_ms} ms) and audio lag ({lag_ms} ms) disagree; "
                    "the transcript keeps the text vote")
            if not offset_ms and MIN_OFFSET_MS <= lag_ms <= MAX_OFFSET_MS:
                offset_ms, offset_source = lag_ms, "audio"
                for o in sys_segs:
                    o['off'] = max(0, o['off'] - offset_ms)
                log(f"aligned system channel −{offset_ms}ms (audio lag; the text vote had no answer)", echo=True)
            marked, still = [], []
            for m in kept_mic:
                meas = measures.get(id(m))
                verdict, detail = judge.judge(meas)
                if verdict != "bleed":
                    log(f"bleed mic {clock(m['raw'])} keep ({verdict}): {detail}")
                    still.append(m)
                    continue
                marked.append({"at": clock(m['raw']), "lagMs": meas["lag"] * FRAME_MS,
                               "cover": round(meas["cover"], 2), "corr": round(meas["corr"], 2),
                               "unexplained": round(meas["unexplained"], 2)})
                if drop:
                    bleed["audioDropped"] += 1
                    log(f"bleed mic {clock(m['raw'])} DROP (audio, YCAL_BLEED_DROP=1): {detail} — “{m['text'][:40]}”")
                else:
                    bleed["audioMarked"] += 1
                    m['label'] = BLEED_LABEL
                    log(f"bleed mic {clock(m['raw'])} MARK [{BLEED_LABEL}] (audio): {detail} — “{m['text'][:40]}”")
                    still.append(m)
            kept_mic = still
            bleed["segments"] = marked
            if marked:
                log(f"audio bleed: {len(marked)} mic segments look like loudspeaker playback — "
                    + (f"dropped (YCAL_BLEED_DROP=1)" if drop else f"kept and labelled [{BLEED_LABEL}]"), echo=True)

    with open(align_path, "w") as f:
        f.write(f"{offset_ms}\n")
    report["offsetMs"] = offset_ms
    report["offsetSource"] = offset_source
    report["bleed"] = bleed

    all_segs = kept_mic + sys_segs
    all_segs.sort(key=lambda x: x['off'])

    # Unmerged, for diarize.py: a run of [Other] segments can span several
    # speakers, and labelling the merged line by its first moment would hand
    # the whole run to whoever opened it.
    with open(segs_path, "w", encoding="utf-8") as f:
        for s in all_segs:
            row = {'off': s['off'], 'label': s['label'], 'text': s['text']}
            # Voiceprints need how long each [Me] line lasted (owner print).
            if os.environ.get("YCAL_VOICEPRINT") == "1":
                row['dur'] = max(0, s['to'] - s['raw'])
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    # Room mode without diarization has one label for everybody; joining
    # every segment would leave a single line stamped 00:00.
    merged = []
    for s in all_segs:
        if (merged and merged[-1]['label'] == s['label']
                and not (room and s['off'] - merged[-1]['off'] >= ROOM_LINE_MS)):
            merged[-1]['text'] += ' ' + s['text']
        else:
            merged.append({'off': s['off'], 'label': s['label'], 'text': s['text']})

    with open(out_path, "w", encoding="utf-8") as f:
        for s in merged:
            mm = s['off'] // 60000
            ss = (s['off'] % 60000) // 1000
            f.write(f"[{mm:02d}:{ss:02d}] {s['label']}: {s['text']}\n")

    if status_path:
        status["merge"] = report
        write_status(status_path, status)
    # The mode as it ended up, for the caller (diarization picks its channel by it).
    print("room" if room else "remote")
    return 0


def cmd_set(argv):
    status_path, key, value = argv
    status = read_status(status_path)
    status[key] = value
    write_status(status_path, status)
    return 0


if __name__ == "__main__":
    sys.exit({"levels": cmd_levels, "merge": cmd_merge, "set": cmd_set}[sys.argv[1]](sys.argv[2:]))
SPEAKERS_PY
  rm -f "$speakers_json" "$speakers_log"

  # === Channel levels → mode ===============================================
  # Before whisper runs, measure both channels:
  #   • the system channel carried no meeting → "room" mode: everyone is on
  #     the mic (meeting room, companion mode), so mic lines are NOT [Me] and
  #     diarization runs on the mic channel instead;
  #   • a channel that is digital silence from start to finish is not
  #     transcribed at all — whisper over silence invents text. A channel
  #     with any signal, however quiet or brief, is transcribed.
  # YCAL_SPEAKER_MODE=room|remote overrides the mode guess.
  # A failure here is not fatal: we fall back to the text-only merge.
  mode="remote"; skip_mic=0; skip_sys=0
  if [[ "${YCAL_SPEAKER_AUDIO:-1}" != "0" ]]; then
    if levels_out="$(python3 "$speakers_py" levels "$mic_wav" "$sys_wav" "$env_prefix" "$speakers_json" "$speakers_log")"; then
      read -r mode skip_mic skip_sys <<<"$levels_out"
    else
      echo "[post-meet] channel level analysis failed — merging on text alone" >&2
      mode="remote"; skip_mic=0; skip_sys=0
      rm -f "$speakers_json" "${env_prefix}.mic" "${env_prefix}.system"
    fi
  else
    echo "[post-meet] YCAL_SPEAKER_AUDIO=0 — audio-level speaker logic off" >&2
  fi

  if [[ -n "${YCAL_WHISPER_PROMPT:-}" && -s "${YCAL_WHISPER_PROMPT:-/dev/null}" ]]; then
    echo "[post-meet] using whisper prompt ($(wc -c <"$YCAL_WHISPER_PROMPT") bytes)" >&2
  fi

  # A stale JSON from an earlier run must not stand in for a skipped pass.
  rm -f "${mic_json_base}.json" "${sys_json_base}.json"
  if [[ "$skip_mic" == "1" ]]; then
    echo "[post-meet] mic channel is digital silence — not transcribed" >&2
  else
    if [[ "$mode" == "room" ]]; then
      echo "[post-meet] transcribing mic channel (the room)…" >&2
    else
      echo "[post-meet] transcribing mic channel (you)…" >&2
    fi
    build_whisper_args "$mic_json_base" "-oj"
    "$WHISPER_BIN" "${whisper_args[@]}" "$mic_wav" >&2
  fi
  if [[ "$skip_sys" == "1" ]]; then
    echo "[post-meet] system channel is digital silence — not transcribed" >&2
  else
    echo "[post-meet] transcribing system channel (others)…" >&2
    build_whisper_args "$sys_json_base" "-oj"
    "$WHISPER_BIN" "${whisper_args[@]}" "$sys_wav" >&2
  fi

  if [[ ! -s "${mic_json_base}.json" && ! -s "${sys_json_base}.json" ]]; then
    echo "[post-meet] both whisper passes produced no JSON — bailing" >&2; exit 3
  fi

  # Merge by timestamp (the `merge` step of the helper above). In order:
  #   1. silence gate — a whisper segment with nothing above digital silence
  #      within ±5 s of it was invented; a decoder loop (5+ identical lines
  #      back to back) collapses to one line;
  #   2. channel alignment — the system channel is written late; the offset
  #      comes from the text vote, else from the audio lag;
  #   3. bleed — without headphones the mic re-captures the loudspeakers,
  #      which whisper transcribes into [Me] lines. As before, a mic segment
  #      is dropped when a nearby [Other] line is text-similar. A segment
  #      the AUDIO says is playback (its level track follows the system
  #      channel and is no louder than playback) is kept and labelled [Me?]
  #      — dropped only with YCAL_BLEED_DROP=1;
  #   4. consecutive same-speaker segments are joined.
  # If the audio steps throw, the helper re-runs the merge on text alone:
  # a transcript is always produced.
  # It writes the channel offset it applied (ms) to $align_file so
  # diarization can move the speaker turns onto the same clock, and the
  # segments it merged to $segs_file so diarization can label each one
  # before same-speaker runs are joined.
  align_file="$(mktemp -t ycal-align)"
  segs_file="$(mktemp -t ycal-segs)"
  merge_env="$env_prefix"
  [[ -s "${env_prefix}.mic" && -s "${env_prefix}.system" ]] || merge_env=""
  if ! merge_mode="$(python3 "$speakers_py" merge "${mic_json_base}.json" "${sys_json_base}.json" \
         "$transcript" "$align_file" "$segs_file" "$merge_env" "$speakers_json" "$speakers_log")"; then
    echo "[post-meet] merge failed — bailing" >&2; exit 3
  fi
  # Only now: the new transcript has every line again. Until it was written, an
  # earlier run's file was the only copy of what that run had taken out.
  rm -f "$removed_txt"
  # The merge prints the mode it ended on: an auto "room" guess is corrected
  # to "remote" when whisper found people talking on the system channel, and
  # diarization below must then run on that channel.
  if [[ "$merge_mode" == "room" || "$merge_mode" == "remote" ]]; then mode="$merge_mode"; fi

  # === Speaker diarization (optional, stereo-only) =========================
  # When the GUI's recorderDiarize.enabled toggle is on AND the diarize venv
  # is ready (yCal sets YCAL_DIARIZE_ENABLED only then), replace [Other]
  # labels with [SPK1]/[SPK2]/… (up to 8) — segment by segment from
  # $segs_file, then re-joined — based on Nemotron-3-Diarization's speaker
  # separation of the channel that holds the multi-speaker mix: the
  # system-audio (right) channel normally, the mic (left) channel in room
  # mode, where the merge labelled every mic line [Other]. No HF token
  # needed — the model is not gated. The summary prompt knows what to do
  # with these labels — map them to attendees from the calendar invite.
  #
  # Failure is non-fatal — the transcript keeps [Me]/[Other] — but never
  # silent: the reason goes to stderr, $speakers_log and the `diarization`
  # field of $speakers_json, which yCal copies into the archive metadata.
  diar_status="disabled"
  if [[ "${YCAL_DIARIZE_ENABLED:-}" == "1" ]]; then
    diar_wav="$sys_wav"; diar_channel="system"
    if [[ "$mode" == "room" ]]; then diar_wav="$mic_wav"; diar_channel="mic"; fi
    if [[ -z "${YCAL_DIARIZE_PY:-}" || ! -f "${YCAL_DIARIZE_PY:-}" ]]; then
      diar_status="skipped:diarize-script-missing"
    elif [[ -z "${YCAL_DIARIZE_VENV_PY:-}" || ! -x "${YCAL_DIARIZE_VENV_PY:-}" ]]; then
      diar_status="skipped:venv-python-missing"
    elif [[ ! -s "$diar_wav" ]]; then
      diar_status="skipped:no-channel-audio"
    else
      echo "[post-meet] running speaker diarization on the $diar_channel channel (under a minute per hour of audio; first run downloads the model)…" >&2
      diarized="${transcript}.diarized"
      # $sys_wav is still on the system channel's own clock; the transcript's
      # [Other] times were moved onto the mic clock by the merge above. Hand
      # diarize.py the same offset so it looks each line up at the right
      # moment. The mic channel IS that clock, so room mode passes 0.
      sys_offset_ms="$(cat "$align_file" 2>/dev/null || true)"
      [[ "$sys_offset_ms" =~ ^[0-9]+$ ]] || sys_offset_ms=0
      if [[ "$mode" == "room" ]]; then sys_offset_ms=0; fi
      # Voiceprints (記住講者的聲音) ride on the same run: only when yCal
      # switched them on and handed over its library snapshot.
      voice_args=()
      if [[ "${YCAL_VOICEPRINT:-}" == "1" && -s "${YCAL_VOICE_LIBRARY:-/dev/null}" ]]; then
        rm -f "${base}.voices.json"
        voice_args=(--voices-out "${base}.voices.json" --voice-library "$YCAL_VOICE_LIBRARY" --voice-mode "$mode")
        if [[ "$mode" != "room" && -s "$mic_wav" ]]; then
          voice_args+=(--mic-audio "$mic_wav")
          # Somebody sharing the user's room: their lines are not [Me].
          if [[ "${YCAL_ROOM_SPEAKERS:-}" == "1" && "$skip_mic" != "1" ]]; then
            voice_args+=(--room-speakers --speakers-log "$speakers_log")
          fi
          # No headphones: what the loudspeakers said is in the transcript
          # already, under the remote speaker.
          if [[ "${YCAL_RELABEL_PLAYBACK:-}" == "1" && "$skip_mic" != "1" ]]; then
            voice_args+=(--relabel-playback --removed-out "$removed_txt")
            [[ "${YCAL_ROOM_SPEAKERS:-}" == "1" ]] || voice_args+=(--speakers-log "$speakers_log")
          fi
          # The room's device is in the call too: the user is one of the
          # remote speakers.
          if [[ "${YCAL_OWNER_ONLINE:-}" == "1" && "$skip_mic" != "1" ]]; then
            voice_args+=(--owner-online)
            [[ "${YCAL_ROOM_SPEAKERS:-}" == "1" || "${YCAL_RELABEL_PLAYBACK:-}" == "1" ]] || voice_args+=(--speakers-log "$speakers_log")
          fi
          if [[ -n "${YCAL_PLAYBACK_REPORT:-}" && "$skip_mic" != "1" ]]; then
            voice_args+=(--playback-report "$YCAL_PLAYBACK_REPORT")
          fi
        fi
        bleed_lag_ms="$(python3 -c 'import json,sys
try:
    b = (json.load(open(sys.argv[1])).get("merge") or {}).get("bleed") or {}
    print(int(b.get("lagMs") if b.get("lagMs") is not None else b.get("confirmedLagMs")))
except Exception: pass' "$speakers_json" 2>/dev/null || true)"
        if [[ "$bleed_lag_ms" =~ ^-?[0-9]+$ ]]; then voice_args+=(--bleed-lag-ms "$bleed_lag_ms"); fi
      fi
      diar_rc=0
      "$YCAL_DIARIZE_VENV_PY" "$YCAL_DIARIZE_PY" \
           --audio "$diar_wav" \
           --transcript "$transcript" \
           --sys-offset-ms "$sys_offset_ms" \
           --segments "$segs_file" \
           ${voice_args[@]+"${voice_args[@]}"} \
           --out "$diarized" >&2 || diar_rc=$?
      # Killed by a signal (≥ 128) after it had written the remote speakers'
      # labels: those are complete (the file appears whole or not at all).
      if [[ "$diar_rc" -ge 128 && -s "$diarized" ]]; then
        echo "[post-meet] diarization was killed (exit $diar_rc) after labelling the system channel — keeping those labels" >&2
        echo "room speakers: cut short (exit $diar_rc) — the mic's lines stay as they were" >> "$speakers_log" || true
        # Killed between keeping the lines and leaving them out: they are still here.
        grep -qF "$REMOVED_LINES_MARK" "$diarized" || rm -f "$removed_txt"
        diar_rc=0
      fi
      if [[ "$diar_rc" == "0" && -s "$diarized" ]]; then
        mv "$diarized" "$transcript"
        diar_status="ok"
        echo "[post-meet] transcript upgraded with speaker labels" >&2
      else
        # diarize.py's exit codes: 3 import error, 4 model load, 5 inference.
        case "$diar_rc" in
          0) diar_status="skipped:no-output" ;;
          3) diar_status="skipped:missing-dependency" ;;
          4) diar_status="skipped:model-load-failed" ;;
          5) diar_status="skipped:inference-failed" ;;
          *) diar_status="skipped:diarize-exit-${diar_rc}" ;;
        esac
        rm -f "$diarized" "$removed_txt"
      fi
    fi
    if [[ "$diar_status" == skipped:* ]]; then
      echo "[post-meet] DIARIZATION SKIPPED (${diar_status#skipped:}) — speaker separation was requested but did not run; the transcript keeps its [Me]/[Other] labels" >&2
      echo "diarization ${diar_status} — requested but did not run" >> "$speakers_log" || true
    else
      echo "diarization ok on the $diar_channel channel" >> "$speakers_log" || true
    fi
    python3 "$speakers_py" set "$speakers_json" diarizeChannel "$diar_channel" || true
  elif [[ "${YCAL_DIARIZE_REQUESTED:-}" == "1" ]]; then
    # Switched on in yCal, but yCal found the venv unusable and so did not
    # hand us an interpreter. Only this run knows that; record it now.
    diar_status="skipped:venv-not-ready"
    echo "[post-meet] DIARIZATION SKIPPED (venv-not-ready) — speaker separation is switched on but the diarize venv is missing or outdated; the transcript keeps its [Me]/[Other] labels" >&2
    echo "diarization ${diar_status} — requested but did not run" >> "$speakers_log" || true
  fi
  python3 "$speakers_py" set "$speakers_json" diarization "$diar_status" || true
else
  # === Mono path: legacy single-pass (pre-stereo recordings) ==============
  work="$(mktemp -t ycal-whisper).wav"
  echo "[post-meet] decoding to wav…" >&2
  ffmpeg -hide_banner -loglevel error -y -i "$transcribe_audio" -ar 16000 -ac 1 "$work"

  echo "[post-meet] transcribing → $transcript" >&2
  build_whisper_args "${base}.transcript" "-otxt"
  if [[ -n "${YCAL_WHISPER_PROMPT:-}" && -s "${YCAL_WHISPER_PROMPT:-/dev/null}" ]]; then
    echo "[post-meet] using whisper prompt ($(wc -c <"$YCAL_WHISPER_PROMPT") bytes)" >&2
  fi
  "$WHISPER_BIN" "${whisper_args[@]}" "$work" >&2

  # One channel: nothing to separate. Say so rather than leave the field out.
  diar_status="disabled"
  if [[ "${YCAL_DIARIZE_ENABLED:-}" == "1" || "${YCAL_DIARIZE_REQUESTED:-}" == "1" ]]; then
    diar_status="skipped:mono-recording"
    echo "[post-meet] DIARIZATION SKIPPED (mono-recording) — a one-channel recording has no speakers to separate" >&2
  fi
  printf '{\n  "mode": "mono",\n  "diarization": "%s"\n}\n' "$diar_status" > "$speakers_json" || true
fi

fi  # YCAL_SUMMARY_ONLY else-branch

if [[ ! -s "$transcript" ]]; then
  echo "[post-meet] transcript empty — bailing" >&2; exit 3
fi

# A recording made up to 0.8.80 has holes in it, which decoding closed up: the
# times above are early. YCAL_REAL_TIMES (yCal, @shared/transcriptTimes) has the
# real second of decoded second N on line N+1. Moved here, before the glossary,
# the marks below and the summary read them. <base>.times.json keeps both, and
# is written first: cut short in between, its `real` is not what the transcript
# says, and nothing takes the transcript for moved.
# The loudspeaker lines left out of it are on the same clock, so they move too.
move_stamps() {   # <file> <times.json to write, or nothing>
  if LC_ALL=C awk -v table="$YCAL_REAL_TIMES" -v record="$2" -v at="$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
      BEGIN { n = 0; while ((getline line < table) > 0) real[n++] = line + 0 }
      match($0, /^\[[0-9]+:[0-9]+\]/) {
        split(substr($0, 2, RLENGTH - 2), p, ":"); t = p[1] * 60 + p[2]
        r = (t < n) ? real[t] : real[n - 1] + t - n + 1
        was = was sep t; now = now sep r; sep = ","
        $0 = sprintf("[%02d:%02d]", int(r / 60), r % 60) substr($0, RLENGTH + 1)
      }
      { print }
      END { if (record != "") printf "{\"version\":1,\"how\":\"transcribed\",\"at\":\"%s\",\"decoded\":[%s],\"real\":[%s]}\n", at, was, now > record }
    ' "$1" > "${1}.timed"; then
    mv "${1}.timed" "$1"
  else
    rm -f "${1}.timed"
    return 1
  fi
}
if [[ "${YCAL_SUMMARY_ONLY:-}" != "1" && -n "${YCAL_REAL_TIMES:-}" && -s "${YCAL_REAL_TIMES:-/dev/null}" ]]; then
  if move_stamps "$transcript" "${base}.times.json"; then
    echo "[post-meet] the recording has holes in it: transcript times moved to the recording's" >&2
    if [[ -f "$removed_txt" ]] && ! move_stamps "$removed_txt" ""; then
      echo "[post-meet] could not move the times of the loudspeaker lines left out" >&2
    fi
  else
    echo "[post-meet] could not move the transcript times to the recording's" >&2
  fi
fi

# Substitution pass + summarization run in both modes (summary-only still
# wants the latest glossary applied before claude sees the transcript).

# === Substitution pass ======================================================
# When the dispatcher supplied a substitution file, run each rule against
# the raw transcript in order. ASCII patterns get word-boundary matching
# so "Brian → Bryan" doesn't catch "Brianna"; non-ASCII (Chinese, etc.)
# uses literal substring matching since \b is meaningless there. Uses
# Python 3 (ships with macOS); failure here is non-fatal — we keep the
# unfiltered transcript.
# A merged note's summary reads a transcript of its own (YCAL_SUMMARY_TRANSCRIPT):
# it gets the same pass, except for the lines the user corrected by hand.
apply_glossary() {   # <transcript> [<file with the line numbers to leave alone>]
  if command -v python3 >/dev/null 2>&1; then
    local filtered="${1}.filtered"
    if python3 - "$YCAL_TRANSCRIPT_FILTER" "$1" "$filtered" "${2:-}" <<'PY' 2>&2; then
import json, re, sys
filter_path, src_path, dst_path, hand_path = sys.argv[1:5]
with open(src_path, "r", encoding="utf-8") as f:
    text = f.read()
hand, labels = {}, []
# yCal's own words about the recording are not something that was said.
marks = {i: x for i, x in enumerate(text.split("\n")) if x.startswith("[gap ") and x.endswith(("] system audio missing, mic only", "] microphone missing, system audio only")) or x.startswith("[loudspeaker lines left out: ")}
if hand_path:
    with open(hand_path, "r", encoding="utf-8") as f:
        numbers = [int(x) for x in f.read().split()]
    before = text.split("\n")
    hand = {n - 1: before[n - 1] for n in numbers if 0 < n <= len(before)}
    # A corrected transcript's labels can be names the user typed: the
    # dictionary is for what was said, not for who said it.
    split = [re.match(r"(\[\d+:\d+(?::\d+)?\]\s*[^:]+?:)?(.*)", x, re.S).groups() for x in before]
    labels = [label or "" for label, _ in split]
    text = "\n".join(said for _, said in split)
rules = []
with open(filter_path, "r", encoding="utf-8") as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        try:
            rule = json.loads(line)
        except Exception as e:
            sys.stderr.write(f"[post-meet] skip malformed filter rule: {e}\n")
            continue
        pat = rule.get("from") or ""
        # On one line: a line break here would split a transcript line.
        repl = re.sub(r"[ \t]*[\r\n]+[ \t]*", " ", rule.get("to") or "")
        if not pat:
            continue
        flags = 0 if rule.get("caseSensitive") else re.IGNORECASE
        if all(ord(c) < 128 for c in pat):
            regex = r"\b" + re.escape(pat) + r"\b"
        else:
            regex = re.escape(pat)
        rules.append((pat, regex, repl, flags))
# This runs again on its own result every time a summary is made again, so a
# second run should find nothing to do. A mis-hearing that is part of a correct
# form ("Acme" in "Acme Corp") is left alone where that form already stands,
# whichever rule wrote it. The rules go round until nothing changes, as what one
# writes can be, whole, an earlier one's mis-hearing. Rules that never settle
# (they undo each other's words) are applied once, as they were up to 0.8.94.
def whole(form):
    word = "[A-Za-z0-9_]"
    return ((f"(?<!{word})" if re.match(word, form) else "") + re.escape(form)
            + (f"(?!{word})" if re.match(word, form[-1]) else ""))
forms = sorted({repl for _, _, repl, _ in rules if repl}, key=len, reverse=True)
passes = []
for pat, regex, repl, flags in rules:
    # Looked for as plain text: the \b of `regex` depends on the neighbours, and
    # beside Chinese ".NET" has one that ".NET Core" on its own has not.
    lit = re.escape(pat)
    right = [x for x in forms if re.search(lit, x, flags) and not re.fullmatch(lit, x, flags)]
    keep = "(?i:" + "|".join(map(whole, right)) + ")" if right else r"(?!)"
    passes.append((re.compile(f"(?P<right>{keep})|{regex}", flags), repl))
applied, once = 0, None
for _ in range(5):
    before_pass = text
    for regex, repl in passes:
        def put(m, repl=repl):
            global applied
            if m.group("right") is not None:
                return m.group(0)
            applied += m.group(0) != repl
            return repl
        text = regex.sub(put, text)
    if text == before_pass:
        break
    once = once or (text, applied)
else:
    text, applied = once
    sys.stderr.write("[post-meet] the glossary's rules do not settle on this transcript - applied once\n")
if hand_path:
    after = [label + said for label, said in zip(labels, text.split("\n"))]
    for i, line in hand.items():
        after[i] = line
    text = "\n".join(after)
if marks:
    after = text.split("\n")
    for i, line in marks.items():
        after[i] = line
    text = "\n".join(after)
with open(dst_path, "w", encoding="utf-8") as f:
    f.write(text)
sys.stderr.write(f"[post-meet] applied {applied} glossary substitution(s)\n")
PY
      mv "$filtered" "$1"
    else
      echo "[post-meet] glossary substitution failed — keeping raw transcript" >&2
      rm -f "$filtered"
    fi
  else
    echo "[post-meet] python3 not available — skipping substitution pass" >&2
  fi
}
if [[ -n "${YCAL_TRANSCRIPT_FILTER:-}" && -s "${YCAL_TRANSCRIPT_FILTER:-/dev/null}" ]]; then
  apply_glossary "$transcript"
  if [[ -n "${YCAL_SUMMARY_TRANSCRIPT:-}" && -s "${YCAL_SUMMARY_TRANSCRIPT}" ]]; then
    apply_glossary "$YCAL_SUMMARY_TRANSCRIPT" "${YCAL_SUMMARY_HAND_LINES:-}"
  fi
fi

# Stretches where only the microphone, or only system audio, was recorded: said in the transcript,
# above the first line spoken after each began. Only a fresh transcript — a
# summary-only run finds the lines already there.
if [[ "${YCAL_SUMMARY_ONLY:-}" != "1" && -n "${YCAL_SYSTEM_AUDIO_GAPS:-}" && -s "${YCAL_SYSTEM_AUDIO_GAPS}" ]]; then
  if awk -v marks="$YCAL_SYSTEM_AUDIO_GAPS" '
      BEGIN {
        n = 0; next_mark = 0
        while ((getline line < marks) > 0) {
          tab = index(line, "\t"); if (!tab) continue
          at[n] = substr(line, 1, tab - 1) + 0; say[n++] = substr(line, tab + 1)
        }
      }
      /^\[[0-9]+:[0-9]+(:[0-9]+)?\]/ {
        k = split(substr($0, 2, index($0, "]") - 2), p, ":"); t = 0
        for (i = 1; i <= k; i++) t = t * 60 + p[i]
        while (next_mark < n && at[next_mark] <= t) print say[next_mark++]
      }
      { print }
      END { while (next_mark < n) print say[next_mark++] }
    ' "$transcript" > "${transcript}.marked"; then
    mv "${transcript}.marked" "$transcript"
  else
    echo "[post-meet] could not mark the missing audio in the transcript" >&2
  fi
fi

if [[ "${YCAL_TRANSCRIPT_ONLY:-}" == "1" ]]; then echo "$transcript"; exit 0; fi

# === Summarization ==========================================================
# Note on the read -d '' pattern: macOS ships bash 3.2, whose parser
# chokes on $(cat <<'TMPL' …) when the heredoc body contains apostrophes
# (it loses track of quote nesting inside command-substitution). `read -d
# '' var <<'TMPL' … TMPL` avoids the nested substitution. The trailing
# `|| true` is required because `read` exits 1 when it hits EOF without
# finding the `\0` delimiter — which is always the case for a heredoc.
if [[ -n "${YCAL_SUMMARY_PROMPT:-}" && -f "$YCAL_SUMMARY_PROMPT" ]]; then
  prompt_template="$(cat "$YCAL_SUMMARY_PROMPT")"
else
  read -r -d '' prompt_template <<'TMPL' || true
You are an executive assistant turning a raw meeting transcript into a concise note for the participant who recorded it.

Title: __TITLE__
__CONTEXT__
__VOICES__
Transcript:
```
__TRANSCRIPT__
```

Write meeting notes in markdown. Match the language used in the transcript (mixed Chinese/English → favour Chinese). Include only sections that have something to say — omit the heading otherwise.

## TL;DR
2–3 sentences. What was the meeting about, what was decided.

## Decisions
What was decided, by whom (if clear), and rationale.

## Speaker mapping (omit this section entirely when the transcript only uses [Me]/[Other])
When the transcript contains [SPK1]/[SPK2]/… labels (from speaker diarization), each [SPKn] consistently refers to the same person throughout. Map each [SPKn] to an attendee from the meeting context above using topic ownership + name drops where one attendee addresses another. Output a bullet list: "[SPKn] — Name (one-line evidence)". For any [SPKn] you cannot confidently map, write "[SPKn] — unmapped" — never guess.

## Action items
Markdown table: | Owner | What | Due |. Only items explicitly or strongly implied. Don't invent dates.

Owner discipline — pick exactly one of four forms, in this order of preference:
1. **Mapped attendee** — when the transcript had [SPKn] labels and you confidently mapped one to an attendee. Write the real name.
2. **Attendee** — a name from the "Attendees" list (no speaker label needed, e.g. when delegating to "Me"). Write the name plain.
3. **Known-but-absent** — a name from "Known people (NOT at this meeting)" that the meeting explicitly delegated work to. Write "Name (absent)". When there's an in-meeting follow-up owner ("Alice will brief Bob"), prefer Alice as owner with "brief Bob on …" in the What column.
4. **Unverified or unmapped** — a name in the transcript that matches NEITHER list, or an unmapped [SPKn]. Write the name with trailing "?" (e.g. "Gomei?") OR write "[SPKn]" verbatim. Do NOT silently promote unknown names to owners.

## Open questions
Things raised but unresolved.

## Follow-ups for me
What the participant should do or think about next. Be concrete.

Constraints: be concise, don't editorialise, don't fabricate. If the transcript is too short or noisy to summarise, say so in a single line and stop.

---

After the markdown note above, output a line containing EXACTLY this sentinel and nothing else:
===YCAL-NOTE-JSON===
Then output a SINGLE JSON object (no markdown fence, no prose before or after it) capturing the same note in structured form for the app to render:
{
  "summary": ["short point", "…"],
  "decisions": ["…"],
  "actions": [{"text": "…", "owner": "Name or null"}],
  "openQuestions": ["…"],
  "followups": ["…"],
  "speakerMap": {"SPK1": "Full Name"},
  "terms": [{"heard": "…", "suggestion": "… or null", "type": "name|term|org|region|project"}]
}
Rules for the JSON: match the language of the note; keep arrays empty rather than inventing content; include "speakerMap" only when the transcript used [SPKn] labels and omit any you couldn't map; the "terms" array is the proper nouns a human should double-check — names, companies, products, acronyms that sound uncertain or were likely mis-transcribed — with "suggestion" being the correct spelling when you're fairly sure (else null). Do NOT put common words in "terms".
__INTENTS__
TMPL
fi

# A merged transcript (yCal's recordingMerge.ts; first line "[merged
# transcript of N segments — …]") labels speakers per segment — S1·SPK1,
# S2·SPK1 — and says they are not known to be one person. The template's
# "same person throughout" would contradict it: reworded for a merged
# transcript only, so every other prompt is byte for byte what it was.
if head -n 1 "$transcript" 2>/dev/null | grep -q '^\[merged transcript of '; then
  same_person='each [SPKn] consistently refers to the same person throughout.'
  per_segment="the labels are per segment (S1·SPK1, S2·SPK1, …): a label is one person only within its own segment — S1·SPK1 and S2·SPK1 are NOT known to be the same person, so map each label on its own evidence and never carry a name from one segment's label to another's."
  prompt_template="$(printf '%s\n' "$prompt_template" | awk -v o="$same_person" -v n="$per_segment" '
    { i = index($0, o); if (i) $0 = substr($0, 1, i - 1) n substr($0, i + length(o)); print }')"
  echo "[post-meet] merged transcript — speaker-mapping wording is per segment" >&2
fi

# === Meeting context block (Phase 3) ========================================
# yCal writes <base>.context.json next to the audio when recording starts.
# It carries the meeting title, the user's own identity (so "Me" in the
# stereo transcript maps to a real name), the attendee list with titles,
# and the event location/description. We format it as a human-readable
# block here and feed it into the summary prompt as __CONTEXT__. If the
# file is missing or python3 isn't available, the block stays empty
# (placeholder gets stripped) and the legacy prompt shape is preserved.
context_file="${base}.context.json"
context_block_file="$(mktemp -t ycal-ctx-block)"
: > "$context_block_file"
if [[ -s "$context_file" ]] && command -v python3 >/dev/null 2>&1; then
  python3 - "$context_file" "$context_block_file" <<'PY' 2>/dev/null || true
import json, sys
ctx_path, out_path = sys.argv[1], sys.argv[2]
try:
    with open(ctx_path, "r", encoding="utf-8") as f:
        ctx = json.load(f)
except Exception:
    sys.exit(0)

lines = ["", "Meeting context:"]
me = ctx.get("me") or {}
if me.get("name") or me.get("email"):
    lines.append("- You: " + (me.get("name") or me.get("email") or "") + " <" + (me.get("email") or "") + ">")
loc = ctx.get("location")
if loc:
    lines.append("- Location: " + loc)
attendees = ctx.get("attendees") or []
if attendees:
    lines.append("- Attendees:")
    for a in attendees:
        name = a.get("name") or a.get("email") or ""
        email = a.get("email") or ""
        title = a.get("title") or ""
        flags = []
        if a.get("organizer"):
            flags.append("organizer")
        if a.get("optional"):
            flags.append("optional")
        rsvp = a.get("rsvp")
        if rsvp and rsvp not in ("accepted", "needsAction"):
            flags.append(rsvp)
        suffix = (" (" + ", ".join(flags) + ")") if flags else ""
        title_part = (" — " + title) if title else ""
        lines.append("    - " + name + title_part + " <" + email + ">" + suffix)
desc = (ctx.get("description") or "").strip()
if desc:
    # Trim — sometimes the description is a wall of HTML from a
    # forwarded invite; the first ~600 chars cover the agenda line.
    if len(desc) > 600:
        desc = desc[:600] + "..."
    lines.append("- Description:")
    for ln in desc.splitlines():
        lines.append("  " + ln)

# Broader directory of people the user knows (from people.md) who are NOT
# at this meeting. Lets the prompt distinguish a legitimate delegation to
# an absent colleague from a Whisper-hallucinated name. Truncated for
# token budget — if the directory is huge, the most useful entries
# (those mentioned in the transcript) tend to be common enough to fit.
known = ctx.get("knownPeople") or []
if known:
    capped = known[:80]
    lines.append("- Known people (NOT at this meeting — only use if explicitly delegated to):")
    for p in capped:
        name = p.get("name") or ""
        title = p.get("title") or ""
        if not name:
            continue
        title_part = (" — " + title) if title else ""
        lines.append("    - " + name + title_part)
    if len(known) > len(capped):
        lines.append("    - (… " + str(len(known) - len(capped)) + " more not shown)")

lines.append("")
lines.append("Note: stereo recordings label speakers as Me/Other. Map Me to the user above. For Other, prefer 'an attendee' over guessing — but where the discussion context (role, expertise, named references) strongly implies a specific attendee, use their name.")
lines.append("")
with open(out_path, "w", encoding="utf-8") as f:
    f.write("\n".join(lines))
PY
fi

# Room mode (see the stereo path): the labels mean something else, and the
# note above — "Map Me to the user" — would have claude hand the whole room's
# speech to the user. Read from the sidecar so a summary-only re-run agrees.
if grep -q '"mode": "room"' "$speakers_json" 2>/dev/null; then
  {
    echo ""
    echo "Note on speaker labels: this meeting was recorded in a room on a single microphone, so every label — [SPK1], [SPK2], … or [Other] — is someone in the room, INCLUDING the user (\"You\" above). There is no [Me] label and no label is the user by default: map the user to an [SPKn] only on evidence, exactly as for any other attendee."
    echo ""
  } >> "$context_block_file"
fi

# [Me?] lines: claude has to be told not to credit them to the user. What else
# they are depends on the recording, so it gets one of two notes, never both.
# The user found among the remote speakers (diarize.py --owner-online): people
# are written down twice, and a [Me?] line can be the only copy. Otherwise they
# are mic segments the audio check judged to be the loudspeakers heard again
# (see the merge).
if grep -Eq '^owner online: SPK[0-9]+ is you ' "$speakers_log" 2>/dev/null; then
  {
    echo ""
    echo "Note on this recording: the meeting room's own device was in the call as well, so the same words can appear twice in a row, from two microphones; count them once. A [Me?] line here is either such a second copy or the only copy of what was said: when no neighbouring line says the same, use its content. Either way its speaker is unknown — do not attribute it to the user (\"You\" above) or to anyone by name."
    echo ""
  } >> "$context_block_file"
elif grep -q '^\[[0-9:]*\] Me?:' "$transcript" 2>/dev/null; then
  {
    echo ""
    echo "Note on [Me?] lines: these were picked up by the user's microphone but are PROBABLY the loudspeakers playing remote participants — usually a second, rougher copy of an adjacent [Other]/[SPKn] line. Do not attribute [Me?] lines to the user (\"You\" above): no decisions, action items or opinions from them. Use one only if it clearly adds something its neighbouring lines lack, and then treat the speaker as unknown."
    echo ""
  } >> "$context_block_file"
fi

# [Room·n] / [Unsure] lines: other people in the user's own room, told apart
# on the user's microphone (diarize.py --room-speakers).
if grep -Eq '^\[[0-9:]*\] (S[0-9]+·)?(Room·[0-9]+|Unsure):' "$transcript" 2>/dev/null; then
  {
    echo ""
    echo "Note on [Room·n] and [Unsure] lines: other people sat in the user's room and spoke into the user's microphone. Each [Room·n] is one of them — NOT the user; map it to an attendee on evidence, as you would an [SPKn], and include it in the speaker mapping and speakerMap (key \"Room·1\", exactly as the label is written). [Unsure] lines are too short or too mixed to tell who spoke: never attribute them to the user or to anyone by name."
    echo ""
  } >> "$context_block_file"
fi

# [gap …] system audio missing: the remote side is not in the transcript there.
SYSTEM_AUDIO_MARK='^\[gap [0-9:]*[^0-9]*[0-9:]*\] system audio missing, mic only$'
if grep -q "$SYSTEM_AUDIO_MARK" "$transcript" 2>/dev/null; then
  {
    echo ""
    echo "Note on [gap HH:MM–HH:MM] system audio missing, mic only: during that time of day only the user's microphone was recorded. Remote participants may have spoken and are NOT in the transcript. Do not read it as silence, agreement or a one-sided conversation, and do not guess what was said."
    echo ""
  } >> "$context_block_file"
fi

# [gap …] microphone missing: here it is the user who is not in the transcript.
MIC_MARK='^\[gap [0-9:]*[^0-9]*[0-9:]*\] microphone missing, system audio only$'
if grep -q "$MIC_MARK" "$transcript" 2>/dev/null; then
  {
    echo ""
    echo "Note on [gap HH:MM–HH:MM] microphone missing, system audio only: during that time of day the user's microphone was not recorded. The user may have spoken and is NOT in the transcript. Do not read it as the user being silent, absent or agreeing, and do not guess what they said."
    echo ""
  } >> "$context_block_file"
fi

if grep -qF "$REMOVED_LINES_MARK" "$transcript" 2>/dev/null; then
  {
    echo ""
    echo "Note on [loudspeaker lines left out: …]: written by the recorder, not said by anybody. Those lines repeated what the remote participants' own lines say. Do not mention them."
    echo ""
  } >> "$context_block_file"
fi

# A merged note: the parts' notes with the user's edits, and the names they
# confirmed (yCal's mergeEditsStore.ts wrote the wording too).
if [[ -n "${YCAL_MERGE_CONTEXT:-}" && -s "${YCAL_MERGE_CONTEXT}" ]]; then
  { echo ""; cat "$YCAL_MERGE_CONTEXT"; echo ""; } >> "$context_block_file"
  echo "[post-meet] folded the joined recordings' notes ($(wc -c <"$YCAL_MERGE_CONTEXT") bytes)" >&2
fi

# Append the user's free-text context (Notes view → "Reprocess with
# context"). It's authoritative for the names / acronyms / priorities the
# audio and the calendar invite couldn't convey, so it goes into the same
# __CONTEXT__ block. Independent of whether a context.json existed.
if [[ -n "${YCAL_EXTRA_CONTEXT:-}" && -s "${YCAL_EXTRA_CONTEXT}" ]]; then
  {
    echo ""
    echo "Additional context from the user (authoritative — prefer it for names, acronyms, decisions, and what to emphasise):"
    cat "$YCAL_EXTRA_CONTEXT"
    echo ""
  } >> "$context_block_file"
  echo "[post-meet] folded user extra-context ($(wc -c <"$YCAL_EXTRA_CONTEXT") bytes)" >&2
fi

# Names recognised by voice (記住講者的聲音): only "auto" matches — a
# candidate is never given to claude as a name. They are FIXED: claude must
# not re-map those labels. Written to its own block and substituted at
# __VOICES__ (or appended to the context when a custom template lacks the
# placeholder). With the setting off the block is empty and the
# placeholder line disappears, so the prompt is exactly what it was.
voices_block_file="$(mktemp -t ycal-voices-block)"
: > "$voices_block_file"
if [[ "${YCAL_VOICEPRINT:-}" == "1" && -s "${base}.voices.json" ]]; then
  python3 - "${base}.voices.json" "$voices_block_file" <<'PY' 2>/dev/null || true
import json, re, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
num = lambda lab: int(re.sub(r"\D", "", lab) or 0)
rows = []
for lab, m in sorted((d.get("matches") or {}).items(), key=lambda kv: num(kv[0])):
    if m.get("status") != "auto" or not m.get("name"):
        continue
    who = 'the user ("You" above)' if m.get("owner") else m["name"]
    rows.append(f"- [{lab}] — {who}")
if rows:
    out = ["", "Speakers identified by voice (FIXED — recognised from the user's earlier, confirmed meetings). Use these names for these labels as given: do not re-map them, and put them in speakerMap exactly as written. Map only the remaining labels yourself:"]
    out += rows
    out.append("")
    open(sys.argv[2], "w", encoding="utf-8").write("\n".join(out) + "\n")
PY
  if [[ -s "$voices_block_file" ]] && ! printf '%s' "$prompt_template" | grep -q '__VOICES__'; then
    cat "$voices_block_file" >> "$context_block_file"
  fi
fi

# Intents: the user's intent list + the ask for "intents" in the JSON, from
# a block yCal wrote (YCAL_INTENTS_BLOCK). Substituted at __INTENTS__; a
# custom template without the line gets it appended. No intents → empty
# block → the line disappears, so the prompt is exactly what it was.
intents_block_file="$(mktemp -t ycal-intents-block)"
: > "$intents_block_file"
if [[ -n "${YCAL_INTENTS_BLOCK:-}" && -s "$YCAL_INTENTS_BLOCK" ]]; then
  cat "$YCAL_INTENTS_BLOCK" > "$intents_block_file"
fi
intents_append=0
# Appended only to a custom template that asks for the note JSON — the
# block's instruction is about that JSON, and means nothing without it.
if [[ -s "$intents_block_file" ]] && ! printf '%s' "$prompt_template" | grep -q '^__INTENTS__$' \
   && printf '%s' "$prompt_template" | grep -qF '===YCAL-NOTE-JSON==='; then
  intents_append=1
fi

prompt_transcript="$transcript"
if [[ -n "${YCAL_SUMMARY_TRANSCRIPT:-}" && -s "${YCAL_SUMMARY_TRANSCRIPT}" ]]; then
  prompt_transcript="$YCAL_SUMMARY_TRANSCRIPT"
fi

# Hand-fold the template — simpler than escaping shell-special chars in the
# transcript through printf/$(…). The transcript can contain back-ticks and $.
{
  printf '%s' "$prompt_template" \
    | awk -v t="$title" '{gsub(/__TITLE__/, t); print}' \
    | awk -v f="$context_block_file" '
        /__CONTEXT__/ {
          while ((getline line < f) > 0) print line
          close(f); next
        }
        { print }
      ' \
    | awk -v f="$voices_block_file" '
        /^__VOICES__$/ {
          while ((getline line < f) > 0) print line
          close(f); next
        }
        { print }
      ' \
    | awk -v f="$intents_block_file" '
        /^__INTENTS__$/ {
          while ((getline line < f) > 0) print line
          close(f); next
        }
        { print }
      ' \
    | awk -v f="$prompt_transcript" '
        /__TRANSCRIPT__/ {
          while ((getline line < f) > 0) print line
          close(f); next
        }
        { print }
      '
  if [[ "$intents_append" == "1" ]]; then cat "$intents_block_file"; fi
} > "${base}.summary.prompt.tmp"
rm -f "$intents_block_file"

echo "[post-meet] summarising via $CLAUDE_BIN → $summary" >&2
summary_raw="${base}.summary.raw"
claude_rc=0
"$CLAUDE_BIN" -p < "${base}.summary.prompt.tmp" > "$summary_raw" 2>"${base}.summary.log" || claude_rc=$?
if [[ "$claude_rc" -ne 0 ]]; then
  # Say WHY in the log. claude's stderr alone left it at 0 bytes when this
  # step failed: `claude -p` reports most failures (not logged in, a credit
  # or rate limit, an API error) on STDOUT, which the cleanup below then
  # deleted. Record the exit code and the head of that stdout — HERE, in
  # the log next to the recording, and nowhere else.
  #
  # Our own stderr is another matter: yCal copies it into
  # ~/Library/Logs/yCal/recorder.log, the pending-summary marker and the
  # status row. A claude that died half-way has meeting content on its
  # stdout, and that must not leave this folder. So stderr gets the exit
  # code and at most one short line of reason: the first line claude wrote
  # to STDERR, or — only when stdout is too short to be a summary (≤ 400
  # bytes: an error message) — its first line. ASCII only, 200 chars.
  claude_reason="$(awk 'NF { print; exit }' "${base}.summary.log" 2>/dev/null || true)"
  if [[ -z "$claude_reason" && -s "$summary_raw" && "$(wc -c < "$summary_raw" | tr -d ' ')" -le 400 ]]; then
    claude_reason="$(awk 'NF { print; exit }' "$summary_raw" 2>/dev/null || true)"
  fi
  claude_reason="$(printf '%s' "$claude_reason" | LC_ALL=C tr -cd '\11\40-\176' | tr -s ' \t' ' ' | cut -c1-200)"
  {
    echo "[post-meet] $(date -u +%Y-%m-%dT%H:%M:%SZ) ${CLAUDE_BIN} -p exited ${claude_rc} (prompt $(wc -c < "${base}.summary.prompt.tmp" | tr -d ' ') bytes, stdout $(wc -c < "$summary_raw" | tr -d ' ') bytes)"
    if [[ -s "$summary_raw" ]]; then
      echo "[post-meet] --- claude stdout (first 4000 bytes) ---"
      head -c 4000 "$summary_raw"
      echo
    fi
  } >> "${base}.summary.log" 2>/dev/null || true
  echo "[post-meet] claude failed (exit ${claude_rc})${claude_reason:+: $claude_reason} — details in the recording's summary.log" >&2
  rm -f "${base}.summary.prompt.tmp" "$summary_raw"
  exit 4
fi
rm -f "${base}.summary.prompt.tmp"

# === Split the structured note off the markdown =============================
# The prompt asks claude to append `===YCAL-NOTE-JSON===` + a JSON object
# after the human markdown note. We split the raw output into:
#   <base>.summary.md   — the markdown before the sentinel (human note)
#   <base>.note.json    — the structured note the Notes view renders
# Defensive: if there's no sentinel, no python3, or the JSON doesn't parse,
# summary.md = the full output (legacy behaviour) and note.json is absent
# (the app falls back to parsing the markdown). The human summary is never
# left empty.
note_json="${base}.note.json"
rm -f "$note_json"
SENTINEL='===YCAL-NOTE-JSON==='
split_done=0
if grep -qF "$SENTINEL" "$summary_raw" && command -v python3 >/dev/null 2>&1; then
  if python3 - "$summary_raw" "$summary" "$note_json" "$SENTINEL" <<'PY' 2>>"${base}.summary.log"; then
import json, re, sys
raw_path, summary_path, note_path, sentinel = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
with open(raw_path, "r", encoding="utf-8") as f:
    raw = f.read()
idx = raw.find(sentinel)
if idx < 0:
    sys.exit(1)
md = raw[:idx].rstrip() + "\n"
tail = raw[idx + len(sentinel):].strip()
# Tolerate the model wrapping the JSON in a ```json fence despite the ask.
m = re.search(r"\{.*\}", tail, re.DOTALL)
ok_json = False
if m:
    try:
        obj = json.loads(m.group(0))
        if isinstance(obj, dict):
            with open(note_path, "w", encoding="utf-8") as f:
                json.dump(obj, f, ensure_ascii=False, indent=2)
            ok_json = True
    except Exception as e:
        sys.stderr.write(f"[post-meet] note.json parse failed: {e}\n")
# Write the human summary (markdown before the sentinel). Never empty:
# fall back to the full raw output if the split produced nothing.
with open(summary_path, "w", encoding="utf-8") as f:
    f.write(md if md.strip() else raw)
sys.exit(0 if ok_json else 2)
PY
    split_done=1
    echo "[post-meet] structured note.json written" >&2
  else
    code=$?
    if [[ "$code" == "2" ]]; then
      # Summary was written but JSON didn't parse — that's fine, fall through.
      split_done=1
      echo "[post-meet] note.json skipped (unparseable) — summary.md ok" >&2
    fi
  fi
fi
if [[ "$split_done" != "1" ]]; then
  # No sentinel / no python3 / hard failure — keep the full output as the note.
  cp "$summary_raw" "$summary"
fi
rm -f "$summary_raw"

if [[ ! -s "$summary" ]]; then
  echo "[post-meet] summary empty — see ${base}.summary.log" >&2; exit 5
fi

# Said by the script, not left to the model: this note may be incomplete.
notice_above() {   # <the marks it is about> <printf format, %s = the times>
  grep -q "$1" "$transcript" 2>/dev/null || return 0
  local gap_times
  gap_times="$(grep "$1" "$transcript" | sed -e 's/^\[gap //' -e 's/\].*$//' | awk '{ printf "%s%s", (NR > 1 ? ", " : ""), $0 }')"
  # shellcheck disable=SC2059
  if { printf "$2" "$gap_times"; cat "$summary"; } > "${summary}.marked"; then
    mv "${summary}.marked" "$summary"
  fi
}
notice_above "$MIC_MARK" '> ⚠ Your microphone was missing %s — what you said then was not recorded, so this note may be incomplete.\n\n'
notice_above "$SYSTEM_AUDIO_MARK" '> ⚠ System audio missing %s — only the microphone was recorded then, so this note may be incomplete.\n\n'

# Likewise: on another Mac or on Drive nothing else says lines are missing.
if grep -qF "$REMOVED_LINES_MARK" "$transcript" 2>/dev/null; then
  if { grep -F "$REMOVED_LINES_MARK" "$transcript" | sed -e 's/^\[loudspeaker/> Loudspeaker/' -e 's/\]$/./'; echo ""; cat "$summary"; } > "${summary}.marked"; then
    mv "${summary}.marked" "$summary"
  fi
fi

echo "[post-meet] done." >&2
printf '%s\n' "$summary"
