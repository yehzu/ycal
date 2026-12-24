// Replying to invites and creating events: the window's side. Off (the
// default) = `useCalendarWrite` answers null, and nothing that depends on it
// renders or listens.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountSummary, CalendarEvent, CalendarSummary } from '@shared/types';
import {
  ANSWER_WORD, canAnswer, organizes, unansweredInvites, whyNotEdit, withAnswer,
  type AskedReply, type CreateRequest, type EditRequest, type GuestSuggestion, type InviteAnswer, type WriteResult, type WriteStatus,
} from '@shared/calendarWrite';
import { fmtDate } from './dates';

/** A reply, and an event with guests, wait this long for an Undo before anything is sent. */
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
export interface PendingReply {
  /** As Google has it: without the answer that is only shown so far. */
  event: CalendarEvent;
  answer: InviteAnswer;
  label: string;
  /** Stopped while a note is being written. */
  noting: boolean;
  /** Times another reply was asked for meanwhile. */
  held: number;
}
export interface ReplyError {
  text: string;
  /** What was answered: trying again starts from it, wherever this is shown. */
  event: CalendarEvent;
  answer: InviteAnswer;
  note: string;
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
  pending: PendingReply | null;
  errors: ReadonlyMap<string, ReplyError>;
  reply: (e: CalendarEvent, answer: InviteAnswer) => void;
  tryAgain: (x: ReplyError) => void;
  dismiss: (x: ReplyError) => void;
  undoReply: () => void;
  startNote: () => void;
  sendReply: (note: string) => void;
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
/** A date of a series says so: the others are not answered with it. */
const asked = (event: CalendarEvent, answer: InviteAnswer): PendingReply =>
  ({ event, answer, label: `${ANSWER_WORD[answer]} · ${event.title}${event.recurringEventId ? ' · this date' : ''}`, noting: false, held: 0 });
const request = (x: PendingReply, note = ''): AskedReply =>
  ({ accountId: x.event.accountId, eventId: x.event.id, answer: x.answer, note, event: x.event });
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
  const [pending, setPending] = useState<PendingReply | null>(null);
  /** On their way to Google; the newest of each event. */
  const [sending, setSending] = useState<ReadonlyMap<string, PendingReply>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, ReplyError>>(new Map());
  const [toast, setToast] = useState<string | null>(null);
  const [draft, setDraftState] = useState<Draft | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingRef = useRef<PendingReply | null>(null);
  const going = useRef(sending);
  const held = useRef(false);
  const google = useRef(events);
  google.current = events;
  const atGoogle = useCallback((e: CalendarEvent) => google.current.find((x) => eventKey(x) === eventKey(e) && x.calendarId === e.calendarId) ?? e, []);

  const readStatus = useCallback(async () => { setStatus(await window.ycal.calendarWriteStatus()); }, []);
  useEffect(() => {
    if (enabled) { void readStatus(); return; }
    // Switched off (here or on another Mac): what is waiting is not sent.
    clearTimeout(timer.current);
    if (pendingRef.current) void window.ycal.calendarReplyWaits(null);
    pendingRef.current = null;
    setPending(null); setErrors(new Map()); setDraftState(null); setStatus(null); setToast(null);
  }, [enabled, accounts, readStatus]);
  useEffect(() => () => { clearTimeout(timer.current); clearTimeout(toastTimer.current); }, []);

