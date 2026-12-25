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

// Real recordings (2026-12-25): 1-14 % in the four of this kind that hold
// speech, 67 % in the one that does not.
const INVENTED_SHARE = 0.3;
const INVENTED_TIMES = 5;

const MIC_LABEL = /^(Me\??|Room·\d+|Unsure)$/;
// speakers.log: post-meet.sh keeps one line of five or more in a row, and
// says how many there were. Uncounted, 377 of them would be one good line.
const COLLAPSED = /^repeat-collapse (mic|system) \S+ (\d+) identical lines .*?“(.*)”\s*$/;

const same = (text: string): string => text.toLowerCase().replace(/[\s\p{P}]/gu, '') || text.trim();

export function mostRepeated(transcript: string, o: {
  on: HeardOn;
  /** Room mode: every line is the microphone's, whatever its label. */
  room: boolean;
  speakersLog?: string;
}): Repeated {
  const all = parseTranscript(transcript).lines;
  const own = o.room ? all : all.filter((l) => MIC_LABEL.test(l.label) === (o.on === 'mic'));
  const count = new Map<string, number>();
  let lines = 0;
  const add = (text: string, n: number): void => { lines += n; count.set(same(text), (count.get(same(text)) ?? 0) + n); };
  for (const l of own.length ? own : all) add(l.text, 1);
  for (const row of (o.speakersLog ?? '').split('\n')) {
    const m = COLLAPSED.exec(row);
    if (m && m[1] === o.on) add(m[3], Number(m[2]) - 1);
  }
  return { times: Math.max(0, ...count.values()), lines };
}

export function isInvented(r: Repeated): boolean {
  return r.times >= INVENTED_TIMES && r.times >= r.lines * INVENTED_SHARE;
}
