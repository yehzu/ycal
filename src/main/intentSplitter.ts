// Splits a format meeting's note by intent: decides whether to, asks the
// model once, checks the answer, stores it. One meeting at a time, on its own
// queue, so it never holds up a recording. Electron-free (tests/intent-split);
// intentSplitRunner.ts supplies the app's parts.

import { createSerialQueue } from '@shared/backToBack';
import { intentsFromFile, resolveAssignment, type IntentState, type LwwFile, type LwwOp } from '@shared/intents';
import {
  buildSplitPrompt, correctionOps, indexSplits, noteLines, readSplitAnswer, splitDoneOps, splitFailedOps, splitIsStale, splitTargets,
  type NoteLists, type SplitCommand, type SplitFailure, type TargetContext,
} from '@shared/intentSegments';

export interface AskUsage { inputTokens: number; outputTokens: number; costUsd: number | null }
export type AskResult =
  | { ok: true; text: string; usage: AskUsage | null }
  | { ok: false; why: 'timeout' | 'model'; detail: string };

export interface SplitterDeps {
  enabled(): boolean;
  state(): IntentState;
  /** The event's own recurringEventId, or null. */
  series(eventId: string): string | null;
  /** The note as the user sees it (their edits included), or null when there is none to split. */
  loadNote(eventId: string): Promise<{ title: string; lists: NoteLists } | null>;
  ask(prompt: string): Promise<AskResult>;
  file(): LwwFile;
  /** False while the file can't be written (still syncing): asked before the model is. */
  canSave(): boolean;
  commit(ops: readonly LwwOp[]): boolean;
  now(): number;
  changed(): void;
  log(line: string): void;
}

export type SplitOutcome =
  | { eventId: string; result: 'split'; parts: number; filed: number; usage: AskUsage | null }
  | { eventId: string; result: 'failed'; why: SplitFailure | 'save'; usage: AskUsage | null }
  | { eventId: string; result: 'skipped'; why: Refusal | 'no-note' | 'unchanged' };
/** `no-intents`: there is no intent a part could go to. */
export type Refusal = 'off' | 'not-a-format' | 'no-intents' | 'already-split';

/** The meeting is filed (itself or by its series) under a live format intent. */
export function isFormatMeeting(state: IntentState, eventId: string, seriesId: string | null): boolean {
  const a = resolveAssignment(state.assign, eventId, seriesId, state.alias);
  if (a.state !== 'filed') return false;
  const formats = new Set(intentsFromFile(state.intents).filter((i) => i.format && !i.archived).map((i) => i.id));
  return a.ids.some((id) => formats.has(id));
}

/**
 * `asked`: the lines the model was last given. `again`: wanted once more since.
 * `force`: somebody asked for it, so it is split even when the note is as it was.
 */
interface Job { done: Promise<SplitOutcome>; asked?: string; again: boolean; force: boolean }
const linesKey = (lines: ReadonlyArray<{ key: string }>): string => lines.map((l) => l.key).join();

export class IntentSplitter {
  private readonly queue = createSerialQueue();
  private readonly waiting = new Map<string, Job>();
  constructor(private readonly deps: SplitterDeps) {}

  /** Meetings waiting for their split, or being split now. */
  running(): string[] { return [...this.waiting.keys()]; }

  /** Why this meeting would not be split; null = it would. */
  refusal(eventId: string, again: boolean): Refusal | null {
    if (!this.deps.enabled()) return 'off';
    if (!isFormatMeeting(this.deps.state(), eventId, this.deps.series(eventId))) return 'not-a-format';
    if (!splitTargets(this.context().intents).length) return 'no-intents';
    if (!again) {
      const m = indexSplits(this.deps.file()).get(eventId);
      if (m?.record && (!m.failed || m.failed.at < m.record.at)) return 'already-split';
    }
    return null;
  }

