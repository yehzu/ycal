// How long a recording ran, for the Notes list row (MeetingNoteSummary
// .durationSec) — which an ad-hoc recording's synthetic event spans, so
// a 0 here is a filed meeting worth 0 hours on the map and side panel.
//
// meta.json's `endsAt` is NOT when the recording stopped: it is the
// recorder's scheduled stop (event end, or start + 1 h for an ad-hoc Meet,
// rolled forward on overrun). So, in order:
//   1. the transcript's last timestamp — measured on the audio itself;
//   2. the audio file's last write minus the start — the recorder appends
//      until it stops (a later merge / rewrite could move it, hence 2nd);
//   3. meta start → end, for calendar meetings only (the scheduled end is
//      near the real one); never for an ad-hoc Meet, where it is always 1 h;
//   4. 0 (unknown) — never a guess.
// A span that is not positive or longer than MAX_RECORDING_SECS is unknown.
export const MAX_RECORDING_SECS = 12 * 60 * 60;

export function recordingDurationSec(x: {
  startedAt: number | null | undefined;
  transcriptEndSec?: number | null;
  audioMtimeMs?: number | null;
  metaStartedAt?: number | null;
  metaEndsAt?: number | null;
  adhoc: boolean;
}): number {
  const ok = (s: number): boolean => Number.isFinite(s) && s > 0 && s <= MAX_RECORDING_SECS;
  if (x.transcriptEndSec != null && ok(Math.round(x.transcriptEndSec))) return Math.round(x.transcriptEndSec);
  if (x.startedAt && x.audioMtimeMs) {
    const s = Math.round((x.audioMtimeMs - x.startedAt) / 1000);
    if (ok(s)) return s;
  }
  if (!x.adhoc && x.metaStartedAt && x.metaEndsAt) {
    const s = Math.round((x.metaEndsAt - x.metaStartedAt) / 1000);
    if (ok(s)) return s;
  }
  return 0;
}

/** Last `[MM:SS]` / `[H:MM:SS]` timestamp in a transcript.txt, or null. */
export function transcriptEndSec(text: string | null | undefined): number | null {
  if (!text) return null;
  const re = /^\[(\d+):(\d+)(?::(\d+))?\]/gm;
  let last: number | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    last = m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
  }
  return last;
}
