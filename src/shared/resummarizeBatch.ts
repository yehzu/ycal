// The intent page's "Re-summarize notes" as a main-process batch.
//
//   - Foreground first: an item starts only when the post-process queue is
//     idle (`waitForegroundIdle`), so a meeting that just ended is never
//     stuck behind 40 re-summaries — it waits at most for the ONE item
//     already running.
//   - Summary only: every item goes through `deps.resummarize` (the
//     YCAL_SUMMARY_ONLY path, no whisper), never a full reprocess.
//   - Cancellable: `cancel()` drops every item not started yet; the running
//     one finishes.
//   - Deduped here, not in the page: an event already queued, running, or
//     being processed by the recorder counts as "already processing", not
//     as a failure, and is not queued twice — leaving the page and pressing
//     again is safe.
//
// Pure apart from the injected deps; tested by tests/intents/resummarize-batch.mjs.

export interface ResummarizeItem {
  eventId: string;
  audioFile: string;
  title: string;
  accountId?: string;
  extraContext?: string;
}

export interface ResummarizeBatchStatus {
  /** Items accepted since the batch last went idle (done + queued + running). */
  total: number;
  done: number;
  /** eventIds finished OK (this batch). */
  ok: string[];
  failed: Array<{ eventId: string; title: string; error: string }>;
  /** Items refused at enqueue because they were already being processed. */
  already: Array<{ eventId: string; title: string }>;
  running: { eventId: string; title: string } | null;
  queued: number;
  cancelled: number;
  active: boolean;
}

export interface ResummarizeBatchDeps {
  /** Summary-only re-run of one recording (resolves when its note is written). */
  resummarize: (item: ResummarizeItem) => Promise<void>;
  /** Resolves when no foreground post-processing is queued or running. */
  waitForegroundIdle: () => Promise<void>;
  /** The recorder is already processing this event (outside the batch). */
  isProcessing: (eventId: string) => boolean;
  onStatus?: (s: ResummarizeBatchStatus) => void;
}

export interface ResummarizeBatch {
  enqueue: (items: readonly ResummarizeItem[]) => { queued: number; already: number };
  cancel: () => number;
  status: () => ResummarizeBatchStatus;
  /** Resolves when the batch is idle (tests). */
  idle: () => Promise<void>;
}

const fresh = (): ResummarizeBatchStatus => ({
  total: 0, done: 0, ok: [], failed: [], already: [], running: null, queued: 0, cancelled: 0, active: false,
});

export function createResummarizeBatch(deps: ResummarizeBatchDeps): ResummarizeBatch {
  let queue: ResummarizeItem[] = [];
  let st = fresh();
  let loop: Promise<void> | null = null;
  const emit = (): void => { st = { ...st, queued: queue.length, active: !!loop }; deps.onStatus?.(st); };

  const run = async (): Promise<void> => {
    while (queue.length) {
      await deps.waitForegroundIdle();
      const item = queue.shift();
      if (!item) break;
      if (deps.isProcessing(item.eventId)) {
        st = { ...st, done: st.done + 1, already: [...st.already, { eventId: item.eventId, title: item.title }] };
        emit();
        continue;
      }
      st = { ...st, running: { eventId: item.eventId, title: item.title } };
      emit();
      try {
        await deps.resummarize(item);
        st = { ...st, ok: [...st.ok, item.eventId] };
      } catch (e) {
        st = { ...st, failed: [...st.failed, { eventId: item.eventId, title: item.title, error: e instanceof Error ? e.message : String(e) }] };
      }
      st = { ...st, done: st.done + 1, running: null };
      emit();
    }
  };

  return {
    enqueue(items) {
      if (!loop) st = fresh();
      let queued = 0, already = 0;
      for (const it of items) {
        const dup = queue.some((q) => q.eventId === it.eventId) || st.running?.eventId === it.eventId || deps.isProcessing(it.eventId);
        if (dup) { already++; st = { ...st, already: [...st.already, { eventId: it.eventId, title: it.title }] }; continue; }
        queue.push(it); queued++;
      }
      st = { ...st, total: st.total + queued };
      if (queued && !loop) {
        loop = run().finally(() => { loop = null; emit(); });
      }
      emit();
      return { queued, already };
    },
    cancel() {
      const n = queue.length;
      queue = [];
      st = { ...st, cancelled: st.cancelled + n, total: st.total - n };
      emit();
      return n;
    },
    status: () => ({ ...st, queued: queue.length, active: !!loop }),
    idle: async () => { while (loop) await loop; },
  };
}
