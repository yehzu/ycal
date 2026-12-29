// Transcript times of recordings with holes in them — pure.
//
// Recordings up to 0.8.80 are missing 10-20 % of the sound: the microphone
// was read too late and whole packets were lost. The packets that are there
// kept their real time, but a decoder plays them back to back, so everything
// measured on the decoded sound (whisper's stamps, the diarizer's turns) comes
// out early, 6-9 minutes per hour. Decoded second `t` is in packet number
// `t * rate / 1024`, and that packet says when it really was. The loss is
// uneven: one factor for the whole file would be up to minutes off.
//
// Only the stamps change. Notes keys the user's corrections by line number, so
// a line more or less would put them on somebody else's words.

export const PACKET_SAMPLES = 1024;
/** Under this, a recording's stamps are left alone: they are whole seconds. */
export const MIN_SHIFT_SEC = 2;
/**
 * What packet times can be believed. One wrong time would move every line after
 * it, so past these none is moved. In the 771 recordings there were by
 * 2026-12-23 a packet is at most 10.5 s after the one before it, never earlier,
 * and no moment is early by more than 0.29 of the sound.
 */
const MAX_STEP_SEC = 15, MAX_BACK_SEC = 1, MAX_SHIFT_OF_SOUND = 0.5;

export interface PacketTimes { rate: number; pts: number[] }

/** `ffprobe -show_entries stream=sample_rate:packet=pts_time -of csv` → the packets' times. null = can't be read. */
export function parsePacketTimes(csv: string): PacketTimes | null {
  let rate = 0;
  const pts: number[] = [];
  for (const line of csv.split('\n')) {
    const [kind, value] = line.trim().split(',');
    if (kind === 'stream') rate = Number(value) || rate;
    else if (kind === 'packet' && value && value !== 'N/A' && Number.isFinite(Number(value))) pts.push(Number(value));
  }
  return rate > 0 && pts.length > 1 ? { rate, pts } : null;
}

/** Packets left once the cuts (real time) are out: what the gap-cut copy was made from. */
export function withoutCuts(p: PacketTimes, cuts: ReadonlyArray<{ start: number; end: number }>): PacketTimes {
  return { rate: p.rate, pts: p.pts.filter((t) => !cuts.some((c) => t >= c.start && t <= c.end)) };
}

export interface TimeMap {
  /** Decoded second → second of the recording. Never runs backwards. */
  real(t: number): number;
  /** The other way round: the last packet that had begun by then. */
  decoded(r: number): number;
  /** Seconds of sound in the file, and the time it covers. */
  audioSec: number;
  wallSec: number;
  /** The most any moment is early. */
  maxShiftSec: number;
  /** Some packet's time can't be right: nothing may be moved by this. */
  implausible: boolean;
}

export function timeMap(p: PacketTimes): TimeMap {
  const u = PACKET_SAMPLES / p.rate, first = p.pts[0];
  // Voice processing writes stamps that jitter back and forth.
  const at: number[] = [];
  let high = 0, maxShiftSec = 0, implausible = false;
  for (let i = 0; i < p.pts.length; i++) {
    const t = p.pts[i] - first;
    if (t - high > MAX_STEP_SEC || high - t > MAX_BACK_SEC) implausible = true;
    high = Math.max(high, t);
    at.push(high);
    maxShiftSec = Math.max(maxShiftSec, high - i * u);
  }
  if (maxShiftSec > at.length * u * MAX_SHIFT_OF_SOUND) implausible = true;
  const real = (t: number): number => {
    const x = Math.max(0, t) / u, i = Math.min(Math.floor(x), at.length - 1);
    // Past the last packet, time goes on as usual.
    return at[i] + (x - i) * u;
  };
  const decoded = (r: number): number => {
    let lo = 0, hi = at.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid] <= r) lo = mid + 1; else hi = mid; }
    const i = Math.max(0, lo - 1);
    return (i + (i === at.length - 1 ? Math.max(0, r - at[i]) / u : Math.min(1, Math.max(0, r - at[i]) / u))) * u;
  };
  return { real, decoded, audioSec: at.length * u, wallSec: high + u, maxShiftSec, implausible };
}

/**
 * Decoded second (the index) → the second a line that starts there gets. Down,
 * never up: a click should land just before the sentence, not in it. Under a
 * second's difference is the packets' jitter: the stamp stays. Never backwards.
 */
function realSeconds(map: TimeMap, upTo: number): number[] {
  const out: number[] = [];
  for (let t = 0; t <= upTo; t++) {
    const r = map.real(t);
    out.push(Math.max(out[t - 1] ?? 0, Math.abs(r - t) < 1 ? t : Math.floor(r)));
  }
  return out;
}

const STAMP_RE = /^\[(\d+):(\d+)(?::(\d+))?\]/;
const pad2 = (n: number): string => String(n).padStart(2, '0');
const secondsOf = (m: RegExpExecArray): number => (m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2]);

/** The second each stamped line starts with, in order. `[gap HH:MM–HH:MM]` is a time of day, not a stamp. */
export function stampsOf(text: string): number[] {
  return text.split('\n').flatMap((l) => { const m = STAMP_RE.exec(l); return m ? [secondsOf(m)] : []; });
}

