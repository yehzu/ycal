// summary.md as Notes shows it: split into its sections, with the action
// table read as rows. Nothing here rewrites the file; a part that can't be
// read as a section or a table is kept as plain markdown, never dropped.
//
// Pure; tested by tests/notes-markdown/check.mjs.

export type SectionKey =
  | 'summary' | 'decisions' | 'actions' | 'speakers' | 'questions' | 'followups'
  | 'other';

export interface NoteSection {
  key: SectionKey;
  /** Heading level; 0 = text before the first heading. */
  level: number;
  /** Heading text as written ('' at level 0). */
  head: string;
  body: string;
}

/** Same words, same order of precedence as notesStore's parseSummaryMarkdown. */
export function sectionKeyOf(head: string): SectionKey {
  const h = head.toLowerCase();
  if (/tl;?dr|summary|摘要|重點/.test(h)) return 'summary';
  if (/decision|決議|決定/.test(h)) return 'decisions';
  if (/action|待辦|行動/.test(h)) return 'actions';
  if (/open question|未解|懸而|open issue/.test(h)) return 'questions';
  if (/follow|後續|下一步/.test(h)) return 'followups';
  if (/speaker mapping|speaker map|講者/.test(h)) return 'speakers';
  return 'other';
}

/** Every line, with the heading it is (none inside a code fence). */
function withHeadings(md: string): Array<{ line: string; h: { level: number; head: string } | null }> {
  let fence: string | null = null;
  return md.split(/\r?\n/).map((line) => {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
    }
    const h = !fence && !f ? line.match(/^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/) : null;
    return { line, h: h && { level: h[1].length, head: h[2] } };
  });
}

/**
 * The note's sections, in order. Sections are the headings of one level, the
 * one with the most kinds of known ones: a heading above it is a title, even
 * "# Meeting summary: Weekly". A deeper heading inside a known section
 * (`### Q1` under `## Decisions`) stays in that section's body. A second
 * section of a kind already seen is 'other': it is shown as written.
 */
export function splitSections(md: string): NoteSection[] {
  const out: NoteSection[] = [];
  const seen = new Set<SectionKey>();
  let cur: NoteSection | null = null;
  let lines: string[] = [];
  const flush = (): void => {
    if (cur) cur.body = lines.join('\n').replace(/^\s*\n/, '').trimEnd();
    if (cur && (cur.level > 0 || cur.body.trim())) out.push(cur);
    lines = [];
  };
  cur = { key: 'other', level: 0, head: '', body: '' };
  const all = withHeadings(md);
  const kinds = [1, 2, 3, 4, 5, 6].map((n) => new Set(all.flatMap(({ h }) => (h?.level === n && sectionKeyOf(h.head) !== 'other' ? [sectionKeyOf(h.head)] : []))).size);
  const level = kinds.indexOf(Math.max(...kinds)) + 1;
  for (const { line, h } of all) {
    if (h && !(cur.key !== 'other' && h.level > cur.level)) {
      flush();
      let key = h.level < level ? 'other' : sectionKeyOf(h.head);
      if (key !== 'other' && seen.has(key)) key = 'other';
      seen.add(key);
      cur = { key, level: h.level, head: h.head, body: '' };
    } else {
      lines.push(line);
    }
  }
  flush();
  return out;
}

/**
 * How a note opens: `open` is read at once — what the file says before its
 * first known section, and the summary — and `folded` is one line each until
 * clicked, in the file's order. The action section stays among those, to mark
 * the place of everybody else's items. Not shown: the speaker mapping (the
 * names are on the transcript) and a bare title line (the page has the title).
 */
export function arrangeNote(sections: readonly NoteSection[]): { open: NoteSection[]; folded: NoteSection[] } {
  const known = sections.findIndex((s) => s.key !== 'other');
  const isOpen = (s: NoteSection, i: number): boolean => s.key === 'summary' || (s.key === 'other' && (known < 0 || i < known));
  return {
    open: sections.filter((s, i) => isOpen(s, i) && (s.key !== 'other' || known < 0 || !!s.body.trim())),
    folded: sections.filter((s, i) => !isOpen(s, i) && s.key !== 'speakers'),
  };
}

/** How many things a section lists: its top-level list items, else its table's rows; null for prose. */
export function itemCount(md: string): number | null {
  let fence = false;
  const lines = md.split(/\r?\n/).filter((l) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.test(l);
    if (f) fence = !fence;
    return !f && !fence;
  });
  const items = lines.filter((l) => /^ ?(?:[-*+]|\d+[.)])\s+\S/.test(l) && !/^ ?(?:[-*] *){3,}$/.test(l)).length;
  if (items) return items;
  const sep = lines.findIndex((l, i) => i > 0 && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && !!cells(l) && !!cells(lines[i - 1]));
  if (sep < 0) return null;
  let end = sep + 1;
  while (end < lines.length && cells(lines[end])) end++;
  return end - sep - 1;
}

// ── the action table ──────────────────────────────────────────────────────

export interface ActionRow { owner: string | null; text: string; due: string | null }

/** `| a | b \| c |` → ['a', 'b | c']; null when the line is no table row. */
function cells(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith('|')) return null;
  const out = t.replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/);
  return out.map((c) => c.replace(/\\\|/g, '|').trim());
}

const none = (s: string | undefined): string | null =>
  (!s || /^[—–-]+$/.test(s) ? null : s);

