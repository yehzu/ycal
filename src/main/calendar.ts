import { app } from 'electron';
import { demoAccounts, demoCalendars, demoEvents, isDemoMode } from './demoData';
import * as path from 'node:path';
import { promises as fsp, readFileSync } from 'node:fs';
import { google, calendar_v3 } from 'googleapis';
import { authClientForAccount, renewAuthClient } from './auth';
import { listAccounts, getAccount } from './tokenStore';
import { NETWORK_TIMEOUT_MS, withNetworkTimeout } from './networkTimeout';
import { findMeetRecordings, type MeetRecordingRef } from '@shared/meetImport';
import { resolveEventAccount } from '@shared/eventAccount';
import { withAnswer } from '@shared/calendarWrite';
import {
  forgetAccount, keptEvents, parseSnapshot, putCalendars, putEvents, serializeSnapshot,
  type EventsSnapshot,
} from '@shared/eventsSnapshot';
import type {
  CalendarSummary,
  CalendarEvent,
  CalendarFetchFailure,
  CalendarRead,
  EventAttendee,
  GoogleColors,
  ListEventsRequest,
  ListEventsResult,
  AccountSummary,
} from '@shared/types';

// The last known events and calendars (@shared/eventsSnapshot), in memory and
// on disk, so neither a failed fetch nor a launch without network blanks the
// calendar. Per-device (lives in userData) — there's no benefit to
// cloud-routing it.
const DISK_CACHE_FILENAME = 'events-cache.json';
const SAVE_DELAY_MS = 1000;
// With no event changed, only the times of the last sync are out of date.
const SAVE_UNCHANGED_MS = 10 * 60 * 1000;

let snapshot: EventsSnapshot | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savedAt = 0;
let saving: Promise<void> = Promise.resolve();

function diskCachePath(): string {
  return path.join(app.getPath('userData'), DISK_CACHE_FILENAME);
}

function lastKnown(): EventsSnapshot {
  if (!snapshot) {
    let raw = '';
    try { raw = readFileSync(diskCachePath(), 'utf-8'); } catch { /* first run */ }
    snapshot = parseSnapshot(raw);
  }
  return snapshot;
}

function saveLastKnown(changed: boolean): void {
  if (saveTimer || (!changed && Date.now() - savedAt < SAVE_UNCHANGED_MS)) return;
  // A failed write isn't worth blocking anything for.
  saveTimer = setTimeout(() => {
    saveTimer = null;
    savedAt = Date.now();
    const tmp = `${diskCachePath()}.tmp`;
    // One write at a time: they share the temp file.
    saving = saving
      .then(() => fsp.writeFile(tmp, serializeSnapshot(lastKnown(), Date.now()), { encoding: 'utf-8', mode: 0o600 }))
      .then(() => fsp.rename(tmp, diskCachePath()))
      .catch((e) => { console.error('[yCal] events disk cache write failed:', e); });
  }, SAVE_DELAY_MS);
}

/** A removed account's events are not kept, in memory or on disk. */
export function forgetAccountEvents(accountId: string): void {
  forgetAccount(lastKnown(), accountId);
  saveLastKnown(true);
}

// Cache the color palette for the lifetime of the process. It rarely changes,
// and we'd otherwise refetch it on every event load.
let colorsCache: GoogleColors | null = null;

// Calendar metadata cache. Calendar lists rarely change; refetching on every
// CLI call is the dominant cost when the user has many accounts. The CLI
// server lives inside the GUI process so the cache persists across CLI
// invocations within the same yCal session.
const CALENDAR_CACHE_TTL_MS = 5 * 60 * 1000;
// An account that did not answer is asked again sooner.
const CALENDAR_RETRY_MS = 30 * 1000;
interface CalendarLists {
  /** Calendars of the accounts that answered. */
  rows: CalendarSummary[];
  /** Account id → why it did not. */
  unanswered: Map<string, unknown>;
}
let calendarCache: { at: number; data: CalendarLists } | null = null;

export function invalidateCalendarCache(): void {
  calendarCache = null;
}

// Short-TTL events cache, keyed by (timeMin|timeMax|sorted calendarIds).
// Lets a follow-up `ycal today` immediately after `ycal events` skip the
// Google round trip. Kept short (~30s) because events change often and we
// don't want stale data in interactive use.
const EVENTS_CACHE_TTL_MS = 30 * 1000;
const eventsCache = new Map<string, { at: number; data: CalendarEvent[] }>();

export function invalidateEventsCache(): void {
  eventsCache.clear();
}