  /**
   * `again`: also when it has been split already; 'if-changed' = only when the
   * note has other lines than the ones that were split. Never throws. Asked again
   * while it is under way: the same job, which looks at the note once
   * more before it ends and splits it again if it has other lines by then.
   */
  split(eventId: string, again: boolean | 'if-changed'): Promise<SplitOutcome> {
    const why = this.refusal(eventId, again !== false);
    if (why) return Promise.resolve({ eventId, result: 'skipped', why });
    const same = this.waiting.get(eventId);
    if (same) {
      if (again) same.again = true;
      if (again === true) same.force = true;
      return same.done;
    }
    const job = { again: false, force: again !== 'if-changed' } as Job;
    job.done = this.queue.run(async () => {
      try {
        let out = await this.attempt(eventId, job);
        while (job.again) {
          job.again = false;
          if (await this.noteChanged(eventId, job)) out = await this.attempt(eventId, job);
        }
        return out;
      } finally {
        // At once: whoever asks from here on gets a job of their own.
        this.waiting.delete(eventId);
        this.deps.changed();
      }
    });
    this.waiting.set(eventId, job);
    this.deps.changed();
    return job.done;
  }

  private async attempt(eventId: string, job: Job): Promise<SplitOutcome> {
    try { return await this.run(eventId, job); } catch (e) {
      this.deps.log(`split(${eventId}) failed: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`);
      return this.fail(eventId, 'model', null);
    }
  }

  /** A note that can't be read counts as changed: the attempt then says what is wrong. */
  private async noteChanged(eventId: string, job: Job): Promise<boolean> {
    try {
      const note = await this.deps.loadNote(eventId);
      return linesKey(note ? noteLines(note.lists) : []) !== job.asked;
    } catch { return true; }
  }

  private fail(eventId: string, why: SplitFailure, usage: AskUsage | null): SplitOutcome {
    try { this.deps.commit(splitFailedOps(eventId, why, this.deps.now())); } catch { /* the log has the reason */ }
    return { eventId, result: 'failed', why, usage };
  }

  private async run(eventId: string, job: Job): Promise<SplitOutcome> {
    // It may have waited behind others: the switch and the filing can have changed.
    const why = this.refusal(eventId, true);
    if (why) return { eventId, result: 'skipped', why };
    const note = await this.deps.loadNote(eventId);
    const lines = note ? noteLines(note.lists) : [];
    if (!note || !lines.length) return { eventId, result: 'skipped', why: 'no-note' };
    const known = indexSplits(this.deps.file()).get(eventId);
    if (!job.force && known?.record && !splitIsStale(known.record, lines)) return { eventId, result: 'skipped', why: 'unchanged' };
    if (!this.deps.canSave()) {
      this.deps.log(`split(${eventId}) not asked: the file is still syncing`);
      return { eventId, result: 'failed', why: 'save', usage: null };
    }
    job.asked = linesKey(lines);
    const ctx = this.context();
    const p = buildSplitPrompt(note.title, lines, ctx, known?.corrections);
    const res = await this.deps.ask(p.prompt);
    if (!res.ok) {
      this.deps.log(`split(${eventId}) failed (${res.why}): ${res.detail.slice(0, 200)}`);
      return this.fail(eventId, res.why, null);
    }
    const u = res.usage;
    const used = u ? ` tokens in=${u.inputTokens} out=${u.outputTokens}` : '';
    const rec = readSplitAnswer(res.text, p, lines, ctx, this.deps.now());
    if (!rec) {
      // Never the answer itself: it is meeting content.
      this.deps.log(`split(${eventId}) failed (answer): ${res.text.length} characters, not a usable split${used}`);
      return this.fail(eventId, 'answer', u);
    }
    if (!this.deps.commit(splitDoneOps(eventId, rec))) {
      this.deps.log(`split(${eventId}) not saved: ${this.deps.enabled() ? 'the file is still syncing' : 'switched off meanwhile'}${used}`);
      return { eventId, result: 'failed', why: 'save', usage: u };
    }
    const filed = rec.segs.filter((s) => s.to).length;
    this.deps.log(`split(${eventId}) parts=${rec.segs.length} filed=${filed}${used}`);
    return { eventId, result: 'split', parts: rec.segs.length, filed, usage: u };
  }

  private context(): TargetContext {
    const s = this.deps.state();
    return { intents: intentsFromFile(s.intents), alias: s.alias };
  }

  /** A correction by the user. */
  command(cmd: SplitCommand): { ok: true } | { ok: false; error: string } {
    if (!this.deps.enabled()) return { ok: false, error: 'splitting notes is off' };
    const r = correctionOps(this.context(), cmd);
    if (!r.ok) return r;
    if (!this.deps.commit(r.ops)) return { ok: false, error: 'the file is still syncing — try again in a moment' };
    this.deps.changed();
    return { ok: true };
  }
}
