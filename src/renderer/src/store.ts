import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountSummary,
  CalendarSummary,
  CalendarEvent,
  CalendarFetchFailure,
  CalendarRead,
  MergeCriteria,
  UiSettings,
  WeatherDay,
} from '@shared/types';
import { addDays, fmtDate, startOfMonth } from './dates';
import { dedupEvents } from '@shared/dedup';
import { withAnswer } from '@shared/calendarWrite';
import { coverageOf, type Coverage } from '@shared/eventsSnapshot';

// Calendar visibility is keyed per (account, calendar) because shared/public
// calendars (e.g. holiday calendars) carry the same Google calendarId across
// every account that subscribes to them — keying by id alone would force them
// to toggle in lockstep.
export const calKey = (accountId: string, calendarId: string): string =>
  `${accountId}|${calendarId}`;

export interface Store {
  configured: boolean | null; // null = unknown / loading
  accounts: AccountSummary[];
  calendars: CalendarSummary[];
  events: CalendarEvent[];
  loading: boolean;
  error: string | null;
  // Per-calendar/account fetch failures from the last refresh. Drives the
  // "N calendars couldn't sync — Retry" banner. Empty array when healthy.
  eventFailures: CalendarFetchFailure[];
  // When the events of [min, max) were read, and which part never was — over
  // the calendars that are switched on. Epoch ms.
  coverage: (min: number, max: number) => Coverage;

  // Visibility toggles, keyed by id. Defaults to whatever Google says.
  accountsActive: Record<string, boolean>;
  calVisible: Record<string, boolean>;

  setAccountActive: (id: string, on: boolean) => void;
  // calVisible is keyed by calKey(accountId, calendarId).
  setCalVisible: (key: string, on: boolean) => void;
  toggleCal: (key: string) => void;
  toggleAccount: (id: string) => void;

  refreshAccounts: () => Promise<void>;
  refreshCalendars: () => Promise<void>;
  loadEventsForRange: (start: Date, end: Date) => Promise<void>;
  // Force-refetch the currently held events range, bypassing both the
  // renderer-side fetchedRangeRef cache and the main-side eventsCache.
  // No-op if no range has been fetched yet (caller should await initial load).
  refreshEvents: () => Promise<void>;
  // What yCal itself just changed at Google (src/main/calendarWrite.ts), on
  // screen at once: answered events in place, a created one added.
  /** whole: created or changed, not only answered. */
  applyWritten: (rows: CalendarEvent[], whole: boolean) => void;
  signIn: () => Promise<{ ok: boolean; error?: string }>;
  signOut: (id: string) => Promise<void>;

  weatherUrl: string | null;
  weatherDays: WeatherDay[];
  weatherError: string | null;
  setWeatherUrl: (url: string | null) => Promise<void>;

  // True when navigator.onLine is true. Drives the "offline" header pill,
  // disables auto-refresh while offline, and triggers a single catch-up
  // refresh on the transition back to online.
  online: boolean;

  // Cross-device sync hooks. The App-level subscriber to SettingsChanged
  // calls these to imperatively replace the slices the store owns. They
  // do NOT round-trip back to disk (the data already came from disk via
  // the file watcher), and the auto-save effect upstream is content-
  // deduped at cloudStore so a no-op write would be skipped anyway.
  applyRemoteUi: (ui: UiSettings) => void;
  applyRemoteWeatherUrl: (url: string | null) => void;
}

// Visible range a given anchor needs (6-row month grid + buffer for
// week-view navigation within the anchor month).
function visibleRangeForAnchor(anchor: Date): { start: Date; end: Date } {
  const som = startOfMonth(anchor);
  const start = addDays(som, -7);
  const end = addDays(som, 7 * 7);
  return { start, end };
}

// What we actually fetch — much wider than visibleRange, so navigating
// ±2 months stays inside the already-loaded buffer.
function fetchRangeForAnchor(anchor: Date): { start: Date; end: Date } {
  const som = startOfMonth(anchor);
  const start = addDays(som, -7 * 12);
  const end = addDays(som, 7 * 20);
  return { start, end };
}