// Convert a Google auth error into something a human can act on. The dominant
// failure mode in practice is `invalid_grant` — refresh token rejected by
// Google (testing-mode 7-day TTL, manual revocation, password change, or 6
// months of inactivity). googleapis surfaces this in different shapes
// depending on transport, so check the message AND the response payload.
function friendlyAuthError(email: string, err: unknown): Error {
  const raw = err instanceof Error ? err : new Error(String(err));
  const message = raw.message ?? '';
  // Gaxios attaches the OAuth error code under response.data.error
  // for the token-refresh path.
  const data = (raw as { response?: { data?: { error?: string } } }).response?.data;
  const code = data?.error ?? '';
  const isInvalidGrant = /invalid_grant/i.test(message) || code === 'invalid_grant';
  if (isInvalidGrant) {
    const wrapped = new Error(
      `${email}: sign-in expired (invalid_grant). Open Settings → Accounts, remove this account, and add it again.`,
    );
    (wrapped as Error & { needsReauth?: boolean }).needsReauth = true;
    return wrapped;
  }
  return new Error(`${email}: ${message || 'unknown error'}`);
}

// Heuristic for "this might work on the next attempt." HTTP 429, 5xx, and
// the usual Node-level network drops fall into this bucket. We DON'T retry
// 401/403 (auth) or 404 (calendar gone) — those need user action.
function classifyTransient(err: unknown): boolean {
  const e = err as {
    code?: string | number;
    status?: number;
    response?: { status?: number };
  };
  const status = e?.response?.status ?? (typeof e?.status === 'number' ? e.status : undefined);
  if (typeof status === 'number') {
    if (status === 429) return true;
    if (status >= 500 && status <= 599) return true;
    return false;
  }
  const code = typeof e?.code === 'string' ? e.code : '';
  return /^(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EPIPE|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|EHOSTDOWN|ENETDOWN|EADDRNOTAVAIL|ERR_STREAM_PREMATURE_CLOSE)$/.test(code);
}

// Google answered, and the answer is no: deleted, or not shared any more.
// Never a rate limit (also 403), a timeout or a lost sign-in.
function isGone(err: unknown): boolean {
  const e = err as {
    response?: { status?: number; data?: { error?: { errors?: Array<{ reason?: string }> } } };
  } | null;
  const status = e?.response?.status;
  if (status === 404 || status === 410) return true;
  const reasons = (e?.response?.data?.error?.errors ?? []).map((x) => x.reason ?? '');
  return status === 403 && !reasons.some((r) => /limit|quota/i.test(r));
}

function isNeedsReauth(err: unknown): boolean {
  if (err && typeof err === 'object' && 'needsReauth' in (err as object)) {
    return !!(err as { needsReauth?: boolean }).needsReauth;
  }
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const data = (err as { response?: { data?: { error?: string } } } | null)?.response?.data;
  const code = data?.error ?? '';
  return /invalid_grant/i.test(raw) || code === 'invalid_grant';
}

// Sleep helper for retry backoff. Kept local — no global timer dependency.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Wrap a flaky async fn with one retry on transient failure. 500ms wait —
// long enough that a 429 cooldown helps, short enough that the user sees
// the recovery as part of the current refresh rather than a separate
// round-trip.
async function withTransientRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!classifyTransient(err)) throw err;
    console.warn('[yCal] transient error on', label, '— retrying after 500ms:', err instanceof Error ? err.message : err);
    await delay(500);
    return fn();
  }
}

function cal(accountId: string): calendar_v3.Calendar {
  const acc = getAccount(accountId);
  if (!acc) throw new Error(`Unknown account: ${accountId}`);
  return google.calendar({ version: 'v3', auth: authClientForAccount(acc) });
}

// Which signed-in account owns this calendar event? Used when a recording
// has to be archived but its in-memory accountId is gone (a retried or
// backfilled upload) or was never known (`recordings merge --into`) — falling
// back to "the first account" put work meetings into a personal Drive
// (2026-10-22). The rules, and why an account that can't be asked makes the
// answer null, are in @shared/eventAccount.
export async function findEventAccount(eventId: string): Promise<string | null> {
  // Dev-only demo data (YCAL_DEMO_DATA, unpackaged only) — never Google.
  if (isDemoMode()) return demoAccounts()[0]?.id ?? null;
  const accounts = listAccounts();
  return resolveEventAccount({
    accounts,
    // Only what the accounts answer now: whose note it is must not rest on
    // an old list.
    calendars: async () => answeredRows(await readCalendarLists()),
    get: async (accountId, calendarId) => {
      const email = accounts.find((a) => a.id === accountId)?.email ?? accountId;
      try {
        const res = await withNetworkTimeout(`${email}/events.get`, () =>
          cal(accountId).events.get({ calendarId, eventId }, { timeout: NETWORK_TIMEOUT_MS }));
        return res.data.status === 'cancelled' ? null : { organizer: res.data.organizer?.email ?? '' };
      } catch (e) {
        const status = (e as { response?: { status?: number } } | null)?.response?.status;
        // 400: an id that calendar could never hold. Anything else is "couldn't ask".
        if (status === 404 || status === 410 || status === 400) return null;
        throw e;
      }
    },
  });
}

/**
 * The series of an event this process has fetched (events cache), without a
 * network call: `undefined` = not in the cache; null = in it, not recurring.
 */
export function cachedEventSeries(eventId: string): string | null | undefined {
  for (const { data } of eventsCache.values()) {
    const ev = data.find((e) => e.id === eventId);
    if (ev) return ev.recurringEventId ?? null;
  }
  return undefined;
}

