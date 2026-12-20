// Continuous recording of an auto-detected Meet — pure rules, no Electron,
// no I/O, no clock. meetRecorder calls these at each decision and
// tests/continuous/check.mjs drives the same functions.
//
// The failure this exists for: one off-calendar Meet that ran ~2 hours came
// out as three recordings, three transcripts and three notes, because
//   1. a brief loss of the Meet signal stopped it at once (then a 3-minute
//      cooldown before the restart),
//   2. a synthetic (off-calendar) event's "end" — start + 1 h — stopped it,
//      since the overrun extension only ran for recordings with a room code,
//      and that stop latched.
// The rules below: follow the Meet signal, not a schedule (A); stop on
// sustained silence on both channels instead (B); wait out a short grace
// before believing a lost signal (C); join what was split anyway (D).

/** Tunables, synced with the rest of UiSettings (`recorderContinuous`). */
export interface ContinuousSettings {
  /** Consecutive silent minutes (both channels) before `silence-timeout`. */
  silenceMinutes: number;
  /** Per-channel mean level (dB, volumedetect) under which a minute is silent. */
  silenceDb: number;
  /** How long a lost Meet signal must last before an auto recording stops. */
  graceMinutes: number;
  /** Largest gap between two segments of one Meet that are merged; 0 = no auto-merge. */
  mergeGapMinutes: number;
}

export const CONTINUOUS_DEFAULTS: ContinuousSettings = {
  silenceMinutes: 10,
  // Same floor as the post-stop dB silence gate (SILENT_MEAN_DB_THRESHOLD),
  // measured the same way: volumedetect mean_volume, one channel at a time.
  silenceDb: -45,
  graceMinutes: 2,
  mergeGapMinutes: 20,
};

export const CONTINUOUS_LIMITS: Record<keyof ContinuousSettings, { min: number; max: number }> = {
  silenceMinutes: { min: 1, max: 120 },
  silenceDb: { min: -90, max: -10 },
  graceMinutes: { min: 0, max: 30 },
  mergeGapMinutes: { min: 0, max: 240 },
};

/** Defaults for anything missing or out of range (a synced value from a bad edit). */
export function resolveContinuous(raw: Partial<ContinuousSettings> | null | undefined): ContinuousSettings {
  const out = { ...CONTINUOUS_DEFAULTS };
  for (const k of Object.keys(CONTINUOUS_DEFAULTS) as Array<keyof ContinuousSettings>) {
    const v = raw?.[k];
    const { min, max } = CONTINUOUS_LIMITS[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) out[k] = v;
  }
  return out;
}

// ── A. Scheduled end of an auto recording ──────────────────────────────

/**
 * Which rule decides a non-manual recording that reached its `endsAt`.
 *   'room'      — room session: the tab probe, ROOM_OVERRUN_MAX_MS (unchanged).
 *   'mic'       — activeMeet, mic probe answering: extend while the browser
 *                 holds the mic (judgeMicOverrun), up to the total cap.
 *                 Before this change it also required a room code, so an
 *                 off-calendar Meet (no code) went straight to 'stop'.
 *   'tab-probe' — activeMeet, no mic probe, room code known: extend while the
 *                 room's tab is open, up to the total cap.
 *   'signal'    — activeMeet, no mic probe, no room code: extend while the
 *                 detector still reports a Meet, up to the total cap.
 *   'stop'      — calendar trigger, or a prompt-started session: the
 *                 calendar event's end is the contract (unchanged).
 */
export type OverrunPath = 'room' | 'mic' | 'tab-probe' | 'signal' | 'stop';

export function overrunPath(input: {
  trigger: 'calendar' | 'activeMeet' | string | undefined;
  room: 'tab' | 'prompt' | undefined;
  meetCode: string | undefined | null;
  micInCall: boolean | null | undefined;
}): OverrunPath {
  if (input.trigger !== 'activeMeet') return 'stop';
  if (input.room === 'tab') return input.meetCode ? 'room' : 'stop';
  if (input.room === 'prompt') return 'stop';
  if (input.micInCall != null) return 'mic';
  return input.meetCode ? 'tab-probe' : 'signal';
}

/**
 * The 'tab-probe' and 'signal' paths: keep going while the Meet is still
 * there and the next extension stays under the total cap (counted from the
 * recording's start — ACTIVE_MEET_MAX_SECS, also ffmpeg's `-t`). Silence
 * (judgeSilenceMinute) is what ends a forgotten tab now, not a schedule.
 */
export function judgePresenceOverrun(input: {
  present: boolean | null;
  startedAt: number;
  endsAt: number;
  extendMs: number;
  maxMs: number;
}): 'extend' | 'stop' {
  if (input.present !== true) return 'stop';
  return input.endsAt + input.extendMs <= input.startedAt + input.maxMs ? 'extend' : 'stop';
}

// ── B. Silence ─────────────────────────────────────────────────────────

/**
 * One minute's levels → the new run of silent minutes, and whether to stop.
 * A minute is silent when every channel that could be measured is under the
 * threshold. A minute where neither channel could be measured (ffmpeg
 * failed, file not grown yet) neither counts nor resets: fail-open, the
 * recording is never stopped on a missing reading.
 */
