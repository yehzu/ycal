// Re-summarize the meetings under an intent (intent page): which ones can
// run on this Mac and which are skipped, and why. No React, no IPC.

import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';

export interface ResumPlan {
  run: Array<{ eventId: string; title: string; audioFile: string; accountId?: string; extraContext?: string }>;
  skipped: Array<{ eventId: string; title: string; reason: string }>;
}

/**
 * Which meetings of the page get a fresh summary: every past meeting that
 * already has notes. Runnable only with this Mac's audio and a transcript
 * (summary only — post-meet.sh YCAL_SUMMARY_ONLY, no whisper); the rest are
 * listed as skipped with the reason. Pure (tests/intents/goal-description.mjs).
 */
export function planIntentResummarize(
  past: readonly Pick<CalendarEvent, 'id' | 'title'>[],
  notesById: ReadonlyMap<string, Pick<MeetingNoteSummary, 'id' | 'hasSummary' | 'hasTranscript' | 'accountId'>>,
  bases: Readonly<Record<string, { audioFile: string | null; title?: string } | undefined>>,
  contextFor: (noteId: string) => string | undefined,
): ResumPlan {
  const plan: ResumPlan = { run: [], skipped: [] };
  for (const e of past) {
    const n = notesById.get(e.id);
    if (!n || !n.hasSummary) continue;
    const base = bases[n.id];
    const title = base?.title || e.title;
    if (!base) { plan.skipped.push({ eventId: e.id, title, reason: 'note not loaded on this Mac' }); continue; }
    if (!base.audioFile) { plan.skipped.push({ eventId: e.id, title, reason: 'no local audio on this Mac' }); continue; }
    if (!n.hasTranscript) { plan.skipped.push({ eventId: e.id, title, reason: 'no transcript' }); continue; }
    const extraContext = contextFor(n.id)?.trim() || undefined;
    plan.run.push({
      eventId: e.id, title, audioFile: base.audioFile,
      ...(n.accountId ? { accountId: n.accountId } : {}), ...(extraContext ? { extraContext } : {}),
    });
  }
  return plan;
}
