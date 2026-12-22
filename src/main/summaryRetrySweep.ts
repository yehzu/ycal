// The automatic summary retry, minus Electron — so tests/summary-retry can
// run it against a real directory of markers with everything else faked.
//
// meetRecorder.ts supplies the parts that need the app (is this recording
// busy, run the summary step) and owns the timers. What lives here is what
// a sweep DECIDES: which markers to drop, which to leave waiting, which to
// retry, and what a retry is allowed to change in the recorder's state.

import { titleFromSafeName } from '@shared/continuousRecording';
import fs from 'node:fs';
import path from 'node:path';
import type { RecordingStatus } from '@shared/types';
import { type SummaryPendingMarker, judgeSummaryRetry } from '@shared/summaryRetry';

export interface SummaryRetryJob {
  eventId: string;
  audioFile: string;
  title: string;
  accountId: string | undefined;
  /// The saved "Reprocess with context" text, handed back so the run does
  /// not clear it.
  extraContext: string | undefined;
  /// Which attempt this run is (2 = the first retry).
  attempt: number;
}

export interface SummarySweepDeps {
  /// The recordings directory.
  dir: string;
  now(): number;
  /// A transcript is there that the summary on disk does not cover.
  isPending(audioFile: string): boolean;
  /// This event is recording or being processed right now.
  isBusy(eventId: string, audioFile: string): boolean;
  /// Re-run the summary step. Must not throw.
  run(job: SummaryRetryJob): Promise<void>;
  log(message: string): void;
}

export interface SummarySweepReport {
  retried: number;
  stillPending: number;
  gaveUp: number;
}

export function summaryPendingPath(audioFile: string): string {
  return audioFile.replace(/\.m4a$/, '.summary-pending.json');
}

export function readSummaryPending(marker: string): Partial<SummaryPendingMarker> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Partial<SummaryPendingMarker> : null;
  } catch { return null; }
}

/// A marker an unmerge left (`after` = the merge's file stem) waits until that
/// merge is gone. One without its audio is: an --into record loses the audio
/// just before merge.json, and a quit between the two leaves nothing that can
/// be unmerged again.
export function waitsForUnmerge(dir: string, after: string | undefined): boolean {
  return !!after && ['merge.json', 'm4a'].every((x) => fs.existsSync(path.join(dir, `${after}.${x}`)));
}

/// Unmerged and still without a summary of its own (SummaryPendingMarker.unmerged):
/// a summary Drive holds for its event is the merged meeting's.
export function awaitsOwnSummary(audioFile: string): boolean {
  return readSummaryPending(summaryPendingPath(audioFile))?.unmerged === true;
}

function eventIdFromAudioFile(audioFile: string): string | null {
  const base = path.basename(audioFile, '.m4a');
  const sep = base.lastIndexOf('__');
  return sep >= 0 ? base.slice(sep + 2) : null;
}

function titleFromAudioFile(audioFile: string): string {
  const parts = path.basename(audioFile, '.m4a').split('__');
  // Its context.json (written at start) has the real title; the filename is
  // the fallback, and a room-code title keeps its hyphens (titleFromSafeName).
  try {
    const ctx = JSON.parse(fs.readFileSync(audioFile.replace(/\.m4a$/, '.context.json'), 'utf8')) as { title?: unknown };
    if (typeof ctx.title === 'string' && ctx.title.trim()) return ctx.title;
  } catch { /* no context — use the filename */ }
  return parts.length >= 3 ? titleFromSafeName(parts.slice(1, -1).join('__')) : 'Recovered recording';
}

