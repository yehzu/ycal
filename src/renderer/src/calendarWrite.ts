// Replying to invites and creating events: the window's side. Off (the
// default) = `useCalendarWrite` answers null, and nothing that depends on it
// renders or listens.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountSummary, CalendarEvent, CalendarSummary } from '@shared/types';
import {
  ANSWER_WORD, canAnswer, organizes, unansweredInvites, whyNotEdit,
  type CreateRequest, type EditRequest, type GuestSuggestion, type InviteAnswer, type WriteResult, type WriteStatus,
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
  calendars: CalendarSummary[];
  accounts: AccountSummary[];
  /** false = this Mac's sign-in may not write; unknown counts as yes. */
  mayWrite: (accountId: string) => boolean;
  canAnswer: (e: CalendarEvent) => boolean;
  organizes: (e: CalendarEvent) => boolean;
  signInAgain: () => void;
  pending: PendingReply | null;
  sending: ReadonlyMap<string, InviteAnswer>;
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
const failed = (message: string): WriteResult => ({ ok: false, reason: 'unknown', message });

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
  const [sending, setSending] = useState<ReadonlyMap<string, InviteAnswer>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, ReplyError>>(new Map());
  const [toast, setToast] = useState<string | null>(null);
  const [draft, setDraftState] = useState<Draft | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingRef = useRef<PendingReply | null>(null);
  const held = useRef(false);

  const readStatus = useCallback(async () => { setStatus(await window.ycal.calendarWriteStatus()); }, []);
  useEffect(() => {
    if (enabled) { void readStatus(); return; }
    // Switched off (here or on another Mac): what is waiting is not sent.
    clearTimeout(timer.current);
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

  const send = useCallback(async (x: PendingReply, note: string) => {
    const k = eventKey(x.event);
    change(setSending, k, x.answer);
    const r = await window.ycal.calendarReply({ accountId: x.event.accountId, eventId: x.event.id, answer: x.answer, note })
      .catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    change(setSending, k, null);
    settle(r, false);
    if (r.ok) {
      say(`Replied ${x.label}`);
      return;
    }
    const still = x.event.rsvp && x.event.rsvp !== 'needsAction' ? `Your reply is still ${ANSWER_WORD[x.event.rsvp]}.` : 'You haven’t replied yet.';
    change(setErrors, k, {
      text: r.reason === 'unknown' ? r.message : `Not sent. ${r.message} ${still}`,
      event: x.event, answer: x.answer, note, permission: r.reason === 'permission',
    });
  }, [say, settle]);

  const take = useCallback((): PendingReply | null => {
    clearTimeout(timer.current);
    const x = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    return x;
  }, []);
  const sendReply = useCallback((note: string) => { const x = take(); if (x) void send(x, note); }, [send, take]);

  const reply = useCallback((event: CalendarEvent, answer: InviteAnswer) => {
    // One waits at a time; the one before it goes out now, as it was asked for.
    // Not with a note half written: that can't be taken back from the organizer.
    if (pendingRef.current?.noting) {
      pendingRef.current = { ...pendingRef.current, held: pendingRef.current.held + 1 };
      setPending(pendingRef.current);
      return;
    }
    sendReply('');
    change(setErrors, eventKey(event), null);
    const x = asked(event, answer);
    pendingRef.current = x;
    setPending(x);
    setToast(null);
    timer.current = setTimeout(() => sendReply(''), UNDO_MS);
  }, [sendReply]);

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
  const invites = useMemo(() => (enabled ? unansweredInvites(events, calendars, minute * 60_000) : []), [enabled, events, calendars, minute]);

  return useMemo(() => (!enabled ? null : {
    calendars, accounts,
    mayWrite: (id) => status?.accounts[id] !== false,
    canAnswer: (e) => canAnswer(e, calendars),
    organizes: (e) => organizes(e, calendars),
    signInAgain: () => { void signIn().then(readStatus); },
    pending, sending, errors, reply, tryAgain, dismiss,
    undoReply: () => { take(); }, startNote, sendReply,
    invites, toast, draft,
    whyNotEdit: (e) => whyNotEdit(e, calendars, minute * 60_000),
    openDraft: (d) => open({ ...d, title: '', edit: null }),
    openEdit, holdDraft,
    setDraft: (patch) => setDraftState((d) => (d ? { ...d, ...patch } : d)),
    closeDraft: () => setDraftState(null),
    create, edit,
    guests: () => window.ycal.calendarGuests(),
  }), [enabled, calendars, accounts, status, signIn, readStatus, pending, sending, errors, reply, tryAgain, dismiss, take, startNote, sendReply, invites, toast, draft, create, edit, open, openEdit, holdDraft, minute]);
}

/** A new event on `day`: at the next full hour today, else 9:00. */
export function defaultSlot(day: Date, now: Date): Pick<Draft, 'date' | 'startMin' | 'endMin'> {
  const startMin = fmtDate(day) === fmtDate(now) ? Math.min(23, now.getHours() + 1) * 60 : 9 * 60;
  return { date: fmtDate(day), startMin, endMin: startMin + 30 };
}