/** The text with its stamps replaced one by one; every other byte stays. */
export function withStamps(text: string, stamps: ReadonlyArray<number>): string {
  let n = 0;
  const out = text.split('\n').map((l) => {
    const m = STAMP_RE.exec(l);
    if (!m) return l;
    const s = stamps[n++];
    if (s === undefined) throw new Error('fewer times than lines');
    // As the line had it: [75:12] stays minutes, [1:15:12] stays hours.
    const stamp = m[3] ? `${pad2(Math.floor(s / 3600)).slice(m[1].length === 1 && s < 36000 ? 1 : 0)}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`
      : `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
    return `[${stamp}]${l.slice(m[0].length)}`;
  });
  if (n !== stamps.length) throw new Error('more times than lines');
  return out.join('\n');
}

/** Everything but the stamps: equal before and after, or the change is not made. */
export const withoutStamps = (text: string): string => text.split('\n').map((l) => l.replace(STAMP_RE, '[]')).join('\n');

/**
 * `<base>.times.json`, beside a transcript whose stamps were moved to the
 * recording's time: line by line what whisper's clock said (`decoded`) and
 * what stands there now (`real`). It is what undoes it, what the voice tools
 * read (they work on decoded sound), and what keeps a second run from adding
 * the shift again.
 */
export interface TimesRecord { version: 1; how: 'transcribed' | 'corrected'; at: string; decoded: number[]; real: number[] }

export function parseTimesRecord(json: string | null): TimesRecord | null {
  try {
    const x = JSON.parse(json ?? '') as TimesRecord;
    const ok = (a: unknown): boolean => Array.isArray(a) && a.every((n) => Number.isInteger(n));
    return x?.version === 1 && ok(x.decoded) && ok(x.real) && x.decoded.length === x.real.length ? x : null;
  } catch { return null; }
}

export const sameTimes = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Are these stamps the recording's time already? Told by the stamps, not by the file being there: a transcript made again since is not. */
export const isRealTime = (text: string, rec: TimesRecord | null): boolean => rec !== null && sameTimes(stampsOf(text), rec.real);

/** The transcript on whisper's clock, for what listens to the decoded sound. */
export const onDecodedClock = (text: string, rec: TimesRecord | null): string => (isRealTime(text, rec) ? withStamps(text, rec!.decoded) : text);

/** A text on the clock of the decoded sound, moved to the recording's: the transcript, or the lines left out of it. Only the stamps change, or it throws. */
export function moved(text: string, map: TimeMap): { text: string; decoded: number[]; real: number[] } {
  const decoded = stampsOf(text), seconds = realSeconds(map, decoded.reduce((a, b) => Math.max(a, b), 0)), real = decoded.map((t) => seconds[t]);
  const out = withStamps(text, real);
  if (withoutStamps(out) !== withoutStamps(text)) throw new Error('more than the times would change');
  return { text: out, decoded, real };
}

export type Verdict =
  | { kind: 'fix'; text: string; record: TimesRecord; lastShiftSec: number; maxShiftSec: number }
  | { kind: 'fine'; why: 'no-shift' | 'done' | 'no-lines' }
  | { kind: 'skip'; why: 'merged' | 'gap-cut' | 'not-this-audio' | 'out-of-order' | 'implausible-packet-times' };

/** What to do with one transcript and the packets of the recording it was made from. */
export function judgeTranscript(text: string, map: TimeMap, opts: { record: TimesRecord | null; at: string; gapCut?: boolean; how?: TimesRecord['how'] }): Verdict {
  if (text.startsWith('[merged transcript of ')) return { kind: 'skip', why: 'merged' };
  const decoded = stampsOf(text);
  if (decoded.length === 0) return { kind: 'fine', why: 'no-lines' };
  if (isRealTime(text, opts.record)) return { kind: 'fine', why: 'done' };
  if (map.maxShiftSec < MIN_SHIFT_SEC) return { kind: 'fine', why: 'no-shift' };
  if (map.implausible) return { kind: 'skip', why: 'implausible-packet-times' };
  // A bare [gap …] line is what a gap cut leaves, also on a Mac without its gaps.json;
  // the one for missing system audio says so and moves nothing.
  if (opts.gapCut || /^\[gap [^\]\n]*\][ \t\r]*$/m.test(text)) return { kind: 'skip', why: 'gap-cut' };
  if (decoded.some((t, i) => i > 0 && t < decoded[i - 1])) return { kind: 'skip', why: 'out-of-order' };
  // Words after the last sound: made from another recording, or moved already.
  if (decoded[decoded.length - 1] > map.audioSec + 5) return { kind: 'skip', why: 'not-this-audio' };
  const { text: fixed, real } = moved(text, map);
  if (sameTimes(real, decoded)) return { kind: 'fine', why: 'no-shift' };
  const last = decoded.length - 1;
  return { kind: 'fix', text: fixed, lastShiftSec: real[last] - decoded[last], maxShiftSec: map.maxShiftSec,
    record: { version: 1, how: opts.how ?? 'corrected', at: opts.at, decoded, real } };
}

/** One line per decoded second, its real second: what post-meet.sh moves a fresh transcript's stamps with. null = nothing to move, or nothing to go by. */
export function secondsTable(map: TimeMap): string | null {
  if (map.maxShiftSec < MIN_SHIFT_SEC || map.implausible) return null;
  return realSeconds(map, Math.ceil(map.audioSec) + 60).join('\n') + '\n';
}
