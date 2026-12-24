// Replying to invites and creating events: the window's side. Off (the
// default) = `useCalendarWrite` answers null, and nothing that depends on it
// renders or listens.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountSummary, CalendarEvent, CalendarSummary } from '@shared/types';
import {
  ANSWER_WORD, afterwards, alsoHaving, canAnswer, canAnswerFollowing, leaveOut, organizes, unansweredInvites, whyNotEdit, withAnswer,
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
  /** Some of it may be at Google. */
  some: boolean;
  /** Its dates have changed: the same again would fail again. */
  stale: boolean;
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
  /** Changes with every reply that starts or ends. */
  round: unknown;
  /** What went wrong with this event, answered by itself or with the dates after it. */
  problems: (e: CalendarEvent) => ReplyError[];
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

// An answer to one date and one from it on are two things: each has its own
// place among what is on its way and what failed.
const GROUP = '|following';
export const keyOf = (x: Reply): string => `${eventKey(x.event)}${x.following ? GROUP : ''}`;
const covers = (x: Reply, e: CalendarEvent): boolean => x.event.accountId === e.accountId && x.event.calendarId === e.calendarId
  && (x.following ? e.id in x.following.dates : x.event.id === e.id);
/** The last answer from a date on, kept as long as the window: what yCal gave its dates is no answer of their own. */
interface Group extends Reply {
  following: Following;
  /** On its way. */
  by: Reply | null;
  /** Which came later. */
  at: number;
}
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
  const groups = useRef<Map<string, Group>>(new Map());
  /** The dates that stay when others are answered, by event, with their series: answered by
   * themselves here, or said to stay. The one record of it; as long as the window. */
  const apart = useRef<Map<string, string>>(new Map());
  const count = useRef(0);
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

  const explain = useCallback((x: Reply, note: string, r: WriteResult & { ok: false }) => {
    const { rsvp } = atGoogle(x.event);
    const still = rsvp && rsvp !== 'needsAction' ? `Your reply is still ${ANSWER_WORD[rsvp]}.` : 'You haven’t replied yet.';
    const some = r.reason === 'unknown' || r.reason === 'partial';
    // An earlier try got through to some of its dates; this one to none.
    const before = !some && !!x.following?.told;
    change(setErrors, keyOf(x), {
      text: some ? r.message : before ? `Some of its dates have your reply, others don’t yet. ${r.message}` : `Not sent. ${r.message} ${still}`,
      event: x.event, answer: x.answer, note, some: some || before, stale: r.reason === 'changed', permission: r.reason === 'permission', ...(x.following ? { following: x.following } : {}),
    });
  }, [atGoogle]);
  /** Answered with others: no longer dates of their own, but for the ones said to stay. Answers those that were. */
  const goAlong = useCallback((e: CalendarEvent, f: Following): Array<[string, string]> => {
    const taken = [...apart.current].filter(([at]) => Object.keys(f.dates).some((id) => at === `${e.accountId}|${id}`));
    for (const [at] of taken) apart.current.delete(at);
    if (e.recurringEventId) for (const id of f.keep) apart.current.set(`${e.accountId}|${id}`, e.recurringEventId);
    return taken;
  }, []);
  /** Answered by itself now: an answer to several dates that stopped half-way, or is tried again, leaves it alone. Answers how to take that back. */
  const setApart = useCallback((e: CalendarEvent, answer: InviteAnswer): (() => void) => {
    const had = !e.recurringEventId || apart.current.has(eventKey(e));
    if (e.recurringEventId) apart.current.set(eventKey(e), e.recurringEventId);
    const without = <T extends Reply>(x: T): T => (x.following && x.answer !== answer && x.event.accountId === e.accountId && e.id in x.following.dates
      ? { ...x, following: leaveOut(x.following, e.id) } : x);
    const left = [...groups.current].filter(([, g]) => without(g) !== g).map(([k, g]) => [k, g.following.dates[e.id]] as const);
    for (const [k] of left) groups.current.set(k, without(groups.current.get(k)!));
    // One of which nothing was sent is replaced by this answer.
    const k = `${eventKey(e)}${GROUP}`;
    setErrors((m) => new Map([...m].filter(([at, x]) => at !== k || x.some).map(([at, x]) => [at, without(x)])));
    return () => {
      if (had) return;
      apart.current.delete(eventKey(e));
      for (const [at, was] of left) {
        const g = groups.current.get(at)!;
        groups.current.set(at, { ...g, following: { ...g.following, dates: { [e.id]: was, ...g.following.dates }, keep: g.following.keep.filter((id) => id !== e.id) } });
      }
    };
  }, []);
  /** Some of its dates got another answer from a date on since: that is the last the organizer heard. */
  const overtaken = useCallback((e: CalendarEvent): boolean => {
    const g = groups.current.get(eventKey(e));
    return !!g && [...groups.current.values()].some((x) => x.at > g.at && x.answer !== g.answer && x.event.accountId === e.accountId
      && Object.keys(x.following.dates).some((id) => id in g.following.dates));
  }, []);
  // What failed with no window to hear it: before this one opened, or since.
  useEffect(() => {
    if (!enabled) return undefined;
    const ask = (): void => {
      void window.ycal.calendarRepliesMissed().then((l) => {
        for (const { req, result } of l) {
          const x: Reply = { event: req.event, answer: req.answer, ...(req.following ? { following: afterwards(req.following, req.answer, result) } : {}) };
          if (x.following) {
            groups.current.set(eventKey(x.event), { ...x, following: x.following, by: null, at: ++count.current });
            goAlong(x.event, x.following);
          }
          explain(x, req.note ?? '', result);
        }
      });
    };
    ask();
    return window.ycal.onCalendarReplyMissed(ask);
  }, [enabled, explain, goAlong]);

  const setGoing = useCallback((k: string, x: Reply | null) => {
    const n = new Map(going.current);
    n.delete(k);
    if (x) n.set(k, x);      // last: it is laid over the others
    going.current = n;
    setSending(n);
  }, []);
  const send = useCallback(async (x: Reply, note: string) => {
    const k = keyOf(x);
    const group = eventKey(x.event);
    const before = groups.current.get(group)?.at ?? 0;
    if (x.following) groups.current.set(group, { ...x, following: x.following, by: x, at: ++count.current });
    const taken = x.following ? goAlong(x.event, x.following) : [];
    const takeBack = x.following || note ? null : setApart(x.event, x.answer);
    setGoing(k, x);
    const r = await window.ycal.calendarReply(request(x, note))
      .catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    // Another answer for the same event may have followed it.
    const last = going.current.get(k) === x;
    if (last) setGoing(k, null);
    settle(r, false);
    const sent = r.ok || r.told || r.reason === 'unknown' || r.reason === 'partial';
    if (last && !sent) takeBack?.();
    // Not taken along after all, or nobody can tell: they are what they were.
    for (const [at, series] of taken) if (!r.events?.some((e) => eventKey(e) === at)) apart.current.set(at, series);
    let now = x;
    const g = groups.current.get(group);
    if (x.following && g?.by === x) {
      // From `g`: a date answered by itself since is not in there any more.
      now = { ...x, following: afterwards(g.following, x.answer, r) };
      groups.current.set(group, { ...now, following: now.following!, by: null, at: sent ? g.at : before });
    }
    if (!r.ok) { explain(now, note, r); return; }
    const has = new Set(x.following ? r.events.map((e) => eventKey(e)) : []);
    // Also what one of these dates failed to get before: it has this answer now.
    setErrors((m) => new Map([...m].filter(([at, e]) => at !== k && !(has.has(at) && !e.note))));
    say(`${note ? 'Note sent with' : 'Replied'} ${label(x, r.events.length)}`);
  }, [say, settle, explain, setGoing, goAlong, setApart]);

  /** What is on screen for this event: Google's answer, or the last one on its way. */
  const shownAnswer = useCallback((e: CalendarEvent): CalendarEvent['rsvp'] =>
    [...going.current.values()].filter((x) => covers(x, e)).pop()?.answer ?? e.rsvp, []);
  /** The answers yCal gave this event's dates, from this one on or from another: they still go together. And the ones that stay. */
  const given = useCallback((e: CalendarEvent): Pick<Following, 'dates' | 'keep'> => {
    const dates: Following['dates'] = {};
    for (const g of groups.current.values()) {
      if (g.event.accountId !== e.accountId || g.event.recurringEventId !== e.recurringEventId) continue;
      for (const [id, was] of Object.entries(g.by ? alsoHaving(g.following.dates, g.answer) : g.following.dates)) dates[id] = [...new Set([...(dates[id] ?? []), ...was])];
    }
    const here = `${e.accountId}|`;
    return { dates, keep: [...apart.current].filter(([at, series]) => series === e.recurringEventId && at.startsWith(here)).map(([at]) => at.slice(here.length)) };
  }, []);
  const planFollowing = useCallback((e: CalendarEvent): Promise<FollowingAnswer> => {
    return window.ycal.calendarFollowing({ accountId: e.accountId, eventId: e.id, given: given(e) })
      .catch((x: unknown) => failed(x instanceof Error ? x.message : String(x)));
  }, [given]);

  const replyFollowing = useCallback((event: CalendarEvent, answer: InviteAnswer, plan: FollowingPlan) => {
    const g = groups.current.get(eventKey(event));
    if (g?.by && g.answer === answer && event.id in g.following.dates) return;      // pressed twice
    const before = given(event);
    // The rest of an answer they may have heard of, unless this date or the others got another one since.
    const rest = g && !g.by && g.answer === answer && event.id in g.following.dates && !overtaken(event) ? g.following : null;
    // Answered by itself, or just now being so.
    const keep = new Set([...plan.kept.map((x) => x.id),
      ...[...going.current.values()].filter((x) => !x.following && x.event.accountId === event.accountId && x.event.recurringEventId === event.recurringEventId).map((x) => x.event.id)]);
    keep.delete(event.id);
    const dates = Object.fromEntries(plan.dates.filter((x) => !keep.has(x.id))
      .map((x) => [x.id, [...new Set([x.rsvp, ...(before.dates[x.id] ?? [])])]]));
    change(setErrors, eventKey(event), null);
    change(setErrors, `${eventKey(event)}${GROUP}`, null);
    void send({
      event, answer,
      following: {
        dates, keep: [...keep], whole: plan.whole,
        // As Google had it, not as shown: whether the organizer has heard of it depends on that.
        lead: rest?.lead ?? plan.dates.find((x) => x.rsvp !== answer)?.id,
        ...(rest?.told ? { told: true } : {}),
      },
    }, '');
  }, [send, given, overtaken]);

  const reply = useCallback((shown: CalendarEvent, answer: InviteAnswer, plan?: FollowingPlan) => {
    const event = atGoogle(shown);
    if (plan) { replyFollowing(event, answer, plan); return; }
    change(setErrors, eventKey(event), null);
    // Already the answer: nothing to send.
    if (shownAnswer(event) === answer) return;
    void send({ event, answer }, '');
  }, [send, atGoogle, replyFollowing, shownAnswer]);
  const addNote = useCallback((shown: CalendarEvent, note: string) => {
    if (!shown.rsvp || shown.rsvp === 'needsAction' || !note.trim()) return;
    change(setErrors, eventKey(shown), null);
    void send({ event: atGoogle(shown), answer: shown.rsvp }, note);
  }, [send, atGoogle]);

  const dismiss = useCallback((x: ReplyError) => change(setErrors, keyOf(x), null), []);
  const tryAgain = useCallback((x: ReplyError) => {
    dismiss(x);
    const following = x.following && overtaken(x.event) ? { ...x.following, told: false, lead: undefined } : x.following;
    void send({ event: x.event, answer: x.answer, ...(following ? { following } : {}) }, x.note);
  }, [dismiss, send, overtaken]);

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
    const all = [...sending.values()].reverse();
    return events.map((e) => { const x = all.find((y) => covers(y, e)); return x ? withAnswer(e, x.answer) : e; });
  }, [events, sending]);
  const invites = useMemo(() => (enabled ? unansweredInvites(shown, calendars, minute * 60_000) : []), [enabled, shown, calendars, minute]);

  return useMemo(() => (!enabled ? null : {
    events: shown, calendars, accounts,
    mayWrite: (id) => status?.accounts[id] !== false,
    canAnswer: (e) => canAnswer(e, calendars),
    organizes: (e) => organizes(e, calendars),
    signInAgain: () => { void signIn().then(readStatus); },
    canAnswerFollowing: (e) => canAnswerFollowing(e, calendars, minute * 60_000),
    round: sending, problems: (e) => [errors.get(eventKey(e)), errors.get(`${eventKey(e)}${GROUP}`)].filter((x) => !!x),
    errors, reply, planFollowing, tryAgain, dismiss, addNote,
    invites, toast, draft,
    whyNotEdit: (e) => whyNotEdit(e, calendars, minute * 60_000),
    openDraft: (d) => open({ ...d, title: '', edit: null }),
    openEdit, holdDraft,
    setDraft: (patch) => setDraftState((d) => (d ? { ...d, ...patch } : d)),
    closeDraft: () => setDraftState(null),
    create, edit,
    guests: () => window.ycal.calendarGuests(),
  }), [enabled, shown, sending, calendars, accounts, status, signIn, readStatus, errors, reply, planFollowing, tryAgain, dismiss, addNote, invites, toast, draft, create, edit, open, openEdit, holdDraft, minute]);
}

/** A new event on `day`: at the next full hour today, else 9:00. */
export function defaultSlot(day: Date, now: Date): Pick<Draft, 'date' | 'startMin' | 'endMin'> {
  const startMin = fmtDate(day) === fmtDate(now) ? Math.min(23, now.getHours() + 1) * 60 : 9 * 60;
  return { date: fmtDate(day), startMin, endMin: startMin + 30 };
}
