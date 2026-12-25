// Did anybody speak in a finished recording? Asked before a recording is set
// aside as silent. Pure.
//
// The average level of the whole file cannot say: a meeting in a big room, the
// microphone far away, is mostly room noise around -50 dB with speech standing
// 10-20 dB out of it, and averages -45 (two real meetings were dropped for 0.3
// and 0.7 dB, 2026-12-09). Speech is known by standing out from the noise
// around it, and by how long it does that in all.

import type { HeardOn, Repeated } from './inventedText';

/** One reading per this many milliseconds, per channel. */
export const LEVEL_WINDOW_MS = 100;
/** The noise floor is read afresh this often: anybody speaking pauses within
 *  it, while a fan that starts half-way is a new floor soon, not a voice. */
const FLOOR_WINDOW = 15_000 / LEVEL_WINDOW_MS;
const FLOOR_PERCENTILE = 0.1;
/** This far above the floor is sound… */
const ABOVE_FLOOR_DB = 10;
/** …if it is not under this: a click in digital silence stands out too. */
const FAINTEST_DB = -50;
/** Under this much sound there is nothing to write down. Measured on 260 real
 *  recordings (2026-12-25): clips of a stuck capture have up to 21 s, the
 *  quietest meeting with a usable transcript 38 s. Between them, one at 30 s
 *  whose transcript was mostly invented: this lets that kind through. */
const ENOUGH_SEC = 25;
/** In a long recording also this share of it, so the coughs and doors of an
 *  empty room do not add up to a meeting over an hour or two (that same
 *  meeting: 4.5 %). */
const ENOUGH_SHARE = 0.02;

/** Seconds in which something stood out from the noise, for one channel. */
export function heardSeconds(levels: number[]): number {
  let n = 0;
  for (let i = 0; i < levels.length; i += FLOOR_WINDOW) {
    const part = levels.slice(i, i + FLOOR_WINDOW);
    // The last, shorter piece borrows from the one before it.
    const around = part.length < FLOOR_WINDOW ? levels.slice(-FLOOR_WINDOW) : part;
    const floor = [...around].sort((a, b) => a - b)[Math.floor(FLOOR_PERCENTILE * around.length)];
    const from = Math.max(FAINTEST_DB, floor + ABOVE_FLOOR_DB);
    for (const db of part) if (db >= from) n++;
  }
  return (n * LEVEL_WINDOW_MS) / 1000;
}

export interface HeardSound {
  /** Of the channel with more of it. */
  heardSec: number;
  /** That channel. */
  on: HeardOn;
  durationSec: number;
}

export function heardIn(channels: number[][]): HeardSound {
  const [mic = 0, system = 0] = channels.map(heardSeconds);
  return {
    heardSec: Math.max(mic, system),
    on: system > mic ? 'system' : 'mic',
    durationSec: (Math.max(0, ...channels.map((c) => c.length)) * LEVEL_WINDOW_MS) / 1000,
  };
}

/** Enough to be worth transcribing? */
export function enoughSound(s: HeardSound): boolean {
  return s.heardSec >= Math.max(ENOUGH_SEC, s.durationSec * ENOUGH_SHARE);
}

/** Kept beside a recording that was set aside (`<base>.no-sound.json`), so the
 *  app can still say so when the recorder has long forgotten it. */
export interface NoSound {
  at: number;
  /** How long the recording ran, by the clock. */
  ranSec: number;
  /** Null when it could not be measured. */
  heardSec: number | null;
  /** Something was heard, but its transcript was one line over and over
   *  (@shared/inventedText). */
  repeated?: Repeated;
}

/** Shown for a recording that has no transcript, from here or another Mac. */
export function showsNoSound<T extends { noSound?: NoSound; hasTranscript: boolean }>(r: T): r is T & { noSound: NoSound } {
  return !!r.noSound && !r.hasTranscript;
}

/** "71 min", for the text beside it. */
export const ranFor = (n: NoSound): string => (n.ranSec < 90 ? `${Math.round(n.ranSec)} s` : `${Math.round(n.ranSec / 60)} min`);

/** Why there is no note, for the note itself, its row and the popover. */
export function whyNoSound(n: NoSound): { title: string; text: string } {
  return n.repeated
    ? { title: 'Nothing usable was heard, so there is no note and nothing was uploaded.',
      text: `The transcript of these ${ranFor(n)} was the same line over and over (${n.repeated.times} of ${n.repeated.lines}), as noise gives.` }
    : { title: 'Judged silent, so it was not transcribed or uploaded.',
      text: `yCal recorded for ${ranFor(n)} and heard next to nobody speak.` };
}