/** The same, looking also in what is kept on disk from earlier runs (400 days). */
export function knownEventSeries(eventId: string): string | null | undefined {
  const cached = cachedEventSeries(eventId);
  if (cached !== undefined) return cached;
  for (const c of Object.values(lastKnown().cals)) {
    const ev = c.events.find((e) => e.id === eventId);
    if (ev) return ev.recurringEventId ?? null;
  }
  return undefined;
}

export async function fetchColors(): Promise<GoogleColors> {
  if (colorsCache) return colorsCache;
  const accounts = listAccounts();
  if (accounts.length === 0) {
    return { event: {}, calendar: {} };
  }
  // Try each account in turn — if accounts[0] has a dead refresh token,
  // we want accounts[1] to keep colors flowing rather than blank the UI.
  for (const acc of accounts) {
    try {
      const c = cal(acc.id);
      const res = await withNetworkTimeout(`${acc.email}/colors`, () =>
        c.colors.get({}, { timeout: NETWORK_TIMEOUT_MS }),
      );
      const event: GoogleColors['event'] = {};
      const calendar: GoogleColors['calendar'] = {};
      for (const [k, v] of Object.entries(res.data.event ?? {})) {
        event[k] = { background: v.background ?? '#888', foreground: v.foreground ?? '#fff' };
      }
      for (const [k, v] of Object.entries(res.data.calendar ?? {})) {
        calendar[k] = { background: v.background ?? '#888', foreground: v.foreground ?? '#fff' };
      }
      colorsCache = { event, calendar };
      lastKnown().colors = colorsCache;
      return colorsCache;
    } catch (err) {
      console.error('[yCal] colors fetch failed for', acc.email, '—', err instanceof Error ? err.message : err);
    }
  }
  // No account could deliver the palette: the last known one, else an empty
  // one — callers already fall back to per-calendar defaults when an event
  // colorId doesn't resolve.
  return lastKnown().colors ?? { event: {}, calendar: {} };
}

export function listAccountSummaries(): AccountSummary[] {
  // Dev-only demo data (YCAL_DEMO_DATA, unpackaged only) — never Google.
  if (isDemoMode()) return demoAccounts();
  return listAccounts().map((a) => ({
    id: a.id,
    email: a.email,
    name: a.name,
    picture: a.picture,
  }));
}

// Run one Google call for an account under the wall-clock timeout, on a new
// auth client the next time if this one timed out (see renewAuthClient).
async function askGoogle<T>(
  acc: { id: string; email: string },
  label: string,
  fn: (c: calendar_v3.Calendar) => Promise<T>,
): Promise<T> {
  try {
    return await withNetworkTimeout(`${acc.email}/${label}`, () => fn(cal(acc.id)));
  } catch (e) {
    if ((e as { code?: string } | null)?.code === 'ETIMEDOUT') renewAuthClient(acc.id);
    throw e;
  }
}

export interface ReadOptions {
  // What to make of a calendar or account that can't be read. It is in
  // `failures` either way, unless it is known to have none of `calendarIds`.
  //
  // (absent)     nothing of it. The recorder must not start on a meeting that
  //              may have been cancelled since; the CLI prints facts.
  // 'calendars'  an unreachable account still has the calendars it had, no
  //              events: for whoever compares with what was there before (the
  //              Apple mirror, `ycal watch`), it must not look signed out.
  // 'events'     its last known events too, also when its sign-in has expired.
  //              Only for showing them: the window and the menu bar.
  //
  // To the first two, an account whose sign-in has expired is simply not
  // there, without a failure: one that lasts until somebody signs in again
  // would keep the mirror and the watcher stopped for all accounts.
  keep?: 'calendars' | 'events';
}

/** Whether the calendars of every account that `matters` are known, from now or
 * from an earlier time (aside from accounts for which asking again changes
 * nothing). If so, listAllCalendars with `keep` has them all. */
export function calendarListsKnown(matters: (accountId: string) => boolean): boolean {
  return ![...(calendarCache?.data.unanswered ?? [])]
    .some(([id, why]) => matters(id) && !lastKnown().lists[id] && !isNeedsReauth(why) && !isGone(why));
}

export async function listAllCalendars(opts: ReadOptions = {}): Promise<CalendarSummary[]> {
  // Dev-only demo data (YCAL_DEMO_DATA, unpackaged only) — never Google.
  if (isDemoMode()) return demoCalendars();
  return calendarRows(await readCalendarLists(), opts);
}

function calendarRows(lists: CalendarLists, opts: ReadOptions): CalendarSummary[] {
  const kept = !opts.keep ? [] : [...lists.unanswered]
    .filter(([, why]) => opts.keep === 'events' || !isNeedsReauth(why))
    .flatMap(([accountId]) => lastKnown().lists[accountId] ?? []);
  return kept.length > 0 ? [...lists.rows, ...kept] : answeredRows(lists);
}