const OWNER = /^(owner|who|assignee|負責人|負責)$/i;
const WHAT = /^(what|action|actions|action item|item|task|事項|內容|待辦|行動)$/i;
const DUE = /^(due|due date|deadline|when|期限|時程|截止|截止日)$/i;
const bare = (s: string): string => s.replace(/[*_`]/g, '').trim();

/**
 * An action section's body as rows plus the text around the table, or null
 * when it holds no single table with an Owner and a What column — it is then
 * shown as written.
 */
export function readActionTable(body: string): { before: string; rows: ActionRow[]; after: string } | null {
  const lines = body.split(/\r?\n/);
  const isSep = (l: string | undefined): boolean => {
    const c = l === undefined ? null : cells(l);
    return !!c && c.length > 0 && c.every((x) => /^:?-+:?$/.test(x));
  };
  const at = lines.findIndex((l, i) => !!cells(l) && isSep(lines[i + 1]));
  if (at < 0) return null;
  let end = at + 2;
  while (end < lines.length && cells(lines[end])) end++;
  if (lines.slice(end).some((l) => isSep(l))) return null;   // a second table
  const head = cells(lines[at])!.map(bare);
  const o = head.findIndex((h) => OWNER.test(h));
  const w = head.findIndex((h) => WHAT.test(h));
  const d = head.findIndex((h) => DUE.test(h));
  if (o < 0 || w < 0) return null;
  const rows: ActionRow[] = [];
  for (const line of lines.slice(at + 2, end)) {
    const c = cells(line)!;
    // A column this view has no place for stays with the text.
    const extra = head.flatMap((h, i) => (i !== o && i !== w && i !== d && none(c[i]) ? [`${h}: ${c[i]}`] : []));
    const text = [none(c[w]), ...extra].filter(Boolean).join(' · ');
    if (text) rows.push({ owner: none(c[o]), text, due: d < 0 ? null : none(c[d]) });
  }
  return { before: lines.slice(0, at).join('\n').trim(), rows, after: lines.slice(end).join('\n').trim() };
}

// ── word fixes ────────────────────────────────────────────────────────────

export interface TextFix { heard: string; correct: string }

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replace every `heard` with its `correct`. Safe to run on text that is
 * already right ("Lin" → "Linda" leaves "Linda" alone), never inside a longer
 * ASCII word, never inside a link's address.
 */
export function applyTextFixes(text: string, fixes: readonly TextFix[] | undefined): string {
  let out = text;
  for (const { heard, correct } of fixes ?? []) {
    if (!heard || heard === correct) continue;
    const word = (s: string): string =>
      (/^\w/.test(s) ? '(?<![A-Za-z0-9_])' : '') + esc(s) + (/\w$/.test(s) ? '(?![A-Za-z0-9_])' : '');
    const keep = ['\\]\\([^)\\s]*\\)', 'https?:\\/\\/[^\\s)>]+', ...(correct ? [word(correct)] : [])];
    out = out.replace(new RegExp(`(${keep.join('|')})|${word(heard)}`, 'g'), (m, k?: string) => (k !== undefined ? m : correct));
  }
  return out;
}

/** `fixes` with `more` added; a later fix of the same word replaces the earlier one. */
export function addTextFixes(fixes: readonly TextFix[] | undefined, more: readonly TextFix[]): TextFix[] {
  const m = new Map<string, TextFix>();
  for (const f of [...(fixes ?? []), ...more]) {
    if (!f.heard || f.heard === f.correct) continue;
    m.delete(f.heard);
    m.set(f.heard, { heard: f.heard, correct: f.correct });
  }
  return [...m.values()];
}

// ── the user's own version of a section ───────────────────────────────────
//
// It lives in the overlay's `summary` / `decisions` lists, which older builds
// show too, so an edited section is stored as such a list: one entry per
// top-level bullet, its nested lines kept inside the entry. Text that is not
// one plain bullet list is a single entry.

export function sectionToList(md: string): string[] {
  const text = md.replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const items: string[][] = [];
  for (const line of text.split('\n')) {
    const b = line.match(/^[-*+] +(.*)$/);
    if (b) items.push([b[1]]);
    else if (items.length && (/^\s/.test(line) || !line.trim())) items[items.length - 1].push(line.replace(/^(?: {2}|\t)/, ''));
    else return [text];
  }
  return items.length > 1 ? items.map((i) => i.join('\n').trimEnd()) : [text];
}

export function listToSection(list: readonly string[]): string {
  if (list.length === 1) return list[0];
  return list.map((s) => '- ' + s.split('\n').map((l, i) => (i && l.trim() ? '  ' + l : l)).join('\n')).join('\n');
}

/**
 * Is this stored list only a copy of the summary's own? As is, or with any of
 * the fixes made: both sides are compared with all of them made.
 */
export function isCopyOf(list: readonly string[], base: readonly string[], fixes: readonly TextFix[]): boolean {
  if (list.length !== base.length) return false;
  // How older builds replaced: everywhere, inside longer words too.
  const raw = (s: string): string => fixes.reduce((x, f) => (f.heard ? x.split(f.heard).join(f.correct) : x), s);
  return list.every((s, i) => s.trim() === base[i].trim()
    || applyTextFixes(s, fixes).trim() === applyTextFixes(base[i], fixes).trim()
    || s.trim() === raw(base[i]).trim());
}
