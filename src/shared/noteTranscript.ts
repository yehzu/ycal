// How a transcript.txt becomes numbered lines and flagged terms — the ids the
// Notes overlay's corrections are keyed by (`segHtml.g12` = the 12th spoken
// line, `resolvedTermIds: ['t-3']` = the 4th flagged term). notesStore builds
// the note from these; a merge (@shared/mergeEdits) moves corrections from a
// segment's line numbers to the merged transcript's. Both must count lines
// the same way, so there is one parser. Pure.

import type { GlossaryEntry, NoteTerm } from './types';
import { GAP_LINE_RE } from './continuousRecording';
import { REMOVED_LINES_MARK } from './playbackCheck';

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Notes' id for the nth (1-based) spoken line of a transcript. */
export const segIdOf = (n: number): string => 'g' + n;

/** The line number behind a segment id, or null for anything else. */
export function segNumber(id: string): number | null {
  const m = /^g([1-9]\d*)$/.exec(id);
  return m ? +m[1] : null;
}

/** Is this the transcript of a merged note? Its first line says so (MERGED_SPEAKER_NOTE). */
export const isMergedTranscript = (text: string): boolean => text.startsWith('[merged transcript of ');

export interface RawLine { t: number; label: string; text: string; }

export function parseTranscript(text: string): { lines: RawLine[]; labels: string[] } {
  const lines: RawLine[] = [];
  const labels: string[] = [];
  const re = /^\[(\d+):(\d+)(?::(\d+))?\]\s*([^:]+?):\s*(.*)$/;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    // A merged transcript's `[gap HH:MM–HH:MM]` marker (recordingMerge.ts):
    // not speech, and not a continuation of the line above it.
    if (GAP_LINE_RE.test(line) || isMergedTranscript(line) || line.startsWith(REMOVED_LINES_MARK)) continue;
    const m = line.match(re);
    if (!m) {
      // Continuation of the previous speaker's turn (wrapped line).
      if (lines.length) lines[lines.length - 1].text += ' ' + line.trim();
      continue;
    }
    const h = m[3] ? +m[1] : 0;
    const mm = m[3] ? +m[2] : +m[1];
    const ss = m[3] ? +m[3] : +m[2];
    const t = h * 3600 + mm * 60 + ss;
    const label = m[4].trim();
    const body = m[5].trim();
    if (!labels.includes(label)) labels.push(label);
    lines.push({ t, label, text: body });
  }
  return { lines, labels };
}

// Markdown-fallback path: a flagged term is any glossary alias still
// present verbatim in the transcript (a known mis-hearing that the
// substitution pass didn't catch, or that predates the glossary entry).
export function deriveTermsFromGlossary(
  transcript: string, entries: GlossaryEntry[],
): NoteTerm[] {
  const lc = transcript.toLowerCase();
  const out: NoteTerm[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    for (const alias of e.aliases) {
      const a = alias.trim();
      if (!a || seen.has(a.toLowerCase())) continue;
      const ascii = /^[\x00-\x7F]+$/.test(a);
      const re = new RegExp(ascii ? `\\b${escapeRegex(a.toLowerCase())}\\b` : escapeRegex(a.toLowerCase()));
      if (!re.test(lc)) continue;
      seen.add(a.toLowerCase());
      out.push({
        id: 't-' + out.length,
        heard: a,
        suggestion: e.canonical,
        type: e.category === 'person' ? 'name' : e.category === 'company' ? 'org' : e.category,
      });
    }
  }
  return out;
}

/** The flagged terms of a note.json; ids are positions in that very list. */
export function termsFromNoteJson(
  terms: ReadonlyArray<{ heard?: string; suggestion?: string | null; type?: string }> | undefined,
  lookup: (heard: string) => string | null = () => null,
): NoteTerm[] {
  return (terms ?? [])
    .map((t, i) => ({
      id: 't-' + i,
      heard: (t.heard || '').trim(),
      suggestion: (t.suggestion && t.suggestion.trim()) || lookup(t.heard || ''),
      type: t.type || 'term',
    }))
    .filter((t) => t.heard);
}
