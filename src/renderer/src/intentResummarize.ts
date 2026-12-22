// Re-summarize the meetings under an intent (intent page): which ones can
// run on this Mac and which are skipped, and why. No React, no IPC — the
// run itself is main's batch (@shared/resummarizeBatch).

import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import type { ResummarizeItem } from '@shared/resummarizeBatch';
import { MEET_IMPORT_ORIGIN } from '@shared/meetImport';

export interface ResumPlan {
  run: ResummarizeItem[];
  skipped: Array<{ eventId: string; title: string; reason: string }>;
  /** Of `run`: meetings filed under a child intent / loaded with "Show older". */
  fromChildren: number;
  older: number;
  /** Of `run`: notes whose Decisions or To do were edited by hand (those edits win over the new summary). */
  handEdited: number;
}

export interface PlanNote {
  /** This Mac's audio, or null. */
  audioFile: string | null;
  /** The title as the user sees it (an edited title wins). */
  title: string;
  /** The note's "Reprocess with context" text. */
  extraContext?: string;
  /** Decisions or the To do list were edited by hand (overlay arrays). */
  handEdited?: boolean;
}

/**
 * Every past meeting of the page that already has notes. Runnable only with
 * this Mac's audio and a transcript (summary only, no whisper); the rest are
 * listed as skipped with the reason. Pure (tests/intents/goal-description.mjs).
 */
export function planIntentResummarize(
  past: readonly Pick<CalendarEvent, 'id' | 'title'>[],
  notesById: ReadonlyMap<string, Pick<MeetingNoteSummary, 'id' | 'hasSummary' | 'hasTranscript' | 'accountId' | 'origin'>>,
  noteFor: (noteId: string) => PlanNote | undefined,
  where: { isChild: (eventId: string) => boolean; isOlder: (eventId: string) => boolean } = { isChild: () => false, isOlder: () => false },
): ResumPlan {
  const plan: ResumPlan = { run: [], skipped: [], fromChildren: 0, older: 0, handEdited: 0 };
  for (const e of past) {
    const n = notesById.get(e.id);
    if (!n || !n.hasSummary) continue;
    const note = noteFor(n.id);
    const title = note?.title || e.title;
    if (!note) { plan.skipped.push({ eventId: e.id, title, reason: 'note not loaded on this Mac' }); continue; }
    if (!note.audioFile) {
      // A note made from the Meet recording keeps no audio anywhere: its own
      // Reprocess downloads the recording again (and reads the intents).
      const reason = n.origin === MEET_IMPORT_ORIGIN
        ? 'made from the Meet recording — use Reprocess on the note'
        : 'no local audio on this Mac';
      plan.skipped.push({ eventId: e.id, title, reason });
      continue;
    }
    if (!n.hasTranscript) { plan.skipped.push({ eventId: e.id, title, reason: 'no transcript' }); continue; }
    const extraContext = note.extraContext?.trim() || undefined;
    plan.run.push({
      eventId: e.id, title, audioFile: note.audioFile,
      ...(n.accountId ? { accountId: n.accountId } : {}), ...(extraContext ? { extraContext } : {}),
    });
    if (where.isChild(e.id)) plan.fromChildren++;
    if (where.isOlder(e.id)) plan.older++;
    if (note.handEdited) plan.handEdited++;
  }
  return plan;
}
