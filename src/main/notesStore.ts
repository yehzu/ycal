// yCal — meeting notes store (the Notes view's backend).
//
// Turns the recording archive into the structured `MeetingNote` the
// editorial Notes view renders. Sources, in priority order:
//
//   • note.json   — the structured note emitted by post-meet.sh's claude
//                   step (summary / decisions / actions / speaker map /
//                   flagged terms). Preferred when present.
//   • summary.md  — the human markdown note. Parsed deterministically into
//                   the same shape when note.json is absent (every
//                   recording made before this feature shipped).
//   • transcript.txt — `[MM:SS] Label: text` lines → timed speaker
//                   segments. Always the spine; speakers come from the
//                   diarization labels (Me / Other / SPK1…).
//   • glossary    — supplies canonical spellings for flagged terms and,
//                   in the markdown-fallback path, derives the flagged
//                   terms themselves (any alias still present in the
//                   transcript is a thing worth confirming).
//   • meta.json   — title + timing (cached locally; no Drive round-trip).
//
// The base note is read-only. User corrections (status, inline edits,
// speaker renames, resolved terms, highlights) live in a cloudStore
// overlay — `meeting-notes.json`, keyed by eventId — and are merged over
// the base in the renderer (mirroring the design's localStorage model).
// That split is deliberate: reprocessing a recording regenerates the base
// note without ever clobbering the user's corrections.

import { REMOVED_LINES_NOTICE, removedLinesIn } from '@shared/playbackCheck';
import { AUDIO_NOTICES } from '@shared/systemAudioGap';
import { noSoundOf, noSoundPath } from './soundCheck';
import { isMeetImportTake } from './meetImport';
import { markMeetImportDeclined } from './meetImportDrive';
import { MEET_IMPORT_ORIGIN } from '@shared/meetImport';
import { eventIdSeparator } from '@shared/recordingName';
import { recordingDurationSec, transcriptEndSec } from '@shared/recordingDuration';
import { isAdhocRecordingId } from '@shared/noteEvent';
import { accountsFileReadable } from './tokenStore';
import { demoNote, demoNotes, isDemoMode } from './demoData';
import { parseIntentGuesses } from '@shared/intents';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import type {
  GlossaryEntry,
  MeetingNote,
  MeetingNoteSummary,
  NoteAction,
  NoteSegment,
  NoteSpeaker, NoteSpeakerVoice,
  NoteStatus,
  NoteTerm,
} from '@shared/types';
import { dropMeetingVoices, voicesForMeeting } from './voiceprintStore';
import { resolveSpeakerName, speakerIdOf, type MeetingVoices } from '@shared/voiceprint';
import { deleteNoteOverlay } from './notesOverlayStore';
import { getEffectiveEntries, getGlossary } from './glossary';
import {
  listAllMeetingArchives,
  fetchMeetingArtifact,
  fetchMeetingNoteSidecar,
  findAccountForArchive,
  readCachedMeta,
  fetchArchiveMeta,
  archivedElsewhere,
  archivedNow,
  forgetCached,
  recordedSince,
  fromThisMac,
  archiveOwner,
  removeArchived,
  type ArchivedNow,
  type OwnTakes,
  cachedArchivePath,
  archivedTranscriptName,
} from './meetingArchive';
import { mergedNoteOfAnother } from './mergeSync';
import { syncDrive } from './mergeSyncDrive';
import { textHash } from './textHash';
import { deleteLocalRecording, listRecentRecordings, mergedNoteThere, recordingsDir, splitHintOf, stillGoing, uploadRunning } from './meetRecorder';
import { awaitsOwnSummary } from './summaryRetrySweep';
import { betterNoteTake, hasMergeRecords, hiddenEventIds, isMergedRecord, mergeAwareDuration, mergedSummaryMissing, ownTranscripts, supersededTakes, takesOutside } from './recordingMerge';
import { lastParts, splitEvents, splitOf } from './recordingSplit';
import { mergedParts } from './mergeEditsStore';
import { type MergeMark, mergesSeen } from '@shared/noteMerge';
import { peekDeviceId } from './device';
import { deriveTermsFromGlossary, escapeHtml, escapeRegex, parseTranscript, segIdOf, termsFromNoteJson, type RawLine } from '@shared/noteTranscript';


// Speaker accent hues — shared lightness/chroma in the CSS, only hue
// varies, so the roster reads as one editorial family (matches the
// design's NT_SPK_COLORS oklch palette).
const SPEAKER_HUES = [248, 150, 44, 312, 86, 200, 24, 170, 270, 110];

// ── small text helpers ─────────────────────────────────────────────────

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

// Turn a raw transcript label into a friendly default display name.
function prettyLabel(label: string, meName: string | null): string {
  const l = label.trim();
  if (/^me$/i.test(l)) return meName || 'Me';
  if (/^other$/i.test(l)) return 'Other speaker';
  // Me / Other of one recording in a merged note (@shared/mergeEdits).
  const part = l.match(/^S(\d+)·(Me|Other)$/);
  if (part) return `${prettyLabel(part[2], meName)} (part ${part[1]})`;
  const spk = l.match(/^spk\s*(\d+)$/i);
  if (spk) return `Speaker ${spk[1]}`;
  const room = l.match(/^Room·(\d+)$/);   // somebody else in the user's room
  if (room) return `Room ${room[1]}`;
  return l;
}

// Shared with voiceprintStore, which maps a renamed speaker id back to its label.
const labelId = speakerIdOf;

// ── filename / timing ───────────────────────────────────────────────────

// Recording filename shape: `<YYYY-MM-DD_HHMM>__<safe-title>__<eventId>`.
function parseBaseName(
  baseName: string,
): { startedAt: number | null; title: string | null } {
  const first = baseName.indexOf('__');
  const last = eventIdSeparator(baseName);
  let title: string | null = null;
  if (first >= 0 && last > first) {
    title = baseName.slice(first + 2, last).replace(/-+/g, ' ').trim() || null;
  }
  let startedAt: number | null = null;
  const stamp = (first >= 0 ? baseName.slice(0, first) : baseName)
    .match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})$/);
  if (stamp) {
    const [, y, mo, d, h, mi] = stamp;
    const dt = new Date(+y, +mo - 1, +d, +h, +mi);
    if (!Number.isNaN(dt.getTime())) startedAt = dt.getTime();
  }
  return { startedAt, title };
}

/** A take's title: the real one its context.json holds, else what the filename kept of it (letters and digits only: 金叔讀書會 is just "meeting" there). */
function takeTitle(audioFile: string, fromName: string | null): string | null {
  try {
    const ctx = JSON.parse(fs.readFileSync(audioFile.replace(/\.m4a$/, '.context.json'), 'utf8')) as { title?: unknown };
    if (typeof ctx.title === 'string' && ctx.title.trim()) return ctx.title.trim();
  } catch { /* none */ }
  return fromName;
}

