// Replying to invites and creating events: the window's side. Off (the
// default) = `useCalendarWrite` answers null, and nothing that depends on it
// renders or listens.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountSummary, CalendarEvent, CalendarSummary } from '@shared/types';
import {
  ANSWER_WORD, canAnswer, unansweredInvites,
  type CreateRequest, type GuestSuggestion, type InviteAnswer, type ReplyScope, type Resume, type WriteResult, type WriteStatus,
} from '@shared/calendarWrite';
import { MONTH_SHORT, fmtDate } from './dates';

/** A reply, and an event with guests, wait this long for an Undo before anything is sent. */
export const UNDO_MS = 5_000;
const TOAST_MS = 4_000;

export interface Draft {
  requestId: string;
  date: string;          // YYYY-MM-DD
  startMin: number;
  endMin: number;        // up to 1440
  title: string;
  /** Where it was started from; null = no place of its own. */
  rect: DOMRect | null;
}
export interface PendingReply {
  event: CalendarEvent;
  answer: InviteAnswer;
  scope: ReplyScope;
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
  scope: ReplyScope;
  note: string;
  resume?: Resume;
  permission: boolean;
}

export interface CalendarWrite {
  calendars: CalendarSummary[];
  accounts: AccountSummary[];
  /** false = this Mac's sign-in may not write; unknown counts as yes. */
  mayWrite: (accountId: string) => boolean;
  canAnswer: (e: CalendarEvent) => boolean;
  signInAgain: () => void;
  pending: PendingReply | null;
  sending: ReadonlyMap<string, InviteAnswer>;
  errors: ReadonlyMap<string, ReplyError>;
  reply: (e: CalendarEvent, answer: InviteAnswer, scope: ReplyScope) => void;
  /** May "this and following" be offered for this one? */
  canFollow: (e: CalendarEvent, answer: InviteAnswer) => Promise<boolean>;
  /** The same, on the way to replying: until it is known nothing else can be answered for that series. */
  checkFollow: (e: CalendarEvent, answer: InviteAnswer) => Promise<boolean>;
  checking: ReadonlyMap<string, InviteAnswer>;
  tryAgain: (x: ReplyError) => void;
  dismiss: (x: ReplyError) => void;
  undoReply: () => void;
  startNote: () => void;
  sendReply: (note: string) => void;
  invites: CalendarEvent[];
  toast: string | null;
  draft: Draft | null;
  openDraft: (d: Omit<Draft, 'requestId' | 'title'>) => void;
  setDraft: (patch: Partial<Draft>) => void;
  closeDraft: () => void;
  create: (req: CreateRequest) => Promise<WriteResult>;
  guests: () => Promise<GuestSuggestion[]>;
}

export const CalendarWriteCtx = createContext<CalendarWrite | null>(null);
export const useWrite = (): CalendarWrite | null => useContext(CalendarWriteCtx);

export const eventKey = (e: Pick<CalendarEvent, 'accountId' | 'id'>): string => `${e.accountId}|${e.id}`;
const seriesKey = (e: CalendarEvent): string => `${e.accountId}|${e.recurringEventId ?? e.id}`;
/** What a reply is about: one date, or the series, which other dates stand for as well. */
const replyKey = (x: { event: CalendarEvent; scope: ReplyScope }): string => (x.scope === 'this' ? eventKey(x.event) : seriesKey(x.event));
/** Kept under `replyKey`, asked for by any event it is about. */
export const about = <V,>(m: ReadonlyMap<string, V>, e: CalendarEvent): V | undefined => m.get(eventKey(e)) ?? m.get(seriesKey(e));
export const isAbout = (x: { event: CalendarEvent; scope: ReplyScope }, e: CalendarEvent): boolean => [eventKey(e), seriesKey(e)].includes(replyKey(x));

const asked = (event: CalendarEvent, answer: InviteAnswer, scope: ReplyScope): PendingReply => {
  const span = event.recurringEventId ? { this: ' · this event', following: ' · this and following', all: ' · all events' }[scope] : '';
  return { event, answer, scope, label: `${ANSWER_WORD[answer]} · ${event.title}${span}`, noting: false, held: 0 };
};
const failed = (message: string): WriteResult => ({ ok: false, reason: 'unknown', message });

