# yCal meeting recording — DIY pipeline

Auto-records video meetings on macOS 13+, transcribes via whisper.cpp,
and summarises via the `claude` CLI. Audio is saved on the Mac and, by
default, also uploaded to your own Google Drive with the transcript and
summary (`ycal config set recordingUploadAudio false` keeps the audio off
Drive). The finished transcript is sent to the Claude API for the meeting note.

## How it fits together

```
yCal main process
  │  (event start, has meetUrl, not declined, "auto-record" setting on)
  ▼
~/.ycal/record-meet.sh start <event_id> "<title>" <max_seconds>
  ├─ ~/.ycal/bin/coreaudio-tap     (ScreenCaptureKit → 16 kHz mono PCM → FIFO)
  ├─ ~/.ycal/bin/ycal-ffmpeg       (FIFO + default input device → stereo m4a:
  │                                 L = mic, R = system)
  │  → ~/Recordings/yCal/2026-05-19_1400__sync__<id>.m4a
  └─ watcher                       (ends the recording if the output stays frozen)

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
  │    └─ voiceprint.py (only with 記住講者的聲音 on) → <audio>.voices.json,
  │         moved into the synced voiceprint store by yCal, then deleted
  └─ claude -p    → <audio>.summary.md
```

`campplus_dtdnn.py` / `campplus_layers.py` are the CAM++ speaker-embedding
network from [modelscope/3D-Speaker](https://github.com/modelscope/3D-Speaker)
(Apache-2.0, `LICENSE.3D-Speaker.txt`), vendored unmodified except for one
import path. The weights (`funasr/campplus`, Apache-2.0, ~28 MB) are
downloaded into the Hugging Face cache on first use, pinned by revision and
checksum.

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

- `<audio>.speakers.json` — the mode, each channel's levels, what each step
  did, and `diarization`.
- `<audio>.speakers.log` — one line per decision, with the numbers behind it.
- `<audio>.removed.txt` — loudspeaker lines left out of the transcript, in full
  (only with `recorderRelabelPlayback.enabled`, and only when there are any).

The rule throughout: text is removed only where nothing was said. Anything
judged from the audio that could be wrong about real speech **marks** the
line instead. The one exception is a setting of its own, off by default, and
keeps what it takes out: see *Loudspeaker lines*.

| Situation | What the script sees | Labels |
| --- | --- | --- |
| Online meeting, headphones | both channels carry speech, no bleed | mic → `Me`; system → `Other`, or `SPK1…` with diarization |
| Online meeting, loudspeakers | the mic's level track follows the system channel, delayed and quieter | as above; mic lines that look like playback become `Me?` |
| Online meeting, somebody else in your room (voiceprints on) | the mic, diarized too, holds your voice and another one that is not the loudspeakers | mic → `Me`, `Room·1…`, `Unsure`; playback goes to the remote speaker |
| Meeting room / companion mode | the system channel never holds 2 s of audio within any 5 s (chimes at most) | **room mode**: mic → `Other`, or `SPK1…` with diarization run on the mic. No `Me`. |
| A channel that is digital silence throughout (no frame above −70 dBFS) | — | not transcribed |

**Mode.** Chimes are short and scattered; a person talking is not. So the
test is the busiest 5 s of the system channel, not its total or its share
of the recording — a 3-minute call where the other side spoke for 4 s, or
an hour-long hybrid meeting with 30 s of remote speech, stays an ordinary
(remote) meeting. A remote participant who only ever says a word or two
still looks like chimes, so the guess is checked against whisper: three or
more surviving segments on the system channel, saying at least three
different things (whisper's lines around chimes are the same stock phrase
repeated), turn "room" back into "remote" (`"modeSource": "auto-corrected"`). When the guess is still wrong, reprocess with
`YCAL_SPEAKER_MODE=room` or `=remote`; the sidecar records
`"modeSource": "override"`. (There is no setting for this in the app yet.)

**Silence gate.** Whisper invents text over silence. A segment is dropped
only when there is under 0.1 s of anything above −70 dBFS within ±5 s of
it — text over a digitally dead stretch. A quiet mic, speech in steady
hiss, one short sentence in a long call, or a timestamp that is seconds
early all survive; the price is that lines invented over a noisy but
speechless channel survive too. A decoder loop — five or more identical
lines back to back, each within 2 s of the last — collapses into one; a
round of "Yes." from four people, or the same reply given at different
moments, never does, and the room's mic is never collapsed.

**Bleed.** Without headphones the mic hears the loudspeakers. As always, a
mic line that is text-similar to a nearby system line is dropped. On top
of that the audio is checked: the lag between the channels is measured once
per recording (each minute votes; a tight majority is trusted), and a mic
segment is judged playback when system audio is under ≥ 85 % of it, the
two level tracks correlate (≥ 0.40), and no more than 15 % of it is over
6 dB louder than playback is at the mic. Such a line is **kept and
labelled `Me?`**, and the summary prompt is told not to credit `Me?` lines
to you. The verdict is per whisper segment, so a segment that is mostly
playback can still contain your short reply — which is why it is a mark.
`YCAL_BLEED_DROP=1` drops them instead. If the mic turns out as loud as
the system channel or louder (learned gain above −6 dB; real playback
measured −18 to −20 dB), that is the far end echoing your own voice, and
nothing is marked.

**Somebody else in your room.** With voiceprints on, the mic of an online
meeting is diarized as well (`diarize.py --room-speakers` →
`voiceprint.py#split_mic`). Each voice on it is one of: *playback* (≥ 70 %
of its speech lies under system-channel speech at the channel lag), *you*
(matches the owner print), *somebody in the room* (≤ 30 % under system
speech, at least a third of it clear of every other voice, ≥ 8 s, and not
like the owner print), or *unknown*. A voice like the owner print is never
playback, however much it overlaps the others. `Room·n` and `Unsure` appear
**only when both you and somebody else were recognised**; otherwise no line
changes (but see *Loudspeaker lines* below). When
somebody shares the room, each whisper segment goes to the voice holding ≥ 60 % of the speech under it; with less, or under 0.5 s of
speech, it is `Unsure`, never `Me`. `<audio>.speakers.log` has a `room
speakers:` line per voice and the counts. The thresholds live in
`src/shared/voiceprint.ts`. The labels without this step are written first, so a process
killed here still leaves them. Known gaps: a playback line repeats what the
remote speaker's own line says, usually less well; you said almost nothing
(< 8 s) → nobody in the room is named; the channel lag could not be measured (no playback on the mic) → the
strictest lag is assumed, which usually means not applied.
`ycal config set recorderRoomSpeakers.enabled false` switches it off.

**You, through the room's own device.** In a meeting room whose device (a
Chromebox, say) is in the same call, that device sends the whole room back:
you come out of the system channel as one of the `SPKn`, and your mic hears
everybody. With voiceprints on, `diarize.py --owner-online`
(`YCAL_OWNER_ONLINE`, `voiceprint.py#find_owner_online`) looks for that `SPKn`
and labels it `Me`. Your print does not fit the copy that went through the
other microphone, so what is compared is **your own mic while each remote
speaker talks**. All of this has to hold, or not one line changes:

