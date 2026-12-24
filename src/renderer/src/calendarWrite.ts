// Replying to invites and creating events: the window's side. Off (the
// default) = `useCalendarWrite` answers null, and nothing that depends on it
// renders or listens.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountSummary, CalendarEvent, CalendarSummary } from '@shared/types';
import {
  ANSWER_WORD, canAnswer, canAnswerFollowing, organizes, unansweredInvites, whyNotEdit, withAnswer,
  type AskedReply, type CreateRequest, type EditRequest, type Following, type FollowingAnswer, type FollowingPlan, type GuestSuggestion, type InviteAnswer, type WriteResult, type WriteStatus,
} from '@shared/calendarWrite';
import { fmtDate } from './dates';

/** An event with guests waits this long for an Undo before anything is sent. A reply doesn't. */
export const UNDO_MS = 5_000;
const TOAST_MS = 4_000;

export interface Draft {
  requestId: string;
  date: string;          // YYYY-MM-DD
  startMin: number;
  endMin: number;        // over 1440: ends on a later day
  title: string;
  /** Where it was started from; null = no place of its own. */
  rect: DOMRect | null;
  /** The event being changed, as it was when the form opened; null = a new one. */
  edit: CalendarEvent | null;
}
interface Reply {
  /** As Google has it: without the answer that is only shown so far. */
  event: CalendarEvent;
  answer: InviteAnswer;
  /** The dates after it too. */
  following?: Following;
}
export interface ReplyError {
  text: string;
  /** What was answered: trying again starts from it, wherever this is shown. */
  event: CalendarEvent;
  answer: InviteAnswer;
  note: string;
  following?: Following;
  permission: boolean;
}

export interface CalendarWrite {
  /** The events with the answers just given in them. Only shown: nothing is
   * kept as answered before Google says so, so a failure needs no undoing. */
  events: CalendarEvent[];
  calendars: CalendarSummary[];
  accounts: AccountSummary[];
  /** false = this Mac's sign-in may not write; unknown counts as yes. */
  mayWrite: (accountId: string) => boolean;
  canAnswer: (e: CalendarEvent) => boolean;
  organizes: (e: CalendarEvent) => boolean;
  signInAgain: () => void;
  errors: ReadonlyMap<string, ReplyError>;
  /** `plan`: the dates after it too, as was shown. */
  reply: (e: CalendarEvent, answer: InviteAnswer, plan?: FollowingPlan) => void;
  canAnswerFollowing: (e: CalendarEvent) => boolean;
  /** What answering the dates after it too would change. Sends nothing. */
  planFollowing: (e: CalendarEvent) => Promise<FollowingAnswer>;
  tryAgain: (x: ReplyError) => void;
  dismiss: (x: ReplyError) => void;
  /** To the organizer, with the answer already given: a reply of its own. */
  addNote: (e: CalendarEvent, note: string) => void;
  invites: CalendarEvent[];
  toast: string | null;
  draft: Draft | null;
  /** Why this event can't be changed here; null = it can. */
  whyNotEdit: (e: CalendarEvent) => string | null;
  openDraft: (d: Omit<Draft, 'requestId' | 'title' | 'edit'>) => void;
  openEdit: (e: CalendarEvent, rect: DOMRect | null) => void;
  /** The form is waiting or sending: another one would throw it away. */
  holdDraft: (on: boolean) => void;
  setDraft: (patch: Partial<Draft>) => void;
  closeDraft: () => void;
  create: (req: CreateRequest) => Promise<WriteResult>;
  edit: (req: EditRequest) => Promise<WriteResult>;
  guests: () => Promise<GuestSuggestion[]>;
}

export const CalendarWriteCtx = createContext<CalendarWrite | null>(null);
export const useWrite = (): CalendarWrite | null => useContext(CalendarWriteCtx);

export const eventKey = (e: Pick<CalendarEvent, 'accountId' | 'id'>): string => `${e.accountId}|${e.id}`;
/** A date of a series says so, and how many after it were answered with it. */
const label = (x: Reply, dates: number): string => {
  const which = !x.event.recurringEventId ? '' : dates > 1 ? ` · this date and ${dates - 1} after it` : ' · this date';
  return `${ANSWER_WORD[x.answer]} · ${x.event.title}${which}`;
};
const request = (x: Reply, note: string): AskedReply =>
  ({ accountId: x.event.accountId, eventId: x.event.id, answer: x.answer, note, event: x.event, ...(x.following ? { following: x.following } : {}) });
const failed = (message: string): WriteResult & { ok: false } => ({ ok: false, reason: 'unknown', message });