/// What an AUTOMATIC retry does to the recorder's state before it runs:
/// it shows the recording as processing, and that is all.
///
/// In particular it leaves `skipped` alone. That set is the user's "do not
/// record this event (again)": a manual stop puts the event there, and in
/// calendar-trigger mode it is the only thing keeping tick() from starting
/// the recording again while the meeting is still on the calendar. An
/// explicit Re-summarize / Reprocess clears it on purpose — the user asked
/// for a do-over. A background retry nobody asked for must not: it would
/// quietly re-arm a meeting the user had stopped by hand.
export function beginAutomaticRetry(
  state: { recordings: Map<string, RecordingStatus>; skipped: ReadonlySet<string> },
  job: SummaryRetryJob,
  startedAt: number,
): void {
  state.recordings.set(job.eventId, {
    eventId: job.eventId,
    title: job.title,
    state: 'processing',
    startedAt,
    audioFile: job.audioFile,
    accountId: job.accountId,
  });
}

/// One pass over the `*.summary-pending.json` markers. Serial: each retry
/// is a `claude -p` over a whole transcript.
export async function sweepPendingSummaries(deps: SummarySweepDeps): Promise<SummarySweepReport> {
  const report: SummarySweepReport = { retried: 0, stillPending: 0, gaveUp: 0 };
  let newlyGaveUp = 0;
  let names: string[];
  try { names = fs.readdirSync(deps.dir); } catch { return report; }
  for (const name of names) {
    if (!name.endsWith('.summary-pending.json')) continue;
    const marker = path.join(deps.dir, name);
    if (!fs.existsSync(marker)) continue;   // called off (an unmerge) while another one ran
    const audioFile = marker.replace(/\.summary-pending\.json$/, '.m4a');
    if (!fs.existsSync(audioFile)) { try { fs.unlinkSync(marker); } catch { /* */ } continue; }
    // Somebody already fixed it (an explicit Re-summarize, a file copied in
    // by hand): nothing to do.
    if (!deps.isPending(audioFile)) { try { fs.unlinkSync(marker); } catch { /* */ } continue; }
    const m = readSummaryPending(marker) ?? {};
    const eventId = (typeof m.eventId === 'string' && m.eventId) || eventIdFromAudioFile(audioFile);
    if (!eventId) continue;
    // An unmerge cut short: run again, it finishes, and then this is due.
    if (waitsForUnmerge(deps.dir, m.after)) { report.stillPending++; continue; }
    // Leave it alone while this event is in the pipeline — the same file
    // being processed, or the meeting being recorded again right now.
    if (deps.isBusy(eventId, audioFile)) { report.stillPending++; continue; }
    const verdict = judgeSummaryRetry(
      { attempts: Number(m.attempts), lastAttemptAt: String(m.lastAttemptAt ?? '') }, deps.now(),
    );
    if (verdict.action === 'give-up') {
      report.gaveUp++;
      if (!m.gaveUp) {
        newlyGaveUp++;
        deps.log(`summary(${eventId}) still failing after ${m.attempts} attempts — giving up; Re-summarize from the Notes view to try again`);
        try { fs.writeFileSync(marker, JSON.stringify({ ...m, gaveUp: true }, null, 2)); } catch { /* */ }
      }
      continue;
    }
    if (verdict.action === 'wait') { report.stillPending++; continue; }

    let extraContext: string | undefined;
    try { extraContext = fs.readFileSync(audioFile.replace(/\.m4a$/, '.extra-context.txt'), 'utf-8'); }
    catch { /* none saved */ }
    const attempt = (Number.isFinite(Number(m.attempts)) && Number(m.attempts) >= 1 ? Math.floor(Number(m.attempts)) : 1) + 1;
    deps.log(`summary(${eventId}) retrying (attempt ${attempt})`);
    report.retried++;
    await deps.run({
      eventId,
      audioFile,
      title: (typeof m.title === 'string' && m.title) || titleFromAudioFile(audioFile),
      accountId: typeof m.accountId === 'string' && m.accountId ? m.accountId : undefined,
      extraContext,
      attempt,
    });
    if (fs.existsSync(marker)) report.stillPending++;
    else deps.log(`summary(${eventId}) retry succeeded`);
  }
  if (report.retried > 0 || newlyGaveUp > 0) {
    deps.log(`retryPendingSummaries retried=${report.retried} stillPending=${report.stillPending} gaveUp=${report.gaveUp}`);
  }
  return report;
}
