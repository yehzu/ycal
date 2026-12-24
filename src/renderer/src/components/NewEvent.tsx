// Creating an event: drag on an empty part of the week or day grid, or the +
// in the toolbar; a small form beside it.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isEmail, matchGuests, type GuestSuggestion } from '@shared/calendarWrite';
import { UNDO_MS, useWrite, type CalendarWrite, type Draft } from '../calendarWrite';
import { DOW_SHORT, MONTH_SHORT, addDays, fmtDate, formatTime } from '../dates';
import { Icon } from './Icon';

const hm = (min: number): string => formatTime(new Date(2000, 0, 1, Math.floor(min / 60), min % 60));
const lengthText = (m: number): string => (m < 60 ? `${m} min` : `${m / 60} h`);
const dayOf = (date: string): Date => { const [y, m, d] = date.split('-').map(Number); return new Date(y, m - 1, d); };
const at = (date: string, min: number): string => { const d = dayOf(date); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, min).toISOString(); };

interface Guest { email: string; name: string }

export function NewEvent() {
  const w = useWrite();
  return w?.draft ? <Form key={w.draft.requestId} w={w} draft={w.draft} /> : null;
}

function Form({ w, draft }: { w: CalendarWrite; draft: Draft }) {
  const own = useMemo(() => {
    // The account whose meetings have guests comes first.
    const meets = (id: string): number => w.accounts.findIndex((a) => a.id === id);
    return w.calendars.filter((c) => c.accessRole === 'owner' && w.mayWrite(c.accountId))
      .sort((a, b) => Number(b.primary) - Number(a.primary) || meets(a.accountId) - meets(b.accountId));
  }, [w]);
  const [guestList, setGuestList] = useState<GuestSuggestion[]>([]);
  useEffect(() => { let on = true; void w.guests().then((g) => { if (on) setGuestList(g); }); return () => { on = false; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [picked, setPicked] = useState<string | null>(null);
  const domain = guestList[0]?.email.split('@')[1];
  const first = own.find((c) => c.primary && domain && w.accounts.find((a) => a.id === c.accountId)?.email.endsWith(`@${domain}`)) ?? own[0];
  // Once a try may have got through, the event stays on that calendar: its id
  // keeps it from being made twice there, not on another one.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const chosen = own.find((c) => `${c.accountId}|${c.id}` === (sentTo ?? picked));
  const cal = chosen ?? (sentTo ? undefined : first);
  const me = w.accounts.find((a) => a.id === cal?.accountId)?.email ?? '';
  const [guests, setGuests] = useState<Guest[]>([]);
  const [phase, setPhase] = useState<'edit' | 'wait' | 'busy'>('edit');
  const [error, setError] = useState<{ text: string; permission: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const o = new ResizeObserver(() => setHeight(ref.current?.offsetHeight ?? 0));
    if (ref.current) o.observe(ref.current);
    return () => o.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const { offsetWidth: bw, offsetHeight: bh } = ref.current;
    const a = draft.rect;
    const left = !a ? window.innerWidth / 2 - bw / 2 : a.right + 8 + bw <= window.innerWidth - 12 ? a.right + 8 : Math.max(12, a.left - 8 - bw);
    setPos({ left, top: Math.max(60, Math.min(a ? a.top : 96, window.innerHeight - bh - 12)) });
  }, [draft.rect, height]);

  const title = draft.title.trim();
  const locked = phase !== 'edit';
  const ready = !!title && !!cal;
  const send = async (): Promise<void> => {
    setPhase('busy');
    const r = await w.create({
      requestId: draft.requestId, accountId: cal!.accountId, calendarId: cal!.id, title,
      start: at(draft.date, draft.startMin), end: at(draft.date, draft.endMin),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, guests: guests.map((g) => g.email),
    });
    if (r.ok) return;                                                       // the form is gone
    setPhase('edit');
    const mayExist = r.reason === 'unknown' || r.reason === 'created';
    if (mayExist) setSentTo(`${cal!.accountId}|${cal!.id}`);
    setError({
      text: mayExist ? r.message : sentTo ? `Not saved. ${r.message}` : `Not created. ${r.message}${guests.length ? ' No invites were sent.' : ''}`,
      permission: r.reason === 'permission',
    });
  };
  const create = (): void => {
    if (!ready || locked) return;
    setError(null);
    if (guests.length === 0) { void send(); return; }
    setPhase('wait');
    timer.current = setTimeout(() => { void send(); }, UNDO_MS);
  };
  const undo = (): void => { clearTimeout(timer.current); setPhase('edit'); };
  const close = (): void => { if (phase !== 'busy') w.closeDraft(); };

  const days = useMemo(() => {
    const list = Array.from({ length: 120 }, (_, i) => addDays(new Date(), i - 7));
    return list.some((d) => fmtDate(d) === draft.date) ? list : [dayOf(draft.date), ...list];
  }, [draft.date]);
  const quarters = Array.from({ length: 96 }, (_, i) => i * 15);

  return (
    <div
      ref={ref} className="wr-new" style={pos} role="dialog" aria-label="New event"
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape' && !e.nativeEvent.isComposing) { if (phase === 'wait') undo(); else close(); } }}
    >
      <div className="wr-nh">
        <input
          autoFocus className="wr-title" placeholder="Event title" aria-label="Event title" value={draft.title} disabled={locked}
          onChange={(e) => w.setDraft({ title: e.target.value })}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) create(); }}
        />
        <button className="b-ico sm" onClick={close} disabled={phase === 'busy'} aria-label="Close"><Icon name="x" size={13} /></button>
      </div>
      {!cal ? (
        <div className="wr-perm in"><span>To create events from yCal, sign in to Google again.</span><button onClick={w.signInAgain}>Sign in again</button></div>
      ) : (
        <fieldset className="wr-nb" disabled={locked}>
          <div className="wr-row"><Icon name="clock" size={14} />
            <select aria-label="Date" value={draft.date} onChange={(e) => w.setDraft({ date: e.target.value })}>
              {days.map((d) => <option key={fmtDate(d)} value={fmtDate(d)}>{DOW_SHORT[d.getDay()]}, {MONTH_SHORT[d.getMonth()]} {d.getDate()}</option>)}
            </select>
            <select
              aria-label="Starts" value={draft.startMin}
              onChange={(e) => { const s = Number(e.target.value); w.setDraft({ startMin: s, endMin: Math.min(1440, s + draft.endMin - draft.startMin) }); }}
            >
              {quarters.map((m) => <option key={m} value={m}>{hm(m)}</option>)}
            </select>
            <span>–</span>
            <select aria-label="Ends" value={draft.endMin} onChange={(e) => w.setDraft({ endMin: Number(e.target.value) })}>
              {quarters.map((m) => m + 15).filter((m) => m > draft.startMin).map((m) => <option key={m} value={m}>{hm(m % 1440)} ({lengthText(m - draft.startMin)})</option>)}
            </select>
          </div>
          <div className="wr-row"><Icon name="cal" size={14} />
            <i style={{ background: cal.color }} />
            <select className="wide" aria-label="Calendar" value={`${cal.accountId}|${cal.id}`} disabled={!!sentTo} onChange={(e) => setPicked(e.target.value)}>
              {w.accounts.filter((a) => own.some((c) => c.accountId === a.id)).map((a) => (
                <optgroup key={a.id} label={a.email}>
                  {own.filter((c) => c.accountId === a.id).map((c) => <option key={c.id} value={`${c.accountId}|${c.id}`}>{c.name}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
          {sentTo && <div className="wr-kept">The event may already be on this calendar.</div>}
          <div className="wr-row top"><Icon name="ppl" size={14} />
            <Guests all={guestList} me={me} guests={guests} setGuests={setGuests} />
          </div>
        </fieldset>
      )}
      {error && (
        <div className="wr-err in" role="alert"><span>{error.text}</span>
          {error.permission && <button onClick={w.signInAgain}>Sign in again</button>}</div>
      )}
      {phase === 'wait' ? (
        <div className="wr-nf wait"><i style={{ animationDuration: `${UNDO_MS}ms` }} /><span>Inviting {guests.length}…</span><button className="wr-go" autoFocus onClick={undo}>Undo</button></div>
      ) : (
        <div className="wr-nf">
          <button className="wr-cancel" onClick={close} disabled={locked}>Cancel</button>
          <button className="wr-go" disabled={!ready || locked} onClick={create}>
            {phase === 'busy' ? 'Creating…' : guests.length ? `Create and invite ${guests.length}` : 'Create'}
          </button>
        </div>
      )}
    </div>
  );
}

function Guests({ all, me, guests, setGuests }: { all: GuestSuggestion[]; me: string; guests: Guest[]; setGuests: (g: Guest[]) => void }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  const taken = useMemo(() => new Set([me.toLowerCase(), ...guests.map((g) => g.email)]), [guests, me]);
  const typed = q.trim().toLowerCase();
  const found = useMemo(() => matchGuests(all, q, taken), [all, q, taken]);
  const free = isEmail(typed) && !taken.has(typed) && !found.some((p) => p.email === typed);
  const options: Array<Guest & { meetings?: number }> = free ? [...found, { email: typed, name: typed }] : found;
  const add = (g: Guest | undefined): void => { if (!g) return; setGuests([...guests, { email: g.email, name: g.name }]); setQ(''); setI(0); setOpen(false); };
  return (
    <div className="wr-guests">
      <div className="wr-gin">
        <input
          placeholder="Add guests" aria-label="Add guests" role="combobox" aria-expanded={open && options.length > 0} value={q}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onBlur={() => setOpen(false)}
          onChange={(e) => { setQ(e.target.value); setI(0); setOpen(true); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown') { e.preventDefault(); if (open) setI(Math.min(i + 1, options.length - 1)); else setOpen(true); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setI(Math.max(i - 1, 0)); }
            else if ((e.key === 'Enter' || e.key === ',' || (e.key === 'Tab' && typed)) && open && options.length > 0) { e.preventDefault(); add(options[i]); }
            else if (e.key === ',') e.preventDefault();
            else if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); }
            else if (e.key === 'Backspace' && !q && guests.length > 0) setGuests(guests.slice(0, -1));
          }}
        />
        {open && options.length > 0 && (
          <div className="wr-sug" role="listbox">
            {!typed && <div className="wr-sug-h">People you meet most</div>}
            {options.map((p, k) => (
              <button
                key={p.email} type="button" role="option" aria-selected={k === i} className={k === i ? 'on' : ''}
                onMouseEnter={() => setI(k)} onMouseDown={(e) => { e.preventDefault(); add(p); }}
              >
                <span>{p.meetings === undefined ? `Invite ${p.email}` : p.name}{!!p.meetings && <em>{p.meetings} meeting{p.meetings === 1 ? '' : 's'}</em>}</span>
                <small>{p.meetings === undefined ? 'Not in your past meetings' : p.email}</small>
              </button>
            ))}
          </div>
        )}
        {open && !!typed && options.length === 0 && <div className="wr-sug none">Nobody you’ve met matches. Type a full email address.</div>}
      </div>
      <div className="wr-chips">
        {guests.length > 0 && <span className="wr-g">You</span>}
        {guests.map((g) => (
          <span key={g.email} className="wr-g" title={g.email}>{g.name}
            <button type="button" aria-label={`Remove ${g.name}`} onClick={() => setGuests(guests.filter((x) => x !== g))}><Icon name="x" size={10} /></button>
          </span>
        ))}
      </div>
    </div>
  );
}

/** Drag on an empty part of a day column; `block` is the time being chosen. */
export function useDragToCreate(col: React.RefObject<HTMLDivElement | null>, date: string, hourHeight: number) {
  const w = useWrite();
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  if (!w) return { onPointerDown: undefined, block: null };
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const t = e.target as HTMLElement;
    const el = col.current;
    if (e.button !== 0 || !el || !(t === el || t.classList.contains('tv-grid-row') || t.classList.contains('b-rest'))) return;
    const minAt = (y: number): number => Math.max(0, Math.min(1440, ((y - el.getBoundingClientRect().top) / hourHeight) * 60));
    const from = Math.min(1425, Math.floor(minAt(e.clientY) / 15) * 15);
    const y0 = e.clientY;
    let cur: { a: number; b: number } | null = null;
    const move = (ev: PointerEvent): void => {
      if (!cur && Math.abs(ev.clientY - y0) < 6) return;
      const m = minAt(ev.clientY);
      cur = m >= from ? { a: from, b: Math.max(from + 15, Math.ceil(m / 15) * 15) } : { a: Math.floor(m / 15) * 15, b: from + 15 };
      setDrag(cur);
    };
    const end = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', end);
      stop.current = null;
      setDrag(null);
    };
    const up = (): void => {
      end();
      if (!cur) return;
      const r = el.getBoundingClientRect();
      const y = (m: number): number => (m / 60) * hourHeight;
      w.openDraft({ date, startMin: cur.a, endMin: cur.b, rect: new DOMRect(r.left, r.top + y(cur.a), r.width, y(cur.b - cur.a)) });
    };
    stop.current?.();
    stop.current = end;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', end);
  };
  const d = drag ?? (w.draft?.date === date ? { a: w.draft.startMin, b: w.draft.endMin } : null);
  const block = d && (
    <div className="wr-draft" style={{ top: (d.a / 60) * hourHeight, height: Math.max(14, ((d.b - d.a) / 60) * hourHeight - 2) }}>
      <b>{(!drag && w.draft?.title.trim()) || 'New event'}</b> {hm(d.a)} – {hm(d.b % 1440)}
    </div>
  );
  return { onPointerDown, block };
}