- the lag between the channels was measured;
- the voice on the mic most like yours is yours (≥ 0.65), and ≥ 70 % of it lies
  under speech online (0.80–0.95 in six such meetings, at most 0.55 in ten
  others);
- your print stands on at least 3 samples;
- at least two remote speakers talked long enough to compare, and during one's
  turns the mic sounds like you (≥ 0.65), by at least 0.20 more than during
  anybody else's, and more like you than like anybody else you have named;
- your voice is on the mic for ≥ 70 % of that speaker's time (0.79–0.96 in the
  five meetings), and ≥ 80 % of that time, in pieces of 1.5 s, sounds like your
  print (≥ 0.45; 87–94 %, anybody else at most 11 %). Not so when you talk over
  somebody, or when the far end echoes you and the model takes echo and speaker
  for one.

Then a line is `Me` only when the turns name you and nobody else, and the mic
sounds like your print there (≥ 0.50). A mic line somebody else said goes to
them. Everything else is `Me?`: a voice nearer to somebody else's, two people
in one line, nobody to name. No line is taken out, so the same words can appear
twice. When this step runs, `<audio>.speakers.log` gets an `owner online:` line
with the reason and the scores. It does not run, and leaves no line, for a
meeting in room mode, a silent mic, a transcript without lines, or when speaker
diarization itself did not run. Known gaps: diarization split you into two `SPKn` →
nothing changes; a line under 0.8 s goes by the turns alone, online and on the mic; you and one
colleague alone on the line with nobody else speaking for 8 s → nothing changes;
talking over one person for more than 70 % of all they say looks the same as
the room's device. On loudspeakers, when the model also takes them and you for
one voice on the mic, less is enough if you do it in short bursts (synthetic
speech: about half of it in bursts of 1 s, 60 % in bursts of 2 s).
`ycal config set recorderOwnerOnline.enabled false` switches it off, and
nothing else.

