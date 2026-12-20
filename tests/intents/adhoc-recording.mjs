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
T.check('only recordings without a calendar event, inside the window, once each',
  evs.length === 1 && evs[0].id === adhoc.eventId, evs.map((e) => e.id));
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

// Tripwires on the renderer wiring.
const ui = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/IntentsUI.tsx'), 'utf8');
const hook = fs.readFileSync(path.join(ROOT, 'src/renderer/src/intents.ts'), 'utf8');
T.check('inbox has no separate note row kind (every row gets the event-row actions)',
  !/kind:\s*'note'/.test(ui) && !/kind === 'note'/.test(ui));
T.check('older note rows are built as event rows via noteAsEvent', /noteAsEvent\(n\)/.test(ui));
T.check('useIntents adds note-only recordings to its events (intent page / map / panel see them)',
  /noteOnlyEvents\(p\.notes/.test(hook));

T.done();
