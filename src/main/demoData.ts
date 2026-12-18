// Dev-only demo-data mode (YCAL_DEMO_DATA=1, unpackaged builds only): main
// serves accounts / calendars / events / meeting notes from the harness's
// fictional dataset (tools/ui-harness/demo-intents.mjs), shifted so its
// pinned "now" is the real now. No Google, no OAuth, no Drive sync, no
// Apple mirror, no recorder, no updater. Intents and the notes overlay still
// go through the real stores into the (isolated) userData.
//
// The gate lives in @shared/demoData (tested by test:intents); a packaged
// build ignores the variable entirely.

import { app } from 'electron';
import type {
  AccountSummary, CalendarEvent, CalendarSummary, ListEventsRequest, MeetingNote, MeetingNoteSummary,
} from '@shared/types';
import { demoDataActive, demoStartsEmpty, seedDemoIntents, shiftDemoData } from '@shared/demoData';
import { loadIntentsDemo } from '../../tools/ui-harness/demo-intents.mjs';

let cached: ReturnType<typeof loadIntentsDemo> | null = null;

export function isDemoMode(): boolean {
  return demoDataActive(process.env, app.isPackaged);
}

function data(): ReturnType<typeof loadIntentsDemo> {
  if (!cached) cached = shiftDemoData(loadIntentsDemo(), Date.now());
  return cached!;
}

export function demoAccounts(): AccountSummary[] {
  return data().accounts.map((a) => ({ ...a })) as unknown as AccountSummary[];
}
export function demoCalendars(): CalendarSummary[] {
  return data().calendars as CalendarSummary[];
}
export function demoEvents(req: ListEventsRequest): CalendarEvent[] {
  const from = Date.parse(req.timeMin);
  const to = Date.parse(req.timeMax);
  return (data().events as CalendarEvent[]).filter((e) =>
    Date.parse(e.end) > from && Date.parse(e.start) < to
    && (!req.calendarIds || req.calendarIds.length === 0 || req.calendarIds.includes(e.calendarId)));
}
export function demoNotes(): MeetingNoteSummary[] {
  return data().notes as MeetingNoteSummary[];
}
export function demoNote(eventId: string): MeetingNote | null {
  return (data().noteBodies[eventId] as MeetingNote | undefined) ?? null;
}
/** The dataset's UI prefs (visibility + roles) for a fresh settings.json. */
export function demoUi(): ReturnType<typeof loadIntentsDemo>['ui'] {
  return data().ui;
}
/** Seed state for intents.json / event-intents.json, or null for "start empty". */
export function demoIntentSeed(): ReturnType<typeof seedDemoIntents> | null {
  if (demoStartsEmpty(process.env)) return null;
  return seedDemoIntents(data().intentsDemo);
}