function localDateStr(ms: number | null): string {
  const d = ms ? new Date(ms) : new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Stable hue (0–360) fingerprinted from the eventId — meetings rarely
// carry a usable calendar color this far from the loaded window, so we
// derive a consistent accent from the id instead.
function stableHue(eventId: string): number {
  let h = 0;
  for (let i = 0; i < eventId.length; i++) {
    h = (h * 31 + eventId.charCodeAt(i)) >>> 0;
  }
  return h % 360;
}

// ── transcript parsing ──────────────────────────────────────────────────

function buildSpeakers(
  labels: string[],
  speakerMap: Record<string, string>,
  meName: string | null,
  voices: MeetingVoices | null = null,
): NoteSpeaker[] {
  return labels.map((label, i) => {
    const claude = speakerMap[label] || speakerMap[label.toUpperCase()] || null;
    // 記住講者的聲音: an auto voice match beats Claude's guess; a candidate
    // never names anyone. (A manual rename beats both — it is applied over
    // this in the renderer from the overlay.)
    const match = voices?.matches[label] ?? null;
    const { name: resolved, source } = resolveSpeakerName({ voice: match, claude, ownerName: meName });
    const name = resolved || prettyLabel(label, meName);
    const isUnmapped = !resolved && /^(spk\s*\d+|room·\d+|other|unsure)$/i.test(label.trim());
    const voice: NoteSpeakerVoice | undefined = match
      ? { status: match.status, name: match.owner ? (meName || 'Me') : match.name, personId: match.personId, score: match.score, ...(match.owner ? { owner: true } : {}) }
      : undefined;
    return {
      id: labelId(label),
      label,
      name,
      initials: initialsOf(name),
      role: source === 'voice' && match?.owner ? 'Me' : isUnmapped ? 'Unidentified' : null,
      hue: SPEAKER_HUES[i % SPEAKER_HUES.length],
      ...(voice ? { voice } : {}),
    };
  });
}

// ── flagged-term wrapping ───────────────────────────────────────────────

function glossaryLookup(entries: GlossaryEntry[], heard: string): string | null {
  const h = heard.trim().toLowerCase();
  for (const e of entries) {
    if (e.canonical.toLowerCase() === h) return e.canonical;
    if (e.aliases.some((a) => a.toLowerCase() === h)) return e.canonical;
  }
  return null;
}

/** What the glossary corrects in these texts: its aliases as written, and a flagged word it knows in another case. */
function glossaryFixesFor(texts: string[], terms: NoteTerm[], entries: GlossaryEntry[]): Array<{ heard: string; correct: string }> {
  const all = [
    ...entries.flatMap((e) => e.aliases.map((a) => ({ heard: a, correct: e.canonical }))),
    ...terms.flatMap((t) => { const c = glossaryLookup(entries, t.heard); return c ? [{ heard: t.heard, correct: c }] : []; }),
  ];
  return all.filter((f) => f.heard && f.heard !== f.correct && texts.some((t) => t.includes(f.heard)));
}

// Wrap every flagged `heard` occurrence in a low-confidence span so the
// transcript surfaces it for fixing. Operates on already-escaped text and
// only injects our own markup.
function wrapTerms(escaped: string, terms: NoteTerm[]): string {
  const usable = terms.filter((t) => t.heard.trim());
  if (!usable.length) return escaped;
  const sorted = [...usable].sort((a, b) => b.heard.length - a.heard.length);
  const parts = sorted.map((t) => {
    const e = escapeRegex(escapeHtml(t.heard));
    return /^[\x00-\x7F]+$/.test(t.heard) ? `\\b${e}\\b` : e;
  });
  let re: RegExp;
  try {
    re = new RegExp(`(${parts.join('|')})`, 'gi');
  } catch {
    return escaped;
  }
  return escaped.replace(re, (m) => {
    const t = sorted.find((x) => escapeHtml(x.heard).toLowerCase() === m.toLowerCase());
    if (!t) return m;
    return `<span class="nt-lc" data-term="${t.id}" title="low confidence — heard ‘${m}’">${m}</span>`;
  });
}

// ── summary.md markdown parsing (note.json fallback) ────────────────────

interface ParsedSummary {
  summary: string[];
  decisions: string[];
  actions: Array<{ text: string; owner: string | null }>;
  openQuestions: string[];
  followups: string[];
  speakerMap: Record<string, string>;
}

function splitBullets(body: string): string[] {
  const out: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (m) out.push(m[1].trim());
    else if (out.length === 0 || /[.!?。！？]$/.test(line)) {
      // Prose paragraph (e.g. TL;DR): keep whole lines as points.
      out.push(line);
    } else {
      out[out.length - 1] += ' ' + line;
    }
  }
  return out.filter(Boolean);
}

// TL;DR is prose; split into sentence-ish bullets for the editorial list.
// Sentence boundaries: a CJK terminator (。！？) always closes a sentence,
// but an ASCII `.!?` only does when followed by whitespace or end-of-text.
// Otherwise a period inside an email or domain — `jack.yeh`,
// `GoFreight.cn/.co` — shatters one sentence across several bullets (the
// "weird line breaks" bug). The old regex (`[^.!?。！？]+[.!?。！？]+`) split on
// every dot indiscriminately.
function splitProse(body: string): string[] {
  const joined = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ');
  if (!joined) return [];
  const out: string[] = [];
  let buf = '';
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    buf += ch;
    const cjkEnd = ch === '。' || ch === '！' || ch === '？';
    const next = joined[i + 1];
    const asciiEnd =
      (ch === '.' || ch === '!' || ch === '?') && (next === undefined || /\s/.test(next));
    if (cjkEnd || asciiEnd) {
      const s = buf.trim();
      if (s) out.push(s);
      buf = '';
    }
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

// Parse a decisions section that may be bullet-list OR markdown table.
// Table rows → "decision — explanation" or just "decision".
function parseDecisionsBody(body: string): string[] {
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.some((l) => /^\|[\s:|-]+\|/.test(l))) return splitBullets(body);
  const rows: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('|')) {
      const m = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (m) rows.push(m[1].trim());
      continue;
    }
    const cells = line.split('|').map((c) => c.trim()).filter((_, i, a) => i > 0 && i < a.length - 1);
    if (!cells.length) continue;
    if (cells.every((c) => /^:?-+:?$/.test(c) || !c)) continue; // separator row
    if (/^(決策|decision|decisions)$/i.test(cells[0])) continue; // header row
    const decision = cells[0];
    const explanation = cells[1] && cells[1] !== '—' && cells[1] !== '-' ? cells[1] : '';
    if (!decision) continue;
    rows.push(explanation ? `${decision} — ${explanation}` : decision);
  }
  return rows.length > 0 ? rows : splitBullets(body);
}

