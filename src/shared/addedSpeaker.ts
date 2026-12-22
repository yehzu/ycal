// A speaker the user adds to a note: somebody the transcript has no label for
// (a colleague whose lines came out as "Me"), given lines one by one in Notes.
//
// Stored in the Notes overlay with the fields a reassigned line always had —
// `segSpeakers.<line>` = the speaker's id, `speakerNames.<id>` = the name — so
// it merges per key and syncs like every other correction. Only the id is new:
// `sp-new-<hash of the name>`, the same on every Mac, so two Macs adding the
// same person add one speaker. An older build shows such a line as "Unknown".
//
// Pure.

import type { NoteOverlay, NoteSpeaker } from './types';

const PREFIX = 'sp-new-';
/** Longest name, in characters: it is a menu row and a transcript label. */
export const ADDED_NAME_MAX = 60;
const norm = (name: string): string => name.normalize('NFKC').replace(/\s+/g, ' ').trim();

export const isAddedSpeaker = (id: string): boolean => id.startsWith(PREFIX);

function hash(s: string): number {   // FNV-1a over UTF-16 units
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * The speaker a typed name stands for: one the note already shows (by name or
 * transcript label), else a new id. `isNew` = the name has to be stored too.
 */
export function speakerForName(
  typed: string, shown: ReadonlyArray<Pick<NoteSpeaker, 'id' | 'name' | 'label'>>, names: Record<string, string> = {},
): { id: string; name: string; isNew: boolean } | null {
  const name = [...norm(typed)].slice(0, ADDED_NAME_MAX).join('').trim();
  if (!name) return null;
  const key = name.toLowerCase();
  const known = shown.find((s) => norm(s.name).toLowerCase() === key) ?? shown.find((s) => s.label.toLowerCase() === key);
  if (known) return { id: known.id, name: known.name, isNew: false };
  // The id a name gives may be taken: that speaker was renamed since.
  for (let n = 1; ; n++) {
    const id = PREFIX + hash(n === 1 ? key : `${key}#${n}`).toString(16).padStart(8, '0');
    if (names[id] === undefined || norm(names[id]).toLowerCase() === key) return { id, name, isNew: true };
  }
}

/** The speakers the user added that still have a line, in order of their first line. */
export function addedSpeakers(overlay: NoteOverlay | undefined, segIds: readonly string[]): Array<{ id: string; name: string; hue: number }> {
  const who = overlay?.segSpeakers ?? {};
  const ids = [...new Set(segIds.map((g) => who[g]).filter((id): id is string => !!id && isAddedSpeaker(id)))];
  return ids.map((id) => ({ id, name: overlay?.speakerNames?.[id] ?? 'Unnamed speaker', hue: hash(id) % 360 }));
}

/** The label such a speaker's lines carry in the text a summary reads: the name, kept to one `label:` token. */
export const addedLabel = (name: string): string => norm(name.replace(/[:[\]\r\n]/g, ' ')) || 'Unnamed speaker';

/** What a summary is told about those labels; empty when the user added nobody. */
export function addedSpeakersText(names: readonly string[]): string[] {
  if (!names.length) return [];
  return ['', 'Lines the user gave to somebody by hand carry that person\'s name as the label (FIXED: use the names as written, never map these labels to anyone else):',
    ...names.map((n) => (/^(unsure|unknown)$/i.test(n) ? `- [${n}] — the user could not tell who spoke: attribute these lines to nobody` : `- [${n}]`))];
}
