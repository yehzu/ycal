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
  /** Consecutive silent minutes (both channels) before `silence-timeout` (eligible sessions only). */
  silenceMinutes: number;
  /** Silent stretches at least this long are cut from the copy fed to transcription (0 = off). */
  gapCutMinutes: number;
  /** Per-channel mean level (dB, volumedetect) under which a minute is silent. */
  silenceDb: number;
  /** How long a lost Meet signal must last before an auto recording stops. */
  graceMinutes: number;
  /** Largest gap between two segments of one Meet that are merged; 0 = no auto-merge. */
  mergeGapMinutes: number;
}

export const CONTINUOUS_DEFAULTS: ContinuousSettings = {
  silenceMinutes: 60,
  gapCutMinutes: 10,
  // Same floor as the post-stop dB silence gate (SILENT_MEAN_DB_THRESHOLD),
  // measured the same way: volumedetect mean_volume, one channel at a time.
  silenceDb: -45,
  graceMinutes: 2,
  mergeGapMinutes: 20,
};

export const CONTINUOUS_LIMITS: Record<keyof ContinuousSettings, { min: number; max: number }> = {
  silenceMinutes: { min: 1, max: 240 },
  gapCutMinutes: { min: 0, max: 240 },
  silenceDb: { min: -90, max: -10 },
  graceMinutes: { min: 0, max: 30 },
  mergeGapMinutes: { min: 0, max: 240 },
};

/** Defaults for anything missing or out of range (a synced value from a bad edit). */
/**
 * The two opt-in post-processing features. Both default OFF: with them off
 * a recording is transcribed and summarized exactly as in 0.8.62 (no
 * silencedetect, no cut copy, no remap) and nothing merges by itself. The
 * stop rules (continuous recording, grace, silence stop) don't depend on them.
 */
export interface ContinuousToggles {
  /** Merge the segments of one Meet after each recording's post-processing. */
  autoMerge: boolean;
  /** Cut silent stretches ≥ gapCutMinutes from the copy fed to transcription. */
  gapCut: boolean;
  /**
   * End the segment when the Meet signal comes back inside the grace as a
   * clearly different meeting. Off: the same file always continues, exactly
   * as 0.8.63 does on a grace return.
   */
  graceSplit: boolean;
}
export const TOGGLE_DEFAULTS: ContinuousToggles = { autoMerge: false, gapCut: false, graceSplit: false };

export function resolveToggles(raw: Partial<ContinuousToggles> | null | undefined): ContinuousToggles {
  return { autoMerge: raw?.autoMerge === true, gapCut: raw?.gapCut === true, graceSplit: raw?.graceSplit === true };
}

/**
 * A Meet signal back inside the grace: split only when graceSplit is on and
 * the judgment says split. Off (the default, or the key missing), the
 * judgment is never asked and the answer is always 'resume'.
 */
export function gateGraceSplit(raw: Partial<ContinuousToggles> | null | undefined, judge: () => 'resume' | 'split'): 'resume' | 'split' {
  if (!resolveToggles(raw).graceSplit) return 'resume';
  return judge();
}

/** Run the auto-merge only when it is switched on (and not turned off by a 0 gap). */
export function gateAutoMerge<T>(raw: (Partial<ContinuousToggles> & { mergeGapMinutes?: number }) | null | undefined, run: () => T): T | undefined {
  if (!resolveToggles(raw).autoMerge) return undefined;
  if (resolveContinuous(raw as Partial<ContinuousSettings>).mergeGapMinutes <= 0) return undefined;
  return run();
}

/** Build the gap-cut transcription copy only when gapCut is on and this run transcribes. */
export function gateGapCut<T>(raw: Partial<ContinuousToggles> | null | undefined, summaryOnly: boolean, run: () => T): T | undefined {
  if (summaryOnly || !resolveToggles(raw).gapCut) return undefined;
  return run();
}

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
 * recording's start — ACTIVE_MEET_MAX_SECS, also ffmpeg's `-t`).
 * `present: null` is an unanswered tab probe (osascript timeout): unknown,
 * not gone — while the detector itself still reports the Meet, it extends.
 */
export function judgePresenceOverrun(input: {
  present: boolean | null;
  detectorInMeet: boolean;
  startedAt: number;
  endsAt: number;
  extendMs: number;
  maxMs: number;
}): 'extend' | 'stop' {
  const there = input.present === true || (input.present === null && input.detectorInMeet);
  if (!there) return 'stop';
  return input.endsAt + input.extendMs <= input.startedAt + input.maxMs ? 'extend' : 'stop';
}

/**
 * tick()'s whole decision for a non-manual recording past its `endsAt`, apart
 * from the mic branch's own judge (judgeMicOverrun) and the room branch
 * (judgeRoomOverrun), which it hands back:
 *   'defer' — the Meet signal is lost under a detector-followed recording:
 *             the signal handler (and its grace) owns that stop.
 *   'mic' / 'room' — run that branch.
 *   'probe' — ask the room's tab, then judgePresenceOverrun.
 *   'extend' / 'stop'.
 */
