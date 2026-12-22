// When to re-run a meeting's summary step — pure, so tests/summary-retry
// can table-test it without Electron, a disk or a clock.
//
// The summary is the last step of post-processing (`claude -p` in
// post-meet.sh) and the one that depends on things outside this Mac: an
// API, a login, a rate limit. When it failed, nothing ever ran it again —
// the note kept its transcript and simply had no summary until somebody
// noticed and pressed Re-summarize. `meetRecorder.ts` now leaves a
// `<base>.summary-pending.json` marker beside the audio (the same idea as
// `<base>.upload-pending.json`) and sweeps the markers; this file decides
// what a sweep does with one.

/// What `<base>.summary-pending.json` holds. Everything a retry needs —
/// the in-memory recording status is long gone by then.
export interface SummaryPendingMarker {
  eventId: string;
  title: string;
  accountId: string | null;
  /// Failed summary attempts so far, the original run included.
  attempts: number;
  /// ISO times. `lastAttemptAt` is what the backoff counts from.
  firstFailedAt: string;
  lastAttemptAt: string;
  /// Tail of the last failure, for a human reading the marker.
  error: string;
  /// Set once the attempts are used up, so the sweep says so only once.
  gaveUp?: boolean;
  /// Left by an unmerge: this recording has no summary of its own yet, and the
  /// one Drive holds for its event is the whole merged meeting's — not shown
  /// for it, and taken off Drive by its next upload.
  unmerged?: boolean;
  /// …and not before that merge's record (a file stem) is gone: until then the
  /// transcript here may still be the merged one.
  after?: string;
}

/// Attempts in total, the original run included. After the last one the
/// marker stays (it is the record that this note has no summary) and only
/// an explicit Re-summarize / Reprocess clears it.
export const SUMMARY_RETRY_MAX_ATTEMPTS = 6;

/// How long to wait after the Nth failed attempt (index N-1). Short first:
/// most failures are a timeout or a rate limit that has passed in minutes.
/// Long last: an expired login is only fixed when the user next sits down,
/// and five automatic tries should span a day and a half, not an hour.
export const SUMMARY_RETRY_BACKOFF_MS: readonly number[] = [
  10 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
];

/// Wait before the next attempt, given how many have failed; null once the
/// attempts are used up. A nonsensical count (a hand-edited or truncated
/// marker) is read as one failure, never as "retry immediately, forever".
export function summaryRetryDelayMs(attempts: number): number | null {
  const n = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 1;
  if (n >= SUMMARY_RETRY_MAX_ATTEMPTS) return null;
  return SUMMARY_RETRY_BACKOFF_MS[Math.min(n, SUMMARY_RETRY_BACKOFF_MS.length) - 1];
}

export type SummaryRetryVerdict =
  | { action: 'retry' }
  | { action: 'wait'; dueAt: number }
  | { action: 'give-up' };

/// What the sweep does with one marker at `nowMs`.
///
/// An unreadable `lastAttemptAt` is due now — better one early retry than a
/// note stuck behind a timestamp nobody can parse. One in the future (the
/// clock was set back, or the marker synced from another Mac) is due now
/// too, for the same reason: the alternative is waiting on a time that may
/// never come.
export function judgeSummaryRetry(
  marker: Pick<SummaryPendingMarker, 'attempts' | 'lastAttemptAt'>,
  nowMs: number,
): SummaryRetryVerdict {
  const delay = summaryRetryDelayMs(marker.attempts);
  if (delay === null) return { action: 'give-up' };
  const last = Date.parse(marker.lastAttemptAt);
  if (!Number.isFinite(last) || last > nowMs) return { action: 'retry' };
  const dueAt = last + delay;
  return nowMs >= dueAt ? { action: 'retry' } : { action: 'wait', dueAt };
}

/// The marker after one more failed attempt. `prev` is the marker already
/// on disk (null on the first failure); its first-failure time and count
/// carry over, everything else describes the attempt that just failed.
export function nextSummaryPending(
  prev: Partial<SummaryPendingMarker> | null,
  failure: { eventId: string; title: string; accountId?: string | null; error: string },
  nowMs: number,
): SummaryPendingMarker {
  const prior = prev && Number.isFinite(prev.attempts) && (prev.attempts as number) >= 1
    ? Math.floor(prev.attempts as number) : 0;
  const now = new Date(nowMs).toISOString();
  const firstOk = typeof prev?.firstFailedAt === 'string' && Number.isFinite(Date.parse(prev.firstFailedAt));
  return {
    eventId: failure.eventId,
    title: failure.title,
    accountId: failure.accountId ?? (typeof prev?.accountId === 'string' ? prev.accountId : null),
    attempts: prior + 1,
    firstFailedAt: firstOk ? (prev?.firstFailedAt as string) : now,
    lastAttemptAt: now,
    error: failure.error.slice(-600),
    ...(prev?.unmerged === true ? { unmerged: true } : {}),
  };
}

/// Does this recording have a transcript that its summary does not cover?
/// Sizes are bytes (0 or less = missing/empty), mtimes are ms.
///
/// "No summary.md" is the obvious case. The other is a summary OLDER than
/// the transcript: post-meet.sh rewrites the transcript (glossary pass)
/// before it calls claude and writes summary.md only after claude answers,
/// so a failed Re-summarize or Reprocess leaves the previous summary
/// sitting next to a newer transcript. No transcript at all is not a
/// pending summary — that recording needs a Reprocess, which a
/// summary-only retry cannot give it.
export function isSummaryPending(files: {
  transcriptBytes: number;
  transcriptMtimeMs: number;
  summaryBytes: number;
  summaryMtimeMs: number;
}): boolean {
  if (!(files.transcriptBytes > 0)) return false;
  if (!(files.summaryBytes > 0)) return true;
  return files.summaryMtimeMs < files.transcriptMtimeMs;
}