export function useCalendarWrite(p: {
  enabled: boolean;
  accounts: AccountSummary[];
  calendars: CalendarSummary[];
  events: CalendarEvent[];
  now: Date;
  applyWritten: (rows: CalendarEvent[], whole: boolean) => void;
  refreshEvents: () => Promise<void>;
  signIn: () => Promise<unknown>;
}): CalendarWrite | null {
  const { enabled, accounts, calendars, events, applyWritten, refreshEvents, signIn } = p;
  const [status, setStatus] = useState<WriteStatus | null>(null);
  /** On their way to Google; the newest of each event. */
  const [sending, setSending] = useState<ReadonlyMap<string, Reply>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, ReplyError>>(new Map());
  const [toast, setToast] = useState<string | null>(null);
  const [draft, setDraftState] = useState<Draft | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const going = useRef(sending);
  const held = useRef(false);
  const google = useRef(events);
  google.current = events;
  const atGoogle = useCallback((e: CalendarEvent) => google.current.find((x) => eventKey(x) === eventKey(e) && x.calendarId === e.calendarId) ?? e, []);

  const readStatus = useCallback(async () => { setStatus(await window.ycal.calendarWriteStatus()); }, []);
  useEffect(() => {
    if (enabled) { void readStatus(); return; }
    // Switched off (here or on another Mac).
    setErrors(new Map()); setDraftState(null); setStatus(null); setToast(null);
  }, [enabled, accounts, readStatus]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const say = useCallback((text: string) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  const change = <V,>(set: (f: (m: ReadonlyMap<string, V>) => ReadonlyMap<string, V>) => void, k: string, v: V | null): void =>
    set((m) => { const n = new Map(m); if (v === null) n.delete(k); else n.set(k, v); return n; });

  const settle = useCallback((r: WriteResult, whole: boolean) => {
    if (r.events?.length) applyWritten(r.events, whole);
    if (r.ok || r.reason === 'unknown' || r.reason === 'partial' || r.reason === 'gone' || r.reason === 'created' || r.reason === 'changed') void refreshEvents();
    if (!r.ok && r.reason === 'permission') void readStatus();
  }, [applyWritten, refreshEvents, readStatus]);

  const failures = useRef(errors);
  failures.current = errors;
  const explain = useCallback(({ event, answer, following }: Reply, note: string, r: WriteResult & { ok: false }) => {
    const { rsvp } = atGoogle(event);
    const still = rsvp && rsvp !== 'needsAction' ? `Your reply is still ${ANSWER_WORD[rsvp]}.` : 'You haven’t replied yet.';
    change(setErrors, eventKey(event), {
      text: r.reason === 'unknown' || r.reason === 'partial' ? r.message : `Not sent. ${r.message} ${still}`,
      event, answer, note, permission: r.reason === 'permission', ...(following ? { following } : {}),
    });
  }, [atGoogle]);
  // What failed with no window to hear it: before this one opened, or since.
  useEffect(() => {
    if (!enabled) return undefined;
    const ask = (): void => { void window.ycal.calendarRepliesMissed().then((l) => { for (const m of l) explain(m.req, m.req.note ?? '', m.result); }); };
    ask();
    return window.ycal.onCalendarReplyMissed(ask);
  }, [enabled, explain]);

  const setGoing = useCallback((k: string, x: Reply | null) => {
    const n = new Map(going.current);
    n.delete(k);
    if (x) n.set(k, x);      // last: it is laid over the others
    going.current = n;
    setSending(n);
  }, []);
  const send = useCallback(async (x: Reply, note: string) => {
    const k = eventKey(x.event);
    setGoing(k, x);
    const r = await window.ycal.calendarReply(request(x, note))
      .catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    // Another answer for the same event may have followed it.
    if (going.current.get(k) === x) setGoing(k, null);
    settle(r, false);
    if (!r.ok) { explain(x, note, r); return; }
    change(setErrors, k, null);
    say(`${note ? 'Note sent with' : 'Replied'} ${label(x, r.events.length)}`);
  }, [say, settle, explain, setGoing]);

  /** An answer to these dates that is on its way or stopped half-way: they have two answers now, and still go together. */
  const given = useCallback((k: string): Following | undefined => {
    const x = going.current.get(k)?.following ? going.current.get(k) : failures.current.get(k);
    return x?.following && { ...x.following, was: [...x.following.was, x.answer] };
  }, []);
  const planFollowing = useCallback((e: CalendarEvent): Promise<FollowingAnswer> =>
    window.ycal.calendarFollowing({ accountId: e.accountId, eventId: e.id, given: given(eventKey(e)) })
      .catch((x: unknown) => failed(x instanceof Error ? x.message : String(x))), [given]);
  const reply = useCallback((shown: CalendarEvent, answer: InviteAnswer, plan?: FollowingPlan) => {
    const event = atGoogle(shown);
    const k = eventKey(event);
    if (plan) {
      const on = going.current.get(k);
      if (on?.following && on.answer === answer) return;
      const was = [...plan.was, ...(given(k)?.was ?? [])];
      change(setErrors, k, null);
      void send({ event, answer, following: { ids: plan.ids, was: [...new Set(was)], keep: plan.kept.map((x) => x.id), first: on?.answer ?? event.rsvp } }, '');
      return;
    }
    change(setErrors, k, null);
    // Already the answer: nothing to send.
    if ((going.current.get(k)?.answer ?? event.rsvp) !== answer) void send({ event, answer }, '');
  }, [send, atGoogle, given]);
  const addNote = useCallback((shown: CalendarEvent, note: string) => {
    if (!shown.rsvp || shown.rsvp === 'needsAction' || !note.trim()) return;
    change(setErrors, eventKey(shown), null);
    void send({ event: atGoogle(shown), answer: shown.rsvp }, note);
  }, [send, atGoogle]);

  const dismiss = useCallback((x: ReplyError) => change(setErrors, eventKey(x.event), null), []);
  const tryAgain = useCallback((x: ReplyError) => { dismiss(x); void send({ event: x.event, answer: x.answer, ...(x.following ? { following: x.following } : {}) }, x.note); }, [dismiss, send]);

  const create = useCallback(async (req: CreateRequest) => {
    const r = await window.ycal.calendarCreate(req).catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    settle(r, true);
    if (r.ok) {
      setDraftState(null);
      say(req.guests.length ? `Created · ${req.guests.length} invited` : 'Created');
    }
    return r;
  }, [say, settle]);

  const edit = useCallback(async (req: EditRequest) => {
    const r = await window.ycal.calendarEdit(req).catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    settle(r, true);
    if (r.ok) { setDraftState(null); say('Saved'); }
    return r;
  }, [say, settle]);
  const holdDraft = useCallback((on: boolean) => { held.current = on; }, []);
  const open = useCallback((d: Omit<Draft, 'requestId'>) => {
    if (held.current) say('One event is still being sent. Undo it or wait a moment.');
    else setDraftState({ ...d, requestId: crypto.randomUUID() });
  }, [say]);
  const openEdit = useCallback((e: CalendarEvent, rect: DOMRect | null) => {
    const s = new Date(e.start);
    const startMin = s.getHours() * 60 + s.getMinutes();
    open({ date: fmtDate(s), startMin, endMin: startMin + Math.round((Date.parse(e.end) - s.getTime()) / 60_000), title: e.title, rect, edit: e });
  }, [open]);

  const minute = Math.floor(p.now.getTime() / 60_000);
  const shown = useMemo(() => {
    if (sending.size === 0) return events;
    const over = new Map<string, Reply>();
    for (const x of sending.values()) for (const id of x.following?.ids ?? [x.event.id]) over.set(eventKey({ accountId: x.event.accountId, id }), x);
    return events.map((e) => { const x = over.get(eventKey(e)); return x && x.event.calendarId === e.calendarId ? withAnswer(e, x.answer) : e; });
  }, [events, sending]);
  const invites = useMemo(() => (enabled ? unansweredInvites(shown, calendars, minute * 60_000) : []), [enabled, shown, calendars, minute]);

  return useMemo(() => (!enabled ? null : {
    events: shown, calendars, accounts,
    mayWrite: (id) => status?.accounts[id] !== false,
    canAnswer: (e) => canAnswer(e, calendars),
    organizes: (e) => organizes(e, calendars),
    signInAgain: () => { void signIn().then(readStatus); },
    canAnswerFollowing: (e) => canAnswerFollowing(e, calendars, minute * 60_000),
    errors, reply, planFollowing, tryAgain, dismiss, addNote,
    invites, toast, draft,
    whyNotEdit: (e) => whyNotEdit(e, calendars, minute * 60_000),
    openDraft: (d) => open({ ...d, title: '', edit: null }),
    openEdit, holdDraft,
    setDraft: (patch) => setDraftState((d) => (d ? { ...d, ...patch } : d)),
    closeDraft: () => setDraftState(null),
    create, edit,
    guests: () => window.ycal.calendarGuests(),
  }), [enabled, shown, calendars, accounts, status, signIn, readStatus, errors, reply, planFollowing, tryAgain, dismiss, addNote, invites, toast, draft, create, edit, open, openEdit, holdDraft, minute]);
}

/** A new event on `day`: at the next full hour today, else 9:00. */
export function defaultSlot(day: Date, now: Date): Pick<Draft, 'date' | 'startMin' | 'endMin'> {
  const startMin = fmtDate(day) === fmtDate(now) ? Math.min(23, now.getHours() + 1) * 60 : 9 * 60;
  return { date: fmtDate(day), startMin, endMin: startMin + 30 };
}
