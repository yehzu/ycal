// useIntentSplit — notes split by intent, as main hands them over
// (src/main/intentSplitRunner.ts). null while the setting is off: everything
// that reads the context then renders nothing, and the app is as without it.

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { CalendarEvent, IntentSplitState, MeetingNote, MeetingNoteSummary, NoteOverlay } from '@shared/types';
import {
  indexSplits, noteLines, splitIsStale, splitStatus, splitTargets, splitView,
  type MeetingSplit, type NoteLine, type SplitCommand, type SplitIndex, type SplitPart, type SplitStatus, type SplitView, type TargetContext,
} from '@shared/intentSegments';
import { noteFixes, ownActionList, ownList } from '@shared/noteActions';
import { applyTextFixes, type TextFix } from '@shared/noteMarkdown';
import type { IntentsStore } from './intents';

export interface SplitStore {
  index: SplitIndex;
  running: ReadonlySet<string>;
  /** Split this meeting's note, again if need be. */
  split: (eventId: string) => void;
  /** Move a part; `said` is what the notice says, with an Undo. */
  move: (part: ShownPart, to: string | null, said: string) => void;
  forget: (eventId: string, keys: string[]) => void;
  notice: { text: string; undo: SplitCommand | null } | null;
  undo: () => void;
  dismiss: () => void;
  /** The part a note is being opened for; the note takes it with `seen`. */
  focus: { eventId: string; part: string } | null;
  show: (part: ShownPart) => void;
  seen: () => void;
}

export const SplitCtx = createContext<SplitStore | null>(null);
export const useSplitStore = (): SplitStore | null => useContext(SplitCtx);
const NOTICE_MS = 8000;