**Loudspeaker lines.** Off by default:
`ycal config set recorderRelabelPlayback.enabled true`
(`YCAL_RELABEL_PLAYBACK`, `diarize.py --relabel-playback`). What the
loudspeakers said is in the transcript already, under the remote speaker; the
mic's copy of it is a repeat, usually with mistakes. With this on, a mic line
that is the loudspeakers **beyond doubt is taken out of the transcript** and
kept, word for word, in `<audio>.removed.txt`; one that only probably is
becomes `Me?`. It applies to recordings transcribed from then on.

Beyond doubt (`voiceprint.py#prove_playback`, thresholds in
`src/shared/voiceprint.ts`) means all of this, for a line of 1.5 s or more with
the lag between the channels measured:

- **nothing on the mic is left over.** From the system channel it is worked out
  what the loudspeakers alone would have put on the mic (a linear echo path per
  frequency, fitted on the line and 20 s around it). Sound 5 dB above that and
  the room's noise, for 0.08 s in all, is somebody in the room, and the line
  stays. This does not go by voices: it holds for you, for a colleague beside
  you, and for a microphone your voiceprint does not fit;
- the voice on the mic is the voice the system channel plays at that very
  moment (≥ 0.45 alike), more than it is yours, and it does not sound like you
  (< 0.50); the same for every 1.5 s of the line (≥ 0.40, and ≥ 0.05 closer to
  what was playing than to you);
- ≥ 90 % of its speech lies under speech online, under 0.3 s of it belongs to a
  voice that is not known to be the loudspeakers, and under 0.3 s of it is a
  sound nothing online explains;
- the remote side's own words were written down for at least half of it;
- your voice was clearly recognised somewhere in the recording (≥ 0.65).
  Otherwise nothing is taken out of that recording at all.

It is asked of the lines the merge marked `Me?` and of `Me` lines held by a
playback voice, with somebody else in the room too. **Those stay `Me` as
before** when they sound like you, are under 1.5 s, have no remote speaker
within 2 s, belong to a voice with under 8 s clear of the others, or when the
lag was not measured. On a quiet mic the audio alone may only hint at that lag;
it counts when matching the text of the two channels gives the same one (within
250 ms). `speakers.log` has the counts and why lines were kept; `removed.txt`
has the numbers of each line taken out.

**It shows that lines are missing**: the transcript then starts with
`[loudspeaker lines left out: N — kept in <file> on the Mac that recorded this]`
and the summary file with a line that says the same. Notes shows the number
beside the Transcript heading, on your other Macs too, and the file when the
transcript is open. The file itself
stays on the Mac that recorded, and goes when the recording is deleted. A
Reprocess replaces it only once there is a new transcript.

**To put a line back**: open `<audio>.removed.txt` beside the recording (in
Notes, `⤢` on the player shows the folder), find it by its time and copy its
text into the transcript line of that time in Notes.

`ycal recordings check-playback <event-id> --format markdown` lists for one
recording what would be taken out and what would become `Me?`, and changes
nothing. Lines under a playback voice are never used for your voice sample
unless they sound like you.

