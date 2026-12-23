// Whose action item is it? Notes keeps only the user's own to-dos open; the
// rest are listed. The Owner cell is free text the summary wrote, so the rule
// is narrow: the user, or somebody else — anything unsure is somebody else.
//
// The user is:
//   1. "Me" / "我" (with or without brackets or a note after it: "我（小羅）");
//   2. a signed-in account's full name, its given name, or the part of its
//      address before the @; or a name in Settings' "Names that mean me";
//   3. a speaker label ([SPK4]) whose speaker is the user: by voice, by the
//      name the user gave, or by the summary's own speaker mapping;
//   4. one of several owners, when the cell names the user among them, a list
//      in brackets included: "Everyone (including Ann, me)", "所有成員（含我）";
//   5. an item the user added and left without an owner (0.8.76's "+ action").
// A given name alone does not count while the note has somebody else with the
// same one. "Me?" is the transcriber's own doubt, so it doesn't either.
//
// Pure; tested by tests/notes-markdown/check.mjs.

import type { NoteSpeaker } from './types';

export interface MeIdentity {
  accounts: ReadonlyArray<{ name: string | null; email: string }>;
  /** Settings → Recording: other names the user goes by in notes. */
  aliases: readonly string[];
}

type Speaker = Pick<NoteSpeaker, 'id' | 'label' | 'name'> & { voice?: NoteSpeaker['voice'] };

export interface OwnerContext {
  me: MeIdentity;
  /** The note's speakers under the names shown now. */
  speakers: readonly Speaker[];
  /** Speakers the user renamed by hand (overlay `speakerNames`). */
  manualNames?: Readonly<Record<string, string>>;
  /** The user's name in the recording's own context (MeetingNote.meName). */
  meName?: string;
  /** Every Owner cell of the note. */
  owners: ReadonlyArray<string | null>;
}

export interface OwnerGroup<T> { key: string; title: string; mine: boolean; items: T[] }

const norm = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
/** Without markdown marks, outer brackets and trailing remarks: "**我（小羅）**" → "我". */
const plain = (s: string): string => s
  .replace(/[*`]/g, '')
  .replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g, '')   // _Ann_, not robin_vale
  .replace(/[（(][^（()）]*[)）]/g, ' ')
  .replace(/\s+/g, ' ').trim()
  .replace(/^\[([^[\]]*)\]$/, '$1').trim();

/** The people one Owner cell names. Separators inside a remark don't count. */
export function ownerParts(owner: string): string[] {
  return plain(owner)
    .split(/\s*[/／、,，;；&＆+＋]\s*|\s+(?:and|和|與|跟)\s+/i)
    .map((p) => plain(p)).filter(Boolean);
}

/** Who a bracketed list names; any other remark in brackets is only a remark. */
const included = (owner: string): string[] =>
  [...owner.matchAll(/[（(]\s*(?:包含|含|including\b)\s*[:：]?([^（()）]*)[)）]/gi)].flatMap((m) => ownerParts(m[1]));

const LABEL = /^(?:S\d+·)?(?:SPK\s*\d+|Room·\d+|Other|Me|Unsure)$/i;
const sameLabel = (a: string, b: string): boolean => a.replace(/\s+/g, '').toLowerCase() === b.replace(/\s+/g, '').toLowerCase();

/** Notes names a merged note's speakers "Robin Vale (part 2)". */
const unpart = (s: string): string => s.replace(/ \(part \d+\)$/, '');
const isSelfWord = (s: string): boolean => /^(me|我)$/i.test(s);
const givenOf = (full: string): string | null => {
  const w = full.trim().split(/\s+/);
  return w.length > 1 ? w.slice(0, -1).join(' ') : null;
};

export function ownerRules(ctx: OwnerContext): { isMine: (owner: string | null) => boolean; group: (owner: string | null) => { key: string; title: string } } {
  const full = new Set<string>();
  const given = new Set<string>();
  for (const a of [...ctx.me.accounts, { name: ctx.meName ?? null }]) {
    if (a.name?.trim()) {
      full.add(norm(a.name));
      const g = givenOf(a.name);
      if (g) given.add(norm(g));
    }
  }
  // An address that is only the given name says no more than the given name.
  for (const a of ctx.me.accounts) {
    const local = norm(a.email.split('@')[0]);
    if (local && !given.has(local)) full.add(local);
  }
  for (const x of ctx.me.aliases) if (x.trim()) full.add(norm(plain(x) || x));

  // Somebody else in this note who shares the user's given name.
  const names = [...ctx.speakers.map((s) => unpart(s.name)), ...ctx.owners.flatMap((o) => (o ? ownerParts(o) : []))].map(norm);
  const shared = new Set([...given].filter((g) => names.some((n) => n.startsWith(g + ' ') && !full.has(n))));
  const isMyName = (s: string): boolean => {
    const n = norm(s);
    return isSelfWord(n) || full.has(n) || (given.has(n) && !shared.has(n));
  };

  const speakerOf = (part: string): Speaker | undefined =>
    (LABEL.test(part) ? ctx.speakers.find((s) => sameLabel(s.label, part)) : undefined);
  const isMe = (part: string): boolean => {
    const sp = speakerOf(part);
    const manual = sp && ctx.manualNames?.[sp.id];
    if (manual) return isMyName(manual);   // also of "Me": somebody else at the user's mic
    if (isMyName(part) || /^S\d+·Me$/i.test(part)) return true;
    if (!sp) return false;
    if (sp.voice?.status === 'auto') return sp.voice.owner === true;
    return isMyName(unpart(sp.name));
  };
  /** A label whose speaker has a real name reads as that name. */
  const named = (part: string): string => {
    const sp = speakerOf(part);
    return sp && !/^(speaker \d+|room \d+|other speaker|unsure)\b/i.test(sp.name) && !sameLabel(sp.name, sp.label) ? sp.name : part;
  };

  return {
    isMine: (owner) => !!owner && [...ownerParts(owner), ...included(owner)].some(isMe),
    group: (owner) => {
      const parts = owner ? ownerParts(owner).map(named) : [];
      if (!parts.length) return { key: owner?.trim() ? norm(owner) : '', title: owner?.trim() || 'Unassigned' };
      const label = parts.length === 1 && parts[0] === plain(owner!) && LABEL.test(parts[0]);
      return { key: parts.map(norm).join(' / '), title: label ? `[${parts[0]}]` : parts.join(' / ') };
    },
  };
}

/** Added with "+ action": its id is the time of the click. The summary's own are "a-3" / "r-3". */
const isAddedByHand = (it: { id?: string }): boolean => /^a\d{10,}$/.test(it.id ?? '');

/** The user's items first, then everybody else in order of first appearance. */
export function groupByOwner<T extends { id?: string; owner: string | null }>(items: readonly T[], ctx: Omit<OwnerContext, 'owners'>): OwnerGroup<T>[] {
  const rules = ownerRules({ ...ctx, owners: items.map((i) => i.owner) });
  const mine: OwnerGroup<T> = { key: 'me', title: 'Me', mine: true, items: [] };
  const others = new Map<string, OwnerGroup<T>>();
  for (const it of items) {
    if (rules.isMine(it.owner) || (!it.owner?.trim() && isAddedByHand(it))) { mine.items.push(it); continue; }
    const g = rules.group(it.owner);
    const at = others.get(g.key);
    if (at) at.items.push(it);
    else others.set(g.key, { ...g, mine: false, items: [it] });
  }
  return [...(mine.items.length ? [mine] : []), ...others.values()];
}