function answeredRows(lists: CalendarLists): CalendarSummary[] {
  if (lists.rows.length === 0 && lists.unanswered.size > 0 && lists.unanswered.size === listAccounts().length) {
    // Every account failed — surface a combined, actionable message.
    throw new Error([...lists.unanswered].map(([id, why]) => friendlyAuthError(getAccount(id)?.email ?? id, why).message).join('\n'));
  }
  return lists.rows;
}

async function readCalendarLists(force = false): Promise<CalendarLists> {
  const cached = calendarCache;
  const missing = !!cached && cached.data.unanswered.size > 0;
  // Retry means retry: an account that did not answer is asked again at once.
  if (cached && !(force && missing) && Date.now() - cached.at < (missing ? CALENDAR_RETRY_MS : CALENDAR_CACHE_TTL_MS)) {
    return cached.data;
  }
  const accounts = listAccounts();
  // Fan out per account in parallel — the GUI typically has 1–3 accounts but
  // each calendarList.list adds round-trip latency, so even small fan-out
  // matters for CLI cold-start. Use allSettled so one bad refresh token
  // (invalid_grant) doesn't blank every other account.
  const settled = await Promise.allSettled(
    accounts.map(async (acc) => {
      const rows: CalendarSummary[] = [];
      let pageToken: string | undefined;
      do {
        const res = await askGoogle(acc, 'calendarList', (c) =>
          c.calendarList.list({ pageToken, maxResults: 250 }, { timeout: NETWORK_TIMEOUT_MS }),
        );
        for (const item of res.data.items ?? []) {
          if (!item.id) continue;
          rows.push({
            id: item.id,
            accountId: acc.id,
            name: item.summaryOverride ?? item.summary ?? item.id,
            description: item.description ?? null,
            primary: !!item.primary,
            selected: item.selected !== false,
            // backgroundColor reflects the user's per-calendar customization in
            // Google Calendar; foregroundColor matches.
            color: item.backgroundColor ?? '#616161',
            foregroundColor: item.foregroundColor ?? '#ffffff',
            accessRole: item.accessRole ?? 'reader',
          });
        }
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
      return rows;
    }),
  );
  const data: CalendarLists = { rows: [], unanswered: new Map() };
  const still = new Set(listAccounts().map((a) => a.id));
  let changed = false;
  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    if (!still.has(acc.id)) continue;      // removed meanwhile
    const result = settled[i];
    if (result.status === 'fulfilled') {
      data.rows.push(...result.value);
      if (putCalendars(lastKnown(), acc.id, result.value)) changed = true;
    } else {
      data.unanswered.set(acc.id, result.reason);
      console.error('[yCal] calendar list failed for', acc.email, '—', friendlyAuthError(acc.email, result.reason).message);
    }
  }
  if (changed) saveLastKnown(true);
  calendarCache = { at: Date.now(), data };
  return data;
}

interface FlatEventRow extends CalendarEvent {}

// Map Google's working-location / OOO events into one of four icon buckets.
// workingLocationProperties.type = 'homeOffice' | 'officeLocation' | 'customLocation'.
// 'outOfOffice' eventType always lands in the OOO bucket.
function resolveWorkingLocation(
  ev: calendar_v3.Schema$Event,
  eventType: string,
): { kind: 'office' | 'home' | 'ooo' | 'other'; label: string } | undefined {
  if (eventType === 'outOfOffice') {
    return { kind: 'ooo', label: ev.summary ?? 'Out of office' };
  }
  if (eventType !== 'workingLocation') return undefined;
  const wl = ev.workingLocationProperties;
  if (!wl) {
    // Fall back to title-keyword heuristic when the API omitted the field.
    return { kind: kindFromTitle(ev.summary ?? ''), label: ev.summary ?? 'Working location' };
  }
  if (wl.homeOffice !== undefined) {
    return { kind: 'home', label: ev.summary ?? 'Working from home' };
  }
  if (wl.officeLocation) {
    const label = wl.officeLocation.label ?? wl.officeLocation.buildingId
      ?? wl.officeLocation.deskId ?? wl.officeLocation.floorId ?? 'Office';
    return { kind: 'office', label };
  }
  if (wl.customLocation) {
    return { kind: 'other', label: wl.customLocation.label ?? ev.summary ?? 'Other location' };
  }
  return { kind: 'other', label: ev.summary ?? 'Working location' };
}

function kindFromTitle(title: string): 'office' | 'home' | 'ooo' | 'other' {
  const t = title.toLowerCase();
  if (/(wfh|home|remote)/.test(t)) return 'home';
  if (/(office|hq)/.test(t)) return 'office';
  if (/(ooo|out|pto|vacation|travel|trip)/.test(t)) return 'ooo';
  return 'other';
}

// Map Google's attendee.responseStatus on the "self" attendee into our rsvp
// vocabulary. Events with no attendees-for-self (e.g. ones you own outright,
// working location, birthdays) get null and render with no visual hint.
function resolveRsvp(
  ev: calendar_v3.Schema$Event,
): CalendarEvent['rsvp'] {
  const self = (ev.attendees ?? []).find((a) => a.self);
  if (!self || !self.responseStatus) return null;
  switch (self.responseStatus) {
    case 'accepted':
    case 'tentative':
    case 'declined':
    case 'needsAction':
      return self.responseStatus;
    default:
      return null;
  }
}

