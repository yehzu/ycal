// Notes split by intent, in the note itself: one line saying where its parts
// went, that unfolds to the parts. The note's own sections are not touched.
// Renders nothing with the setting off, or for a meeting under no format.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MeetingNote, NoteOverlay } from '@shared/types';
import { formatOf, meetingParts, targetContext, useSplitStore, type ShownPart, type SplitStore } from '../intentSplit';
import { MoveButton, PartLines, SplitLine, SplitNotice } from './IntentSplitUI';
import { IntentTag, useIntentUi, type IntentUi } from './IntentsUI';
import { NoteInline } from './NoteMarkdown';

const HIGHLIGHT_MS = 2500;

interface Props { base: MeetingNote; overlay: NoteOverlay | undefined }

/** With the setting off not even a hook runs: the page is the one without this feature. */
export function NoteSplit(p: Props) {
  const cx = useSplitStore();
  const ui = useIntentUi();
  return cx && ui && p.base.hasSummary ? <ByIntent {...p} cx={cx} ui={ui} /> : null;
}

function ByIntent({ base, overlay, cx, ui }: Props & { cx: SplitStore; ui: IntentUi }) {
  const bodyId = useId();
  const root = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [lit, setLit] = useState<string | null>(null);
  const { store } = ui;
  const split = cx.index.get(base.id);
  const view = useMemo(() => meetingParts(base.id, split, targetContext(store), base, overlay), [store, split, base, overlay]);

  // Opened from a part on an intent's page: unfold, go to that part, mark it for a moment.
  const wanted = cx.focus?.eventId === base.id ? cx.focus.part : null;
  const { seen } = cx;
  useEffect(() => {
    if (!wanted) return;
    setOpen(true); setLit(wanted); seen();
  }, [wanted, seen]);
  useEffect(() => {
    if (!lit) return;
    [...(root.current?.querySelectorAll<HTMLElement>('[data-part]') ?? [])].find((el) => el.dataset.part === lit)?.scrollIntoView({ block: 'center' });
    const t = setTimeout(() => setLit(null), HIGHLIGHT_MS);
    return () => clearTimeout(t);
  }, [lit]);

  // An event that isn't loaded can't be asked which intent it is under: a note that was split still says so.
  const event = store.events.find((e) => e.id === base.id) ?? store.olderEvents.find((e) => e.id === base.id);
  if (event ? !formatOf(store, event) : !split) return null;

  const filed = view.parts.filter((p) => p.to), unsorted = view.parts.filter((p) => !p.to);
  const has = !!split?.record && view.status !== 'no-intents' && view.parts.length > 0;
  const name = (id: string | null): string => (id ? store.byId.get(id)?.name ?? '' : 'Not sorted');
  const row = (p: ShownPart): JSX.Element => {
    const intent = p.to ? store.byId.get(p.to) : undefined;
    return (
      <li key={p.id} data-part={p.id} className={`nt-sp-p${lit === p.id ? ' lit' : ''}`} style={intent && { ['--ic' as never]: intent.color }}>
        <div className="nt-sp-h">
          {intent && <IntentTag intent={intent} onOpen={ui.openIntent} />}
          <b>{p.heading || <NoteInline text={p.pieces[0]?.text ?? ''} />}</b>
          <MoveButton cx={cx} store={store} part={p} label={p.to ? 'Move…' : 'File under…'} />
        </div>
        <PartLines part={p} />
        {p.by === 'user' && (
          <div className="nt-sp-was">
            Filed by you{p.aiTo !== undefined && p.aiTo !== p.to ? `; the split had it under ${name(p.aiTo)}` : ''}
            <button className="f-lnk" onClick={() => cx.forget(base.id, p.keys)}>Undo</button>
          </div>
        )}
      </li>
    );
  };
  return (
    <section className="nt-section nt-fold nt-sp" data-section="split" ref={root}>
      <div className="nt-fold-h">
        {has ? (
          <button className="nt-fold-b" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            <span className={'chev' + (open ? ' open' : '')} aria-hidden="true">▸</span>
            <span className="t">By intent</span><span className="c">{view.parts.length}</span>
          </button>
        ) : <div className="nt-fold-b still"><span className="t">By intent</span></div>}
      </div>
      <div className="nt-sp-line"><SplitLine cx={cx} store={store} eventId={base.id} parts={view} onOpen={ui.openIntent} /></div>
      {has && (
        <div id={bodyId} className="nt-fold-c" hidden={!open}>
          <ul className="nt-sp-l">{filed.map(row)}</ul>
          {unsorted.length > 0 && <>
            {filed.length > 0 && <div className="nt-sp-un">Not sorted</div>}
            <ul className="nt-sp-l">{unsorted.map(row)}</ul>
          </>}
        </div>
      )}
      <SplitNotice cx={cx} />
    </section>
  );
}
