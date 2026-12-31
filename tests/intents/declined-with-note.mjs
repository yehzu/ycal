// A meeting the user declined (on leave) but that has a note anyway — made
// from its Meet recording, or recorded after all — files like any meeting:
// it is an inbox row, the event popover offers intents, and filing it
// reaches the summary (postProcess reads the event's intents). A declined
// meeting with no note stays out, as before.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROOT, checker, loadShared } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const P = await loadShared('src/renderer/src/intentResummarize.ts');
const T = checker();

const now = Date.parse('2026-12-22T06:00:00Z');
const ev = (id, extra = {}) => ({
  id, title: 'Garden Weekly Plan Review', start: '2026-12-21T16:00:00+08:00', end: '2026-12-21T17:00:00+08:00',
  allDay: false, eventType: 'default', rsvp: 'declined', recurringEventId: 'series_R1', ...extra,
});
const declined = ev('series_20261221T080000Z');
const declinedNoNote = ev('series_20261214T080000Z', { start: '2026-12-14T16:00:00+08:00', end: '2026-12-14T17:00:00+08:00' });
const withNote = new Set([declined.id]);

T.check('declined, no note → not a candidate (unchanged)', I.isInboxCandidate(declined, now) === false);
T.check('declined, has a note → a candidate', I.isInboxCandidate(declined, now, true) === true);
T.check('a note does not admit an all-day or OOO item',
  I.isInboxCandidate(ev('x', { allDay: true }), now, true) === false
  && I.isInboxCandidate(ev('y', { eventType: 'outOfOffice' }), now, true) === false);
T.check('a note does not admit a meeting that has not ended',
  I.isInboxCandidate(ev('z', { end: '2026-12-22T17:00:00+08:00' }), now, true) === false);

let state = { intents: I.emptyLww(), assign: I.emptyLww() };
const run = (cmd, t) => {
  const r = I.intentCommandOps(state, cmd, t);
  if (!r.ok) throw new Error(r.error);
  state = { intents: I.applyLwwOps(state.intents, r.intentOps, t), assign: I.applyLwwOps(state.assign, r.assignOps, t) };
};
run({ type: 'create', id: 'garden', name: 'Garden', parent: null }, 1);
const since = Date.parse('2026-12-01T00:00:00Z');
const before = I.buildInbox([declined, declinedNoNote], state.assign, since, now);
T.check('without the note lookup the inbox is as before (both declined left out)',
  before.unfiled.length === 0 && before.filed.length === 0);
const inbox = () => I.buildInbox([declined, declinedNoNote], state.assign, since, now, null, (id) => withNote.has(id));
T.check('with it, the declined meeting that has a note is an unfiled row — and only that one',
  inbox().unfiled.map((r) => r.event.id).join() === declined.id, inbox().unfiled.map((r) => r.event.id));
run({ type: 'assign', eventId: declined.id, seriesId: declined.recurringEventId, ids: ['garden'] }, 2);
const after = inbox();
T.check('filing it moves it to filed under the intent',
  after.unfiled.length === 0 && after.filed.length === 1 && after.filed[0].assignment.ids.join() === 'garden');
T.check('the summary prompt sees the filed intent (postProcess reads intentPromptBlockForEvent)',
  /Garden/.test(I.intentPromptBlockForEvent(state, declined.id) ?? ''));

// The intent page's batch re-summarize cannot run a note with no audio; a
// Meet-recording note says where its re-run lives instead.
const notesById = new Map([[declined.id, { id: declined.id, hasSummary: true, hasTranscript: true, accountId: 'a', origin: 'meet-recording' }]]);
const plan = P.planIntentResummarize([declined], notesById, () => ({ audioFile: null, title: declined.title }));
T.check('batch re-summarize: a Meet-recording note points to its own Reprocess',
  plan.run.length === 0 && /Reprocess/.test(plan.skipped[0]?.reason ?? ''), plan.skipped);

// Wiring the renderer cannot be unit-run here (React): the store hands the
// note lookup to the inbox and to the event popover.
const store = fs.readFileSync(path.join(ROOT, 'src/renderer/src/intents.ts'), 'utf8');
const ui = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/IntentsUI.tsx'), 'utf8');
const rec = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
T.check('tripwire: the inbox is built with the note lookup', /buildInbox\(events,[^\n]*state\.alias, hasNote\)/.test(store));
T.check('tripwire: hasNote is the notes list (notesById)', /const hasNote = useCallback\(\(eventId: string\) => notesById\.has\(eventId\)/.test(store));
T.check('tripwire: the popover asks with the note lookup', /isInboxCandidate\(event, Date\.now\(\), store\.hasNote\(event\.id\)\)/.test(ui));
T.check('tripwire: a Meet import goes through postProcess, which reads the event\'s intents',
  /export async function processMeetImport[\s\S]{0,1200}await postProcess\(/.test(rec) && /intentPromptBlockForEvent\(getIntentState\(\), eventId\)/.test(rec));

T.done();