export function useCalendarWrite(p: {
  enabled: boolean;
  accounts: AccountSummary[];
  calendars: CalendarSummary[];
  events: CalendarEvent[];
  now: Date;
  applyWritten: (rows: CalendarEvent[], created: boolean) => void;
  refreshEvents: () => Promise<void>;
  signIn: () => Promise<unknown>;
}): CalendarWrite | null {
  const { enabled, accounts, calendars, events, applyWritten, refreshEvents, signIn } = p;
  const [status, setStatus] = useState<WriteStatus | null>(null);
  const [pending, setPending] = useState<PendingReply | null>(null);
  const [sending, setSending] = useState<ReadonlyMap<string, InviteAnswer>>(new Map());
  const [checking, setChecking] = useState<ReadonlyMap<string, InviteAnswer>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, ReplyError>>(new Map());
  const [toast, setToast] = useState<string | null>(null);
  const [draft, setDraftState] = useState<Draft | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingRef = useRef<PendingReply | null>(null);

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

  const settle = useCallback((r: WriteResult, created: boolean) => {
    if (r.events?.length) applyWritten(r.events, created);
    if (r.ok || r.reason === 'partial' || r.reason === 'unknown' || r.reason === 'gone') void refreshEvents();
    if (!r.ok && r.reason === 'permission') void readStatus();
  }, [applyWritten, refreshEvents, readStatus]);

  const send = useCallback(async (x: PendingReply, note: string, resume?: Resume) => {
    const k = replyKey(x);
    change(setSending, k, x.answer);
    const r = await window.ycal.calendarReply({ accountId: x.event.accountId, eventId: x.event.id, answer: x.answer, scope: x.scope, note, resume })
      .catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    change(setSending, k, null);
    settle(r, false);
    if (r.ok) {
      const until = r.until ? new Date(r.until) : null;
      say(`Replied ${x.label}${until ? ` until ${MONTH_SHORT[until.getMonth()]} ${until.getDate()}, ${until.getFullYear()}` : ''}${r.kept ? ` · ${r.kept} ${r.kept === 1 ? 'date' : 'dates'} kept another answer` : ''}`);
      return;
    }
    const still = x.event.rsvp && x.event.rsvp !== 'needsAction' ? `Your reply is still ${ANSWER_WORD[x.event.rsvp]}.` : 'You haven’t replied yet.';
    change(setErrors, k, {
      text: r.reason === 'partial' ? r.message : r.reason === 'unknown' ? r.message : `Not sent. ${r.message} ${still}`,
      event: x.event, answer: x.answer, scope: x.scope, note, resume: r.resume ?? resume, permission: r.reason === 'permission',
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

  const reply = useCallback((event: CalendarEvent, answer: InviteAnswer, scope: ReplyScope) => {
    // One waits at a time; the one before it goes out now, as it was asked for.
    // Not with a note half written: that can't be taken back from the organizer.
    if (pendingRef.current?.noting) {
      pendingRef.current = { ...pendingRef.current, held: pendingRef.current.held + 1 };
      setPending(pendingRef.current);
      return;
    }
    sendReply('');
    change(setErrors, eventKey(event), null);
    change(setErrors, seriesKey(event), null);
    const x = asked(event, answer, scope);
    pendingRef.current = x;
    setPending(x);
    setToast(null);
    timer.current = setTimeout(() => sendReply(''), UNDO_MS);
  }, [sendReply]);

  const canFollow = useCallback((e: CalendarEvent, answer: InviteAnswer): Promise<boolean> =>
    window.ycal.calendarCanFollow({ accountId: e.accountId, eventId: e.id, answer }).catch(() => true), []);
  const checkFollow = useCallback(async (e: CalendarEvent, answer: InviteAnswer) => {
    change(setChecking, seriesKey(e), answer);
    try { return await canFollow(e, answer); } finally { change(setChecking, seriesKey(e), null); }
  }, [canFollow]);

  const dismiss = useCallback((x: ReplyError) => change(setErrors, replyKey(x), null), []);
  // Already thought over: no wait.
  const tryAgain = useCallback((x: ReplyError) => { dismiss(x); void send(asked(x.event, x.answer, x.scope), x.note, x.resume); }, [dismiss, send]);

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

  const minute = Math.floor(p.now.getTime() / 60_000);
  const invites = useMemo(() => (enabled ? unansweredInvites(events, calendars, minute * 60_000) : []), [enabled, events, calendars, minute]);

  return useMemo(() => (!enabled ? null : {
    calendars, accounts,
    mayWrite: (id) => status?.accounts[id] !== false,
    canAnswer: (e) => canAnswer(e, calendars),
    signInAgain: () => { void signIn().then(readStatus); },
    pending, sending, errors, reply, tryAgain, dismiss,
    canFollow, checkFollow, checking,
    undoReply: () => { take(); }, startNote, sendReply,
    invites, toast, draft,
    openDraft: (d) => setDraftState({ ...d, title: '', requestId: crypto.randomUUID() }),
    setDraft: (patch) => setDraftState((d) => (d ? { ...d, ...patch } : d)),
    closeDraft: () => setDraftState(null),
    create,
    guests: () => window.ycal.calendarGuests(),
  }), [enabled, calendars, accounts, status, signIn, readStatus, pending, sending, checking, errors, reply, tryAgain, dismiss, canFollow, checkFollow, take, startNote, sendReply, invites, toast, draft, create]);
}

/** A new event on `day`: at the next full hour today, else 9:00. */
export function defaultSlot(day: Date, now: Date): Pick<Draft, 'date' | 'startMin' | 'endMin'> {
  const startMin = fmtDate(day) === fmtDate(now) ? Math.min(23, now.getHours() + 1) * 60 : 9 * 60;
  return { date: fmtDate(day), startMin, endMin: startMin + 30 };
}
