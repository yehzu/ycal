# Bundled native binaries

Except for `ycal-ffmpeg` (last section), the binaries here are **first-party** (built
from `native/<name>/main.swift` via that dir's `build.sh`). They're committed pre-built — universal
arm64+x86_64 — so the release pipeline doesn't need a `swift build` step and
stays independent of the maintainer's Xcode version. Re-run the matching
`build.sh` after editing the source.

## coreaudio-tap

Captures system audio via Apple's `ScreenCaptureKit` (no BlackHole, no
Multi-Output Device) and writes raw float32 mono PCM @16 kHz to stdout; yCal
pipes it into ffmpeg alongside the mic to record both sides of a meeting.

Built to be **resilient**: when macOS stops the SCStream "by the system"
(e.g. when a participant starts screen-sharing), it recreates the stream and
keeps emitting a steady, silence-filled 16 kHz stream so the recording never
freezes or desyncs — one continuous file across screen-shares.

Requires Screen Recording permission on the host Mac (see
`tools/recording/README.md`). macOS 13+.

> **History:** earlier yCal releases vendored a pre-built `coreaudio-tap`
> from [`CJHwong/lazy-take-notes`](https://github.com/CJHwong/lazy-take-notes)
> (MIT, © Hoss Chen) — credited here as the original inspiration for the
> ScreenCaptureKit approach. It was replaced by this first-party rewrite on
> 2026-06-01 to add the screen-share resilience the vendored binary lacked.

## voiceproc-mic

Captures the microphone through Apple's Voice-Processing I/O (the AEC /
noise-suppression / AGC stack FaceTime & Meet use) and writes raw float32
mono PCM @48 kHz to stdout; yCal uses it as the optional echo-cancelled mic
leg so an open mic next to speakers doesn't leak the meeting onto the "you"
channel. macOS 12+.

## ycal-ffmpeg

[FFmpeg](https://ffmpeg.org) 9.1, © the FFmpeg developers, under the LGPL 2.1
or later (`LICENSE.FFmpeg.txt`). Only the parts `record-meet.sh` needs are
compiled in, no GPL or non-free component among them, and it runs as a separate
program that can be replaced (`Contents/Resources/native/ycal-ffmpeg`). It is
not in git: it is built for each release by
[`native/recorder-ffmpeg/build.sh`](https://github.com/yehzu/ycal/tree/main/native/recorder-ffmpeg),
which holds the configure options.

- Source: <https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz>, SHA-256
  `1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433`
- Change: the patch beside the script, upstream commit
  `a0058c20cb5fe728cc6ce5d38991a0fd39ec62a6` (2026-12-06)

It exists because ffmpeg before 9.1 loses 10-20% of what the microphone
delivers; see the comment in `build.sh`. Only the recording uses it. The ffmpeg
on PATH does everything else.
