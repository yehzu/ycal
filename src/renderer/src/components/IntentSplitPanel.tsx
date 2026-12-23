// Notes split by intent, in the intents tab's side panel: the "A format, not a
// goal" switch and the parts filed under the selected intent. Renders nothing
// with the setting off. Apart from IntentSplitUI.tsx so that the panel doesn't
// pull in the intent page.

import { useMemo, useState } from 'react';
import type { MeetingNoteSummary } from '@shared/types';
import { ancestorIds, type Intent } from '@shared/intents';
import { splitView } from '@shared/intentSegments';
import { MONTH_SHORT } from '../dates';
import { targetContext, useSplitMeetings, useSplitStore } from '../intentSplit';
import type { IntentsStore } from '../intents';

const md = (ms: number): string => { const d = new Date(ms); return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`; };

/** The parts filed under this intent (or a child), newest meeting first, as the panel lists them. */
export function usePanelSplit(store: IntentsStore, notes: readonly MeetingNoteSummary[], scope: ReadonlySet<string>) {
  const cx = useSplitStore();
  const meetings = useSplitMeetings(cx, store, notes);
  return useMemo(() => {
    if (!cx) return null;
    const ctx = targetContext(store);
    return meetings.flatMap((m) => splitView(m.split, ctx).parts.filter((p) => p.to && scope.has(p.to)).map((part) => ({ part, note: m.note })))
      .sort((a, b) => (b.note.startedAt ?? 0) - (a.note.startedAt ?? 0));
  }, [cx, meetings, store, scope]);
}

export function PanelParts({ parts, onOpenNote }: { parts: NonNullable<ReturnType<typeof usePanelSplit>>; onOpenNote: (eventId: string) => void }) {
  if (!parts.length) return null;
  return (
    <div className="isp-f">
      <div className="isp-l">From format meetings</div>
      <ul className="isp-rec">
        {parts.slice(0, 3).map(({ part, note }) => (
          <li key={note.eventId + part.id}>
            <button title={`Open note: ${note.title}`} onClick={() => onOpenNote(note.eventId)}>
              <span className="isp-dot" /><span className="isp-t">{part.heading || '(no heading)'}</span>
              <span className="isp-d">{note.startedAt ? md(note.startedAt) : ''}</span>
            </button>
          </li>
        ))}
      </ul>
      {parts.length > 3 && <div className="isp-sec-hint">{parts.length - 3} more on the page</div>}
    </div>
  );
}

/** The switch. Saved like a goal: at once, and not part of the map's history. */
export function FormatField({ store, intent, readOnly }: { store: IntentsStore; intent: Intent; readOnly: boolean }) {
  const cx = useSplitStore();
  const [err, setErr] = useState<string | null>(null);
  if (!cx) return null;
  const on = !!intent.format;
  // The notes prompt drops what isn't about a goal, before there is anything to split.
  const goalOf = [...ancestorIds(store.intents, intent.id), intent.id].map((id) => store.byId.get(id)).find((i) => i?.goal || i?.description);
  return (
    <div className="isp-f isp-fmt">
      <div className="isp-l">Format</div>
      <button
        className={`toggle-row${on ? ' on' : ''}${readOnly ? ' disabled' : ''}`} role="switch" aria-checked={on} disabled={readOnly}
        onClick={() => { void store.run({ type: 'format', id: intent.id, format: !on }).then((r) => setErr(r.ok ? null : r.error)); }}
      >
        <span className="toggle-text">
          <span className="toggle-label">A format, not a goal</span>
          <span className="toggle-sub">Like a standup or a review. When a note is made for a meeting here, AI splits it by topic and files each part under the intent it is about.</span>
        </span>
        <span className="toggle-track" aria-hidden="true"><span className="toggle-knob" /></span>
      </button>
      {on && goalOf?.goal && <div className="isp-fmt-st">{goalOf.id === intent.id ? 'This intent' : goalOf.name} has a goal. Notes leave out what isn’t about it, so parts for other intents may be missing. Clear the goal to keep them.</div>}
      {err && <div className="isp-err">Couldn’t save: {err}</div>}
    </div>
  );
}