// Extract a Google Meet (or other) conference link plus a label. We prefer
// `conferenceData` when present (it carries entryPoints with explicit URIs and
// a solution name), and fall back to the legacy `hangoutLink` field. The URL
// is stored without protocol so the popover can render it as a compact label.
function resolveMeet(
  ev: calendar_v3.Schema$Event,
): { meetUrl?: string; meetLabel?: string } {
  const cd = ev.conferenceData;
  if (cd) {
    const entries = cd.entryPoints ?? [];
    const video = entries.find((e) => e.entryPointType === 'video');
    if (video?.uri) {
      const solution = cd.conferenceSolution?.name ?? null;
      return {
        meetUrl: stripProto(video.uri),
        ...(solution ? { meetLabel: solution } : {}),
      };
    }
  }
  if (ev.hangoutLink) {
    return { meetUrl: stripProto(ev.hangoutLink), meetLabel: 'Google Meet' };
  }
  return {};
}

function stripProto(url: string): string {
  return url.replace(/^https?:\/\//, '');
}

function resolveAttendees(ev: calendar_v3.Schema$Event): EventAttendee[] | undefined {
  const list = ev.attendees;
  if (!list || list.length === 0) return undefined;
  const out: EventAttendee[] = [];
  for (const a of list) {
    if (!a.email && !a.displayName) continue;
    const status = a.responseStatus;
    const rsvp: EventAttendee['rsvp']
      = status === 'accepted' || status === 'tentative'
        || status === 'declined' || status === 'needsAction'
        ? status
        : 'needsAction';
    out.push({
      email: a.email ?? '',
      name: a.displayName ?? null,
      organizer: !!a.organizer,
      self: !!a.self,
      rsvp,
      optional: !!a.optional,
      resource: !!a.resource,
      additionalGuests: a.additionalGuests ?? 0,
    });
  }
  return out.length > 0 ? out : undefined;
}

function isoFromGoogleDate(g: calendar_v3.Schema$EventDateTime | undefined): {
  iso: string;
  allDay: boolean;
} {
  if (!g) return { iso: new Date(0).toISOString(), allDay: false };
  if (g.date) {
    // All-day. Google sends YYYY-MM-DD as a date with no time.
    return { iso: `${g.date}T00:00:00`, allDay: true };
  }
  return { iso: g.dateTime ?? new Date(0).toISOString(), allDay: false };
}

function eventRow(
  ev: calendar_v3.Schema$Event, cal: Pick<CalendarSummary, 'id' | 'accountId' | 'color'>, colors: GoogleColors,
): CalendarEvent {
  const { iso: start, allDay } = isoFromGoogleDate(ev.start);
  const { iso: end } = isoFromGoogleDate(ev.end);
  const eventType = ev.eventType ?? 'default';
  const workingLocation = resolveWorkingLocation(ev, eventType);
  const meet = resolveMeet(ev);
  const attendees = resolveAttendees(ev);
  return {
    id: ev.id!,
    ...(ev.recurringEventId ? { recurringEventId: ev.recurringEventId } : {}),
    calendarId: cal.id,
    accountId: cal.accountId,
    start,
    end,
    allDay,
    title: ev.summary ?? '(no title)',
    location: ev.location ?? null,
    description: ev.description ?? null,
    // Per-event override → per-calendar default.
    color: ev.colorId ? colors.event[ev.colorId]?.background ?? cal.color : cal.color,
    colorId: ev.colorId ?? null,
    htmlLink: ev.htmlLink ?? null,
    status: ev.status ?? 'confirmed',
    eventType,
    rsvp: resolveRsvp(ev),
    ...(workingLocation ? { workingLocation } : {}),
    ...(meet.meetUrl ? { meetUrl: meet.meetUrl } : {}),
    ...(meet.meetLabel ? { meetLabel: meet.meetLabel } : {}),
    ...(attendees ? { attendees } : {}),
    ...(ev.attendeesOmitted ? { guestsMissing: true as const } : {}),
  };
}

// ── what src/main/calendarWrite.ts needs of this file ───────────────────

/** One Google Calendar call for an account, under the usual timeout. */
export function onCalendar<T>(
  accountId: string, label: string, fn: (c: calendar_v3.Calendar, opts: { timeout: number }) => Promise<T>,
): Promise<T> {
  const acc = getAccount(accountId);
  if (!acc) throw new Error(`Unknown account: ${accountId}`);
  return askGoogle(acc, label, (c) => fn(c, { timeout: NETWORK_TIMEOUT_MS }));
}

export async function ownedCalendars(accountId: string): Promise<CalendarSummary[]> {
  const lists = await readCalendarLists();
  const why = lists.unanswered.get(accountId);
  if (why) throw why;
  return lists.rows.filter((c) => c.accountId === accountId && c.accessRole === 'owner');
}

/** Google's answer as the window knows events. `calendarId` may be 'primary'. */
export function shapeEvent(accountId: string, calendarId: string, ev: calendar_v3.Schema$Event): CalendarEvent | null {
  const mine = lastKnown().lists[accountId] ?? [];
  const cal = mine.find((c) => (calendarId === 'primary' ? c.primary : c.id === calendarId));
  if (!cal || !ev.id || !ev.start || !ev.end) return null;
  return eventRow(ev, cal, colorsCache ?? lastKnown().colors ?? { event: {}, calendar: {} });
}

/** Every event kept of the accounts' own calendars (400 days). */
export function ownEventsKept(): CalendarEvent[] {
  const { cals, lists } = lastKnown();
  const own = new Set(Object.values(lists).flat().filter((c) => c.primary).map((c) => `${c.accountId}|${c.id}`));
  return Object.values(cals).filter((c) => own.has(`${c.accountId}|${c.calendarId}`)).flatMap((c) => c.events);
}

// A fetch that was already on its way when something was written answers with
// what was there before, and would take the reply or the new event off the
// screen again. What was written lately is laid over it.
const WRITE_SETTLE_MS = 5_000;
const WRITES_KEPT_MS = 60_000;
// whole: the event itself was written (created, changed), not only an answer.
let writes: Array<{ at: number; row: CalendarEvent; whole: boolean }> = [];
const sameRow = (a: CalendarEvent, b: CalendarEvent): boolean => a.id === b.id && a.calendarId === b.calendarId && a.accountId === b.accountId;

function recordWrites(rows: CalendarEvent[], whole: boolean): void {
  const at = Date.now();
  const recent = writes.filter((w) => at - w.at < WRITES_KEPT_MS);
  // An answer to an event changed a moment ago: Google's row has both.
  const now = rows.map((row) => ({ at, row, whole: whole || recent.some((w) => w.whole && sameRow(w.row, row)) }));
  writes = [...recent.filter((w) => !rows.some((r) => sameRow(w.row, r))), ...now];
  eventsCache.clear();
  for (const row of rows) {
    const kept = lastKnown().cals[`${row.accountId}|${row.calendarId}`];
    if (!kept) continue;
    if (whole && !kept.events.some((e) => e.id === row.id)) kept.events = [...kept.events, row];
    else kept.events = kept.events.map((e) => (e.id !== row.id ? e : whole ? row : withAnswer(e, row.rsvp)));
  }
  saveLastKnown(true);
}
export const recordReplies = (rows: CalendarEvent[]): void => recordWrites(rows, false);
/** Created or changed. */
export const recordWhole = (row: CalendarEvent): void => recordWrites([row], true);

function withWrites(rows: CalendarEvent[], cal: CalendarSummary, askedAt: number, min: number, max: number): CalendarEvent[] {
  const late = writes.filter((w) => w.row.accountId === cal.accountId && w.row.calendarId === cal.id && w.at + WRITE_SETTLE_MS > askedAt);
  if (late.length === 0) return rows;
  const by = new Map(late.map((w) => [w.row.id, w]));
  return [
    ...rows.flatMap((r) => { const w = by.get(r.id); return !w ? [r] : w.whole ? [] : [withAnswer(r, w.row.rsvp)]; }),
    ...late.filter((w) => w.whole && Date.parse(w.row.end) > min && Date.parse(w.row.start) < max).map((w) => w.row),
  ];
}

export async function listEvents(req: ListEventsRequest, opts: ReadOptions = {}): Promise<ListEventsResult> {
  // Dev-only demo data (YCAL_DEMO_DATA, unpackaged only) — never Google.
  if (isDemoMode()) {
    const spans = [{ min: Date.parse(req.timeMin), max: Date.parse(req.timeMax), at: Date.now() }];
    return { events: demoEvents(req), failures: [], read: demoCalendars().map((c) => ({ accountId: c.accountId, calendarId: c.id, spans })) };
  }
  const filterIds = req.calendarIds && req.calendarIds.length > 0
    ? new Set(req.calendarIds)
    : null;
  const min = Date.parse(req.timeMin);
  const max = Date.parse(req.timeMax);
  if (req.cachedOnly) {
    const known = new Set(listAccounts().map((a) => a.id));
    const { cals, lists } = lastKnown();
    const never = Object.values(lists).flat()
      .filter((c) => !Object.values(cals).some((k) => k.accountId === c.accountId && k.calendarId === c.id))
      .map((c) => ({ accountId: c.accountId, calendarId: c.id }));
    // An account of which not even the calendars are known.
    for (const id of known) {
      if (!lists[id] && !Object.values(cals).some((k) => k.accountId === id)) never.push({ accountId: id, calendarId: '' });
    }
    const kept = [...Object.values(cals), ...never]
      .filter((c) => known.has(c.accountId) && (!filterIds || filterIds.has(c.calendarId)))
      .map((c) => keptEvents(lastKnown(), c.accountId, c.calendarId, min, max));
    return { events: kept.flatMap((k) => k.events), failures: [], read: kept.map((k) => k.read) };
  }
  // Build the set of (accountId, calendarId) we need to query.
  const lists = await readCalendarLists(req.force);
  const calendars = calendarRows(lists, opts);

  const targets = calendars.filter((c) => {
    if (filterIds && !filterIds.has(c.id)) return false;
    return true;
  });

  const readAt = (c: CalendarSummary, at: number): CalendarRead => ({ accountId: c.accountId, calendarId: c.id, spans: [{ min, max, at }] });

  // Cache key: stable across calendarIds order so back-to-back queries with
  // the same set hit the cache.
  const cacheKey = JSON.stringify({
    timeMin: req.timeMin,
    timeMax: req.timeMax,
    ids: targets.map((c) => `${c.accountId}|${c.id}`).sort(),
  });
  if (!req.force) {
    const cached = eventsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < EVENTS_CACHE_TTL_MS) {
      return { events: cached.data, failures: [], read: targets.map((c) => readAt(c, cached.at)) };
    }
  }

  // Nobody left to ask: don't wait for the palette either.
  const colors = targets.some((t) => !lists.unanswered.has(t.accountId)) ? await fetchColors() : { event: {}, calendar: {} };
  const accounts = listAccounts();

  // Group targets by account so we can isolate auth refresh from per-cal
  // fetches: if account A's refresh dies (`invalid_grant`), we record ONE
  // account-level failure and never enumerate its calendars. If account
  // A's refresh works but one of its calendars 5xx's, only THAT calendar
  // surfaces as a failure — the rest of A's events still load. This was
  // the bug: the old code's inner `Promise.all` poisoned the entire
  // account on any single calendar reject, making "one bad calendar"
  // look like "lost half a day of events" to the user.
  const targetsByAccount = new Map<string, typeof targets>();
  for (const t of targets) {
    // Its calendars could not even be listed just now: waiting for a timeout
    // on each of them too would hold up whoever asks, a recording included.
    if (lists.unanswered.has(t.accountId)) continue;
    const list = targetsByAccount.get(t.accountId);
    if (list) list.push(t);
    else targetsByAccount.set(t.accountId, [t]);
  }
  const accountIds = Array.from(targetsByAccount.keys());

  const out: FlatEventRow[] = [];
  const failures: CalendarFetchFailure[] = [];
  const read: CalendarRead[] = [];
  let changed = false;

  const keepOld = (c: { accountId: string; id: string }): void => {
    // Not read is not empty: what is shown keeps what it had.
    if (opts.keep !== 'events') return;
    const kept = keptEvents(lastKnown(), c.accountId, c.id, min, max);
    out.push(...kept.events);
    read.push(kept.read);
  };

  // Accounts that could not list their calendars: nothing below asks for them.
  for (const [accountId, why] of lists.unanswered) {
    const needsReauth = isNeedsReauth(why);
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc || (needsReauth && opts.keep !== 'events')) continue;
    // Known to have nothing that was asked for. Without `keep` the caller was
    // never shown its calendars, so what it asked for says nothing about them.
    const itsCalendars = lastKnown().lists[accountId];
    if (opts.keep && filterIds && itsCalendars && !itsCalendars.some((c) => filterIds.has(c.id))) continue;
    targets.filter((c) => c.accountId === accountId).forEach(keepOld);
    failures.push({
      accountId, calendarId: null, accountEmail: acc.email, calendarName: null,
      message: friendlyAuthError(acc.email, why).message,
      transient: !needsReauth && classifyTransient(why),
      needsReauth,
      gone: isGone(why),
    });
  }

  await Promise.all(
    accountIds.map(async (accountId) => {
      const acc = accounts.find((a) => a.id === accountId);
      if (!acc) return;
      const calList = targetsByAccount.get(accountId)!;
      // Fan out per calendar within the account; per-calendar isolation
      // via allSettled.
      const perCal = await Promise.allSettled(
        calList.map(async (cal) => {
          const localRows: FlatEventRow[] = [];
          const askedAt = Date.now();
          let pageToken: string | undefined;
          do {
            const pt = pageToken;
            const res = await withTransientRetry(`${acc.email}/${cal.name}`, () =>
              askGoogle(acc, `${cal.name}/events`, (client) =>
                client.events.list(
                  {
                    calendarId: cal.id,
                    timeMin: req.timeMin,
                    timeMax: req.timeMax,
                    singleEvents: true,
                    orderBy: 'startTime',
                    maxResults: 2500,
                    pageToken: pt,
                  },
                  { timeout: NETWORK_TIMEOUT_MS },
                ),
              ),
            );
            for (const ev of res.data.items ?? []) {
              if (!ev.id || !ev.start || !ev.end) continue;
              if (ev.status === 'cancelled') continue;
              localRows.push(eventRow(ev, cal, colors));
            }
            pageToken = res.data.nextPageToken ?? undefined;
          } while (pageToken);
          return withWrites(localRows, cal, askedAt, min, max);
        }),
      );

      if (!getAccount(accountId)) return;      // removed meanwhile
      for (let i = 0; i < calList.length; i++) {
        const cal = calList[i];
        const r = perCal[i];
        if (r.status === 'fulfilled') {
          out.push(...r.value);
          read.push(readAt(cal, Date.now()));
          if (putEvents(lastKnown(), accountId, cal.id, min, max, r.value, Date.now())) changed = true;
        } else {
          keepOld(cal);
          const needsReauth = isNeedsReauth(r.reason);
          // An invalid_grant surfacing on a per-calendar fetch means the
          // token died mid-fan-out — record once at account scope, then
          // skip recording it again for the sibling calendars in the
          // same account (they'll all fail with the same root cause).
          if (needsReauth && failures.some((f) => f.accountId === accountId && f.calendarId === null)) {
            continue;
          }
          const friendly = friendlyAuthError(acc.email, r.reason);
          const transient = !needsReauth && classifyTransient(r.reason);
          failures.push({
            accountId,
            calendarId: needsReauth ? null : cal.id,
            accountEmail: acc.email,
            calendarName: needsReauth ? null : cal.name,
            message: friendly.message,
            transient,
            needsReauth,
            gone: isGone(r.reason),
          });
          console.error('[yCal] events list failed for', acc.email, '/', cal.name, '—', friendly.message);
        }
      }
    }),
  );

  if (read.length > 0) saveLastKnown(changed);

  // Only cache when fully successful. A partial-failure result needs to
  // retry on the next refresh — caching it would mean the user clicks
  // "Retry" and instantly gets back the same gap.
  if (failures.length === 0) {
    eventsCache.set(cacheKey, { at: Date.now(), data: out });
  }
  return { events: out, failures, read };
}

