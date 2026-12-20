// A recording with no calendar event behind it (ad-hoc Meet, `meet-…`)
// files exactly like a calendar meeting: it becomes an ordinary event row
// (noteOnlyEvents → buildInbox), the same assign command files / changes /
// removes it, and the intent page's filter sees it. Plus tripwires that the
// inbox no longer has a separate, action-less "note" row kind.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROOT, checker, loadShared } from './store-harness.mjs';

const N = await loadShared('src/shared/noteEvent.ts');
const I = await loadShared('src/shared/intents.ts');
const R = await loadShared('src/shared/intentsReport.ts');
const E = await loadShared('src/renderer/src/intentEvents.ts');
const T = checker();

const now = Date.parse('2026-12-20T06:00:00Z');
const note = (eventId, startedAt, extra = {}) => ({
  id: eventId, eventId, accountId: 'acc', title: 'Quick sync with Matt', date: '2026-12-17',
  startedAt, durationSec: 1200, status: 'draft', speakerInitials: [], pendingTermCount: 0,
  stale: false, hasAudio: false, hasTranscript: true, hasSummary: true, hue: 10, ...extra,
});
const adhoc = note('meet-2026-12-17T09-50-58-604Z', Date.parse('2026-12-17T09:50:58Z'));
const calNote = note('gcal123', Date.parse('2026-12-17T08:00:00Z'));
const oldNote = note('meet-old', Date.parse('2026-09-01T09:00:00Z'));
const windowStart = now - 60 * 86400e3;

const evs = N.noteOnlyEvents([adhoc, calNote, oldNote, adhoc], new Set(['gcal123']), windowStart);
T.check('only ad-hoc recordings without a calendar event, inside the window, once each',
  evs.length === 1 && evs[0].id === adhoc.eventId, evs.map((e) => e.id));
// A calendar meeting's note whose event is not loaded yet (cold start,
// offline, hidden calendar) must NOT become an ad-hoc event: it would lose
// its series rule and flash Unfiled until the event arrives.
const coldStart = N.noteOnlyEvents([calNote, note('abc_20261217T080000Z', calNote.startedAt)], new Set(), windowStart);
T.check('calendar notes are never synthesized, even when their event is not loaded', coldStart.length === 0, coldStart.map((e) => e.id));
T.check('upper bound is exclusive', N.noteOnlyEvents([adhoc], new Set(), windowStart, adhoc.startedAt).length === 0);
const e = evs[0];
T.check('the event is timed and spans the recording',
  e.allDay === false && Date.parse(e.start) === adhoc.startedAt && Date.parse(e.end) - Date.parse(e.start) === 1200e3);
T.check('marked as a recording, not a calendar event', N.isNoteEvent(e) && !N.isNoteEvent({ calendarId: 'primary' }));

// Inbox: unfiled → filed → changed → removed, through the real command path.
let state = { intents: I.emptyLww(), assign: I.emptyLww() };
const run = (cmd, t) => {
  const r = I.intentCommandOps(state, cmd, t);
  if (!r.ok) throw new Error(r.error);
  state = { intents: I.applyLwwOps(state.intents, r.intentOps, t), assign: I.applyLwwOps(state.assign, r.assignOps, t) };
};
run({ type: 'create', id: 'work', name: 'Work', parent: null }, 1);
run({ type: 'create', id: 'hire', name: 'Hiring', parent: null }, 2);
const inbox = () => I.buildInbox([e], state.assign, windowStart, now);
T.check('ad-hoc recording shows as an UNFILED inbox row', inbox().unfiled.map((r) => r.event.id).join() === e.id);
run({ type: 'assign', eventId: e.id, seriesId: null, ids: ['work'] }, 3);
T.check('assign files it', I.resolveAssignment(state.assign, e.id).state === 'filed' && inbox().filed.length === 1);
run({ type: 'assign', eventId: e.id, seriesId: null, ids: ['hire'] }, 4);
T.check('assign again changes it', I.resolveAssignment(state.assign, e.id).ids.join() === 'hire');
run({ type: 'assign', eventId: e.id, seriesId: null, ids: [] }, 5);
T.check('empty assign removes it (back to the unfiled section)', inbox().unfiled.length === 1);

// The renderer's event set (src/renderer/src/intentEvents.ts, what
// useIntents returns as store.events / store.olderEvents).
{
  const cal = [{ id: 'gcal123', title: 'Cal', start: '2026-12-17T08:00:00Z', end: '2026-12-17T09:00:00Z', allDay: false }];
  const w = E.windowIntentEvents(cal, [], [adhoc, calNote], windowStart);
  T.check('window set: calendar events + the ad-hoc recording, no duplicate of the calendar note',
    w.map((x) => x.id).sort().join() === [adhoc.eventId, 'gcal123'].sort().join(), w.map((x) => x.id));
  T.check('window set: the calendar copy wins over a note', w.find((x) => x.id === 'gcal123').title === 'Cal');
  const older = E.olderIntentEvents([], w, [adhoc, oldNote], windowStart - 120 * 86400e3, windowStart);
  T.check('Show older: an ad-hoc recording older than 60 days appears once older is loaded', older.map((x) => x.id).join() === 'meet-old', older.map((x) => x.id));
  T.check('Show older: nothing extra before anything older is loaded', E.olderIntentEvents([], w, [oldNote], null, windowStart).length === 0);
  // Filed through the real command path, the intent page's filter (filed in scope) finds it.
  let st = { intents: I.emptyLww(), assign: I.emptyLww() };
  st = I.applyIntentCommand(st, { type: 'create', id: 'work', name: 'Work', parent: null }, 1).state;
  st = I.applyIntentCommand(st, { type: 'assign', eventId: adhoc.eventId, ids: ['work'] }, 2).state;
  const onPage = w.filter((x) => { const a = I.resolveAssignment(st.assign, x.id, x.recurringEventId); return a.state === 'filed' && a.ids.includes('work'); });
  T.check('intent page: the filed ad-hoc recording is in the event set it filters', onPage.map((x) => x.id).join() === adhoc.eventId);
  // `ycal intents`: the report counts it once it joins the events.
  const rep = R.buildIntentsReport(st, [...N.noteOnlyEvents([adhoc], new Set(), windowStart, now)], new Set([adhoc.eventId]), false);
  T.check('ycal intents: the ad-hoc recording counts under its intent', rep.find((i) => i.id === 'work').events.map((x) => x.id).join() === adhoc.eventId);
}

// Tripwires on the wiring that is not unit-reachable.
const ui = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/IntentsUI.tsx'), 'utf8');
const hook = fs.readFileSync(path.join(ROOT, 'src/renderer/src/intents.ts'), 'utf8');
const cli = fs.readFileSync(path.join(ROOT, 'src/main/cli.ts'), 'utf8');
T.check('older ad-hoc rows are event rows; calendar notes keep the note row (Enter opens the note)',
  /if \(isAdhocRecordingId\(n\.eventId\)\)[\s\S]{0,600}kind: 'event'[\s\S]{0,200}kind: 'note'/.test(ui)
  && /if \(r\.kind === 'note'\) \{\s*if \(k === 'Enter'\) \{ onOpenNote\(r\.note\.eventId\)/.test(ui));
T.check('useIntents builds its events through intentEvents.ts',
  /windowIntentEvents\(/.test(hook) && /olderIntentEvents\(/.test(hook));
T.check('ycal intents adds ad-hoc recordings to the events it reports',
  /buildIntentsReport\(state, \[\.\.\.events, \.\.\.adhoc\]/.test(cli));

T.done();
