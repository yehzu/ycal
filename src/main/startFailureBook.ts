// The recorder's start-failure bookkeeping, per meeting: the failure
// records (count / last failure) the auto-start gate reads, which key an
// event's auto start was recorded under (so a manual do-over clears it),
// the Meet app's mic session its key is built from, and the latest failed
// status row per key. Electron-free: meetRecorder calls only this, and
// tests drive real sequences through it (tests/continuous, section Q).
import {
  APP_MIC_GAP_MS, appMicSession, failureKeyCapped, isMeetAppSource, noteStartFailure,
  signalFailureKey, startFailureBackoffMs, startFailureGate,
  type AppMicSession, type StartFailureRecord,
} from '@shared/continuousRecording';

/** The fields of a Meet signal a failure key is built from. */
export interface FailureSignal {
  /** Room code from the URL or the tab probe. */
  urlCode: string | null | undefined;
  title: string | null | undefined;
  source: string | null | undefined;
}

export interface StartFailureBook {
  /** Each inMeet signal: advance the Meet app's mic session (appMicSession). */
  observe(signal: { source: string | null | undefined; micHeldSince?: number | null }, now: number): void;
  /** The key an auto start of this signal gates on and records under. */
  keyFor(signal: FailureSignal): string;
  gate(key: string, now: number): 'allow' | 'cooldown' | 'blocked';
  /** How long after its last failure this key waits (the cooldown, or its backoff). */
  retryAfterMs(key: string): number;
  /** A start that worked: its earlier failures no longer count. True if a record was dropped. */
  noteStarted(eventId: string, key: string): boolean;
  /**
   * A start that failed. A manual start is not recorded (it only notifies).
   * dropRow: the event of an earlier failed auto start under the same key,
   * whose status row gives way to this one (pruneFailedRow).
   */
  noteFailure(input: { eventId: string; key: string; now: number; manual: boolean }): { count: number; notify: boolean; dropRow: string | null };
  /** A manual start of this event: clears the event's own key and the auto key it failed under. */
  manualDoOver(eventId: string, eventKey: string): void;
  /** The Meet signal dropped (the user left): every record and mic session goes. */
  clearOnLeave(): void;
  record(key: string): StartFailureRecord | undefined;
}

export function createStartFailureBook(cfg: { cooldownMs: number; micGapMs?: number }): StartFailureBook {
  const failures = new Map<string, StartFailureRecord>();
  const keyByEventId = new Map<string, string>();
  const micSessions = new Map<string, AppMicSession>();   // per app source
  const failedRowByKey = new Map<string, string>();       // key → eventId
  const gapMs = cfg.micGapMs ?? APP_MIC_GAP_MS;
  return {
    observe(signal, now) {
      if (!isMeetAppSource(signal.source)) return;
      const source = signal.source as string;
      const next = appMicSession(micSessions.get(source) ?? null, signal.micHeldSince, now, gapMs);
      if (next) micSessions.set(source, next);
      else micSessions.delete(source);
    },
    keyFor(signal) {
      const session = isMeetAppSource(signal.source) ? micSessions.get(signal.source as string) : undefined;
      return signalFailureKey({ ...signal, micSession: session?.id ?? null });
    },
    gate(key, now) {
      return startFailureGate(failures.get(key), now, cfg.cooldownMs, failureKeyCapped(key));
    },
    retryAfterMs(key) {
      return startFailureBackoffMs(failures.get(key)?.count ?? 0, cfg.cooldownMs);
    },
    noteStarted(eventId, key) {
      keyByEventId.delete(eventId);
      return failures.delete(key);
    },
    noteFailure({ eventId, key, now, manual }) {
      const failed = noteStartFailure(failures.get(key), now);
      if (manual) return { count: failed.rec.count, notify: failed.notify, dropRow: null };
      failures.set(key, failed.rec);
      keyByEventId.set(eventId, key);
      const earlier = failedRowByKey.get(key);
      failedRowByKey.set(key, eventId);
      return { count: failed.rec.count, notify: failed.notify, dropRow: earlier !== undefined && earlier !== eventId ? earlier : null };
    },
    manualDoOver(eventId, eventKey) {
      failures.delete(eventKey);
      const autoKey = keyByEventId.get(eventId);
      if (autoKey !== undefined) {
        failures.delete(autoKey);
        keyByEventId.delete(eventId);
      }
    },
    clearOnLeave() {
      failures.clear();
      keyByEventId.clear();
      micSessions.clear();
    },
    record(key) {
      return failures.get(key);
    },
  };
}

/**
 * Drop the status row noteFailure said gives way — only while it is still a
 * failed row (a later start of that event may have replaced it). True if a
 * row was dropped; the caller pushes the status.
 */
export function pruneFailedRow(rows: Map<string, { state: string }>, eventId: string | null): boolean {
  if (eventId === null || rows.get(eventId)?.state !== 'failed') return false;
  rows.delete(eventId);
  return true;
}