export function judgeScheduledEnd(input: {
  trigger: string | undefined;
  room: 'tab' | 'prompt' | undefined;
  meetCode: string | undefined | null;
  micInCall: boolean | null | undefined;
  detectorInMeet: boolean;
  graceActive: boolean;
  startedAt: number;
  endsAt: number;
  extendMs: number;
  maxMs: number;
}): 'defer' | 'mic' | 'room' | 'probe' | 'extend' | 'stop' {
  const path = overrunPath(input);
  if (path === 'stop') return 'stop';
  if (path === 'room') return 'room';
  if (input.graceActive || !input.detectorInMeet) return 'defer';
  if (path === 'mic') return 'mic';
  if (path === 'tab-probe') return 'probe';
  return judgePresenceOverrun({ ...input, present: input.detectorInMeet });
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

/** What the silence rule needs to know about a live recording. */
export interface SessionFacts {
  manual: boolean;
  room: 'tab' | 'prompt' | undefined;
  /** An ad-hoc Meet (synthetic `meet-…` event, no calendar event behind it). */
  adHoc: boolean;
  /** The calendar event's real scheduled end (ms); null when unknown. */
  scheduledEnd: number | null;
}

/**
 * May sustained silence stop this recording? Only an auto-detected ad-hoc
 * Meet, or a calendar meeting AFTER its scheduled end. Never a manual
 * recording, a room or prompt-started session, or a calendar meeting inside
 * its scheduled window — those end the way they always have.
 */
export function silenceStopEligible(f: SessionFacts, now: number): boolean {
  if (f.manual) return false;
  if (f.room === 'tab' || f.room === 'prompt') return false;
  if (f.adHoc) return true;
  return f.scheduledEnd !== null && Number.isFinite(f.scheduledEnd) && now > f.scheduledEnd;
}

/** The facts for a recording, from its status row (+ its event's real end). */
export function sessionFacts(s: {
  eventId: string; manual?: boolean; room?: 'tab' | 'prompt'; accountId?: string;
}, eventEndsAt: number | null | undefined): SessionFacts {
  return {
    manual: s.manual === true,
    room: s.room,
    adHoc: s.eventId.startsWith('meet-') && !s.accountId,
    scheduledEnd: typeof eventEndsAt === 'number' && Number.isFinite(eventEndsAt) ? eventEndsAt : null,
  };
}

/**
 * One minute of levels for a live recording → the next silent-minute count
 * and whether to stop. Silence is counted for every non-manual recording (it
 * is logged), but only an eligible session stops on it.
 */
export function nextSilence(input: {
  facts: SessionFacts;
  micDb: number | null;
  sysDb: number | null;
  silentMin: number;
  settings: ContinuousSettings;
  now: number;
}): { silentMin: number; silent: boolean | null; stop: boolean; measure: boolean } {
  if (input.facts.manual) return { silentMin: 0, silent: null, stop: false, measure: false };
  const v = judgeSilenceMinute({
    micDb: input.micDb, sysDb: input.sysDb, thresholdDb: input.settings.silenceDb,
    silentMin: input.silentMin, limitMin: input.settings.silenceMinutes,
  });
  return { ...v, stop: v.stop && silenceStopEligible(input.facts, input.now), measure: true };
}

/** Should a live recording be measured at all? (Manual: never.) */
export function measuresLevels(f: SessionFacts): boolean {
  return !f.manual;
}

/**
 * The post-stop silence gates (byte rate, dB over the whole file) exist to
 * catch a capture that never got audio. A recording the level monitor heard
 * for at least two minutes did get audio — and after a long silent tail its
 * whole-file average would wrongly sink under the floor — so it skips them.
 */
export function skipSilenceGates(loudMinutes: number): boolean {
  return loudMinutes >= 2;
}

// ── B'. Silent stretches cut from the transcription copy ───────────────

/** Parse `silencedetect` output into [start, end] second pairs (end = duration when open). */
export function parseSilences(stderr: string, durationSec: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let open: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const st = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (st) { open = Math.max(0, parseFloat(st[1])); continue; }
    const en = /silence_end:\s*([\d.]+)/.exec(line);
    if (en && open !== null) { out.push({ start: open, end: parseFloat(en[1]) }); open = null; }
  }
  if (open !== null && Number.isFinite(durationSec) && durationSec > open) out.push({ start: open, end: durationSec });
  return out;
}

/**
 * Which silent stretches to cut: those at least `minSec` long, each shrunk by
 * `padSec` on both sides so speech at the edges is never clipped.
 */
export function planCuts(silences: ReadonlyArray<{ start: number; end: number }>, minSec: number, padSec = 2): Array<{ start: number; end: number }> {
  if (minSec <= 0) return [];
  return silences
    .filter((x) => x.end - x.start >= minSec)
    .map((x) => ({ start: x.start + padSec, end: x.end - padSec }))
    .filter((x) => x.end > x.start);
}

/** ffmpeg `aselect` expression keeping everything outside the cuts. */
export function cutSelectExpr(cuts: ReadonlyArray<{ start: number; end: number }>): string {
  return `not(${cuts.map((c) => `between(t,${c.start.toFixed(3)},${c.end.toFixed(3)})`).join('+')})`;
}

/**
 * Put a transcript made from the cut copy back on the original timeline:
 * each stamp is moved past the cuts before it, and a `[gap HH:MM–HH:MM]`
 * line (local clock, from the recording's start) marks each cut.
 */