export function judgeSilenceMinute(input: {
  micDb: number | null;
  sysDb: number | null;
  thresholdDb: number;
  silentMin: number;
  limitMin: number;
}): { silentMin: number; silent: boolean | null; stop: boolean } {
  const readings = [input.micDb, input.sysDb].filter((d): d is number => d !== null && Number.isFinite(d));
  if (readings.length === 0) {
    return { silentMin: input.silentMin, silent: null, stop: false };
  }
  const silent = readings.every((d) => d < input.thresholdDb);
  const silentMin = silent ? input.silentMin + 1 : 0;
  return { silentMin, silent, stop: silent && silentMin >= input.limitMin };
}

/** Seconds of silent tail kept after the trim, so the last words aren't clipped. */
export const SILENT_TAIL_KEEP_SECS = 30;

/**
 * Where to cut a recording that stopped on `silence-timeout`: drop the
 * trailing silent minutes, keep SILENT_TAIL_KEEP_SECS of them. null = keep
 * the whole file (nothing worth cutting, or nothing would be left — the
 * silence gates then judge the file as they always have).
 */
export function silentTailCut(durationSec: number, silentMin: number): number | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || silentMin <= 0) return null;
  const keep = durationSec - silentMin * 60 + SILENT_TAIL_KEEP_SECS;
  if (keep >= durationSec - 1) return null;
  if (keep < 5) return null;
  return Math.round(keep * 10) / 10;
}

/** Parse the two volumedetect readings of a split-channel ffmpeg run (lower instance index = left = mic). */
export function parseChannelLevels(stderr: string): { micDb: number | null; sysDb: number | null } {
  const found: Array<{ idx: number; db: number }> = [];
  const re = /\[Parsed_volumedetect_(\d+)[^\]]*\]\s*mean_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr)) !== null) {
    const db = m[2] === '-inf' ? -Infinity : parseFloat(m[2]);
    if (!Number.isNaN(db)) found.push({ idx: Number(m[1]), db: Number.isFinite(db) ? db : -91 });
  }
  found.sort((a, b) => a.idx - b.idx);
  return { micDb: found[0]?.db ?? null, sysDb: found[1]?.db ?? null };
}

// ── C. Grace on a lost Meet signal ─────────────────────────────────────

/**
 * An auto (non-manual, mic-following) recording whose Meet signal is gone.
 * 'enter' — first look: start the grace, keep recording into the same file.
 * 'wait'  — still inside the grace.
 * 'stop'  — gone for longer than the grace (or the grace is 0): stop with
 *           the reason the old code would have used.
 */
export function judgeSignalLoss(input: {
  lostSince: number | null;
  now: number;
  graceMs: number;
}): 'enter' | 'wait' | 'stop' {
  if (input.graceMs <= 0) return 'stop';
  if (input.lostSince === null) return 'enter';
  return input.now - input.lostSince > input.graceMs ? 'stop' : 'wait';
}

// ── D. Merging the segments of one Meet ────────────────────────────────

export interface SegmentInfo {
  eventId: string;
  title: string;
  meetCode: string | null;
  startedAt: number;   // ms
  endedAt: number;     // ms
  manual?: boolean;
}

/** Local calendar day (YYYY-MM-DD) of a timestamp, in the given UTC offset (minutes east). */
export function localDay(ms: number, tzOffsetMin: number): string {
  return new Date(ms + tzOffsetMin * 60_000).toISOString().slice(0, 10);
}

/**
 * A title as a merge key: case, and runs of spaces / hyphens / underscores,
 * don't matter — `tcb-hwaf-dzn`, `TCB hwaf dzn` and `tcb_hwaf_dzn` are one
 * room. (A title rebuilt from a recording's filename has every '-' turned
 * into a space; see titleFromSafeName.)
 */