Measured on a real 94-minute meeting (2026-12, one user, one room): 71 lines
taken out. Real speech was then laid over the 102 lines the check could take
out: the user's for 0.6 to 2.5 s (three rounds), 0.3 s of it at half the level of
the playback, and a colleague's for 1 s. None of those 510 lines was taken out.
Those were clear snippets. With the user's ordinary ones over 40 of the lines,
short words start to go once they are about 12 dB under the playback (a quarter
of its level) — lines wrongly taken out, of 40:

| the user's part | 0 dB | −6 dB | −12 dB | −18 dB | −24 dB |
| --- | --- | --- | --- | --- | --- |
| 0.3 s | 1 | 1 | 5 | 12 | 26 |
| 0.6 s | 0 | 0 | 1 | 10 | 20 |
| 1.0 s | 0 | 0 | 0 | 4 | 17 |
| 1.6 s | 0 | 0 | 0 | 0 | 11 |

Known gaps: the limits were set on that same meeting; a noisy room makes short
words go sooner, and one that echoes leaves nearly every line in; recordings made before 0.8.81 lost bits
of sound, the echo cannot be worked out from them, and hardly a line is taken
out; a process killed between writing `removed.txt` and the transcript leaves
the lines in the transcript, and the file is deleted again.

**Diarization status.** `diarization` is `"ok"`, `"disabled"`, or
`"skipped:<reason>"` — `venv-not-ready`, `missing-dependency`,
`model-load-failed`, `inference-failed`, `venv-python-missing`,
`diarize-script-missing`, `mono-recording`. It is written when the
recording is processed; yCal copies it into the archive's `meta.json`
as-is and writes skips to `~/Library/Logs/yCal/recorder.log`. A venv breaks
silently when Homebrew upgrades the python it was built on: re-run
**Setup / Upgrade diarize venv**, then Reprocess.

`YCAL_SPEAKER_AUDIO=0` switches all of the above off except the text
check; the transcript is then byte-identical to the older script's. If the
audio steps fail, the merge re-runs that way on its own.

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
| `YCAL_MIC_NAME`      | the macOS default input device           | Mic selection (substring match)              |
| `YCAL_MIC_FEEDER`    | unset                                    | `1` = layout that survives the mic going away (see below). yCal sets it when *Switch microphones when one disappears* is on |
| `YCAL_COREAUDIO_TAP` | `~/.ycal/bin/coreaudio-tap`              | Path to the ScreenCaptureKit helper          |
| `YCAL_WHISPER_MODEL` | `~/.ycal/models/ggml-large-v3-turbo.bin` | Whisper ggml model path                      |
| `YCAL_WHISPER_BIN`   | `whisper-cli` (on PATH)                  | Alternative whisper binary                   |
| `YCAL_CLAUDE_BIN`    | `claude` (on PATH)                       | Alternative claude binary (cmux fork OK)     |
| `YCAL_SUMMARY_PROMPT`| (built-in generic meeting-notes prompt)  | Override prompt file                         |
| `YCAL_SPEAKER_AUDIO` | `1`                                      | `0` = text-only merge, identical to the older script |
| `YCAL_SPEAKER_MODE`  | `auto`                                   | `room` / `remote`: override who is assumed to be on the mic |
| `YCAL_ROOM_SPEAKERS` | unset (yCal sets `1`)                    | Tell other people in your room apart from you (needs the voiceprint variables) |
| `YCAL_OWNER_ONLINE`  | unset (yCal sets `1`)                    | Find you among the remote speakers when the room's device is in the call (needs the voiceprint variables) |
| `YCAL_RELABEL_PLAYBACK` | unset                                 | Alone at the mic: loudspeaker lines go to the remote speaker (needs the voiceprint variables) |
| `YCAL_PLAYBACK_REPORT` | unset                                  | List those lines at this path as JSON (`ycal recordings check-playback`) |
| `YCAL_TRANSCRIPT_ONLY` | unset                                  | `1` = stop after the transcript, no summary |
| `YCAL_BLEED_DROP`    | unset                                    | `1` = drop mic lines the audio judges to be playback instead of labelling them `Me?` |