function parseActionsTable(body: string): Array<{ text: string; owner: string | null }> {
  const rows: Array<{ text: string; owner: string | null }> = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) {
      // Some models emit "- Owner: do X" instead of a table.
      const dash = line.match(/^[-*]\s+(.*)$/);
      if (dash) rows.push({ text: dash[1].trim(), owner: null });
      continue;
    }
    const cells = line.split('|').map((c) => c.trim());
    // Strip the leading/trailing empties from the pipe split.
    const cols = cells.filter((_, i) => i > 0 && i < cells.length - 1);
    if (cols.length === 0) continue;
    if (/^(owner|what|action|item|task)$/i.test(cols[0])) continue;   // header
    if (cols.every((c) => /^:?-+:?$/.test(c) || c === '')) continue;  // separator
    const owner = cols[0] && cols[0] !== '—' && cols[0] !== '-' ? cols[0] : null;
    const what = cols[1] || cols[0] || '';
    const due = cols[2] && cols[2] !== '—' && cols[2] !== '-' ? cols[2] : '';
    if (!what) continue;
    rows.push({ text: due ? `${what} (due ${due})` : what, owner });
  }
  return rows;
}

function parseSummaryMarkdown(md: string): ParsedSummary {
  const out: ParsedSummary = {
    summary: [], decisions: [], actions: [],
    openQuestions: [], followups: [], speakerMap: {},
  };
  // Split into (heading, body) sections on `#`/`##`/`###` lines.
  const sections: Array<{ head: string; body: string }> = [];
  let cur: { head: string; body: string } | null = null;
  for (const raw of md.split(/\r?\n/)) {
    // post-meet.sh's lines above the note are about the recording, not points of it.
    if ([...AUDIO_NOTICES, REMOVED_LINES_NOTICE].some((x) => raw.startsWith(x))) continue;
    const hm = raw.match(/^#{1,6}\s+(.*)$/);
    if (hm) {
      cur = { head: hm[1].trim(), body: '' };
      sections.push(cur);
    } else if (cur) {
      cur.body += raw + '\n';
    } else {
      // Preamble before any heading → treat as summary prose.
      cur = { head: 'TL;DR', body: raw + '\n' };
      sections.push(cur);
    }
  }
  for (const s of sections) {
    const h = s.head.toLowerCase();
    if (/tl;?dr|summary|摘要|重點/.test(h)) {
      out.summary.push(...splitProse(s.body));
    } else if (/decision|決議|決定/.test(h)) {
      out.decisions.push(...parseDecisionsBody(s.body));
    } else if (/action|action items|待辦|行動/.test(h)) {
      out.actions.push(...parseActionsTable(s.body));
    } else if (/open question|未解|懸而|open issue/.test(h)) {
      out.openQuestions.push(...splitBullets(s.body));
    } else if (/follow|後續|下一步/.test(h)) {
      out.followups.push(...splitBullets(s.body));
    } else if (/speaker mapping|speaker map|講者/.test(h)) {
      for (const b of splitBullets(s.body)) {
        const m = b.match(/\[?(SPK\s*\d+|Room·\d+|Me|Other)\]?\s*[—:-]\s*(.+)$/i);
        if (!m) continue;
        const name = m[2].replace(/\(.*?\)\s*$/, '').trim();
        if (name && !/unmapped|unknown/i.test(name)) out.speakerMap[m[1].trim()] = name;
      }
    }
  }
  return out;
}

// ── note.json (LLM-emitted structured note) ─────────────────────────────

interface NoteJson {
  summary?: string[];
  decisions?: string[];
  actions?: Array<{ text?: string; owner?: string | null }>;
  openQuestions?: string[];
  followups?: string[];
  speakerMap?: Record<string, string>;
  terms?: Array<{ heard?: string; suggestion?: string | null; type?: string }>;
  modelVer?: string;
  intents?: unknown;
}

function parseNoteJson(body: string): NoteJson | null {
  try {
    const j = JSON.parse(body);
    if (j && typeof j === 'object') return j as NoteJson;
  } catch { /* not valid JSON */ }
  return null;
}

// ── pseudo-waveform ─────────────────────────────────────────────────────

// Derive a stable waveform from speech density across the timeline — gives
// the scrubber a shape that loosely tracks the real meeting. Falls back to
// a deterministic envelope when there's no timing to work with.
function peaksFromSegments(lines: RawLine[], durationSec: number, seed: number): number[] {
  const N = 132;
  const out: number[] = [];
  if (durationSec > 0 && lines.length > 0) {
    const buckets = new Array(N).fill(0);
    for (const ln of lines) {
      const idx = Math.min(N - 1, Math.max(0, Math.floor((ln.t / durationSec) * N)));
      buckets[idx] += Math.min(40, ln.text.length) / 40;
    }
    const max = Math.max(0.0001, ...buckets);
    for (let i = 0; i < N; i++) {
      const env = 0.55 + 0.4 * Math.sin(i / 6 + seed) * Math.cos(i / 17);
      out.push(Math.max(0.12, Math.min(1, 0.3 + 0.7 * (buckets[i] / max) * Math.abs(env))));
    }
    return out;
  }
  let s = seed * 9301 + 49297;
  for (let i = 0; i < N; i++) {
    s = (s * 9301 + 49297) % 233280;
    const r = s / 233280;
    const env = 0.55 + 0.4 * Math.sin(i / 6 + seed) * Math.cos(i / 17);
    out.push(Math.max(0.12, Math.min(1, Math.abs(env) * (0.5 + r * 0.7))));
  }
  return out;
}

// ── meeting-cache context.json (me name) ─────────────────────────────────

function readContextMeName(audioFile: string | null): string | null {
  if (!audioFile) return null;
  try {
    const p = audioFile.replace(/\.m4a$/, '.context.json');
    if (!fs.existsSync(p)) return null;
    const ctx = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return ctx?.me?.name || null;
  } catch {
    return null;
  }
}

// ── source resolution ───────────────────────────────────────────────────

interface NoteSources {
  eventId: string;
  accountId: string | null;
  audioFile: string | null;
  transcriptFile: string | null;
  noteFile: string | null;
  summaryFile: string | null;
  startedAt: number | null;
  titleFromName: string | null;
  hasAudio: boolean;
  hasTranscript: boolean;
  hasSummary: boolean;
}

/** The user's own name for a meeting (its context.json), for the voiceprint
 *  owner check. Null when this Mac has no local copy. */
export function ownerNameForNote(eventId: string): string | null {
  return readContextMeName(localSourcesFor(eventId)?.audioFile ?? null);
}

function localSourcesFor(eventId: string): NoteSources | null {
  const recents = listRecentRecordings(500);
  // Pick the LARGEST recording for this event, not the most-recently-
  // modified one. When a meeting was recorded twice under the same event id
  // — e.g. a long capture whose post-process timed out, followed by a short
  // throwaway re-record — the short clip must NOT shadow the real one.
  // Largest audio == the actual meeting (2026-06-05 "Troika cum Yeh": a
  // 4-min, 4 MB re-record was hiding a ~3h, 222 MB capture, so opening the
  // note showed an almost-empty document).
  // A merge's primary beats the event's other takes (betterNoteTake): a
  // larger take the merge left out must not hide the merged note.
  const superseded = supersededTakes(recordingsDir());
  const merges = hasMergeRecords(recordingsDir());
  const rec = recents
    .filter((r) => r.eventId === eventId && !superseded.has(r.baseName))
    .reduce<(typeof recents)[number] | null>((best, r) => (!best || betterNoteTake(r, best, merges) ? r : best), null);
  if (!rec) return null;
  const noteFile = rec.audioFile.replace(/\.m4a$/, '.note.json');
  const { startedAt, title } = parseBaseName(rec.baseName);
  return {
    eventId,
    accountId: null,
    audioFile: rec.audioFile,
    transcriptFile: rec.transcriptFile,
    noteFile: fs.existsSync(noteFile) ? noteFile : null,
    summaryFile: rec.summaryFile,
    startedAt,
    titleFromName: takeTitle(rec.audioFile, title),
    hasAudio: true,
    hasTranscript: rec.hasTranscript,
    hasSummary: rec.hasSummary,
  };
}

function readFileSafe(p: string | null): string | null {
  if (!p) return null;
  try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null; }
  catch { return null; }
}