// ── Meet recordings attached to events (src/main/meetImportRunner.ts) ────
// Read straight from the account's primary calendar, outside the agenda's
// calendar filters and caches: the question is "which of MY meetings got a
// recording", not what the sidebar shows. Only calendar scopes are needed
// to see the attachment; downloading it is the runner's business.

export interface RecordedMeetingEvent {
  event: CalendarEvent;
  organizer: string | null;
  recordings: MeetRecordingRef[];
}

function recordedMeetingFrom(accountId: string, ev: calendar_v3.Schema$Event): RecordedMeetingEvent | null {
  if (!ev.id || !ev.start || !ev.end || ev.status === 'cancelled') return null;
  const recordings = findMeetRecordings(ev.attachments ?? []);
  if (recordings.length === 0) return null;
  const { iso: start, allDay } = isoFromGoogleDate(ev.start);
  const { iso: end } = isoFromGoogleDate(ev.end);
  const meet = resolveMeet(ev);
  const attendees = resolveAttendees(ev);
  const event: CalendarEvent = {
    id: ev.id,
    ...(ev.recurringEventId ? { recurringEventId: ev.recurringEventId } : {}),
    calendarId: 'primary',
    accountId,
    start,
    end,
    allDay,
    title: ev.summary ?? '(no title)',
    location: ev.location ?? null,
    description: ev.description ?? null,
    color: '#888888',
    colorId: ev.colorId ?? null,
    htmlLink: ev.htmlLink ?? null,
    status: ev.status ?? 'confirmed',
    eventType: ev.eventType ?? 'default',
    rsvp: resolveRsvp(ev),
    ...(meet.meetUrl ? { meetUrl: meet.meetUrl } : {}),
    ...(meet.meetLabel ? { meetLabel: meet.meetLabel } : {}),
    ...(attendees ? { attendees } : {}),
  };
  return { event, organizer: ev.organizer?.email ?? null, recordings };
}

