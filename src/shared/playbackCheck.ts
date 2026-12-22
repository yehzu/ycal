// `ycal recordings check-playback`: which `Me` lines of one recording are the
// loudspeakers, as a before / after list to read. diarize.py writes the
// report (--playback-report); this words it. Pure.

export interface PlaybackLine {
  off: number;               // ms, transcript time
  dur: number;
  text: string;
  like: number | null;       // how much the line sounds like the user; null = too short to tell
  to: string;                // the label it gets: SPKn, Other, or Me (sounds like the user: stays)
  remote: string;            // what the remote side was saying at that moment
}
export interface PlaybackReport { version: number; me: number; lines: PlaybackLine[] }

export interface PlaybackCheck { me: number; checked: PlaybackLine[]; tooShort: PlaybackLine[]; kept: PlaybackLine[] }

export function sortPlaybackLines(r: PlaybackReport): PlaybackCheck {
  const moved = r.lines.filter((l) => l.to !== 'Me');
  return {
    me: r.me,
    checked: moved.filter((l) => l.like !== null),
    tooShort: moved.filter((l) => l.like === null),
    kept: r.lines.filter((l) => l.to === 'Me'),
  };
}

const clock = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const cell = (s: string, max = 120): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return (chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : one).replace(/\|/g, '\\|');
};

/** Markdown. `names`: the note's name for a transcript label, where it has one. */
export function renderPlaybackCheck(title: string, c: PlaybackCheck, names: ReadonlyMap<string, string> = new Map()): string {
  const who = (label: string): string => {
    const name = names.get(label);
    return name && name !== label ? `${name} (${label})` : label;
  };
  const table = (rows: PlaybackLine[]): string[] => [
    '| Time | Line now under Me | Would go to | Said online at that moment |', '| --- | --- | --- | --- |',
    ...rows.map((l) => `| ${clock(l.off)} | ${cell(l.text)} | ${cell(who(l.to))} | ${cell(l.remote) || '—'} |`),
  ];
  const n = c.checked.length + c.tooShort.length;
  const out = [`# ${title}`, '', n
    ? `${n} of ${c.me} "Me" lines are the loudspeakers and would go to the remote speaker. Nothing was changed.`
    : `None of the ${c.me} "Me" lines would change.`];
  if (c.checked.length) out.push('', `## Checked: the line does not sound like you (${c.checked.length})`, '', ...table(c.checked));
  if (c.tooShort.length) {
    out.push('', `## Too short to check on its own (${c.tooShort.length})`, '',
      'Under 1.5 s. These follow the voice they were grouped with; please judge them yourself.', '', ...table(c.tooShort));
  }
  if (c.kept.length) {
    out.push('', `## Stays Me: grouped with the loudspeakers, but sounds like you (${c.kept.length})`, '',
      ...c.kept.map((l) => `- ${clock(l.off)} ${cell(l.text)}`));
  }
  return out.join('\n');
}
