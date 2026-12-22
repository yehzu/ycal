// "Merge with…" on a note: join the recordings of one meeting into one note.
// Main does the work and judges what may be joined (recordingMerge.ts); every
// change of selection asks it for a preview, so what the dialog promises is
// what the merge does.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CalendarEvent, MergeCandidate, MergeRequest, MergeResult } from '@shared/types';
import { APP_UNMERGE, UNMERGE_LATER } from '@shared/mergeEdits';
import { formatTime } from '../dates';

const PREVIEW_DELAY_MS = 250;
const ms = (iso: string): number => new Date(iso).getTime();
const span = (from: number, to: number): string => `${formatTime(new Date(from))} – ${formatTime(new Date(to))}`;

/** The event these recordings overlap most, if any. */
export function likeliestEvent(events: readonly CalendarEvent[], takes: ReadonlyArray<{ startedAt: number; endedAt: number }>): string | null {
  let best: { id: string; overlap: number } | null = null;
  for (const e of events) {
    const overlap = takes.reduce((sum, t) => sum + Math.max(0, Math.min(ms(e.end), t.endedAt) - Math.max(ms(e.start), t.startedAt)), 0);
    if (overlap > 0 && (!best || overlap > best.overlap)) best = { id: e.id, overlap };
  }
  return best?.id ?? null;
}

export function MergeDialog({ eventId, eventsBetween, onClose, onMerged }: {
  eventId: string;
  eventsBetween: (from: number, to: number) => Promise<CalendarEvent[]>;
  onClose: () => void;
  /** `gone` = the notes that are now part of the merged one. */
  onMerged: (eventId: string, gone: string[]) => void;
}) {
  const [candidates, setCandidates] = useState<MergeCandidate[] | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  // undefined = not chosen by hand: follows the best match.
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const [preview, setPreview] = useState<MergeResult | null>(null);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let off = false;
    box.current?.focus();
    void window.ycal.recordingsMergeCandidates(eventId).then(async (r) => {
      if (off) return;
      if (!r.ok) { setError(r.error); setCandidates([]); return; }
      setCandidates(r.candidates);
      setPicked(new Set(r.candidates.filter((c) => !c.blocked && c.sameMeet).map((c) => c.key)));
      if (r.candidates.length < 2) return;
      const day = new Date(r.candidates[0].startedAt); day.setHours(0, 0, 0, 0);
      const list = await eventsBetween(day.getTime(), day.getTime() + 36 * 3600_000).catch(() => []);
      if (!off) setEvents(list);
    });
    return () => { off = true; };
  }, [eventId]); // eslint-disable-line react-hooks/exhaustive-deps

  const takes = useMemo(() => (candidates ?? []).filter((c) => picked.has(c.key)), [candidates, picked]);
  // A recording of a calendar event can't also be filed under that event.
  const options = useMemo(() => events.filter((e) => !takes.some((t) => t.eventId === e.id)), [events, takes]);
  const ofEvent = takes.find((t) => !t.eventId.startsWith('meet-'));
  const into = ofEvent ? null : chosen === undefined ? likeliestEvent(options, takes) : chosen;
  const request = useMemo((): MergeRequest => {
    const ev = options.find((e) => e.id === into);
    return { keys: takes.map((t) => t.key), ...(ev ? { into: { eventId: ev.id, title: ev.title, accountId: ev.accountId } } : {}) };
  }, [takes, options, into]);

  useEffect(() => {
    setPreview(null);
    if (takes.length < 2) return undefined;
    let off = false;
    const timer = window.setTimeout(() => {
      void window.ycal.recordingsMerge({ ...request, dryRun: true }).then((r) => { if (!off) setPreview(r); });
    }, PREVIEW_DELAY_MS);
    return () => { off = true; window.clearTimeout(timer); };
  }, [request, takes.length]);

  const toggle = (key: string): void => setPicked((cur) => {
    const next = new Set(cur);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const merge = async (): Promise<void> => {
    setMerging(true); setError(null);
    const r = await window.ycal.recordingsMerge(request);
    if (r.ok) { onMerged(r.eventId, takes.map((t) => t.eventId)); return; }
    setMerging(false); setError(r.error);
  };

  // Counted by recording: two takes of one event can be merged with each other.
  const enough = (candidates ?? []).length >= 2;
  const problem = error ?? (preview && !preview.ok ? preview.error : null);
  return (
    <div className="nt-merge-bd" onMouseDown={(e) => { if (e.target === e.currentTarget && !merging) onClose(); }}>
      <div className="nt-merge" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Merge recordings"
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape' && !merging) onClose(); }}>
        <h2>Merge recordings</h2>
        {candidates === null ? <p>Looking for recordings…</p> : !enough ? (
          <p>No other recording from this day is on this Mac. Recordings can only be merged on the Mac that recorded them.</p>
        ) : <>
          <p>Pick the recordings of the same meeting.</p>
          <ul>
            {candidates.map((c) => (
              <li key={c.key} className={c.blocked ? 'off' : ''}>
                <label>
                  <input type="checkbox" checked={picked.has(c.key)} disabled={!!c.blocked || merging} onChange={() => toggle(c.key)} />
                  <span className="t">{span(c.startedAt, c.endedAt)}</span>
                  <span className="n">{c.title}</span>
                  {c.blocked ? <span className="w">{c.blocked}</span> : c.edited.length > 0 && <span className="w">edited</span>}
                </label>
              </li>
            ))}
          </ul>
          <label className="nt-merge-into">
            <span>Calendar event</span>
            {ofEvent ? <em>{ofEvent.title}</em> : (
              <select value={into ?? ''} disabled={merging} onChange={(e) => setChosen(e.target.value || null)}>
                <option value="">None — keep under the first recording</option>
                {options.map((e) => <option key={`${e.accountId}|${e.calendarId}|${e.id}`} value={e.id}>{`${span(ms(e.start), ms(e.end))} · ${e.title}`}</option>)}
              </select>
            )}
          </label>
          <div className="nt-merge-pre" aria-live="polite">
            {takes.length < 2 ? <p>Pick at least two recordings.</p>
              : problem ? <p className="bad">{problem}</p>
                : !preview?.ok ? <p>Checking…</p>
                  : <>
                    {preview.kept.length > 0 && <>
                      <p>Your edits are kept:</p>
                      <ul>
                        {preview.kept.map((k) => {
                          const c = takes.find((t) => t.key === k.key);
                          return <li key={k.key}>{c ? `${formatTime(new Date(c.startedAt))} — ` : ''}{k.text}</li>;
                        })}
                        {preview.terms > 0 && <li>{preview.terms} confirmed term{preview.terms === 1 ? '' : 's'}</li>}
                      </ul>
                    </>}
                    {preview.notes.map((n) => <p key={n} className="bad">{n}</p>)}
                    <p>A new summary is written from the corrected transcripts and notes. Your recordings and earlier edits are kept.</p>
                    {!APP_UNMERGE && <p><b>This can’t be undone in the app yet.</b> {UNMERGE_LATER}</p>}
                  </>}
          </div>
        </>}
        <footer>
          <button className="nt-btn" onClick={onClose} disabled={merging}>{enough ? 'Cancel' : 'Close'}</button>
          {enough && (
            <button className="nt-btn primary" disabled={merging || !preview?.ok || takes.length < 2} onClick={() => void merge()}>
              {merging ? 'Merging…' : takes.length >= 2 ? `Merge ${takes.length} recordings` : 'Merge'}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