export function normalizeMeetTitle(title: string | null | undefined): string {
  return (title ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

/** Same Meet: same room code when both have one, else the same (normalized) title. */
export function sameMeet(a: SegmentInfo, b: SegmentInfo): boolean {
  if (a.meetCode && b.meetCode) return a.meetCode === b.meetCode;
  const ta = normalizeMeetTitle(a.title);
  return ta !== '' && ta === normalizeMeetTitle(b.title);
}

/**
 * The title a recording with no other record gets from its filename's
 * `<safe-title>` part (record-meet.sh turns spaces into '-'). A safe title
 * that is a Meet room code keeps its hyphens: `tcb-hwaf-dzn` must not come
 * back as `tcb hwaf dzn`, which no longer looks like the room it was.
 */
export function titleFromSafeName(safe: string): string {
  return bareMeetCode(safe) ?? safe.replace(/-/g, ' ');
}

/**
 * The run of segments `targetId` belongs to: same Meet, same local day,
 * chained by gaps ≤ gapMs (the gap = next start − previous end; overlaps
 * count as 0). Manual recordings never join. Sorted by start; a single
 * segment means nothing to merge.
 */
export function planMergeGroup(
  targetId: string,
  all: readonly SegmentInfo[],
  gapMs: number,
  tzOffsetMin: number,
): SegmentInfo[] {
  const target = all.find((s) => s.eventId === targetId);
  if (!target || target.manual) return target ? [target] : [];
  const day = localDay(target.startedAt, tzOffsetMin);
  const pool = all
    .filter((s) => !s.manual && sameMeet(s, target) && localDay(s.startedAt, tzOffsetMin) === day)
    .sort((a, b) => a.startedAt - b.startedAt);
  const i = pool.findIndex((s) => s.eventId === targetId);
  let lo = i;
  let hi = i;
  while (lo > 0 && pool[lo].startedAt - pool[lo - 1].endedAt <= gapMs) lo -= 1;
  while (hi < pool.length - 1 && pool[hi + 1].startedAt - pool[hi].endedAt <= gapMs) hi += 1;
  return pool.slice(lo, hi + 1);
}

/** Validate an explicit (CLI) selection: one Meet... or not; report gaps. */
export function describeGroup(segments: readonly SegmentInfo[]): {
  gaps: Array<{ from: number; to: number; ms: number }>;
  span: { from: number; to: number };
} {
  const s = [...segments].sort((a, b) => a.startedAt - b.startedAt);
  const gaps: Array<{ from: number; to: number; ms: number }> = [];
  for (let k = 1; k < s.length; k++) {
    gaps.push({ from: s[k - 1].endedAt, to: s[k].startedAt, ms: Math.max(0, s[k].startedAt - s[k - 1].endedAt) });
  }
  return { gaps, span: { from: s[0]?.startedAt ?? 0, to: s[s.length - 1]?.endedAt ?? 0 } };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function clock(ms: number, tzOffsetMin: number): string {
  const d = new Date(ms + tzOffsetMin * 60_000);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function stamp(sec: number, long: boolean): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return long ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m + h * 60)}:${pad2(ss)}`;
}

const LINE_RE = /^\[(\d+):(\d+)(?::(\d+))?\]\s*(.*)$/;

/** A `[gap HH:MM–HH:MM]` marker line (notesStore skips these when parsing). */
export const GAP_LINE_RE = /^\[gap \d{2}:\d{2}[–-]\d{2}:\d{2}\]/;

/**
 * One transcript for the whole Meet: every `[MM:SS]` / `[H:MM:SS]` stamp is
 * shifted by its segment's start relative to the first segment, and a
 * `[gap HH:MM–HH:MM]` line (local clock: previous end – next start) sits
 * between segments. Continuation lines (no stamp) pass through unchanged.
 */
export function mergeTranscripts(
  parts: ReadonlyArray<{ segment: SegmentInfo; text: string }>,
  tzOffsetMin: number,
): string {
  const sorted = [...parts].sort((a, b) => a.segment.startedAt - b.segment.startedAt);
  if (sorted.length === 0) return '';
  const t0 = sorted[0].segment.startedAt;
  const last = sorted[sorted.length - 1].segment;
  const long = (last.endedAt - t0) / 1000 >= 3600;
  const out: string[] = [];
  sorted.forEach((p, k) => {
    if (k > 0) {
      const prev = sorted[k - 1].segment;
      out.push(`[gap ${clock(prev.endedAt, tzOffsetMin)}–${clock(p.segment.startedAt, tzOffsetMin)}]`);
    }
    const offset = (p.segment.startedAt - t0) / 1000;
    for (const raw of p.text.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line) continue;
      if (GAP_LINE_RE.test(line)) continue;   // a re-merge never nests old markers
      const m = LINE_RE.exec(line);
      if (!m) { out.push(line); continue; }
      const sec = m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
      out.push(`[${stamp(sec + offset, long)}] ${m[4]}`);
    }
  });
  return out.join('\n') + '\n';
}

/**
 * Has the user edited this note by hand? The Notes view keeps every
 * correction in the overlay (meeting-notes.json, keyed by event id) — the
 * base note is regenerated by any re-summary, so a merge would silently
 * orphan edits made against one segment's note. Status, to-do ticks and the
 * reprocess context are not edits of the text.
 */
export function overlayHasEdits(overlay: Record<string, unknown> | null | undefined): string[] {
  if (!overlay) return [];
  const edited: string[] = [];
  const nonEmpty = (v: unknown): boolean => {
    if (v == null) return false;
    if (typeof v === 'string') return v.trim() !== '';
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v as object).length > 0;
    return true;
  };
  for (const k of ['title', 'summary', 'decisions', 'actions', 'speakerNames', 'segSpeakers', 'segHtml', 'resolvedTermIds']) {
    if (nonEmpty(overlay[k])) edited.push(k);
  }
  if (typeof overlay.transcriptTouchedAt === 'number' && overlay.transcriptTouchedAt > 0) edited.push('transcriptTouchedAt');
  return edited;
}

/**
 * A synthetic event's title that is nothing but a Meet room code (a
 * title-only "Meet - abc-defg-hij" signal) → that code, so the recording has
 * a room code for the overrun, grace and merge rules. Anything else → null.
 */
export function bareMeetCode(title: string | null | undefined): string | null {
  const m = /^([a-z]{3}-[a-z]{4}-[a-z]{3})$/i.exec((title ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}
