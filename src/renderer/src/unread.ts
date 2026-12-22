import { createContext, useContext } from 'react';
import type { Coverage } from '@shared/eventsSnapshot';
import type { AccountSummary, CalendarSummary } from '@shared/types';
import { addDays, fmtDate, formatSyncedAt } from './dates';

// Days on screen whose events were never read (YYYY-MM-DD). The grids shade
// them: an empty one is not a free day.
export const UnreadCtx = createContext<ReadonlySet<string>>(new Set());
export const UNREAD_TITLE = 'Not synced yet — there may be events on this day';
export const useUnread = (dateStr: string): boolean => useContext(UnreadCtx).has(dateStr);

export function unreadDays(days: readonly Date[], c: Coverage): Set<string> {
  return new Set(days.filter((d) => {
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const to = addDays(from, 1).getTime();
    return c.missing.some((m) => m.min < to && m.max > from.getTime());
  }).map(fmtDate));
}

/** "events from 2:05p", for next to the sync dot and in the failure banner; '' = nothing to say. */
export function syncedText(c: Coverage): string {
  if (c.syncedAt === null) return c.missing.length > 0 ? 'these days were never synced' : '';
  return `events from ${formatSyncedAt(c.syncedAt)}${c.missing.length > 0 ? ', shaded days never synced' : ''}`;
}

/** "Family never synced": calendars that are switched on but missing altogether; '' = none. */
export function neverText(c: Coverage, calendars: readonly CalendarSummary[], accounts: readonly AccountSummary[]): string {
  if (c.never.length === 0 || c.syncedAt === null) return '';     // then nothing was: syncedText says it
  const { accountId, calendarId } = c.never[0];
  const name = calendars.find((x) => x.accountId === accountId && x.id === calendarId)?.name
    ?? accounts.find((a) => a.id === accountId)?.email ?? 'a calendar';
  return `${name}${c.never.length > 1 ? ` (+${c.never.length - 1} more)` : ''} never synced`;
}
