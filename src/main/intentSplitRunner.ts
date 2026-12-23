// Electron wiring of the splitter: IPC, the note, the model, the push to the
// window. The behaviour is in intentSplitter.ts.

import { BrowserWindow, ipcMain } from 'electron';
import { seriesIdFromEventId } from '@shared/intents';
import { ownActionList, ownList } from '@shared/noteActions';
import type { SplitCommand } from '@shared/intentSegments';
import { IPC, type IntentSplitState } from '@shared/types';
import { knownEventSeries } from './calendar';
import { askClaude } from './claudeAsk';
import { canSaveIntentSegments, commitIntentSegments, getIntentSegments, intentSplitOn, onRemoteIntentSegments } from './intentSegmentsStore';
import { IntentSplitter } from './intentSplitter';
import { peekIntentState } from './intentsStore';
import { buildScriptEnv, onNoteReady } from './meetRecorder';
import { getNotesOverlayFile } from './notesOverlayStore';
import { getNote } from './notesStore';
import { rlog } from './recorderLog';

export const intentSplitState = (): IntentSplitState => (intentSplitOn()
  ? { enabled: true, file: getIntentSegments(), running: splitter.running() }
  : { enabled: false });

export function intentSplitChanged(): void {
  const state = intentSplitState();
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.IntentSplitChanged, state);
}

export const splitter: IntentSplitter = new IntentSplitter({
  enabled: intentSplitOn,
  state: peekIntentState,
  // From the calendar, not from the event's id: a series changed with "this and
  // following events" is <id>_R<date> in Google, and its instances' ids don't
  // say so. The id is the last resort, for an event this Mac has never read.
  series: (eventId) => { const s = knownEventSeries(eventId); return s === undefined ? seriesIdFromEventId(eventId) : s; },
  loadNote: async (eventId) => {
    // As the window reads it (NoteGet): what counts as the user's own list depends on
    // the full text and the dictionary, and both sides must name the same lines.
    const base = await getNote(eventId, null, { markdown: true });
    if (!base.hasSummary) return null;
    const ov = getNotesOverlayFile().notes[eventId];
    // Word fixes are not applied: they are made where the text is shown, and
    // a line keeps its key when one is added.
    return {
      title: ov?.title ?? base.title,
      lists: {
        summary: ownList(base, ov, 'summary') ?? base.summary,
        decisions: ownList(base, ov, 'decisions') ?? base.decisions,
        actions: ownActionList(base, ov) ?? base.actions,
        openQuestions: base.openQuestions, followups: base.followups,
      },
    };
  },
  ask: (prompt) => askClaude(prompt, { env: buildScriptEnv() }),
  file: getIntentSegments,
  canSave: canSaveIntentSegments,
  commit: (ops) => commitIntentSegments(ops),
  now: Date.now,
  changed: intentSplitChanged,
  log: rlog,
});

export function registerIntentSplit(): void {
  ipcMain.handle(IPC.IntentSplitGet, () => intentSplitState());
  ipcMain.handle(IPC.IntentSplitCommand, (_e, cmd: SplitCommand) => {
    try { return splitter.command(cmd); } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.IntentSplitRun, (_e, eventId: unknown) => (typeof eventId === 'string' && eventId ? splitter.split(eventId, true) : null));
  onRemoteIntentSegments(intentSplitChanged);
  // This Mac has just made (or made again) a note. Only it splits the note:
  // the others get the result, not a second model call. A retry, a merge or a
  // Re-summarize that left the lines as they were asks nothing.
  onNoteReady((eventId) => { if (intentSplitOn()) void splitter.split(eventId, 'if-changed'); });
}