export function remapCutTranscript(
  text: string,
  cuts: ReadonlyArray<{ start: number; end: number }>,
  startedAtMs: number,
  tzOffsetMin: number,
  // Second of the cut copy → second of the recording, when it has holes in it
  // (transcriptTimes.ts): adding up the cuts is not enough then.
  real?: (t: number) => number,
): string {
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  // Cut-copy time where each cut sits, and how much was removed before it.
  const marks: Array<{ at: number; removedBefore: number; cut: { start: number; end: number } }> = [];
  let removed = 0;
  for (const c of sorted) { marks.push({ at: c.start - removed, removedBefore: removed, cut: c }); removed += c.end - c.start; }
  const long = true;   // a cut means the original ran ≥ gapCutMinutes longer
  const out: string[] = [];
  let next = 0;
  const flushUpTo = (t: number): void => {
    while (next < marks.length && (real ? marks[next].cut.start <= real(t) : marks[next].at <= t)) {
      const c = marks[next].cut;
      out.push(`[gap ${clock(startedAtMs + c.start * 1000, tzOffsetMin)}–${clock(startedAtMs + c.end * 1000, tzOffsetMin)}]`);
      next += 1;
    }
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    const m = LINE_RE.exec(line);
    if (!m) { out.push(line); continue; }
    const t = m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    flushUpTo(t);
    let shift = 0;
    for (const mk of marks) if (mk.at <= t) shift = mk.removedBefore + (mk.cut.end - mk.cut.start);
    out.push(`[${stamp(real ? real(t) : t + shift, long)}] ${m[4]}`);
  }
  flushUpTo(Infinity);
  return out.join('\n') + '\n';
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

/**
 * The signal handler's decision for one recording whose Meet signal is lost
 * and that the old code would stop now. Only a mic-following auto session
 * gets the grace; a manual recording is never stopped here; anything else
 * (room / prompt sessions) stops as before.
 */
export function lostSignalAction(input: {
  facts: Pick<SessionFacts, 'manual' | 'room'>;
  lostSince: number | null;
  now: number;
  graceMs: number;
}): 'ignore' | 'enter' | 'hold' | 'stop' {
  if (input.facts.manual) return 'ignore';
  if (input.facts.room !== undefined) return 'stop';
  const v = judgeSignalLoss(input);
  return v === 'wait' ? 'hold' : v;
}

/**
 * The grace ran out and nothing has shown the Meet since. That is not yet
 * "the call is over": in a browser that can't be asked for its tabs (Zen,
 * Firefox) the window title is the only trace of a Meet, and it is gone as
 * soon as another tab is in front. So the call itself is asked:
 *   'mic'   — a browser on this Mac still holds the mic. Leaving a call
 *             releases it, muting does not. Good for as long as it holds, up
 *             to the cap an overrunning meeting already has (`maxMs` from the
 *             start), on the same evidence.
 *   'sound' — the mic could not be asked (null), and the last minute of system
 *             audio is not silent. Weak: a video played after the call sounds
 *             the same. Good for SOUND_ONLY_MAX_MS after the signal was lost.
 *   'unknown' — the mic could not be asked, and system audio was not captured
 *             in that minute (@shared/systemAudioGap): its silence is ours,
 *             not the call's. Good for as long as 'sound'.
 *   null    — none of these: stop. A mic that answers "not held" is never
 *             overruled by sound.
 */
export const SOUND_ONLY_MAX_MS = 30 * 60_000;
export function callStillOn(input: {
  micHeld: boolean | null;
  /** Mean level of the last minute of system audio; null = not measured. */
  sysDb: number | null;
  /** System audio was missing during that minute, or part of it. */
  sysMissing?: boolean;
  thresholdDb: number;
  lostSince: number;
  startedAt: number;
  now: number;
  maxMs: number;
}): 'mic' | 'sound' | 'unknown' | null {
  if (input.now - input.startedAt >= input.maxMs || input.micHeld === false) return null;
  if (input.micHeld) return 'mic';
  const loud = input.sysDb !== null && input.sysDb >= input.thresholdDb;
  if (input.now - input.lostSince >= SOUND_ONLY_MAX_MS) return null;
  return loud ? 'sound' : input.sysMissing ? 'unknown' : null;
}

// ── D. Merging the segments of one Meet ────────────────────────────────

export interface SegmentInfo {
  eventId: string;
  title: string;
  meetCode: string | null;
  startedAt: number;   // ms
  endedAt: number;     // ms
  manual?: boolean;
  /**
   * The take's own identity (its audio file's stem). Two takes of one
   * calendar event share an eventId — a meeting that stopped and recorded
   * again — so planning and resolution go by this. Absent → eventId.
   */
  key?: string;
}

/** A segment's identity: its file stem, else its event id. */
export const segKey = (s: SegmentInfo): string => s.key ?? s.eventId;

/** An ad-hoc Meet's synthetic event id (no calendar event behind it). */
export function isAdHocId(eventId: string): boolean {
  return eventId.startsWith('meet-');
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

/** A title that IS a Meet room code, hyphens or spaces, any case → the code. */
export function codeFromTitle(title: string | null | undefined): string | null {
  const m = /^([a-z]{3})[\s_-]+([a-z]{4})[\s_-]+([a-z]{3})$/i.exec((title ?? '').trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}`.toLowerCase() : null;
}

/**
 * Same Meet, for automatic merging:
 *  - two different calendar events never are, whatever their room code;
 *  - otherwise the room code decides — the recording's own, or a title that
 *    is a room code (`tcb-hwaf-dzn` == `tcb hwaf dzn`);
 *  - a title that is not a room code never matches on its own ("Google Meet",
 *    "Weekly sync" are shared by unrelated meetings).
 */
export function sameMeet(a: SegmentInfo, b: SegmentInfo): boolean {
  if (a.eventId !== b.eventId && !isAdHocId(a.eventId) && !isAdHocId(b.eventId)) return false;
  const ka = meetKey(a);
  return !!ka && ka === meetKey(b);
}

/** The room a segment is of: its code, or a title that is a code; null = unknown. */
export function meetKey(s: SegmentInfo): string | null {
  return s.meetCode || codeFromTitle(s.title);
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
 * A merge never holds two different calendar events. A gap-linked run that
 * reaches two of them (an ad-hoc take of the same room between calX and
 * calY) is cut between each such pair at the LARGEST gap: an ad-hoc segment
 * goes with the side it is closer to. When the largest gap is tied, the
 * segments between the tied gaps belong to neither side (left alone).
 * Returns the pieces, in order; segments belonging to neither are left out.
 */
export function splitAtCalendarEvents(chain: readonly SegmentInfo[]): SegmentInfo[][] {
  const cuts = new Set<number>();          // cut AFTER index j
  const dropped = new Set<number>();
  const cal = chain.map((s, k) => (isAdHocId(s.eventId) ? -1 : k)).filter((k) => k >= 0);
  for (let c = 1; c < cal.length; c++) {
    const p = cal[c - 1];
    const q = cal[c];
    if (chain[p].eventId === chain[q].eventId) continue;
    const gaps: number[] = [];
    for (let j = p; j < q; j++) gaps.push(Math.max(0, chain[j + 1].startedAt - chain[j].endedAt));
    const max = Math.max(...gaps);
    const first = p + gaps.indexOf(max);
    const last = p + gaps.lastIndexOf(max);
    cuts.add(first);
    cuts.add(last);
    for (let k = first + 1; k <= last; k++) dropped.add(k);
  }
  const pieces: SegmentInfo[][] = [];
  let cur: SegmentInfo[] = [];
  chain.forEach((s, k) => {
    if (!dropped.has(k)) cur.push(s);
    if (cuts.has(k)) { if (cur.length) pieces.push(cur); cur = []; }
  });
  if (cur.length) pieces.push(cur);
  return pieces;
}

/**
 * The run of segments `targetId` belongs to: same Meet, same local day,
 * chained by gaps ≤ gapMs (the gap = next start − previous end; overlaps
 * count as 0), never spanning two different calendar events
 * (splitAtCalendarEvents). Manual recordings never join. Sorted by start; a
 * single segment means nothing to merge.
 */
export function planMergeGroup(
  targetKey: string,
  all: readonly SegmentInfo[],
  gapMs: number,
  tzOffsetMin: number,
): SegmentInfo[] {
  const target = all.find((s) => segKey(s) === targetKey);
  if (!target || target.manual) return target ? [target] : [];
  const day = localDay(target.startedAt, tzOffsetMin);
  // Every take of this room that day — calendar events included, so that the
  // split below sees both sides of an ad-hoc segment whichever one we start
  // from; splitAtCalendarEvents then keeps two calendar events apart.
  const key = meetKey(target);
  if (!key) return [target];
  const pool = all
    .filter((s) => !s.manual && meetKey(s) === key && localDay(s.startedAt, tzOffsetMin) === day)
    .sort((a, b) => a.startedAt - b.startedAt);
  const i = pool.indexOf(target);
  let lo = i;
  let hi = i;
  while (lo > 0 && pool[lo].startedAt - pool[lo - 1].endedAt <= gapMs) lo -= 1;
  while (hi < pool.length - 1 && pool[hi + 1].startedAt - pool[hi].endedAt <= gapMs) hi += 1;
  const piece = splitAtCalendarEvents(pool.slice(lo, hi + 1)).find((g) => g.includes(target));
  return piece ?? [target];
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

/** A label diarization numbered within one recording: SPKn, or Room·n for people in the user's own room. */
export const isNumberedSpeaker = (label: string): boolean => /^(SPK|Room·)\d+$/.test(label);

/**
 * Diarization numbers speakers per recording in order of appearance, so
 * SPK1 of one segment and SPK1 of the next are, as far as anything knows,
 * different people. In a merged transcript every SPKn / Room·n is prefixed with
 * its segment (S2·SPK1); `Me` (the mic owner) and `Other` / `Me?` are left as
 * they are — except those in `split`, which the user named differently from
 * one segment to the next (@shared/mergeEdits labelsToSplit). Nothing matches
 * speakers across segments automatically.
 */
export function namespaceSpeaker(rest: string, segment: number, split?: ReadonlySet<string>): string {
  const m = /^([^:]+?)(\s*:.*)$/.exec(rest);
  return m && (isNumberedSpeaker(m[1]) || split?.has(m[1])) ? `S${segment}·${m[1]}${m[2]}` : rest;
}

/** First line of a merged transcript: says what the labels mean, to readers and to the summary. */
export const MERGED_SPEAKER_NOTE = (n: number): string =>
  `[merged transcript of ${n} segments — speaker labels are per segment: S1·SPK1 and S2·SPK1 are NOT known to be the same person; never carry a name from one segment's label to another's]`;

/** A `[gap HH:MM–HH:MM]` marker line (notesStore skips these when parsing). */
export const GAP_LINE_RE = /^\[gap \d{2}:\d{2}[–-]\d{2}:\d{2}\]/;

/**
 * One segment's lines as a merged transcript holds them: stamps shifted by
 * `offsetSec`, labels through `relabel` (the text after the stamp), its own
 * `[gap HH:MM–HH:MM]` / header lines left out. A gap line that says more
 * (@shared/systemAudioGap: only the mic was recorded) is about the recording,
 * not between two, and stays.
 */
export function transcriptPart(text: string, offsetSec: number, long: boolean, relabel: (rest: string) => string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (GAP_LINE_RE.test(line)) {
      if (line.replace(GAP_LINE_RE, '').trim()) out.push(line);
      continue;   // a re-merge never nests old markers
    }
    if (line.startsWith('[merged transcript of ')) continue;
    const m = LINE_RE.exec(line);
    if (!m) { out.push(line); continue; }
    const sec = m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    out.push(`[${stamp(sec + offsetSec, long)}] ${relabel(m[4])}`);
  }
  return out;
}

/** The `[gap HH:MM–HH:MM]` line between two segments (local clock). */
export const gapLine = (from: number, to: number, tzOffsetMin: number): string => `[gap ${clock(from, tzOffsetMin)}–${clock(to, tzOffsetMin)}]`;

/**
 * One transcript for the whole Meet: every `[MM:SS]` / `[H:MM:SS]` stamp is
 * shifted by its segment's start relative to the first segment, and a
 * `[gap HH:MM–HH:MM]` line (local clock: previous end – next start) sits
 * between segments. Continuation lines (no stamp) pass through unchanged.
 */
export function mergeTranscripts(
  parts: ReadonlyArray<{ segment: SegmentInfo; text: string }>,
  tzOffsetMin: number,
  split?: ReadonlySet<string>,
): string {
  const sorted = [...parts].sort((a, b) => a.segment.startedAt - b.segment.startedAt);
  if (sorted.length === 0) return '';
  const t0 = sorted[0].segment.startedAt;
  const last = sorted[sorted.length - 1].segment;
  const long = (last.endedAt - t0) / 1000 >= 3600;
  const out: string[] = [];
  const many = sorted.length > 1;
  if (many) out.push(MERGED_SPEAKER_NOTE(sorted.length));
  sorted.forEach((p, k) => {
    if (k > 0) {
      const prev = sorted[k - 1].segment;
      out.push(gapLine(prev.endedAt, p.segment.startedAt, tzOffsetMin));
    }
    out.push(...transcriptPart(p.text, (p.segment.startedAt - t0) / 1000, long, (rest) => (many ? namespaceSpeaker(rest, k + 1, split) : rest)));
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
    // `…Own` = the user's list even when emptied (NoteOverlay).
    if (nonEmpty(overlay[k]) || (Array.isArray(overlay[k]) && overlay[`${k}Own`] === true)) edited.push(k);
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

/**
 * Is this exactly a room code as Meet writes it — lower case, hyphenated
 * (`abc-defg-hij`)? Unlike bareMeetCode, case counts: "Eng-Team-Hub" has the
 * 3-4-3 shape but is a meeting name, so a grace return must treat a code read
 * off it as a guess (graceFactsFor).
 */
export function isCanonicalMeetCode(title: string | null | undefined): boolean {
  return /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test((title ?? '').trim());
}

/** What Drive holds for a `--into` target. */
export type IntoRemote =
  | { state: 'none' }
  | { state: 'exists'; hostname: string | null; uploadedAt: string | null }
  | { state: 'error'; error: string };

/**
 * May `--into` write a note for this calendar event? Not over a note on Drive
 * that this Mac did not put there with an earlier --into of its own (another
 * Mac's recording, or one from before), and not when Drive could not be
 * asked — unless forced. The refusal says what was found.
 */
export function judgeIntoRemote(input: {
  remote: IntoRemote;
  localHostname: string;
  ownLocalInto: boolean;
  force: boolean;
}): { ok: boolean; detail: string } {
  const r = input.remote;
  if (r.state === 'none') return { ok: true, detail: 'no note on Drive for this event yet' };
  if (r.state === 'error') {
    return input.force
      ? { ok: true, detail: `Drive could not be checked (${r.error}) — --force given, merging anyway` }
      : { ok: false, detail: `Drive could not be checked (${r.error}); a note recorded on another Mac might be overwritten — retry online, or use --force` };
  }
  const who = r.hostname ? `recorded on ${r.hostname}` : 'recorded on an unknown Mac';
  const ours = input.ownLocalInto && r.hostname === input.localHostname;
  if (ours) return { ok: true, detail: `Drive holds this Mac's earlier merge (${who}) — rebuilding it` };
  return input.force
    ? { ok: true, detail: `Drive already holds a note for this event (${who}${r.uploadedAt ? `, uploaded ${r.uploadedAt}` : ''}) — --force given, it will be replaced` }
    : { ok: false, detail: `Drive already holds a note for this event (${who}${r.uploadedAt ? `, uploaded ${r.uploadedAt}` : ''}); merging would overwrite it — use --force to replace it` };
}

// ── --into and intents (event-intents.json `e|<eventId>`) ─────────────

/** An event's own intent entry: filed ids, an explicit "no intent", or nothing. */
export type IntentEntry = { ids: string[] } | { none: true } | null;

export type IntentCarry =
  | { action: 'nothing' }
  | { action: 'carry'; ids: string[]; from: string[] }
  | { action: 'target-wins'; target: IntentEntry; segments: Array<{ eventId: string; ids: string[] }> }
  | { action: 'target-wins-series'; seriesId: string; ids: string[]; segments: Array<{ eventId: string; ids: string[] }> }
  | { action: 'series-unknown'; why: string; segments: Array<{ eventId: string; ids: string[] }> }
  | { action: 'conflict'; segments: Array<{ eventId: string; ids: string[] }> };

/**
 * What `--into` does with the ad-hoc segments' intents:
 *  - no segment has one → nothing;
 *  - the calendar event already has an entry (ids, or an explicit "none") →
 *    it wins, the segments' intents are left as they are;
 *  - segments disagree → nothing carried, the conflict is listed;
 *  - else their one intent set is carried to the calendar event.
 */
/**
 * The target's series as the intents store resolves it: `known: false` when
 * the series can't be determined (the event isn't in this Mac's cache and
 * its id carries no instance suffix); else its series id (null = not
 * recurring) and that series rule's ids (null = no rule).
 */
export type TargetSeries =
  | { known: false; why: string }
  | { known: true; seriesId: string | null; ids: string[] | null; none?: boolean };

export function planIntentCarry(
  target: IntentEntry,
  segments: ReadonlyArray<{ eventId: string; entry: IntentEntry }>,
  series: TargetSeries = { known: true, seriesId: null, ids: null },
): IntentCarry {
  const filed = segments
    .filter((x) => x.entry && 'ids' in x.entry && x.entry.ids.length > 0)
    .map((x) => ({ eventId: x.eventId, ids: [...(x.entry as { ids: string[] }).ids].sort() }));
  if (filed.length === 0) return { action: 'nothing' };
  if (target !== null) return { action: 'target-wins', target, segments: filed };
  // Carry only when the target has neither its own entry nor a series rule;
  // a series that can't be determined is not assumed to have none.
  if (!series.known) return { action: 'series-unknown', why: series.why, segments: filed };
  // A series rule decides for the target either way: intent ids, or an
  // explicit "no intent" (none) — a merge never overrides it.
  if (series.seriesId && (series.none === true || (series.ids && series.ids.length))) {
    return { action: 'target-wins-series', seriesId: series.seriesId, ids: series.none === true ? [] : series.ids!, segments: filed };
  }
  const sets = new Set(filed.map((x) => x.ids.join(',')));
  if (sets.size > 1) return { action: 'conflict', segments: filed };
  return { action: 'carry', ids: filed[0].ids, from: filed.map((x) => x.eventId) };
}

export function describeIntentCarry(c: IntentCarry, targetId: string): string {
  const list = (xs: Array<{ eventId: string; ids: string[] }>): string => xs.map((x) => `${x.eventId}=[${x.ids.join(',')}]`).join(' ');
  switch (c.action) {
    case 'nothing': return 'no intent on the segments — nothing to carry';
    case 'carry': return `carry intent [${c.ids.join(',')}] from ${c.from.join(', ')} to ${targetId}`;
    case 'target-wins': return `${targetId} already has ${c.target && 'ids' in c.target ? `intent [${c.target.ids.join(',')}]` : 'an explicit "no intent"'} — it wins; segment intents left as they are: ${list(c.segments)}`;
    case 'target-wins-series': return `${targetId} already has ${c.ids.length ? `intent [${c.ids.join(',')}]` : 'an explicit "no intent"'} through its series rule (series ${c.seriesId}) — it wins; segment intents left as they are: ${list(c.segments)}`;
    case 'series-unknown': return `not carried: ${targetId}'s series can't be determined (${c.why}), so a series rule can't be ruled out; segment intents left as they are: ${list(c.segments)}`;
    case 'conflict': return `segments disagree — nothing carried, decide by hand: ${list(c.segments)}`;
  }
}

// ── Stop-rule follow-ups (after 0.8.63) ────────────────────────────────

/** 0.8.62's ceiling for a meeting kept alive by an open tab alone. */
export const TAB_ONLY_OVERRUN_MAX_MS = 60 * 60_000;

/**
 * The signal handler found the recording's tab still open while the
 * detector reports no Meet. Before the scheduled end, or while the browser
 * still holds the mic (strong presence), keep. With the open tab as the ONLY
 * evidence, keep only up to the original end + TAB_ONLY_OVERRUN_MAX_MS — the
 * cap 0.8.63 had dropped, which let a forgotten tab run to the silence stop
 * or the 4 h cap.
 */
/**
 * The end the tab-only cap counts from: the calendar event's REAL end when it
 * is known. A start near or after that end rolls endsAt / originalEndsAt
 * forward (initialEnds), which would push the cap to ~end + 120 min.
 */
export function tabOnlyCapBase(
  eventEndsAt: number | null | undefined,
  originalEndsAt: number | null | undefined,
  endsAt: number | null | undefined,
): number | null {
  if (eventEndsAt != null && Number.isFinite(eventEndsAt)) return eventEndsAt;
  if (originalEndsAt != null && Number.isFinite(originalEndsAt)) return originalEndsAt;
  return endsAt != null && Number.isFinite(endsAt) ? endsAt : null;
}

export function judgeTabOnlyOverrun(input: {
  now: number;
  originalEnd: number | null | undefined;
  micInCall: boolean | null | undefined;
  maxMs?: number;
}): 'keep' | 'stop' {
  if (input.micInCall === true) return 'keep';
  if (input.originalEnd == null || !Number.isFinite(input.originalEnd)) return 'keep';
  return input.now >= input.originalEnd + (input.maxMs ?? TAB_ONLY_OVERRUN_MAX_MS) ? 'stop' : 'keep';
}

/**
 * A targeted tab probe's answer for a recording whose room code was taken
 * from the tab TITLE (synthesizeMeetEvent): "not found" only means no Chrome
 * / Arc tab carries that URL — the meeting may be in another browser — so it
 * is unknown, not gone. A code from the event's Meet link keeps its answer.
 */
export function targetedProbeFor(probe: boolean | null, codeFromTitle: boolean): boolean | null {
  return codeFromTitle && probe === false ? null : probe;
}

/** May a failed start block this room code until the user leaves? Not for a code read off a tab title. */
export function blocksFailedRoom(codeFromTitle: boolean, adHoc = false): boolean {
  // Only a calendar event's own code blocks the room. An ad-hoc (synthetic)
  // event's code — read off the title, or handed over by the tab probe —
  // goes through the per-meeting cooldown + START_FAILURE_MAX retries.
  return !codeFromTitle && !adHoc;
}

/**
 * What a failed start leaves behind, so a persistent failure (mic permission
 * denied…) can't retry — and notify — on every detector poll. A calendar /
 * URL room is blocked until leave + rejoin; a title-derived room isn't
 * blocked, so it arms the active-Meet cooldown instead (startRecording has
 * already zeroed it for the attempt).
 */
export function startFailureAction(codeFromTitle: boolean, adHoc = false): 'block-room' | 'cooldown' {
  return blocksFailedRoom(codeFromTitle, adHoc) ? 'block-room' : 'cooldown';
}

/**
 * Does a failed start stay out of the start-failure book (not recorded,
 * notified every time)? A manual start (the user's own), and every start the
 * book does not gate — one from the schedule (calendar trigger) or a room
 * prompt — which is a single attempt per event, and in calendar mode would
 * otherwise leave a record nothing ever clears (the Meet-signal drop that
 * clears the book only runs in activeMeet mode). Only a detector-driven
 * start (activeMeet) is recorded and notified once per meeting.
 */
export function untrackedStartFailure(start: { manual: boolean; activeMeet: boolean }): boolean {
  return start.manual || !start.activeMeet;
}

/**
 * The Meet code a detector signal names: the room in its URL, else a title
 * that is a room code once "Meet - " is stripped (`tcb-hwaf-dzn`,
 * `tcb hwaf dzn`). Anything else — a meeting subject, "Presenting…" — names
 * no code.
 */
export function signalMeetCode(urlCode: string | null | undefined, title: string | null | undefined): string | null {
  if (urlCode) return urlCode.toLowerCase();
  const t = (title ?? '').replace(/^.*Meet\s*[-–]\s*/, '').trim();
  return codeFromTitle(t);
}

/**
 * The Meet signal came back while a recording was in its grace. Is it the
 * same meeting? Only when BOTH codes are known and differ is it another
 * meeting ('split': end this segment, record the new one). A title change
 * — before / after joining, screen sharing, "Meet - code" vs the bare code,
 * a presenting tab — names no code or the same one, and resumes.
 */
/**
 * The rooms a recording is KNOWN to be in, for the grace split. A start from a
 * title-only signal is attributed to the nearest calendar event (roomUnconfirmed);
 * that event's Meet code is a guess, not proof of the room, so it must not make a
 * returning signal look like a different meeting. Only room keys actually seen
 * for this session, or a code read off its own title (meetCodeFromTitle), count then.
 */
export function graceSessionCodes(
  meetCode: string | null | undefined,
  startKeys: readonly string[],
  unconfirmed: boolean,
  codeFromTitle = false,
): string[] {
  const codes = new Set<string>();
  // A code read off this session's own title is the room itself, not a guess.
  if (meetCode && (!unconfirmed || codeFromTitle)) codes.add(meetCode);
  for (const k of startKeys) if (k.startsWith('room:')) codes.add(k.slice('room:'.length));
  return [...codes];
}

export function judgeGraceReturn(sessionCodes: readonly string[], signalCode: string | null): 'resume' | 'split' {
  if (!signalCode || sessionCodes.length === 0) return 'resume';
  return sessionCodes.map((c) => c.toLowerCase()).includes(signalCode.toLowerCase()) ? 'resume' : 'split';
}

/**
 * Which room the next start is attributed to (pickEventForActiveMeet's
 * room lookup instead of "nearest calendar event"):
 *  - a grace split just ended the previous segment because the signal came
 *    back as another meeting: the code that split decided on (from the URL,
 *    or a title that is a code even when the URL gave none) — "nearest
 *    event" could hand back the meeting just left;
 *  - tick()'s hand-over: its code, only while the signal is still that room;
 *  - otherwise none.
 */
export function resolveHandOffCode(input: {
  graceSplitCode: string | null | undefined;
  optsCode: string | undefined;
  signalCode: string | undefined;
}): string | undefined {
  if (input.graceSplitCode) return input.graceSplitCode;
  return input.optsCode !== undefined && input.optsCode === input.signalCode ? input.signalCode : undefined;
}

/**
 * The tab-only branch PAST its cap (original end + TAB_ONLY_OVERRUN_MAX_MS).
 * The detector only probes the mic when it finds a Meet tab, so an
 * inMeet=false signal can't say whether the browser still holds the mic:
 * the recorder asks itself (`micHeld`). Held → keep (toward the 4 h cap).
 * Not held, or unknown → the same grace as any lost signal; stop only once
 * it has run out with the tab still the only evidence.
 */
export function tabOnlyPastCap(input: {
  micHeld: boolean | null;
  lostSince: number | null;
  now: number;
  graceMs: number;
}): 'keep' | 'enter' | 'hold' | 'stop' {
  if (input.micHeld === true) return 'keep';
  const v = judgeSignalLoss(input);
  return v === 'wait' ? 'hold' : v;
}

/**
 * B2: the grace split's codes can be wrong — a 3-4-3-letter meeting NAME
 * ("Eng Team Hub") reads as a room code. If the returning signal's resume
 * keys (room code / `title:` key, as resumeKeys forms them) match a key the
 * session started with, it is the same meeting: resume, whatever the codes say.
 */
export function judgeGraceReturnKeys(
  sessionCodes: readonly string[],
  signalCode: string | null,
  sessionKeys: readonly string[],
  signalKeys: readonly string[],
  opts: GraceReturnFacts = {},
): 'resume' | 'split' {
  if (signalKeys.some((k) => sessionKeys.includes(k))) return 'resume';
  // A detector outage can bring the same call back title-only: a meeting
  // NAME such as "Eng Team Hub" reads like a code but proves no other room,
  // and a segment whose room came from a link or the tab has no title key
  // to match it against. Not split.
  if (opts.signalCodeGuessed && opts.sessionCodeConfirmed) return 'resume';
  const verdict = judgeGraceReturn(sessionCodes, signalCode);
  if (verdict !== 'split') return verdict;
  // The same two checks as a back-to-back hand-over (switchWorthProbing):
  // the browser must hold the mic, and the room must not be one this Mac
  // just left — a still-open tab of the last meeting is not a move.
  if (opts.micInCall !== true || opts.backLeftRecently === true) return 'resume';
  return 'split';
}

/**
 * The facts a grace return is judged on (judgeGraceReturnKeys), built the one
 * way the recorder builds them. The signal's code is a GUESS only when it was
 * read off a meeting NAME: no URL / probe code, and the title (once "Meet - "
 * is stripped) is not already a room code written the canonical way
 * (`abc-defg-hij`). "Meet - abc-defg-hij" names its room; "Meet - Eng Team
 * Hub" only reads like one.
 */
export function graceFactsFor(input: {
  /** The signal's room code from a URL or the tab probe (signalRoomCode). */
  urlCode: string | null | undefined;
  title: string | null | undefined;
  /** The code the grace return is judged on (signalMeetCode). */
  backCode: string | null;
  /** The segment in its grace, if it still has a status row. */
  session: { roomUnconfirmed: boolean; meetCodeFromTitle: boolean } | null;
  micInCall: boolean | null | undefined;
  backLeftRecently: boolean;
}): GraceReturnFacts {
  const stripped = (input.title ?? '').replace(/^.*Meet\s*[-–]\s*/, '').trim();
  return {
    signalCodeGuessed: input.backCode !== null && !input.urlCode && !isCanonicalMeetCode(stripped),
    sessionCodeConfirmed: !!input.session && !input.session.roomUnconfirmed && !input.session.meetCodeFromTitle,
    micInCall: input.micInCall,
    backLeftRecently: input.backLeftRecently,
  };
}

/** What a grace return knows beyond codes and keys (judgeGraceReturnKeys). */
export interface GraceReturnFacts {
  /** The signal's code was read off a meeting NAME (graceFactsFor: no URL / probe code, title not a canonical lower-case `abc-defg-hij`). */
  signalCodeGuessed?: boolean;
  /** This segment's room came from a link or the tab, not from a title. */
  sessionCodeConfirmed?: boolean;
  /** The returning signal's micInCall. */
  micInCall?: boolean | null;
  /** The returning room is one a hand-over left within MEET_SWITCH_BACK_TTL_MS (leftRecently). */
  backLeftRecently?: boolean;
}

/**
 * The keys a recording is known by (its start keys, plus a room adopted
 * later — judgeCodeAdoption), as the meta sidecar stores them, and back.
 * Without them a relaunch mid-meeting knows only the guessed event code, and
 * the grace return of the adopted room would split the same meeting.
 */
export function recordingKeysForMeta(keys: readonly string[] | undefined): string[] {
  return [...new Set((keys ?? []).filter((k) => typeof k === 'string' && k.length > 0))];
}
export function recordingKeysFromMeta(raw: unknown): string[] {
  return Array.isArray(raw) ? recordingKeysForMeta(raw.filter((k): k is string => typeof k === 'string')) : [];
}

// ── B3: start failures, per meeting ─────────────────────────────────────

/** The meeting a start (or a signal) is about: its room code, else its normalized title. */
export function failureKey(code: string | null | undefined, title: string | null | undefined): string {
  if (code) return `room:${code.toLowerCase()}`;
  return `title:${normalizeMeetTitle((title ?? '').replace(/^.*Meet\s*[-–]\s*/, ''))}`;
}

export interface StartFailureRecord { count: number; lastAt: number }

/**
 * The failure key of an auto-start signal — the one key both the auto-start
 * gate and the start-failure record use, so they cannot disagree. A room
 * code (URL, probe, or a code-like title) keys by room; a browser tab title
 * keys by that title. A Meet app window (source 'proc' / 'bundle') carries
 * the app's name, the same for every meeting: it keys by the app's mic
 * session (appMicSession — it outlives a short mic gap) instead, so one
 * meeting's failures do not hold back the next; with no mic session to go
 * by the key says nothing about which meeting it is (failureKeyCapped).
 */
export function signalFailureKey(input: {
  urlCode: string | null | undefined;
  title: string | null | undefined;
  source: string | null | undefined;
  /** The Meet app's mic session id (appMicSession), if any. */
  micSession?: number | null;
}): string {
  const code = signalMeetCode(input.urlCode, input.title);
  if (code) return failureKey(code, input.title);
  if (isMeetAppSource(input.source)) {
    return `app:${input.source}:${input.micSession ?? 'na'}`;
  }
  return failureKey(null, input.title);
}

/** A Meet app window (its "title" is the app's name), not a browser tab. */
export function isMeetAppSource(source: string | null | undefined): boolean {
  return source === 'proc' || source === 'bundle';
}

/**
 * A mic gap shorter than this keeps a Meet app's mic session: a probe that
 * answered null / false, or the mic released while muted, is still the same
 * meeting.
 */
export const APP_MIC_GAP_MS = 10 * 60_000;

export interface AppMicSession { id: number; lastHeldAt: number }

/**
 * One step of a Meet app's mic session, per signal. The id is the first
 * micHeldSince seen; it is kept while the mic comes back within `gapMs` of
 * when it was last seen held. Only after the mic was not held for `gapMs`
 * or more does a new id start (or, with the mic still not held, none).
 */
export function appMicSession(
  prev: AppMicSession | null,
  micHeldSince: number | null | undefined,
  now: number,
  gapMs: number = APP_MIC_GAP_MS,
): AppMicSession | null {
  if (micHeldSince == null) {
    return prev && now - prev.lastHeldAt < gapMs ? prev : null;
  }
  if (prev && micHeldSince - prev.lastHeldAt < gapMs) return { id: prev.id, lastHeldAt: now };
  return { id: micHeldSince, lastHeldAt: now };
}

/**
 * May START_FAILURE_MAX failures give up on this key until the Meet is left?
 * Only a key that names one meeting for sure (room: / title:). A Meet app
 * key (app:*, a mic session or none) can span back-to-back meetings while
 * the app stays open, so giving up on it would leave the next meeting
 * unrecorded: it never gives up, it backs off (startFailureBackoffMs) and
 * keeps trying until the Meet is left.
 */
export function failureKeyCapped(key: string): boolean {
  return !key.startsWith('app:');
}

export const START_FAILURE_MAX = 3;

/** Record one more failure; notify only on the first. */
export function noteStartFailure(prev: StartFailureRecord | undefined, now: number): { rec: StartFailureRecord; notify: boolean } {
  const count = (prev?.count ?? 0) + 1;
  return { rec: { count, lastAt: now }, notify: count === 1 };
}

/**
 * May this meeting be started again? Only this meeting is held back — other
 * Meets start normally. Within the cooldown after a failure: 'cooldown'.
 * After START_FAILURE_MAX failures: 'blocked' until the user leaves the
 * meeting (the record is dropped when the Meet signal drops).
 */
export function startFailureGate(rec: StartFailureRecord | undefined, now: number, cooldownMs: number, capped = true): 'allow' | 'cooldown' | 'blocked' {
  if (!rec) return 'allow';
  if (capped && rec.count >= START_FAILURE_MAX) return 'blocked';
  return now - rec.lastAt < startFailureBackoffMs(rec.count, cooldownMs) ? 'cooldown' : 'allow';
}

/** The longest an uncapped key waits between attempts (startFailureBackoffMs). */
export const START_FAILURE_BACKOFF_MAX_MS = 30 * 60_000;

/**
 * How long after its last failure a meeting waits before the next attempt.
 * Up to START_FAILURE_MAX failures: the cooldown. A key that never gives up
 * (failureKeyCapped false) then backs off — the cooldown doubled per further
 * failure (3, 6, 12, 24 min…), at most START_FAILURE_BACKOFF_MAX_MS — so a
 * call it cannot record is not retried every few minutes for its whole length.
 */
export function startFailureBackoffMs(count: number, cooldownMs: number): number {
  const extra = Math.max(0, count - START_FAILURE_MAX);
  return Math.min(cooldownMs * 2 ** Math.min(extra, 20), Math.max(cooldownMs, START_FAILURE_BACKOFF_MAX_MS));
}

/**
 * Would an auto start of this Meet be refused right now because of its own
 * failed starts? True for a room blocked by a failed calendar-event start,
 * and for a meeting cooling down or given up on (startFailureGate) — the
 * path an ad-hoc Meet takes. Back-to-back switching asks this so it never
 * stops a running recording to hand over to a Meet that will not start.
 */
export function startHeldByFailures(roomBlocked: boolean, gate: 'allow' | 'cooldown' | 'blocked'): boolean {
  return roomBlocked || gate !== 'allow';
}