export function useStore(
  anchor: Date,
  initialUi: UiSettings,
  mergeCriteria: MergeCriteria,
): Store {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [calendars, setCalendars] = useState<CalendarSummary[]>([]);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [eventFailures, setEventFailures] = useState<CalendarFetchFailure[]>([]);
  // What `events` rests on; always set together with them.
  const [read, setRead] = useState<CalendarRead[]>([]);

  const [accountsActive, setAccountsActiveState] =
    useState<Record<string, boolean>>(() => ({ ...initialUi.accountsActive }));
  const [calVisible, setCalVisibleState] =
    useState<Record<string, boolean>>(() => ({ ...initialUi.calVisible }));
  const [weatherUrl, setWeatherUrlState] = useState<string | null>(null);
  const [weatherDays, setWeatherDays] = useState<WeatherDay[]>([]);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );

  const setAccountActive = useCallback((id: string, on: boolean) => {
    setAccountsActiveState((prev) => ({ ...prev, [id]: on }));
  }, []);
  const setCalVisible = useCallback((id: string, on: boolean) => {
    setCalVisibleState((prev) => ({ ...prev, [id]: on }));
  }, []);
  const toggleCal = useCallback(
    (id: string) => setCalVisibleState((prev) => ({ ...prev, [id]: !prev[id] })),
    [],
  );
  const toggleAccount = useCallback(
    (id: string) => setAccountsActiveState((prev) => ({ ...prev, [id]: !prev[id] })),
    [],
  );

  const refreshAccounts = useCallback(async () => {
    const list = await window.ycal.listAccounts();
    setAccounts(list);
    setAccountsActiveState((prev) => {
      const next: Record<string, boolean> = {};
      for (const a of list) next[a.id] = prev[a.id] ?? true;
      return next;
    });
  }, []);

  const refreshCalendars = useCallback(async () => {
    setLoading(true);
    try {
      const res = await window.ycal.listCalendars();
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setCalendars(res.calendars);
      setCalVisibleState((prev) => {
        // Keep what is not listed: an account that didn't answer must not
        // lose its toggles, or its events are filtered off the grid.
        const next: Record<string, boolean> = { ...prev };
        for (const c of res.calendars) {
          const k = calKey(c.accountId, c.id);
          next[k] = prev[k] ?? c.selected;
        }
        return next;
      });
      setError(null);
    } finally {
      setLoading(false);
    }
  }, []);

  // Track the timestamp window currently held in `events` so we can skip the
  // network round-trip when the requested window is already covered.
  const fetchedRangeRef = useRef<{ start: number; end: number } | null>(null);

  // The window the user is looking at, fetched or not: what a refresh asks
  // for, so a window that could not be read at first is read later on.
  const wantedRangeRef = useRef<{ start: number; end: number } | null>(null);

  const inFlightRef = useRef<{ start: number; end: number } | null>(null);
  // Asked for while another window was on its way (on a bad network that
  // takes many seconds); fetched right after it.
  const queuedRef = useRef<{ start: number; end: number; force: boolean } | null>(null);

  const calendarsRef = useRef<CalendarSummary[]>([]);
  useEffect(() => { calendarsRef.current = calendars; }, [calendars]);

  const fetchRange = useCallback(async (
    startTs: number, endTs: number, force: boolean,
  ): Promise<void> => {
    const range = { start: startTs, end: endTs };
    const same = (r: { start: number; end: number } | null): boolean =>
      !!r && r.start === startTs && r.end === endTs;
    const wanted = (): boolean => same(wantedRangeRef.current);
    const req = { timeMin: new Date(startTs).toISOString(), timeMax: new Date(endTs).toISOString() };
    if (!wanted()) {
      wantedRangeRef.current = range;
      // Whatever was queued is for a window the user has left.
      queuedRef.current = null;
      // What is known of a window not shown yet, before the network has a
      // say: it may take many seconds, or not be there.
      const known = await window.ycal.listEvents({ ...req, cachedOnly: true });
      if (!wanted()) return;
      if (known.ok && !same(fetchedRangeRef.current)) {
        setEvents(known.events);
        setRead(known.read);
        // The window fetched before is no longer on screen: going back to it
        // has to paint it again.
        fetchedRangeRef.current = null;
      }
    }
    // Skip when the renderer knows we're offline — the IPC would just
    // bounce through main's googleapis layer until the network timeout
    // (10s) fires, wasting a beach-balling spinner. The 'online' event
    // listener will trigger a catch-up refresh on reconnect.
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (inFlightRef.current) {
      queuedRef.current = same(inFlightRef.current) ? null : { ...range, force };
      return;
    }
    inFlightRef.current = range;
    setLoading(true);
    try {
      const res = await window.ycal.listEvents({ ...req, force });
      // The user has moved on to another window; main keeps these.
      if (!wanted()) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      fetchedRangeRef.current = range;
      // Main fills in the last known events of whatever it could not read;
      // the banner and `read` say how old they are.
      setEvents(res.events);
      setRead(res.read);
      setEventFailures(res.failures);
      setError(null);
      // The list is otherwise only read at launch and sign-in.
      if (res.failures.length === 0 && calendarsRef.current.length === 0) void refreshCalendars();
    } finally {
      setLoading(false);
      inFlightRef.current = null;
      const next = queuedRef.current;
      queuedRef.current = null;
      if (next) void fetchRangeRef.current(next.start, next.end, next.force);
    }
  }, [refreshCalendars]);
  const fetchRangeRef = useRef(fetchRange);
  useEffect(() => { fetchRangeRef.current = fetchRange; }, [fetchRange]);

  const loadEventsForRange = useCallback(async (start: Date, end: Date) => {
    const startTs = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime();
    const endTs = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
    const cached = fetchedRangeRef.current;
    if (cached && startTs >= cached.start && endTs <= cached.end) {
      return;
    }
    await fetchRange(startTs, endTs, false);
  }, [fetchRange]);

  const refreshEvents = useCallback(async () => {
    const range = wantedRangeRef.current;
    if (!range) return;
    await fetchRange(range.start, range.end, true);
  }, [fetchRange]);

  const applyWritten = useCallback((rows: CalendarEvent[], whole: boolean) => {
    const key = (e: CalendarEvent): string => `${calKey(e.accountId, e.calendarId)}|${e.id}`;
    const by = new Map(rows.map((r) => [key(r), r]));
    setEvents((prev) => {
      const have = new Set(prev.map(key));
      return [
        ...prev.map((e) => { const r = by.get(key(e)); return !r ? e : whole ? r : withAnswer(e, r.rsvp); }),
        ...(whole ? rows.filter((r) => !have.has(key(r))) : []),
      ];
    });
  }, []);

  const signIn = useCallback(async () => {
    const res = await window.ycal.addAccount();
    if (!res.ok) return { ok: false, error: res.error };
    await refreshAccounts();
    await refreshCalendars();
    return { ok: true };
  }, [refreshAccounts, refreshCalendars]);

  const signOut = useCallback(async (id: string) => {
    await window.ycal.removeAccount(id);
    await refreshAccounts();
    await refreshCalendars();
  }, [refreshAccounts, refreshCalendars]);

  const refreshWeather = useCallback(async () => {
    const res = await window.ycal.getWeather();
    if (!res.ok) {
      setWeatherError(res.error);
      setWeatherDays([]);
      return;
    }
    setWeatherError(null);
    setWeatherDays(res.days);
  }, []);

  const updateWeatherUrl = useCallback(async (url: string | null) => {
    const res = await window.ycal.setWeatherUrl(url);
    if (!res.ok) {
      throw new Error(res.error);
    }
    setWeatherUrlState(url);
    if (url) {
      await refreshWeather();
    } else {
      setWeatherDays([]);
      setWeatherError(null);
    }
  }, [refreshWeather]);

  // Stable ref to the live accounts list so applyRemoteUi can sanity-check
  // the incoming payload without recreating the callback (which would
  // re-run App.tsx's onSettingsChanged subscription on every refreshAccounts).
  const accountsRef = useRef<AccountSummary[]>([]);
  useEffect(() => { accountsRef.current = accounts; }, [accounts]);

  const applyRemoteUi = useCallback((ui: UiSettings) => {
    // Defensive: if the incoming map is empty but the user has accounts
    // signed in, the remote payload is almost certainly the result of a
    // transient iCloud read failure (settings.json briefly unreadable
    // mid-sync — main falls back to empty defaults). Wholesale-replacing
    // would hide every event until next restart; ignore instead.
    const incomingAccounts = Object.keys(ui.accountsActive).length;
    if (incomingAccounts === 0 && accountsRef.current.length > 0) return;
    // MERGE the visibility maps rather than wholesale-replacing them. A
    // pushed settings.json is often SPARSER than our in-memory map — most
    // commonly it's the iPhone yCal (synced via Drive appdata, and it
    // doesn't know every calendar this Mac has), or a momentarily-stale
    // copy mid-sync. A wholesale replace drops the keys the remote omits,
    // so a calendar the user hid HERE silently reappears (the "visibility
    // reset after upgrade" bug). Merge instead: every value the remote DOES
    // carry still wins (so an explicit toggle on another device propagates),
    // while keys the remote omits keep their local value. The main-side
    // setUiSettings only ever accumulates keys (never deletes), so merge
    // can't strand a toggle the canonical store actually meant to drop.
    setAccountsActiveState((prev) => ({ ...prev, ...ui.accountsActive }));
    setCalVisibleState((prev) => ({ ...prev, ...ui.calVisible }));
  }, []);

  const applyRemoteWeatherUrl = useCallback((url: string | null) => {
    setWeatherUrlState(url);
    // Don't refetch weather here — the App-level effect that watches
    // weatherUrl already does that, and it'd race with the upstream
    // refresh otherwise.
  }, []);

  // First-load: configured? then accounts → calendars → events.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const ok = await window.ycal.isConfigured();
      if (cancelled) return;
      setConfigured(ok);
      if (!ok) return;
      await refreshAccounts();
      await refreshCalendars();
      const url = await window.ycal.getWeatherUrl();
      if (cancelled) return;
      setWeatherUrlState(url);
      if (url) await refreshWeather();
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshAccounts, refreshCalendars, refreshWeather]);

  // Re-fetch events when the anchor moves outside the cached window or accounts
  // change. The cache check inside loadEventsForRange short-circuits when the
  // visible window is already covered, so consecutive month navs are free.
  useEffect(() => {
    if (configured === false) return;
    if (accounts.length === 0) {
      setEvents([]);
      setRead([]);
      fetchedRangeRef.current = null;
      wantedRangeRef.current = null;
      queuedRef.current = null;
      return;
    }
    const visible = visibleRangeForAnchor(anchor);
    const visStart = new Date(visible.start.getFullYear(), visible.start.getMonth(), visible.start.getDate()).getTime();
    const visEnd = new Date(visible.end.getFullYear(), visible.end.getMonth(), visible.end.getDate()).getTime();
    const cached = fetchedRangeRef.current;
    if (cached && visStart >= cached.start && visEnd <= cached.end) {
      // Back from a window that never arrived: refresh this one again.
      wantedRangeRef.current = cached;
      queuedRef.current = null;
      return;
    }
    const fetchRange = fetchRangeForAnchor(anchor);
    void loadEventsForRange(fetchRange.start, fetchRange.end);
  }, [
    configured,
    accounts.length,
    fmtDate(startOfMonth(anchor)),
    loadEventsForRange,
  ]);

  // Track navigator.onLine. When the connection comes back, fire one
  // refresh so the user catches up immediately instead of waiting for the
  // next focus / 5-min interval. Going offline does NOT clear events, and a
  // launch without network shows the last known ones (`cachedOnly`).
  const refreshOnReconnectRef = useRef(refreshEvents);
  useEffect(() => { refreshOnReconnectRef.current = refreshEvents; }, [refreshEvents]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const goOnline = () => {
      setOnline(true);
      void refreshOnReconnectRef.current();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  // Filter events by visibility, then collapse cross-calendar duplicates.
  const visibleEvents = useMemo(() => {
    const filtered = events.filter((e) => {
      if (!accountsActive[e.accountId]) return false;
      if (!calVisible[calKey(e.accountId, e.calendarId)]) return false;
      return true;
    });
    return dedupEvents(filtered, calendars, mergeCriteria);
  }, [events, accountsActive, calVisible, calendars, mergeCriteria]);

  const coverage = useCallback((min: number, max: number): Coverage => {
    const on = read.filter((r) => accountsActive[r.accountId]
      && (r.calendarId === '' || calVisible[calKey(r.accountId, r.calendarId)]));
    // Every calendar switched off: empty is what was asked for.
    if (on.length === 0 && read.length > 0) return { syncedAt: null, missing: [], never: [] };
    return coverageOf(on, min, max);
  }, [read, accountsActive, calVisible]);

  return {
    configured,
    accounts,
    calendars,
    events: visibleEvents,
    loading,
    error,
    eventFailures,
    coverage,
    accountsActive,
    calVisible,
    setAccountActive,
    setCalVisible,
    toggleCal,
    toggleAccount,
    refreshAccounts,
    refreshCalendars,
    loadEventsForRange,
    refreshEvents,
    applyWritten,
    signIn,
    signOut,
    weatherUrl,
    weatherDays,
    weatherError,
    setWeatherUrl: updateWeatherUrl,
    online,
    applyRemoteUi,
    applyRemoteWeatherUrl,
  };
}
