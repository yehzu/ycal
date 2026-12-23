// The intents tab's right-side panel: what the selected mind-map node is
// for. Breadcrumb, name + colour, "N events · Xh", Goal and Description
// (edited in place — the same 'goal' / 'description' commands as the
// intent page), the few most recent meetings, and "Open page →".
// Read-only while the map plays back history. Closed by × or Esc.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import {
  INTENT_DESCRIPTION_MAX, INTENT_GOAL_MAX, INTENT_SPLIT_HINT_MAX, ancestorIds, descendantIds, type Intent,
} from '@shared/intents';
import { messageCount, rowsOf, useConnectorsStore } from '../connectors';
import type { IntentsStore } from '../intents';
import { MONTH_SHORT } from '../dates';
import { handleFieldKey, panelCounts } from '../intentPanelState';
import { FormatField, PanelParts, usePanelSplit } from './IntentSplitPanel';

const RECENT = 4;

function Field({ label, value, multiline, readOnly, placeholder, max, hint, onSave, onDone }: {
  label: string; value: string; multiline?: boolean; readOnly: boolean; placeholder: string; max: number;
  /** A line under the field: what the text is used for. */
  hint?: string;
  onSave: (v: string) => Promise<string | null>;
  /** After a save / cancel: focus goes back to the map if it was left on nothing (review item 7). */
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setDraft(null); setErr(null); }, [value, readOnly]);
  // Review item 7: a save / cancel from the keyboard (Enter, ⌘Enter, Esc)
  // hands focus back to the map once the input is gone — whenever the
  // re-render that removes it lands (the IPC round trip and the intents
  // push can come after the save resolves). A blur save (the user clicked
  // somewhere else) never steals focus.
  const refocus = useRef(false);
  const settleFocus = (): void => {
    const tryFocus = (): void => { const a = document.activeElement; if (!a || a === document.body) onDone(); };
    tryFocus();
    for (const ms of [0, 120, 400]) setTimeout(tryFocus, ms);
  };
  useEffect(() => {
    if (draft === null && refocus.current) { refocus.current = false; settleFocus(); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);
  const commit = async (fromKey = false): Promise<void> => {
    if (draft === null) return;
    if (fromKey) refocus.current = true;
    if (draft.trim() === value.trim()) { setDraft(null); return; }
    const e = await onSave(draft);
    if (e) { refocus.current = false; setErr(e); } else { setDraft(null); setErr(null); }
    // The value may have changed (and the input gone) before the save
    // resolved: the draft effect has run already — settle now.
    if (!e && refocus.current) { refocus.current = false; settleFocus(); }
  };
  const key = (e: React.KeyboardEvent): void => handleFieldKey(e, !!multiline, {
    commit: () => { void commit(true); },
    cancel: () => { refocus.current = true; setDraft(null); setErr(null); },
  });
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
      {hint && <div className="isp-sec-hint">{hint}</div>}
      {err && <div className="isp-err">Couldn’t save: {err}</div>}
    </div>
  );
}

export function IntentSidePanel({
  store, intent, readOnly, notes, onClose, onOpenPage, onOpenNote, onOpenEvent, onFieldDone,
}: {
  store: IntentsStore;
  intent: Intent;
  readOnly: boolean;
  notes: readonly MeetingNoteSummary[];
  onClose: () => void;
  onOpenPage: (id: string) => void;
  onOpenNote: (eventId: string) => void;
  onOpenEvent: (e: CalendarEvent, el: HTMLElement) => void;
  onFieldDone: () => void;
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
  // Counted like the map node (filed directly under this intent); the
  // subtree count is shown separately when it differs.
  const counts = useMemo(() => {
    const sub = new Set([intent.id, ...descendantIds(intents, intent.id)]);
    return panelCounts([...events, ...olderEvents], (e) => { const a = resolve(e); return a.state === 'filed' ? a.ids : null; }, intent.id, sub);
  }, [events, olderEvents, resolve, intents, intent.id]);
  const hours = counts.ownMin / 60;
  const cx = useConnectorsStore();
  const messages = useMemo(() => (cx ? messageCount(rowsOf(cx, new Set([intent.id]), store.state.alias)) : 0), [cx, intent.id, store.state]);
  const scope = useMemo(() => new Set([intent.id, ...descendantIds(intents, intent.id)]), [intents, intent.id]);
  const parts = usePanelSplit(store, notes, scope);
  const noteIds = useMemo(() => new Set(notes.map((n) => n.eventId)), [notes]);
  const crumb = ancestorIds(intents, intent.id).map((id) => byId.get(id)?.name).filter(Boolean) as string[];
  const md = (iso: string): string => { const d = new Date(iso); return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`; };
  const save = (field: 'goal' | 'description' | 'splitHint') => async (v: string): Promise<string | null> => {
    const r = await store.run(field === 'goal'
      ? { type: 'goal', id: intent.id, goal: v }
      : field === 'description' ? { type: 'description', id: intent.id, description: v } : { type: 'splitHint', id: intent.id, splitHint: v });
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
      <div className="isp-chips"><span className="isp-chip" title="Meetings filed directly under this intent (as on the map)">{counts.own} event{counts.own === 1 ? '' : 's'}{Math.round(hours) >= 1 ? ` · ${Math.round(hours)}h` : ''}</span>
        {messages > 0 && <span className="isp-chip" title="Sent from this intent, and the replies">{messages} message{messages === 1 ? '' : 's'}</span>}
        {counts.withSub > counts.own && <span className="isp-chip sub" title="Including meetings filed under child intents">{counts.withSub} with sub-intents</span>}
        {!readOnly && !!parts?.length && <span className="isp-chip xc" title="Parts of format meetings’ notes filed under this intent">¶ {parts.length} excerpt{parts.length === 1 ? '' : 's'}</span>}
        {readOnly && <span className="isp-chip ro">Read-only while viewing history</span>}</div>
      <div className="isp-body">
        <Field label="Goal" value={intent.goal ?? ''} readOnly={readOnly} placeholder="Add a goal" max={INTENT_GOAL_MAX} onSave={save('goal')} onDone={onFieldDone} />
        <Field label="Description" value={intent.description ?? ''} multiline readOnly={readOnly} placeholder="Add a description" max={INTENT_DESCRIPTION_MAX} onSave={save('description')} onDone={onFieldDone} />
        <FormatField store={store} intent={intent} readOnly={readOnly} />
        {parts && !intent.format && (
          <Field
            label="What belongs here" value={intent.splitHint ?? ''} multiline readOnly={readOnly} placeholder="Say what belongs here" max={INTENT_SPLIT_HINT_MAX}
            hint="Only for filing parts of format meetings’ notes. How notes are written doesn’t change." onSave={save('splitHint')} onDone={onFieldDone}
          />
        )}
        {!readOnly && parts && <PanelParts parts={parts} onOpenNote={onOpenNote} />}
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
