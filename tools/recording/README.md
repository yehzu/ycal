# yCal meeting recording — DIY pipeline

Auto-records video meetings on macOS 13+, transcribes via whisper.cpp,
and summarises via the `claude` CLI. Audio stays on the Mac; only the
finished transcript is sent to the Claude API for the meeting note.

## How it fits together

```
yCal main process
  │  (event start, has meetUrl, not declined, "auto-record" setting on)
  ▼
~/.ycal/record-meet.sh start <event_id> "<title>" <max_seconds>
  ├─ ~/.ycal/bin/coreaudio-tap     (ScreenCaptureKit → 16 kHz mono PCM → FIFO)
  └─ ffmpeg                        (FIFO + default mic → amix → m4a)
     → ~/Recordings/yCal/2026-05-19_1400__sync__<id>.m4a

  (event.end reached, or you stop manually)
  ▼
~/.ycal/record-meet.sh stop <event_id>
  ├─ SIGINT ffmpeg  (flush moov atom — without this the m4a is unseekable)
  └─ SIGTERM coreaudio-tap

~/.ycal/post-meet.sh <audio>      (kicked off automatically by yCal)
  ├─ ffmpeg → mic.wav (left) + sys.wav (right), 16 kHz mono each
  ├─ channel levels → mode: remote | room   (see "Who said what")
  ├─ whisper-cli per channel (a silent channel is skipped)
  ├─ merge: silence gate → align channels → drop mic bleed
  ├─ diarize.py (optional) → [SPK1]… on the multi-speaker channel
  │    → <audio>.transcript.txt, <audio>.speakers.json, <audio>.speakers.log
  └─ claude -p    → <audio>.summary.md
```