  const say = useCallback((text: string) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  const change = <V,>(set: (f: (m: ReadonlyMap<string, V>) => ReadonlyMap<string, V>) => void, k: string, v: V | null): void =>
    set((m) => { const n = new Map(m); if (v === null) n.delete(k); else n.set(k, v); return n; });

  const settle = useCallback((r: WriteResult, whole: boolean) => {
    if (r.ok && r.events.length) applyWritten(r.events, whole);
    if (r.ok || r.reason === 'unknown' || r.reason === 'gone' || r.reason === 'created' || r.reason === 'changed') void refreshEvents();
    if (!r.ok && r.reason === 'permission') void readStatus();
  }, [applyWritten, refreshEvents, readStatus]);

  const explain = useCallback((event: CalendarEvent, answer: InviteAnswer, note: string, r: WriteResult & { ok: false }) => {
    const { rsvp } = atGoogle(event);
    const still = rsvp && rsvp !== 'needsAction' ? `Your reply is still ${ANSWER_WORD[rsvp]}.` : 'You haven’t replied yet.';
    change(setErrors, eventKey(event), {
      text: r.reason === 'unknown' ? r.message : `Not sent. ${r.message} ${still}`,
      event, answer, note, permission: r.reason === 'permission',
    });
  }, [atGoogle]);
  // What failed with no window to hear it: before this one opened, or since.
  useEffect(() => {
    if (!enabled) return undefined;
    const ask = (): void => { void window.ycal.calendarRepliesMissed().then((l) => { for (const m of l) explain(m.req.event, m.req.answer, m.req.note ?? '', m.result); }); };
    ask();
    return window.ycal.onCalendarReplyMissed(ask);
  }, [enabled, explain]);

  const setGoing = useCallback((k: string, x: PendingReply | null) => {
    const n = new Map(going.current);
    if (x) n.set(k, x); else n.delete(k);
    going.current = n;
    setSending(n);
  }, []);
  const send = useCallback(async (x: PendingReply, note: string) => {
    const k = eventKey(x.event);
    setGoing(k, x);
    const r = await window.ycal.calendarReply(request(x, note))
      .catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    // Another answer for the same event may have followed it.
    if (going.current.get(k) === x) setGoing(k, null);
    settle(r, false);
    if (!r.ok) { explain(x.event, x.answer, note, r); return; }
    change(setErrors, k, null);
    say(`Replied ${x.label}`);
  }, [say, settle, explain, setGoing]);

  const take = useCallback((): PendingReply | null => {
    clearTimeout(timer.current);
    const x = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    return x;
  }, []);
  const sendReply = useCallback((note: string) => { const x = take(); if (x) void send(x, note); }, [send, take]);

  const reply = useCallback((shown: CalendarEvent, answer: InviteAnswer) => {
    // One waits at a time; the one before it goes out now, as it was asked for.
    // Not with a note half written: that can't be taken back from the organizer.
    if (pendingRef.current?.noting) {
      pendingRef.current = { ...pendingRef.current, held: pendingRef.current.held + 1 };
      setPending(pendingRef.current);
      return;
    }
    const k = eventKey(shown);
    const onItsWay = going.current.get(k)?.answer;
    const before = pendingRef.current && eventKey(pendingRef.current.event) === k ? pendingRef.current : null;
    const event = atGoogle(before?.event ?? shown);
    if (before) {
      // Another answer for the one that waits: only the last is ever sent.
      if (before.answer === answer) return;
      take();
      if ((onItsWay ?? event.rsvp) === answer) { void window.ycal.calendarReplyWaits(null); return; }
    } else {
      // Already the answer: nothing to send.
      if ((onItsWay ?? event.rsvp) === answer) { change(setErrors, k, null); return; }
      sendReply('');
    }
    change(setErrors, k, null);
    const x = asked(event, answer);
    pendingRef.current = x;
    setPending(x);
    void window.ycal.calendarReplyWaits(request(x));
    setToast(null);
    timer.current = setTimeout(() => sendReply(''), UNDO_MS);
  }, [sendReply, take, atGoogle]);

  const dismiss = useCallback((x: ReplyError) => change(setErrors, eventKey(x.event), null), []);
  // Already thought over: no wait.
  const tryAgain = useCallback((x: ReplyError) => { dismiss(x); void send(asked(x.event, x.answer), x.note); }, [dismiss, send]);

  const startNote = useCallback(() => {
    clearTimeout(timer.current);
    if (!pendingRef.current) return;
    pendingRef.current = { ...pendingRef.current, noting: true };
    setPending(pendingRef.current);
  }, []);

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
    const given = new Map(sending);
    if (pending) given.set(eventKey(pending.event), pending);
    if (given.size === 0) return events;
    return events.map((e) => { const x = given.get(eventKey(e)); return x && x.event.calendarId === e.calendarId ? withAnswer(e, x.answer) : e; });
  }, [events, sending, pending]);
  const invites = useMemo(() => (enabled ? unansweredInvites(shown, calendars, minute * 60_000) : []), [enabled, shown, calendars, minute]);

  return useMemo(() => (!enabled ? null : {
    events: shown, calendars, accounts,
    mayWrite: (id) => status?.accounts[id] !== false,
    canAnswer: (e) => canAnswer(e, calendars),
    organizes: (e) => organizes(e, calendars),
    signInAgain: () => { void signIn().then(readStatus); },
    pending, errors, reply, tryAgain, dismiss,
    undoReply: () => { if (take()) void window.ycal.calendarReplyWaits(null); }, startNote, sendReply,
    invites, toast, draft,
    whyNotEdit: (e) => whyNotEdit(e, calendars, minute * 60_000),
    openDraft: (d) => open({ ...d, title: '', edit: null }),
    openEdit, holdDraft,
    setDraft: (patch) => setDraftState((d) => (d ? { ...d, ...patch } : d)),
    closeDraft: () => setDraftState(null),
    create, edit,
    guests: () => window.ycal.calendarGuests(),
  }), [enabled, shown, calendars, accounts, status, signIn, readStatus, pending, errors, reply, tryAgain, dismiss, take, startNote, sendReply, invites, toast, draft, create, edit, open, openEdit, holdDraft, minute]);
}

/** A new event on `day`: at the next full hour today, else 9:00. */
export function defaultSlot(day: Date, now: Date): Pick<Draft, 'date' | 'startMin' | 'endMin'> {
  const startMin = fmtDate(day) === fmtDate(now) ? Math.min(23, now.getHours() + 1) * 60 : 9 * 60;
  return { date: fmtDate(day), startMin, endMin: startMin + 30 };
}
