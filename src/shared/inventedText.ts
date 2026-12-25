// Is a transcript what somebody said, or what the transcriber made of noise?
// Asked only about a recording that is quiet on average and was transcribed
// because something stood out in it (@shared/heardSound). Out of noise whisper
// writes the same line again and again. Pure.

import { parseTranscript } from './noteTranscript';

/** Which channel the sound was on. The other one may be dead, and a dead
 *  channel gets invented lines beside a perfectly good transcript. */
export type HeardOn = 'mic' | 'system';

export interface Repeated {
  /** How often the most frequent line is there… */
  times: number;
  /** …of how many. */
  lines: number;
}

export interface Read extends Repeated {
  /** What there is beside that channel: lines of words that are there once,
   *  of how many, on the other channel. Room mode has no other: its own. */
  beside: { once: number; lines: number };
}

// Real recordings (2026-12-25): 1-14 % in the four of this kind that hold
// speech, 67 % in the one that does not.
const INVENTED_SHARE = 0.3;
const INVENTED_TIMES = 5;
// …but not when somebody was talking beside it. Read off 241 real recordings
// (2026-12-25), channels of ten lines or more: of 40 with next to no sound, 39
// have at most 7 % of such lines (the other one is faint speech); of 381 with a
// minute of sound or more, 372 have at least half. The one made of noise: 15 %.
const TALK_SHARE = 0.5;
/** Half of a handful says nothing. */
const TALK_LINES = 10;

const MIC_LABEL = /^(Me\??|Room·\d+|Unsure)$/;
// speakers.log: post-meet.sh keeps one line of five or more in a row, and
// says how many there were. Uncounted, 377 of them would be one good line.
const COLLAPSED = /^repeat-collapse (mic|system) \S+ (\d+) identical lines .*?“(.*)”\s*$/;

/** Not words: [silence], (music), a subtitle credit in brackets. */
const TAG = /\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】/g;

const same = (text: string): string => text.toLowerCase().replace(/[\s\p{P}]/gu, '') || text.trim();

export function mostRepeated(transcript: string, o: {
  on: HeardOn;
  /** Room mode: every line is the microphone's, whatever its label. */
  room: boolean;
  speakersLog?: string;
}): Read {
  const all = parseTranscript(transcript).lines;
  const on = (channel: HeardOn): typeof all => (o.room ? all : all.filter((l) => MIC_LABEL.test(l.label) === (channel === 'mic')));
  const count = (said: typeof all, channel: HeardOn): { lines: number; times: Map<string, number> } => {
    const times = new Map<string, number>();
    let lines = 0;
    const add = (text: string, n: number): void => { lines += n; times.set(same(text), (times.get(same(text)) ?? 0) + n); };
    for (const l of said) add(l.text, 1);
    for (const row of (o.speakersLog ?? '').split('\n')) {
      const m = COLLAPSED.exec(row);
      if (m && m[1] === channel) add(m[3], Number(m[2]) - 1);
    }
    return { lines, times };
  };
  const own = count(on(o.on).length ? on(o.on) : all, o.on);
  const other: HeardOn = o.on === 'mic' ? 'system' : 'mic';
  const beside = o.room ? own : count(on(other), other);
  const words = new Set(all.filter((l) => /[\p{L}\p{N}]/u.test(l.text.replace(TAG, ''))).map((l) => same(l.text)));
  return {
    times: Math.max(0, ...own.times.values()), lines: own.lines,
    beside: { once: [...beside.times].filter(([text, n]) => n === 1 && words.has(text)).length, lines: beside.lines },
  };
}

/** One line over and over, whatever there is beside it. */
export function isOneLine(r: Repeated): boolean {
  return r.times >= INVENTED_TIMES && r.times >= r.lines * INVENTED_SHARE;
}

export function isInvented(r: Read): boolean {
  return isOneLine(r) && !(r.beside.once >= TALK_LINES && r.beside.once >= r.beside.lines * TALK_SHARE);
}