/** Events on the account's primary calendar in [timeMin, timeMax) that carry
 * a Meet recording. Throws on any fetch failure — the caller must not read a
 * failed scan as "no recordings". */
export async function listMeetRecordingEvents(
  accountId: string,
  timeMin: string,
  timeMax: string,
): Promise<RecordedMeetingEvent[]> {
  if (isDemoMode()) return [];
  const out: RecordedMeetingEvent[] = [];
  let pageToken: string | undefined;
  do {
    const pt = pageToken;
    const res = await withTransientRetry(`${accountId}/meet-recordings`, () =>
      withNetworkTimeout(`${accountId}/meet-recordings`, () =>
        cal(accountId).events.list(
          {
            calendarId: 'primary',
            timeMin,
            timeMax,
            singleEvents: true,
            orderBy: 'startTime',
            maxResults: 2500,
            pageToken: pt,
          },
          { timeout: NETWORK_TIMEOUT_MS },
        ),
      ),
    );
    for (const ev of res.data.items ?? []) {
      const r = recordedMeetingFrom(accountId, ev);
      if (r) out.push(r);
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/** One event by id on the account's primary calendar; null when this account
 * cannot see it or it carries no recording. */
export async function getMeetRecordingEvent(accountId: string, eventId: string): Promise<RecordedMeetingEvent | null> {
  if (isDemoMode()) return null;
  try {
    const res = await withNetworkTimeout(`${accountId}/events.get`, () =>
      cal(accountId).events.get({ calendarId: 'primary', eventId }, { timeout: NETWORK_TIMEOUT_MS }));
    return recordedMeetingFrom(accountId, res.data);
  } catch {
    return null;
  }
}
