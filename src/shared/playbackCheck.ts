// `ycal recordings check-playback`: which mic lines of one recording are the
// loudspeakers, and what would become of them, as a list to read. diarize.py writes the
// report (--playback-report); this words it. Pure.

export interface PlaybackLine {
  off: number;               // ms, transcript time
  dur: number;
  text: string;
  like: number | null;       // how much the line sounds like the user; null = too short to tell
  /** Why it stays `Me` although it lies under a loudspeaker voice; null = it is playback. */
  keep: 'own' | 'short' | 'nobody' | null;
  to: string | null;         // the remote speaker at that moment
  remote: string;            // what the remote side was saying at that moment
  was: 'Me' | 'Me?';         // its label without recorderRelabelPlayback
  remove: boolean;           // the loudspeakers beyond doubt: taken out; otherwise it would read `Me?`
}
export interface PlaybackReport { version: number; me: number; lines: PlaybackLine[] }

/** The transcript's first line when lines were taken out of it (diarize.py): how many, and which file has them. Not speech. */
export const REMOVED_LINES_MARK = '[loudspeaker lines left out: ';
/** … and what post-meet.sh writes above the summary of such a transcript. */
export const REMOVED_LINES_NOTICE = '> Loudspeaker lines left out: ';

/** What those lines of a transcript say, for Notes: one entry per recording (a merged transcript has several). */
export interface RemovedLines { count: number; file: string }
export function removedLinesIn(transcript: string): RemovedLines[] {
  const out: RemovedLines[] = [];
  for (const line of transcript.split(/\r?\n/)) {
    if (!line.startsWith(REMOVED_LINES_MARK)) continue;
    const m = /^(\d+) — kept in (.+\.removed\.txt) on /.exec(line.slice(REMOVED_LINES_MARK.length));
    if (m) out.push({ count: +m[1], file: m[2] });
  }
  return out;
}

/** `changes`: every line that would change, as this list was before `removed` / `doubtful` told them apart. */
export interface PlaybackCheck { me: number; changes: PlaybackLine[]; removed: PlaybackLine[]; doubtful: PlaybackLine[]; tooShort: PlaybackLine[]; nobody: PlaybackLine[]; own: PlaybackLine[] }

export function sortPlaybackLines(r: PlaybackReport): PlaybackCheck {
  const by = (keep: PlaybackLine['keep']): PlaybackLine[] => r.lines.filter((l) => l.keep === keep);
  // A [Me?] line that is not proven stays as it is: nothing to list.
  const removed = by(null).filter((l) => l.remove);
  const doubtful = by(null).filter((l) => !l.remove && l.was === 'Me');
  return { me: r.me, changes: by(null).filter((l) => l.remove || l.was === 'Me'), removed, doubtful, tooShort: by('short'), nobody: by('nobody'), own: by('own') };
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

/** Transcript label → the name Notes shows: one the user gave (the overlay's `speakerNames`) beats the voice's and the summary's. */
export const namesByLabel = (speakers: ReadonlyArray<{ id: string; label: string; name: string }>, given: Record<string, string> = {}): Map<string, string> =>
  new Map(speakers.map((s) => [s.label, given[s.id] || s.name]));

/** Markdown. `names`: the note's name for a transcript label, where it has one. */
export function renderPlaybackCheck(title: string, c: PlaybackCheck, names: ReadonlyMap<string, string> = new Map()): string {
  const who = (label: string): string => {
    const name = names.get(label);
    return name && name !== label ? `${name} (${label})` : label;
  };
  const table = (rows: PlaybackLine[], to: string): string[] => [
    `| Time | Line from your microphone | ${to} | Said online at that moment |`, '| --- | --- | --- | --- |',
    ...rows.map((l) => `| ${clock(l.off)} | ${cell(l.text)} | ${l.to ? cell(who(l.to)) : '—'} | ${cell(l.remote) || '—'} |`),
  ];
  const [gone, maybe] = [c.removed.length, c.doubtful.length];
  const out = [`# ${title}`, '', gone + maybe
    ? `Lines your microphone picked up from the loudspeakers: ${gone} would be taken out of the transcript, ${maybe} of the ${c.me} "Me" lines would become "Me?". Nothing was changed.`
    : `None of the ${c.me} "Me" lines would change.`];
  if (gone) out.push('', `## Would be taken out (${gone})`, '', ...table(c.removed, 'Voice playing then'));
  if (maybe) out.push('', `## Would become Me? (${maybe})`, '', 'Probably the loudspeakers, not certain enough to take out.', '', ...table(c.doubtful, 'Voice playing then'));
  if (c.tooShort.length) {
    out.push('', `## Stays Me, not checked (${c.tooShort.length})`, '',
      'Probably the loudspeakers too, but too short (under 1.5 s) to tell from your voice.', '', ...table(c.tooShort, 'Probably'));
  }
  const list = (rows: PlaybackLine[], why: string): void => {
    if (rows.length) out.push('', `## Stays Me: ${why} (${rows.length})`, '', ...rows.map((l) => `- ${clock(l.off)} ${cell(l.text)}`));
  };
  list(c.own, 'grouped with the loudspeakers, but sounds like you');
  list(c.nobody, 'nobody online was speaking at that moment');
  return out.join('\n');
}