// ── public API ───────────────────────────────────────────────────────────

// The overlay itself (per-key merge, clocks, tombstones) lives in
// notesOverlayStore; re-exported so callers keep one Notes entry point.
export { applyOverlayOps, getNotesOverlayFile, setNoteOverlay } from './notesOverlayStore';

/** What this Mac has of the event: all its takes, whichever of them the note shows. */
function ownTakes(eventId: string): OwnTakes & { count: number } {
  const recs = listRecentRecordings(Infinity).filter((r) => r.eventId === eventId);
  return {
    count: recs.length,
    audioBytes: recs.map((r) => r.sizeBytes).filter((n) => n > 0),
    transcripts: [...new Set(recs.flatMap((r) => ownTranscripts(r.audioFile)))],
    summaries: recs.map((r) => readFileSafe(r.summaryFile)).filter((t): t is string => t !== null).map(textHash),
  };
}

/** The event's sound files on this Mac, by name, size and part in a merge: another answer later = split, undone, merged or recorded since. */
const soundsHere = (eventId: string): string => listRecentRecordings(Infinity).filter((r) => r.eventId === eventId).map((r) => `${r.baseName} ${r.sizeBytes} ${['merge', 'merged-into'].filter((x) => fs.existsSync(r.audioFile.replace(/\.m4a$/, `.${x}.json`)))}`).sort().join('\n');