export function useIntentSplit(): SplitStore | null {
  const [state, setState] = useState<IntentSplitState>({ enabled: false });
  const [notice, setNotice] = useState<SplitStore['notice']>(null);
  const [focus, setFocus] = useState<SplitStore['focus']>(null);
  const seen = useCallback(() => setFocus(null), []);
  useEffect(() => {
    let alive = true;
    const read = (): void => { void window.ycal.intentSplitGet?.().then((v) => { if (alive && v) setState((p) => (!p.enabled && !v.enabled ? p : v)); }); };
    read();
    const offs = [
      window.ycal.onIntentSplitChanged?.((v) => setState(v)),
      // The switch lives in settings.json, changed by the CLI or another Mac.
      window.ycal.onSettingsChanged?.(read),
    ];
    return () => { alive = false; for (const off of offs) off?.(); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);
  const send = useCallback(async (cmd: SplitCommand, after: SplitStore['notice']) => {
    const r = await window.ycal.intentSplitCommand(cmd);
    setNotice(r.ok ? after : { text: `Couldn’t save: ${r.error}`, undo: null });
  }, []);
  const file = state.enabled ? state.file : null;
  const index = useMemo(() => indexSplits(file), [file]);
  return useMemo(() => (state.enabled ? {
    index,
    running: new Set(state.running),
    // Every other failure is written down and shown on the meeting's row.
    split: (eventId) => { void window.ycal.intentSplitRun(eventId).then((r) => { if (r?.result === 'failed' && r.why === 'save') setNotice({ text: 'Not split: its file is still syncing. Try again in a moment.', undo: null }); }); },
    move: (p, to, said) => {
      const back: SplitCommand = { type: 'move', eventId: p.eventId, refs: p.refs, heading: p.heading, to: p.to, texts: p.raw };
      const heading = p.heading || p.pieces[0]?.text.replace(/[*_`]/g, '').slice(0, 60) || '';
      const mine: string[] = p.refs.map((r) => `u|${p.eventId}|${r.line}|${r.from}-${r.to}`);
      // Put back where all of it goes by itself: that is no correction any more.
      if (p.by === 'user' && to === p.aiTo) void send({ type: 'forget', eventId: p.eventId, keys: p.keys }, { text: said, undo: back });
      else void send({ type: 'move', eventId: p.eventId, refs: p.refs, heading, to, texts: p.raw }, { text: said, undo: p.by === 'user' ? back : { type: 'forget', eventId: p.eventId, keys: mine } });
    },
    forget: (eventId, keys) => { void send({ type: 'forget', eventId, keys }, null); },
    notice,
    undo: () => { if (notice?.undo) void send(notice.undo, null); },
    dismiss: () => setNotice(null),
    focus, show: (p) => setFocus({ eventId: p.eventId, part: p.id }), seen,
  } : null), [state, index, notice, send, focus, seen]);
}

// ── one meeting's split, with its text ────────────────────────────────────

export interface Piece { key: string; kind: NoteLine['kind']; text: string; owner: string | null }
export interface ShownPart extends SplitPart {
  eventId: string;
  /** What is shown: word fixes made. */
  pieces: Piece[];
  /** The note's own words, kept with a correction. */
  raw: string[];
}
/** `no-intents`: the tree has no intent a part could go to, so splitting makes no sense yet. */
export interface MeetingParts { eventId: string; status: SplitStatus | 'no-intents'; why: string | null; stale: boolean; parts: ShownPart[]; lost: SplitView['lost'] }

/** The lines as main split them: the user's own lists win, word fixes are not in them. */
function linesOf(base: MeetingNote, ov: NoteOverlay | undefined): { lines: NoteLine[]; fixes: TextFix[] } {
  return {
    lines: noteLines({
      summary: ownList(base, ov, 'summary') ?? base.summary,
      decisions: ownList(base, ov, 'decisions') ?? base.decisions,
      actions: ownActionList(base, ov) ?? base.actions,
      openQuestions: base.openQuestions, followups: base.followups,
    }),
    fixes: noteFixes(base, ov),
  };
}

const WHY: Record<string, string> = {
  timeout: 'claude didn’t answer in time', model: 'claude couldn’t be asked — is it signed in on that Mac?', answer: 'the answer couldn’t be used',
};

export function meetingParts(eventId: string, m: MeetingSplit | undefined, ctx: TargetContext, base: MeetingNote, ov: NoteOverlay | undefined): MeetingParts {
  const { lines, fixes } = linesOf(base, ov);
  const view = m ? splitView(m, ctx, m.record ? lines : undefined) : { parts: [], lost: [] };
  const byKey = new Map(lines.map((l) => [l.key, l]));
  // An owner written as a speaker label reads as that speaker's name, as in the note.
  const names = new Map(base.speakers.map((s) => [s.label, ov?.speakerNames?.[s.id] ?? s.name]));
  const nameOf = (o: string): string => o.replace(/\[?(SPK\d+)\]?/g, (m, label: string) => names.get(label) || m);
  return {
    eventId,
    status: splitTargets(ctx.intents).length ? splitStatus(m, view) : 'no-intents',
    why: m?.failed ? WHY[m.failed.why] : null,
    stale: !!m?.record && splitIsStale(m.record, lines),
    lost: view.lost,
    parts: view.parts.map((p) => {
      const raw = p.refs.map((r) => byKey.get(r.line)!.text.slice(r.from, r.to));
      return {
        ...p, eventId, raw,
        pieces: p.refs.map((r, i) => {
          const l = byKey.get(r.line)!;
          // A piece cut out of a line starts and ends where the punctuation did.
          const t = r.from || r.to < l.text.length ? raw[i].replace(/^[\s;；,，、。.]+|(?:[\s;；,，、]+(?:and|和|以及))?[\s;；,，、]*$/gu, '') : raw[i];
          return { key: `${r.line}:${r.from}`, kind: l.kind, text: applyTextFixes(t, fixes), owner: l.owner && nameOf(applyTextFixes(l.owner, fixes)) };
        }),
      };
    }),
  };
}

// ── across meetings ───────────────────────────────────────────────────────

/** The live format intent this meeting is filed under, if any. */
export function formatOf(store: IntentsStore, e: Pick<CalendarEvent, 'id' | 'recurringEventId'>): string | null {
  const a = store.resolve(e);
  return a.state === 'filed' ? a.ids.find((id) => store.byId.get(id)?.format && store.isLive(id)) ?? null : null;
}

/**
 * Meetings whose split still counts: the note is there, and the meeting is
 * still under a format. One whose event isn't loaded (older than what is on
 * screen) can't be asked, and is kept.
 */
export function useSplitMeetings(cx: SplitStore | null, store: IntentsStore, notes: readonly MeetingNoteSummary[]): Array<{ note: MeetingNoteSummary; split: MeetingSplit; format: string | null }> {
  const index = cx?.index;
  return useMemo(() => {
    if (!index?.size) return [];
    const events = new Map([...store.events, ...store.olderEvents].map((e) => [e.id, e]));
    return notes.flatMap((note) => {
      const split = index.get(note.eventId);
      if (!split) return [];
      const e = events.get(note.eventId);
      const format = e ? formatOf(store, e) : null;
      return e && !format ? [] : [{ note, split, format }];
    });
  }, [index, store, notes]);
}

/** Per intent, how many parts are filed directly under it (the map's ¶N). Needs no note text. */
export function partCounts(meetings: ReadonlyArray<{ split: MeetingSplit }>, ctx: TargetContext): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of meetings) for (const p of splitView(m.split, ctx).parts) if (p.to) out.set(p.to, (out.get(p.to) ?? 0) + 1);
  return out;
}
export const targetContext = (store: IntentsStore): TargetContext => ({ intents: store.intents, alias: store.state.alias });