## Troubleshooting

- **"coreaudio-tap died on startup"** — almost always means Screen
  Recording permission is missing or revoked. Check **System Settings
  → Privacy & Security → Screen Recording** and re-enable yCal (or
  Terminal). After granting, fully quit + relaunch yCal — macOS doesn't
  surface fresh permission to a running process.
- **"ffmpeg died on startup"** — check `~/.ycal/recordings/<id>.ffmpeg.log`.
  Usually mic permission wasn't granted, or the device index shifted
  because of a USB unplug.
- **Words missing, or transcript times too early** — run
  `measure-audio-loss.sh <file.m4a>`. Recordings made up to 0.8.80 lost
  10-20%, and that sound is gone. A newer one should lose nothing; if it
  does, look for `WARNING recording with …` in
  `~/Library/Logs/yCal/recorder.log`: yCal's own `ycal-ffmpeg` was missing
  and an ffmpeg older than 9.1 recorded instead.
- **Wrong microphone** — `~/Library/Logs/yCal/recorder.log` has one
  `record-meet(<id>) mic: "<name>" [avfoundation :N] via …` line per
  recording: `system-default` is the input selected in macOS Sound
  settings, `pinned` is the menubar Capture choice, and `first-device`
  means the default could not be read (the line says why).
- **Mic changed or disconnected mid-meeting** — by default the recording
  stalls and ends about four minutes later, with everything up to the
  stall saved. Settings → Recording → *Switch microphones when one
  disappears* (per Mac, off by default; `YCAL_MIC_FEEDER=1` here) switches
  on a layout that keeps recording: a separate feeder process opens the
  mic, a pump between it and ffmpeg fills any gap with silence at
  wall-clock rate (so the two channels stay aligned and the timeline stays
  whole), and the watcher starts a new feeder on whatever the input device
  is at that moment (`mic: feeder exited|stalled …`, then `mic: audio again
  after Ns` in the same log). It does not go back when the first mic
  returns. 10 s or more without any mic is marked in the transcript and
  above the note, and yCal says so while it lasts. Needs `perl` (ships
  with macOS).
- **Silent recording** — confirm the m4a has audio at all. If both sides
  are silent, screen-recording permission is granted but the meeting app
  may be using a route that ScreenCaptureKit can't see (rare, mostly old
  conferencing apps using non-CoreAudio paths).
- **Empty transcript** — re-listen to the .m4a; if you can hear it, the
  whisper model may not be loaded. Verify with `whisper-cli -m
  ~/.ycal/models/ggml-large-v3-turbo.bin --help` (should not error).
- **Every line is `Other` / nobody is `Me`** — the system channel held
  nothing but chimes, so the recording was treated as a meeting room
  (`"mode": "room"` in `.speakers.json`). Expected in a room. If it was an
  online meeting whose system-audio capture failed, reprocess with
  `YCAL_SPEAKER_MODE=remote`.
- **A room meeting came out all `Me`** — reprocess with
  `YCAL_SPEAKER_MODE=room`.
- **`Me?` lines** — your mic picked them up, but the audio says they are
  probably the loudspeakers. `<audio>.speakers.log` has the numbers for
  each (`MARK [Me?]`).
- **No `SPK` labels although diarization is on** — read `diarization` in
  `<audio>.speakers.json`; the reason is there.
- **A line is missing** — look in `<audio>.removed.txt`, then search
  `<audio>.speakers.log` for `DROP`; every removed segment is listed with what
  decided it.
- **Claude summary fails** — `<audio>.summary.log`, next to the
  recording, has the CLI's exit code, its stderr and the head of its
  stdout (where `claude -p` prints most errors). yCal retries a failed
  summary by itself, with growing waits, up to six attempts in all;
  `<audio>.summary-pending.json` shows where that stands. If you're
  rate-limited, drop to a faster model via a `YCAL_CLAUDE_BIN` wrapper
  script.
