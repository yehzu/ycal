// A note's action items, one group per person. Only the user's own can be
// ticked; everybody else's are listed and never count as open.

import { useEffect, useRef, useState } from 'react';
import type { ShownAction } from '@shared/noteActions';
import type { OwnerGroup } from '@shared/noteOwner';
import { NoteInline } from './NoteMarkdown';

/** Shows markdown; a click (not on a link) edits its source. */
function MdField({ text, className, placeholder, label, onCommit }: {
  text: string; className: string; placeholder: string; label: string; onCommit: (v: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const fit = (): void => {
    const el = ref.current; if (!el) return;
    el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`;
  };
  const editing = draft !== null;
  useEffect(() => { if (editing) { fit(); ref.current?.select(); } }, [editing]);
  if (draft === null) {
    return (
      <div className={className + ' nt-field'} role="button" tabIndex={0} aria-label={label}
        onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) setDraft(text); }}
        onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); setDraft(text); } }}>
        {text ? <NoteInline text={text} /> : <span className="nt-field-empty">{placeholder}</span>}
      </div>
    );
  }
  const commit = (): void => {
    const v = draft.replace(/\s+/g, ' ').trim();
    setDraft(null);
    if (v !== text.replace(/\s+/g, ' ').trim()) onCommit(v);
  };
  return (
    <textarea ref={ref} className={className + ' nt-field-in'} rows={1} autoFocus aria-label={label} placeholder={placeholder}
      value={draft} onChange={(e) => { setDraft(e.target.value); fit(); }} onBlur={commit}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;   // the input method's own Enter / Esc
        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(null); }
      }} />
  );
}

export function ActionGroups({ groups, titles = true, onToggle, onText, onOwner, onRemove }: {
  groups: ReadonlyArray<OwnerGroup<ShownAction>>;
  /** false where the heading above already says whose they are. */
  titles?: boolean;
  onToggle: (a: ShownAction) => void;
  /** Absent = read only (ticks aside). */
  onText?: (a: ShownAction, v: string) => void;
  onOwner?: (a: ShownAction, v: string) => void;
  onRemove?: (a: ShownAction) => void;
}) {
  return (
    <div className="nt-ag">
      {groups.map((g) => (
        <div key={(g.mine ? 'me:' : 'o:') + g.key} className={'nt-ag-g' + (g.mine ? ' mine' : '')} data-owner={g.title}>
          {titles && <div className="nt-ag-h">{g.title}</div>}
          <ul>
            {g.items.map((a) => {
              // The cell's own words, where they say more than the group's name.
              const word = (s: string): string => s.toLowerCase().replace(/[[\]*\s]+/g, '');
              const other = !!a.owner && word(a.owner) !== word(g.title) && word(a.owner) !== '我';
              return (
                <li key={a.id} data-nb={`actions.${a.id}`} className={'nt-ag-i' + (g.mine && a.done ? ' done' : '')}>
                  {g.mine
                    ? <button className={'nt-checkbox' + (a.done ? ' on' : '')} role="checkbox" aria-checked={a.done} aria-label={a.text} onClick={() => onToggle(a)} />
                    : <span className="nt-ag-dot" aria-hidden="true" />}
                  {onText
                    ? <MdField className="tx" text={a.text} placeholder="Action…" label="Action" onCommit={(v) => onText(a, v)} />
                    : <div className="tx"><NoteInline text={a.text} /></div>}
                  {onOwner
                    ? <span className={'nt-ag-owner' + (other ? ' other' : '')}><MdField className="nt-owner" text={a.owner ?? ''} placeholder="unassigned" label="Owner" onCommit={(v) => onOwner(a, v)} /></span>
                    : other ? <span className="nt-ag-owner other"><span className="nt-owner">{a.owner}</span></span> : null}
                  {a.due && <span className="nt-ag-due" title="Due">{a.due}</span>}
                  {onRemove && <button className="del" title="Remove" onClick={() => onRemove(a)}>×</button>}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