// Permanently delete one meeting note across every layer that feeds the
// Notes list, so a deleted (or garbage) recording actually disappears and
// stays gone:
//   1. local recording files in ~/Recordings/yCal + its in-memory status
//   2. the Drive appdata archive + the local meeting-cache
//   3. the correction overlay entry in meeting-notes.json
// Step 1 refuses while the recording is still in flight (returns an error).
//
// Drive holds ONE note per event, shared by all the user's Macs. With a
// recording of its own here, a Mac deletes there only what it can tell is its
// own (archiveOwner): another Mac's note stays, with the edits (`keptOn`), and
// so does one that can't be placed or asked about (`kept` says why;
// `editsKept` = the note is gone, only the edits stay). With no
// recording here the row IS the note on Drive, so that is what goes — again
// only the files that were there when it was looked at (removeArchived).
// `seen` = what the user was looking at: the time of the note on Drive for a row
// that is only there (driveOnly.at), null for one with a recording here. The
// list can be minutes old: a note that came since is not the one they meant.
// `saidLast` = the window said that it is the last part of a split recording.
export async function deleteNote(
  eventId: string, accountId?: string | null, seen?: string | null, saidLast?: boolean,
): Promise<{ ok: boolean; removed: number; driveDeleted: number; keptOn?: string; kept?: string; editsKept?: string; error?: string }> {
  // Deleting a merged note would leave the recordings behind it hidden with
  // nothing left to unmerge.
  const audio = localSourcesFor(eventId)?.audioFile;
  if (audio && isMergedRecord(audio)) {
    return { ok: false, removed: 0, driveDeleted: 0, error: `This note joins several recordings, so it can’t be deleted. Unmerge it first, then delete the ones you don’t want.` };
  }
  const own = ownTakes(eventId);
  const sounds = soundsHere(eventId);
  // They were asked about the note on Drive, not about a recording here.
  if (own.count && typeof seen === 'string') {
    return { ok: false, removed: 0, driveDeleted: 0, error: 'this Mac has a recording of it by now. Have another look, then delete it again' };
  }
  // The recording it was split from goes with the last part, and only when the window said so.
  const unsaid = (): boolean => own.count > 0 && saidLast === false && lastParts(recordingsDir()).has(eventId);
  const last = { ok: false, removed: 0, driveDeleted: 0, error: 'the other part of the recording it was split from is deleted by now. Have another look, then delete it again' };
  if (unsaid()) return last;
  // An upload of ours under way would put the note back.
  const uploading = { ok: false, removed: 0, driveDeleted: 0, error: 'it is being uploaded to Google Drive right now. Try again when that is done' };
  if (uploadRunning(eventId)) return uploading;
  let there: ArchivedNow | null = null, others: string | null = null, kept = '';
  try {
    // Listed before anything is judged: what is written from here on is noticed.
    there = await archivedNow(eventId, accountId ?? null);
    const acct = accountId ?? there?.accountId;
    if ((own.count || seen === null) && acct) {
      const mark = await mergedNoteOfAnother(eventId, acct, { drive: syncDrive, deviceId: peekDeviceId(), now: Date.now, transcriptName: archivedTranscriptName });
      // No mark, or only a claim: the note itself says whether it is a merged one.
      others = mark ? mark.hostname || 'another Mac' : audio ? await mergedNoteThere(eventId, acct, audio) : null;
      const owner = others || !there ? null : await archiveOwner(eventId, there, own);
      if (owner?.known) others = owner.hostname?.replace(/\.local$/, '') || 'another Mac';
      else if (owner) kept = 'it can’t be told which Mac all of it is from';
    }
  } catch (e) { kept = `Drive could not be checked (${e instanceof Error ? e.message : String(e)})`; }
  if (!own.count && !kept) {
    if (others) kept = `it was made on ${others}, and this Mac has no recording of it any more. Have another look, then delete it again`;
    else if (seen && there && recordedSince(there, seen)) kept = 'the note on Drive changed since this list was made. Have another look, then delete it again';
  }
  if (kept && !own.count) return { ok: false, removed: 0, driveDeleted: 0, error: kept };
  // All that can have changed while Drive was asked. Nothing is waited for from here to the delete.
  if (uploadRunning(eventId)) return uploading;
  if (unsaid()) return last;
  const going = stillGoing(eventId);
  if (going) return { ok: false, removed: 0, driveDeleted: 0, error: going };
  if (soundsHere(eventId) !== sounds) return { ok: false, removed: 0, driveDeleted: 0, error: 'its recording on this Mac changed meanwhile. Have another look, then delete it again' };
  const local = deleteLocalRecording(eventId);
  if (!local.ok) {
    return { ok: false, removed: 0, driveDeleted: 0, error: local.error };
  }
  if (others) { forgetCached(eventId); return { ok: true, removed: local.removed, driveDeleted: 0, keptOn: others }; }
  if (kept) return { ok: true, removed: local.removed, driveDeleted: 0, kept };

  if (!there) forgetCached(eventId);
  const res = there ? await removeArchived(eventId, there) : { driveDeleted: 0, changed: false };
  if (res.changed) kept = 'it is being uploaded to right now';
  else if (res.error) kept = `Drive stopped answering (${res.error})`;
  // As long as any of it is there, the edits stay.
  if (kept) return { ok: true, removed: local.removed, driveDeleted: res.driveDeleted, kept };

  // Deleted means deleted: the Meet-recording importer must not bring it back.
  // In the background — it is a Drive round trip per account — and never for
  // an ad-hoc Meet (`meet-…`), which no calendar event carries a recording for.
  if (!isAdhocRecordingId(eventId)) void markMeetImportDeclined(eventId).catch(() => { /* best-effort */ });

  // The edits are the event's, whichever account its note is in.
  try {
    if (await archivedElsewhere(eventId, there?.accountId ?? null)) return { ok: true, removed: local.removed, driveDeleted: res.driveDeleted, kept: 'there is another note of this meeting, in this Google account or in another of yours' };
  } catch (e) {
    return { ok: true, removed: local.removed, driveDeleted: res.driveDeleted, editsKept: `another of your Google accounts could not be checked (${e instanceof Error ? e.message : String(e)})` };
  }

  // An undone split brought the whole recording back meanwhile, and its edits with it.
  if (soundsHere(eventId)) return { ok: true, removed: local.removed, driveDeleted: res.driveDeleted, editsKept: 'there is a recording of it on this Mac again' };

  // Drop the correction overlay so a re-record of the same event id starts
  // clean (and the deleted note doesn't linger as a phantom overlay). The
  // tombstone keeps a peer's stale copy from bringing it back.
  let error: string | undefined;
  try {
    deleteNoteOverlay(eventId);
    // Kept by event, too: left behind, they would keep that meeting from being split into.
    dropMeetingVoices(eventId);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return { ok: true, removed: local.removed, driveDeleted: res.driveDeleted, error };
}

// Build a full structured note for one event. Reads local files first,
// then falls back to the Drive archive. Throws only on truly nothing-found.
//
// `markdown: true` (the Notes window) also brings summary.md along, which for
// a Drive-only note is one more download the first time; without it the
// answer is what it always was (the CLI's `ycal note`).
export async function getNote(
  eventId: string, accountIdHint?: string | null, opts: { markdown?: boolean } = {},
): Promise<MeetingNote> {
  // Dev-only demo data (YCAL_DEMO_DATA, unpackaged only) — never Google.
  if (isDemoMode()) {
    const n = demoNote(eventId);
    if (!n) throw new Error('no note for this event');
    return n;
  }
  let src = localSourcesFor(eventId);
  let accountId = accountIdHint ?? src?.accountId ?? null;

  // Resolve the owning account for Drive fetches when we have no local copy.
  if (!accountId) {
    try { accountId = await findAccountForArchive(eventId); } catch { /* offline */ }
  }

  // Gather raw bodies. Local wins; Drive fills the gaps.
  let transcript = readFileSafe(src?.transcriptFile ?? null);
  // Until a merge's own summary lands, the summary on disk (or Drive) is one
  // recording's: shown under the joined transcript it would read as the
  // meeting's, and an edit of it would later cover the real one.
  const mergedMissing = !!src?.audioFile && mergedSummaryMissing(src.audioFile);
  let noteBody = mergedMissing ? null : readFileSafe(src?.noteFile ?? null);
  let summaryMd = mergedMissing ? null : readFileSafe(src?.summaryFile ?? null);
  // The other way round, unmerged and not summarized yet: Drive's is the merge's.
  const unsummarized = mergedMissing || (!!src?.audioFile && !summaryMd && awaitsOwnSummary(src.audioFile));

  if (!transcript && accountId) {
    try { transcript = readFileSafe(await fetchMeetingArtifact(eventId, accountId, 'transcript')); }
    catch { /* none on Drive */ }
  }
  // An upload still to come: Drive's note.json is older than what is here.
  const driveBehind = !!src?.audioFile && !!summaryMd && fs.existsSync(src.audioFile.replace(/\.m4a$/, '.upload-pending.json'));
  if (!noteBody && accountId && !unsummarized && !driveBehind) {
    noteBody = await fetchMeetingNoteSidecar(eventId, accountId);
  }
  if ((!noteBody || opts.markdown) && !summaryMd && accountId && !unsummarized) {
    try { summaryMd = readFileSafe(await fetchMeetingArtifact(eventId, accountId, 'summary')); }
    catch { /* none on Drive */ }
  }

  // A Drive-only note this Mac has not listed yet has no cached meta — and,
  // with no local take, no filename to fall back on either: ask Drive, or it
  // reads "Untitled meeting" dated today.
  const meta = readCachedMeta(eventId)
    ?? (!src && accountId ? await fetchArchiveMeta(eventId, accountId) : null);
  const meName = readContextMeName(src?.audioFile ?? null);
  const entries = getEffectiveEntries(eventId);

  const { lines, labels } = parseTranscript(transcript || '');
  const linesLeftOut = removedLinesIn(transcript || '');

  const noteJson = noteBody ? parseNoteJson(noteBody) : null;

  // Structured fields — note.json wins, else parse the markdown summary.
  let summary: string[] = [];
  let decisions: string[] = [];
  let actionsRaw: Array<{ text: string; owner: string | null }> = [];
  let openQuestions: string[] = [];
  let followups: string[] = [];
  let speakerMap: Record<string, string> = {};
  let terms: NoteTerm[] = [];
  let source: MeetingNote['source'];

  if (noteJson) {
    summary = (noteJson.summary || []).filter(Boolean);
    decisions = (noteJson.decisions || []).filter(Boolean).flatMap((s) => parseDecisionsBody(s));
    actionsRaw = (noteJson.actions || [])
      .map((a) => ({ text: (a.text || '').trim(), owner: a.owner || null }))
      .filter((a) => a.text);
    openQuestions = (noteJson.openQuestions || []).filter(Boolean);
    followups = (noteJson.followups || []).filter(Boolean);
    speakerMap = noteJson.speakerMap || {};
    terms = termsFromNoteJson(noteJson.terms, (heard) => glossaryLookup(entries, heard));
    source = 'note-json';
  } else if (summaryMd) {
    const parsed = parseSummaryMarkdown(summaryMd);
    summary = parsed.summary;
    decisions = parsed.decisions;
    actionsRaw = parsed.actions;
    openQuestions = parsed.openQuestions;
    followups = parsed.followups;
    speakerMap = parsed.speakerMap;
    terms = deriveTermsFromGlossary(transcript || '', entries);
    source = 'parsed-markdown';
  } else {
    terms = deriveTermsFromGlossary(transcript || '', entries);
    source = 'transcript-only';
  }

  const speakers = buildSpeakers(labels, speakerMap, meName, voicesForMeeting(eventId));
  const actions: NoteAction[] = actionsRaw.map((a, i) => ({
    id: 'a-' + i, text: a.text, owner: a.owner, done: false,
  }));

  const segments: NoteSegment[] = lines.map((ln, i) => ({
    id: segIdOf(i + 1),
    speakerId: labelId(ln.label),
    t: ln.t,
    html: wrapTerms(escapeHtml(ln.text), terms),
  }));

  // Prefer the filename stamp — it's written once at record time and never
  // rewritten, whereas meta.json's startedAt can be clobbered by a reprocess.
  // Fall back to meta (the only source for Drive-only notes), then null.
  const startedAt = src?.startedAt ?? meta?.startedAt ?? null;
  const endsAt = meta?.endsAt ?? null;
  const lastSeg = lines.length ? lines[lines.length - 1].t : 0;
  const durationSec = Math.max(
    lastSeg + 20,
    endsAt && startedAt ? Math.round((endsAt - startedAt) / 1000) : 0,
  );
  const title = (meta?.title || src?.titleFromName || 'Untitled meeting').trim();
  const pendingTermCount = terms.length;
  const noSound = src?.audioFile ? noSoundOf(src.audioFile) : undefined;
  const merged = src?.audioFile ? mergedParts(src.audioFile.replace(/\.m4a$/, '')) : null;
  const outside = merged && src?.audioFile ? takesOutside(src.audioFile) : [];
  const splitHint = src?.audioFile ? splitHintOf(src.audioFile) : null;
  const part = src?.audioFile ? splitOf(recordingsDir(), path.basename(src.audioFile, '.m4a')) : null;
  const other = part && (part.part === 'first' ? part.record.second : part.record);
  const hasTranscript = !!(src?.hasTranscript || transcript);
  const hasSummary = !!((src?.hasSummary && !unsummarized) || summaryMd || noteJson);

  return {
    id: eventId,
    eventId,
    accountId,
    title,
    date: localDateStr(startedAt),
    startedAt,
    durationSec,
    status: pendingTermCount > 0 ? 'raw' : 'review',
    speakerInitials: speakers.slice(0, 4).map((s) => s.initials),
    pendingTermCount,
    stale: false,
    hasAudio: !!src?.hasAudio,
    hasTranscript,
    hasSummary,
    hue: stableHue(eventId),
    audioFile: src?.audioFile ?? null,
    summary,
    decisions,
    actions,
    openQuestions,
    followups,
    speakers,
    segments,
    terms,
    transcribedAt: meta?.startedAt ?? startedAt,
    noteAt: startedAt,
    modelVer: noteJson?.modelVer || (source === 'note-json' ? 'note-json' : 'asr · note'),
    correctedBy: null,
    source,
    ...(opts.markdown && summaryMd?.trim() ? { markdown: summaryMd } : {}),
    ...(opts.markdown ? { glossaryFixes: glossaryFixesFor([...summary, ...decisions, ...actions.map((a) => a.text)], terms, entries) } : {}),
    ...(opts.markdown && meName ? { meName } : {}),
    peaks: peaksFromSegments(lines, durationSec, stableHue(eventId) / 90 + 1),
    ...(noSound ? { noSound } : {}),
    ...(merged ? { merged } : {}),
    ...(splitHint ? { splitHint } : {}),
    ...(part && other ? { splitOther: { eventId: other.eventId, title: other.title, part: part.part } } : {}),
    ...(linesLeftOut.length ? { linesLeftOut } : {}),
    ...(outside.length ? { outside, outsideCount: outside.length } : {}),
    ...(noteJson && parseIntentGuesses(noteJson.intents).length
      ? { intentGuesses: parseIntentGuesses(noteJson.intents) } : {}),
    ...(summary[0] ? { summaryHead: summary[0] } : {}),
    ...((src?.audioFile && isMeetImportTake(src.audioFile)) || meta?.origin === MEET_IMPORT_ORIGIN
      ? { origin: MEET_IMPORT_ORIGIN } : {}),
  };
}

// Lightweight rows for the master list. Merges local recordings (fast,
// on-disk) with the Drive archive (cross-Mac), deduped by eventId. Term
// counts come from a cheap local note.json read when present.
const sortByStart = (a: MeetingNoteSummary, b: MeetingNoteSummary): number =>
  (b.startedAt ?? 0) - (a.startedAt ?? 0);

// Local recordings on this Mac → summary map. Pure disk reads, no network.
function buildLocalNotes(): Map<string, MeetingNoteSummary> {
  const byEvent = new Map<string, MeetingNoteSummary>();
  // Track the winning take per event so the list row mirrors the
  // largest-wins rule in localSourcesFor (betterNoteTake) — otherwise a
  // short throwaway re-record could supply the row while the opened note
  // shows the full capture (or vice-versa), an inconsistency that read as
  // "no recording".
  const winner = new Map<string, { audioFile: string; sizeBytes: number }>();
  const entries = getGlossary().entries;
  let recents: ReturnType<typeof listRecentRecordings> = [];
  try { recents = listRecentRecordings(500); } catch { /* none */ }
  const hidden = supersededTakes(recordingsDir());
  const merges = hasMergeRecords(recordingsDir());
  for (const r of recents) {
    if (!r.eventId) continue;
    // Merged into a calendar event (`ycal recordings merge --into`): the
    // event's row carries the note; files kept, `unmerge` shows it again.
    if (hidden.has(r.baseName)) continue;
    const prev = winner.get(r.eventId);
    if (prev && !betterNoteTake(r, prev, merges)) continue;
    winner.set(r.eventId, r);
    const { startedAt, title } = parseBaseName(r.baseName);
    const meta = readCachedMeta(r.eventId);
    // Filename stamp first (immutable); meta can be clobbered by reprocess.
    const at = startedAt ?? meta?.startedAt ?? r.modifiedAt;
    // r.modifiedAt is the .m4a's own mtime (listRecentRecordings stats the audio file).
    // A merged recording's transcript.txt spans several segments: read its own,
    // plus the takes this list leaves out — each minute counted once
    // (recordingMerge.ts#mergeAwareDuration).
    const merged = mergeAwareDuration(r.audioFile, hidden);
    const tEnd = merged && 'seconds' in merged ? merged.seconds
      : transcriptEndSec(merged ? merged.transcriptText : readFileSafe(r.transcriptFile));
    const durationSec = recordingDurationSec({
      startedAt: at, transcriptEndSec: tEnd, audioMtimeMs: r.modifiedAt,
      metaStartedAt: meta?.startedAt, metaEndsAt: meta?.endsAt, adhoc: isAdhocRecordingId(r.eventId),
    });
    const row = buildLocalSummary(r, meta?.title || takeTitle(r.audioFile, title), at, entries, durationSec);
    if (merges && isMergedRecord(r.audioFile)) {
      const outside = takesOutside(r.audioFile);
      if (outside.length) {
        row.outsideCount = outside.length;
        // So an open note is read again when one appears or gets its transcript.
        for (const o of outside) for (const x of ['m4a', 'transcript.txt']) {
          try { row.updatedAt = Math.max(row.updatedAt ?? 0, fs.statSync(path.join(recordingsDir(), `${o.key}.${x}`)).mtimeMs); } catch { /* absent */ }
        }
      }
    }
    byEvent.set(r.eventId, row);
  }
  for (const [id, part] of splitEvents(recordingsDir())) { const row = byEvent.get(id); if (row?.hasAudio) row.split = part; }
  for (const id of lastParts(recordingsDir())) { const row = byEvent.get(id); if (row?.split) row.splitLast = true; }
  return byEvent;
}

// Fast path: local recordings only, NO network. The Notes view renders this
// immediately so the page paints instantly, then calls listNotes() to merge
// in the cross-Mac Drive archives. Splitting this out is what fixes the
// "Notes page hangs for seconds before anything shows" — the Drive list was
// blocking the whole list behind a multi-account network round-trip.
export function listNotesLocal(): MeetingNoteSummary[] {
  // Dev-only demo data (YCAL_DEMO_DATA, unpackaged only) — never Google.
  if (isDemoMode()) return demoNotes().filter((n) => !(n as { driveOnly?: boolean }).driveOnly);
  return [...buildLocalNotes().values()].sort(sortByStart);
}

// Full list: local ∪ Drive archives, deduped by eventId. Awaits the network.
export async function listNotes(): Promise<MeetingNoteSummary[]> {
  return (await listNotesWithRemote()).notes;
}

// The same list, plus whether every account's Drive archive list was read.
// `remoteComplete: false` = some Drive rows may be missing (offline, a
// token without the scope, …): a caller holding an earlier full list must
// not drop rows on the strength of this one.
//
// Demo mode (YCAL_DEMO_DATA, unpackaged only — never Google) simulates the
// Drive round trip so the two-phase refresh is visible; YCAL_DEMO_DRIVE_FAIL=1
// simulates a failed Drive read (local rows only), =after-first lets the
// first read succeed so there is a full list to keep.
let demoFullReads = 0;
export async function listNotesWithRemote(): Promise<{ notes: MeetingNoteSummary[]; remoteComplete: boolean }> {
  if (isDemoMode()) {
    await new Promise((r) => setTimeout(r, 1500));
    const fail = process.env.YCAL_DEMO_DRIVE_FAIL;
    if (fail === '1' || (fail === 'after-first' && demoFullReads++ > 0)) return { notes: listNotesLocal(), remoteComplete: false };
    return { notes: demoNotes(), remoteComplete: true };
  }
  const byEvent = buildLocalNotes();

  // Drive archives (cross-Mac). Fill gaps + enrich titles. Network —
  // tolerate failure so the list still shows local notes when offline,
  // and say so (remoteComplete) so the renderer keeps what it had.
  // A corrupt accounts file lists no accounts, which must not read as
  // "Drive has nothing" (signed out entirely is a real empty list).
  let remoteComplete = accountsFileReadable();
  let archives: Awaited<ReturnType<typeof listAllMeetingArchives>> = [];
  const marks: Array<{ accountId: string; mark: MergeMark }> = [];
  try {
    archives = await listAllMeetingArchives({
      onAccountError: () => { remoteComplete = false; },
      onMergeFiles: (f, accountId) => { marks.push(...f.marks.map((x) => ({ accountId, mark: x.mark }))); },
    });
  } catch { remoteComplete = false; }
  const glossaryEntries = getGlossary().entries;
  const hiddenMerged = hiddenEventIds(recordingsDir());
  // What another Mac merged.
  const seen = mergesSeen(
    archives.map((a) => ({ eventId: a.eventId, accountId: a.accountId, hasTranscript: a.has.transcript, hasSummary: a.has.summary, transcriptAt: a.transcriptAt ?? null })),
    marks, new Set([...byEvent.keys(), ...hiddenMerged]), peekDeviceId(),
  );
  // All of them: the list itself shows the 500 newest.
  const here = new Set(listRecentRecordings(Infinity).map((r) => r.eventId));
  for (const a of archives) {
    if (hiddenMerged.has(a.eventId) || seen.hidden.has(a.eventId)) continue;
    const existing = byEvent.get(a.eventId);
    const at = a.meta?.startedAt ?? existing?.startedAt ?? (a.modifiedAt ? Date.parse(a.modifiedAt) : null);
    if (existing) {
      // Prefer the Drive meta title when the local filename de-slug was poor.
      if (a.meta?.title) existing.title = a.meta.title;
      existing.accountId = existing.accountId ?? a.accountId;
      existing.hasAudio = existing.hasAudio || a.has.audio;
      existing.hasTranscript = existing.hasTranscript || a.has.transcript;
      existing.hasSummary = existing.hasSummary || a.has.summary;
      const remoteAt = a.modifiedAt ? Date.parse(a.modifiedAt) : NaN;
      if (Number.isFinite(remoteAt)) existing.updatedAt = Math.max(existing.updatedAt ?? 0, remoteAt);
      // The local row measured its own audio; the archive only fills a gap
      // (its meta end is the scheduled stop, not the real one).
      if (!existing.durationSec) existing.durationSec = driveDurationSec(a);
      if (a.meta?.origin === MEET_IMPORT_ORIGIN) existing.origin = MEET_IMPORT_ORIGIN;
      continue;
    }
    // Same status rule as a local row, from the cached copy when this Mac
    // has opened the note before; 'review' (no known pending terms) if not.
    const sig = rowSignals(
      readCachedArchiveText(a.eventId, 'transcript.txt'),
      readCachedArchiveText(a.eventId, 'note.json'),
      glossaryEntries,
      null,
    );
    byEvent.set(a.eventId, {
      id: a.eventId,
      eventId: a.eventId,
      accountId: a.accountId,
      title: (a.meta?.title || 'Untitled meeting').trim(),
      date: localDateStr(at),
      startedAt: at,
      durationSec: driveDurationSec(a),
      status: sig.status,
      updatedAt: a.modifiedAt ? Date.parse(a.modifiedAt) || null : null,
      speakerInitials: sig.speakerInitials,
      pendingTermCount: sig.pendingTermCount,
      stale: false,
      hasAudio: a.has.audio,
      hasTranscript: a.has.transcript,
      hasSummary: a.has.summary,
      hue: stableHue(a.eventId),
      ...(sig.intentGuesses ? { intentGuesses: sig.intentGuesses } : {}),
      ...(sig.summaryHead ? { summaryHead: sig.summaryHead } : {}),
      ...(a.meta?.origin === MEET_IMPORT_ORIGIN ? { origin: MEET_IMPORT_ORIGIN } : {}),
      ...(seen.merged.has(a.eventId) ? { mergedOn: seen.merged.get(a.eventId)! } : {}),
      ...(here.has(a.eventId) ? {} : { driveOnly: {
        ...(a.modifiedAt ? { at: a.modifiedAt } : {}),
        ...(a.meta?.hostname && a.meta.origin !== MEET_IMPORT_ORIGIN && !fromThisMac(a.meta) ? { from: a.meta.hostname.replace(/\.local$/, '') } : {}),
      } }),
    });
  }

  return { notes: [...byEvent.values()].sort((x, y) => (y.startedAt ?? 0) - (x.startedAt ?? 0)), remoteComplete };
}

// Speaker initials + pending-term count + base status for a list row, from
// whatever transcript / note.json text is at hand. Shared by local rows and
// Drive-only rows so the same meeting reads the same status on every Mac.
function rowSignals(
  transcript: string | null,
  noteBody: string | null,
  entries: GlossaryEntry[],
  meName: string | null,
): {
  speakerInitials: string[]; pendingTermCount: number; status: NoteStatus;
  intentGuesses?: string[]; summaryHead?: string;
} {
  let speakerInitials: string[] = [];
  let pendingTermCount = 0;
  let intentGuesses: string[] | undefined;
  let summaryHead: string | undefined;
  if (transcript) {
    const { labels } = parseTranscript(transcript);
    speakerInitials = buildSpeakers(labels, {}, meName).slice(0, 4).map((s) => s.initials);
  }
  if (noteBody) {
    const nj = parseNoteJson(noteBody);
    pendingTermCount = (nj?.terms || []).filter((t) => (t.heard || '').trim()).length;
    const g = parseIntentGuesses(nj?.intents);
    if (g.length) intentGuesses = g;
    const head = Array.isArray(nj?.summary) ? nj!.summary.find((x) => typeof x === 'string' && x.trim()) : undefined;
    if (head) summaryHead = head.trim();
  } else if (transcript) {
    pendingTermCount = deriveTermsFromGlossary(transcript, entries).length;
  }
  return {
    speakerInitials, pendingTermCount, status: pendingTermCount > 0 ? 'raw' : 'review',
    ...(intentGuesses ? { intentGuesses } : {}),
    ...(summaryHead ? { summaryHead } : {}),
  };
}

// A Drive-only row has no local recording, but a note opened here before
// left its transcript / note.json in meeting-cache. Mirrors meetingArchive's
// cacheDir() layout (<userData>/meeting-cache/<safeEventId>/) — keep the two
// in step. Null when not cached.
function readCachedArchiveText(eventId: string, file: 'transcript.txt' | 'note.json'): string | null {
  return readFileSafe(cachedArchivePath(eventId, file));
}

// A Drive-only row: the cached transcript when this Mac opened the note
// before, else the scheduled span for a calendar meeting, else 0.
function driveDurationSec(a: { eventId: string; meta?: { startedAt?: number; endsAt?: number } | null }): number {
  return recordingDurationSec({
    startedAt: null, transcriptEndSec: transcriptEndSec(readCachedArchiveText(a.eventId, 'transcript.txt')),
    metaStartedAt: a.meta?.startedAt, metaEndsAt: a.meta?.endsAt, adhoc: isAdhocRecordingId(a.eventId),
  });
}

function buildLocalSummary(
  r: ReturnType<typeof listRecentRecordings>[number],
  title: string | null,
  at: number | null,
  entries: GlossaryEntry[],
  durationSec = 0,
): MeetingNoteSummary {
  // Speaker initials + term count from cheap local reads.
  const noteFile = r.audioFile.replace(/\.m4a$/, '.note.json');
  let updatedAt = r.modifiedAt;
  // times.json: a transcript whose times were corrected keeps its own date.
  for (const f of [r.transcriptFile, r.summaryFile, noteFile, r.audioFile.replace(/\.m4a$/, '.times.json'), noSoundPath(r.audioFile)]) {
    try { if (f) updatedAt = Math.max(updatedAt, fs.statSync(f).mtimeMs); } catch { /* absent */ }
  }
  const { speakerInitials, pendingTermCount, status, intentGuesses, summaryHead } = rowSignals(
    readFileSafe(r.transcriptFile),
    readFileSafe(fs.existsSync(noteFile) ? noteFile : null),
    entries,
    readContextMeName(r.audioFile),
  );
  return {
    id: r.eventId!,
    eventId: r.eventId!,
    accountId: null,
    title: (title || 'Untitled meeting').trim(),
    date: localDateStr(at),
    startedAt: at,
    durationSec,
    status,
    updatedAt,
    speakerInitials,
    pendingTermCount,
    stale: false,
    hasAudio: true,
    hasTranscript: r.hasTranscript,
    hasSummary: r.hasSummary,
    hue: stableHue(r.eventId!),
    ...(intentGuesses ? { intentGuesses } : {}),
    ...(summaryHead ? { summaryHead } : {}),
    ...(r.noSound ? { noSound: r.noSound } : {}),
    ...(isMeetImportTake(r.audioFile) ? { origin: MEET_IMPORT_ORIGIN } : {}),
  };
}
