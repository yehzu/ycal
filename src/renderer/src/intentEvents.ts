// The intents event set, kept pure so the parts the renderer adds can be
// tested: calendar events (calendar's copy wins), the hook's own fetch, and
// ad-hoc recordings (`meet-…`, no calendar event) as synthetic events so
// they file like any meeting and show on the intent page / panel / map.
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import { noteOnlyEvents } from '@shared/noteEvent';

/** The 60-day window's events. `calendar` and `own` are already filtered. */
export function windowIntentEvents(
  calendar: readonly CalendarEvent[], own: readonly CalendarEvent[],
  notes: readonly MeetingNoteSummary[], windowStart: number,
): CalendarEvent[] {
  const out = new Map<string, CalendarEvent>();
  for (const e of calendar) out.set(e.id, e);
  for (const e of own) if (!out.has(e.id)) out.set(e.id, e);
  for (const e of noteOnlyEvents(notes, new Set(out.keys()), windowStart)) out.set(e.id, e);
  return [...out.values()];
}

/**
 * "Show older": the older fetch, plus ad-hoc recordings in [olderFrom,
 * windowStart) — none of which the calendar fetch can return. `olderFrom`
 * null = nothing older loaded yet.
 */
export function olderIntentEvents(
  olderVisible: readonly CalendarEvent[], windowEvents: readonly CalendarEvent[],
  notes: readonly MeetingNoteSummary[], olderFrom: number | null, windowStart: number,
): CalendarEvent[] {
  const have = new Set(windowEvents.map((e) => e.id));
  const out = olderVisible.filter((e) => !have.has(e.id));
  if (olderFrom === null) return out;
  for (const e of out) have.add(e.id);
  return [...out, ...noteOnlyEvents(notes, have, olderFrom, windowStart)];
}
