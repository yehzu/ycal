// The intents tab's right-side panel: what the selected mind-map node is
// for. Breadcrumb, name + colour, "N events · Xh", Goal and Description
// (edited in place — the same 'goal' / 'description' commands as the
// intent page), the few most recent meetings, and "Open page →".
// Read-only while the map plays back history. Closed by × or Esc.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import {
  INTENT_DESCRIPTION_MAX, INTENT_GOAL_MAX, ancestorIds, descendantIds, type Intent,
} from '@shared/intents';
import type { IntentsStore } from '../intents';
import { MONTH_SHORT } from '../dates';

const RECENT = 4;

function Field({ label, value, multiline, readOnly, placeholder, max, onSave }: {
  label: string; value: string; multiline?: boolean; readOnly: boolean; placeholder: string; max: number;
  onSave: (v: string) => Promise<string | null>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setDraft(null); setErr(null); }, [value, readOnly]);
  const commit = async (): Promise<void> => {
    if (draft === null) return;
    if (draft.trim() === value.trim()) { setDraft(null); return; }
    const e = await onSave(draft);
    if (e) setErr(e); else { setDraft(null); setErr(null); }
  };
  const key = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(null); setErr(null); }
    else if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); void commit(); }
  };
  const Tag = multiline ? 'textarea' : 'input';
  return (
    <div className="isp-f">
      <div className="isp-l">{label}</div>
      {draft !== null ? (
        <Tag
          className="isp-in"
          autoFocus
          value={draft}
          maxLength={max}
          placeholder={placeholder}
          {...(multiline ? { rows: Math.min(10, Math.max(3, draft.split('\n').length + 1)) } : {})}
          onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value)}
          onBlur={() => void commit()}
          onKeyDown={key}
        />
      ) : value ? (
        <div
          className={`isp-v${multiline ? ' ml' : ''}${readOnly ? '' : ' ed'}`}
          title={readOnly ? undefined : `Edit ${label.toLowerCase()}`}
          onClick={() => { if (!readOnly) setDraft(value); }}
        >{value}</div>
      ) : readOnly ? (
        <div className="isp-v isp-empty">—</div>
      ) : (
        <button className="isp-add" onClick={() => setDraft('')}>{placeholder}</button>
      )}
      {err && <div className="isp-err">Couldn’t save: {err}</div>}
    </div>
  );
}

export function IntentSidePanel({
  store, intent, readOnly, notes, onClose, onOpenPage, onOpenNote, onOpenEvent,
}: {
  store: IntentsStore;
  intent: Intent;
  readOnly: boolean;
  notes: readonly MeetingNoteSummary[];
  onClose: () => void;
  onOpenPage: (id: string) => void;
  onOpenNote: (eventId: string) => void;
  onOpenEvent: (e: CalendarEvent, el: HTMLElement) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const { events, olderEvents, resolve, intents, byId } = store;
  const past = useMemo(() => {
    const scope = new Set([intent.id, ...descendantIds(intents, intent.id)]);
    const now = Date.now();
    return [...events, ...olderEvents].filter((e, k, all) => {
      if (e.allDay || Date.parse(e.start) >= now || all.findIndex((x) => x.id === e.id) !== k) return false;
      const a = resolve(e);
      return a.state === 'filed' && a.ids.some((id) => scope.has(id));
    }).sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  }, [events, olderEvents, resolve, intents, intent.id]);
  // Whole hours, omitted under 1h — the same format as the map node's meta (metaText).
  const hours = past.reduce((s, e) => s + Math.max(0, Date.parse(e.end) - Date.parse(e.start)), 0) / 3_600_000;
  const noteIds = useMemo(() => new Set(notes.map((n) => n.eventId)), [notes]);
  const crumb = ancestorIds(intents, intent.id).map((id) => byId.get(id)?.name).filter(Boolean) as string[];
  const md = (iso: string): string => { const d = new Date(iso); return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`; };
  const save = (field: 'goal' | 'description') => async (v: string): Promise<string | null> => {
    const r = await store.run(field === 'goal'
      ? { type: 'goal', id: intent.id, goal: v }
      : { type: 'description', id: intent.id, description: v });
    return r.ok ? null : r.error;
  };
  return (
    <aside
      ref={ref}
      className="isp"
      style={{ ['--ic' as never]: intent.color }}
      tabIndex={-1}
      aria-label={`Intent: ${intent.name}`}
      onKeyDown={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (e.key === 'Escape' && tag !== 'INPUT' && tag !== 'TEXTAREA') { e.preventDefault(); e.stopPropagation(); onClose(); }
      }}
    >
      <div className="isp-h">
        <div className="isp-crumb">{crumb.length ? crumb.join(' › ') : '\u00a0'}</div>
        <button className="isp-x" title="Close (Esc)" aria-label="Close" onClick={onClose}>×</button>
      </div>
      <h3 className="isp-name"><i />{intent.name}{intent.archived && <span className="isp-arch">archived</span>}</h3>
      <div className="isp-chips"><span className="isp-chip">{past.length} event{past.length === 1 ? '' : 's'}{Math.round(hours) >= 1 ? ` · ${Math.round(hours)}h` : ''}</span>
        {readOnly && <span className="isp-chip ro">Read-only while viewing history</span>}</div>
      <div className="isp-body">
        <Field label="Goal" value={intent.goal ?? ''} readOnly={readOnly} placeholder="Add a goal" max={INTENT_GOAL_MAX} onSave={save('goal')} />
        <Field label="Description" value={intent.description ?? ''} multiline readOnly={readOnly} placeholder="Add a description" max={INTENT_DESCRIPTION_MAX} onSave={save('description')} />
        <div className="isp-f">
          <div className="isp-l">Recent</div>
          {past.length === 0 ? <div className="isp-v isp-empty">No meetings filed here yet.</div> : (
            <ul className="isp-rec">
              {past.slice(0, RECENT).map((e) => (
                <li key={e.id}>
                  <button
                    title={noteIds.has(e.id) ? 'Open note' : 'Open event'}
                    onClick={(ev) => (noteIds.has(e.id) ? onOpenNote(e.id) : onOpenEvent(e, ev.currentTarget))}
                  >
                    <span className="isp-dot" style={{ ['--c' as never]: e.color }} />
                    <span className="isp-t">{e.title || '(untitled)'}</span>
                    <span className="isp-d">{md(e.start)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="isp-foot">
        <button className="isp-open" onClick={() => onOpenPage(intent.id)}>Open page →</button>
      </div>
    </aside>
  );
}