`coreaudio-tap` is a small Mach-O helper from
[`CJHwong/lazy-take-notes`](https://github.com/CJHwong/lazy-take-notes)
(MIT-licensed; see `build/native/ATTRIBUTION.md`) that exposes Apple's
ScreenCaptureKit audio-only mode as a stdout pipe. That's what lets us
skip BlackHole and the Multi-Output Device dance — macOS 13+ ships
everything we need.

## Who said what

The recording is stereo: left = your mic, right = system audio (what the
meeting app plays). `post-meet.sh` turns that into speaker labels, and
writes what it decided — and why — next to the audio:

- `<audio>.speakers.json` — the mode, each channel's levels, how many
  segments each step dropped, and `diarization`.
- `<audio>.speakers.log` — one line per decision, with the numbers behind it.

| Situation | What the script sees | Labels |
| --- | --- | --- |
| Online meeting, headphones | both channels carry speech, no bleed | mic → `Me`; system → `Other`, or `SPK1…` with diarization |
| Online meeting, loudspeakers | the mic's level track follows the system channel, delayed and quieter | as above; mic segments that are playback are dropped |
| Meeting room / companion mode | system channel has under 5 s of audio (or under 1 % of the recording) | **room mode**: mic → `Other`, or `SPK1…` with diarization run on the mic. No `Me`. |
| A channel with under 1 s of audible signal | — | not transcribed at all |

**Silence gate.** Whisper invents text over silence. A segment with less
than 0.1 s of audible signal under it (±0.5 s) is dropped, and three or
more identical consecutive lines collapse into one. "Audible" means above
−55 dBFS and at least 6 dB above the channel's own noise floor.

**Bleed.** Without headphones the mic hears the loudspeakers. The lag
between the two channels is measured once per recording from the audio
(each minute votes; a tight majority is trusted), and a mic segment is
dropped only when all three hold: system audio is playing under ≥ 85 % of
it, the two level tracks correlate (≥ 0.40), and no more than 15 % of it is
over 6 dB louder than playback is at the mic. You talking over the far end
fails the third test and is kept. Segments under 0.5 s, and recordings
where no lag can be trusted, fall back to the older text-similarity check.

**Diarization status.** `diarization` is `"ok"`, `"disabled"`, or
`"skipped:<reason>"` — `missing-dependency`, `model-load-failed`,
`inference-failed`, `venv-python-missing`, `diarize-script-missing`,
`mono-recording`, or, added by yCal when the toggle is on but the venv is
not usable, `venv-not-ready`. yCal copies the field into the archive's
`meta.json` and writes skips to `~/Library/Logs/yCal/recorder.log`. A venv
breaks silently when Homebrew upgrades the python it was built on: re-run
**Setup / Upgrade diarize venv**, then Reprocess.

`npm run test:speakers` runs the real script on synthetic recordings.

## One-time setup

1. **Install transcription deps** (audio is built-in via ScreenCaptureKit):
   ```sh
   brew install whisper-cpp ffmpeg
   ```

2. **Download a whisper model** (~1.5 GB; multilingual)
   ```sh
   mkdir -p ~/.ycal/models
   curl -L --fail \
     -o ~/.ycal/models/ggml-large-v3-turbo.bin \
     https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
   ```
   Swap models with `YCAL_WHISPER_MODEL` if you prefer `medium` or
   `large-v3` over the smaller turbo variant. Turbo handles 中英混雜 well.

3. **Install scripts + helper**
   ```sh
   tools/recording/install.sh
   ```
   Copies `record-meet.sh`, `post-meet.sh`, and the `coreaudio-tap`
   binary into `~/.ycal/` and verifies everything else is in place.

4. **First-run permissions** — when yCal (or you, from Terminal) starts
   the first recording, macOS prompts twice:
   - **Screen Recording** — needed to access ScreenCaptureKit's audio
     mode. Grant it to *yCal* (or to Terminal if you're testing the
     scripts directly).
   - **Microphone** — for your voice via ffmpeg.
   Both are one-time; toggle later in **System Settings → Privacy & Security**.

That's it. No BlackHole, no Audio MIDI Setup, no switching system output
before every meeting.

## Manual smoke test

```sh
~/.ycal/record-meet.sh start test "smoke" 60
# Play some audio in another app + talk into your mic for ~10 seconds.
~/.ycal/record-meet.sh stop test
# → prints the m4a path. Play it back; you should hear both sources.

~/.ycal/post-meet.sh ~/Recordings/yCal/<file>.m4a "Smoke test"
# Produces .transcript.txt and .summary.md alongside the .m4a.
```

## Env knobs

| Var                  | Default                                  | Purpose                                      |
| -------------------- | ---------------------------------------- | -------------------------------------------- |
| `YCAL_RECORDING_DIR` | `~/Recordings/yCal`                      | Where m4a + transcript + summary land        |
| `YCAL_MIC_NAME`      | first device in ffmpeg's audio list      | Mic selection (substring match)              |
| `YCAL_COREAUDIO_TAP` | `~/.ycal/bin/coreaudio-tap`              | Path to the ScreenCaptureKit helper          |
| `YCAL_WHISPER_MODEL` | `~/.ycal/models/ggml-large-v3-turbo.bin` | Whisper ggml model path                      |
| `YCAL_WHISPER_BIN`   | `whisper-cli` (on PATH)                  | Alternative whisper binary                   |
| `YCAL_CLAUDE_BIN`    | `claude` (on PATH)                       | Alternative claude binary (cmux fork OK)     |
| `YCAL_SUMMARY_PROMPT`| (built-in generic meeting-notes prompt)  | Override prompt file                         |
| `YCAL_SPEAKER_AUDIO` | `1`                                      | `0` = text-only merge: no room mode, silence gate or audio bleed check |

## Troubleshooting

- **"coreaudio-tap died on startup"** — almost always means Screen
  Recording permission is missing or revoked. Check **System Settings
  → Privacy & Security → Screen Recording** and re-enable yCal (or
  Terminal). After granting, fully quit + relaunch yCal — macOS doesn't
  surface fresh permission to a running process.
- **"ffmpeg died on startup"** — check `~/.ycal/recordings/<id>.ffmpeg.log`.
  Usually mic permission wasn't granted, or the device index shifted
  because of a USB unplug.
- **Silent recording** — confirm the m4a has audio at all. If both sides
  are silent, screen-recording permission is granted but the meeting app
  may be using a route that ScreenCaptureKit can't see (rare, mostly old
  conferencing apps using non-CoreAudio paths).
- **Empty transcript** — re-listen to the .m4a; if you can hear it, the
  whisper model may not be loaded. Verify with `whisper-cli -m
  ~/.ycal/models/ggml-large-v3-turbo.bin --help` (should not error).
- **Every line is `Other` / nobody is `Me`** — the system channel was
  silent, so the recording was treated as a meeting room (`"mode": "room"`
  in `.speakers.json`). Expected in a room; in an online meeting it means
  the system-audio capture failed — see "Silent recording".
- **No `SPK` labels although diarization is on** — read `diarization` in
  `<audio>.speakers.json`; the reason is there.
- **A line of yours is missing** — search `<audio>.speakers.log` for
  `DROP`; each dropped segment is listed with the numbers that decided it.
  `YCAL_SPEAKER_AUDIO=0` reprocesses without the audio checks.
- **Claude summary fails** — `~/.ycal/recordings/<id>.summary.log`
  has the stderr from the CLI. If you're rate-limited, drop to a faster
  model via a `YCAL_CLAUDE_BIN` wrapper script.
