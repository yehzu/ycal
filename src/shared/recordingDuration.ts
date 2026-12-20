// How long a recording ran, for the Notes list row (MeetingNoteSummary
// .durationSec) — which an ad-hoc recording's synthetic event spans, so
// a 0 here is a filed meeting worth 0 hours on the map and side panel.
//   1. the recorder's own start / end (meta.json startedAt / endsAt);
//   2. else the audio file's last write minus the start: the recorder
//      appends until it stops, and nothing rewrites the m4a afterwards;
//   3. else 0 (unknown) — never a guess.
// A span that is not positive or longer than MAX_SECS is treated as unknown.
export const MAX_RECORDING_SECS = 12 * 60 * 60;

export function recordingDurationSec(x: {
  startedAt: number | null | undefined;
  metaStartedAt?: number | null;
  metaEndsAt?: number | null;
  audioMtimeMs?: number | null;
}): number {
  const ok = (s: number): boolean => Number.isFinite(s) && s > 0 && s <= MAX_RECORDING_SECS;
  if (x.metaStartedAt && x.metaEndsAt) {
    const s = Math.round((x.metaEndsAt - x.metaStartedAt) / 1000);
    if (ok(s)) return s;
  }
  if (x.startedAt && x.audioMtimeMs) {
    const s = Math.round((x.audioMtimeMs - x.startedAt) / 1000);
    if (ok(s)) return s;
  }
  return 0;
}
