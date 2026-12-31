// `ycal intents` (@shared/intentsReport, which cmdIntents prints) and the
// merge alias in event resolution.
//   - the JSON output for a fixture with no merges is identical to 0.8.58's
//     (raw LWW, no alias) on the read-only path and after the GUI reads;
//   - a merged intent's events count for its target, past views (history
//     walked back) use the alias of their time, and event-intents.json is
//     never rewritten.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROOT, checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const R = await loadShared('src/shared/intentsReport.ts');
const T = checker();

let legacy = { intents: I.emptyLww(), assign: I.emptyLww() };
for (const [cmd, at] of [
  [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
  [{ type: 'create', id: 'studio', name: 'Studio', parent: 'work' }, 1100],
  [{ type: 'create', id: 'agents', name: 'Agents', parent: 'studio' }, 1200],
  [{ type: 'create', id: 'tools', name: 'Tooling', parent: null }, 1300],
  [{ type: 'create', id: 'old', name: 'Old', parent: null }, 1400],
  [{ type: 'archive', id: 'old', archived: true }, 1500],
  [{ type: 'assign', eventId: 'e1', ids: ['agents'] }, 1600],
  [{ type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['tools'] }, 1700],
  [{ type: 'assign', eventId: 'e2', ids: ['old', 'work'] }, 1800],
  [{ type: 'none', eventId: 'e3' }, 1900],
]) legacy = I.applyIntentCommand(legacy, cmd, at).state;
const events = [
  { id: 'e1', title: 'Agent sync', start: '2026-12-01T10:00:00+08:00', end: '2026-12-01T11:00:00+08:00' },
  { id: 'r_1', title: 'Tool weekly', start: '2026-12-02T10:00:00+08:00', end: '2026-12-02T10:30:00+08:00', recurringEventId: 'R' },
  { id: 'r_2', title: 'Tool weekly', start: '2026-12-09T10:00:00+08:00', end: '2026-12-09T10:30:00+08:00', recurringEventId: 'R' },
  { id: 'e2', title: 'Mixed', start: '2026-12-03T10:00:00+08:00', end: '2026-12-03T11:00:00+08:00' },
  { id: 'e3', title: 'Lunch', start: '2026-12-04T12:00:00+08:00', end: '2026-12-04T13:00:00+08:00' },
];
const notes = new Set(['e1']);
const report = (st, arch) => JSON.stringify(R.buildIntentsReport(st, events, notes, arch), null, 2);

const S = await loadStore('mac-cli00001');
const disk = S.cloud.disk;
disk.set('intents.json', JSON.stringify(legacy.intents, null, 2));
disk.set('event-intents.json', JSON.stringify(legacy.assign, null, 2));
const assignBody = disk.get('event-intents.json');

for (const arch of [false, true]) {
  const before = report(legacy, arch);
  const peekVirtual = report(S.peekIntentState(), arch);
  T.check(`CLI JSON identical: 0.8.58 vs read-only path (include-archived=${arch})`, before === peekVirtual);
}
T.check('read-only path wrote nothing (no history dir)', !S.cloud.dirs.get('intent-ops')?.size);
S.getIntentState();
T.check('a GUI read writes no history either (nothing happened)', !S.cloud.dirs.get('intent-ops')?.size);
for (const arch of [false, true]) {
  T.check(`CLI JSON identical: 0.8.58 vs after the GUI read (include-archived=${arch})`,
    report(legacy, arch) === report(S.peekIntentState(), arch) && report(legacy, arch) === report(S.getIntentState(), arch));
}

// Merge Tooling → Work (and a chain Work → Home later).
const g = S.applyIntentGroup([{ kind: 'merge', node: 'tools', into: 'work' }]);
const st = S.peekIntentState();
const rows = R.buildIntentsReport(st, events, notes, false);
const work = rows.find((r) => r.id === 'work');
T.check('merge: the source is gone from the default view (archived), name unchanged in intents.json',
  g.ok && !rows.some((r) => r.id === 'tools')
  && JSON.parse(disk.get('intents.json')).entries['i|tools|name'].v === 'Tooling');
T.check('merge: the source\'s events (incl. series-filed) count for the target',
  ['e2', 'r_1', 'r_2'].every((id) => work.events.some((e) => e.id === id)), work.events.map((e) => e.id));
T.check('merge: an event filed to both source and target appears once', work.events.filter((e) => e.id === 'e2').length === 1);
T.check('merge: event-intents.json NOT rewritten', disk.get('event-intents.json') === assignBody);
T.check('resolveAssignment: alias applied, via kept', JSON.stringify(I.resolveAssignment(st.assign, 'r_2', 'R', st.alias)) === JSON.stringify({ state: 'filed', ids: ['work'], via: 'series' }));
T.check('seriesRule: alias applied when given, raw otherwise',
  JSON.stringify([I.seriesRule(st.assign, 'R', st.alias), I.seriesRule(st.assign, 'R')]) === JSON.stringify([['work'], ['tools']]));
const inbox = I.buildInbox(events, st.assign, 0, Date.parse('2027-01-01'), st.alias);
T.check('buildInbox: alias applied', inbox.filed.find((r) => r.event.id === 'r_1').assignment.ids[0] === 'work');
const g2 = S.applyIntentGroup([{ kind: 'create', node: 'home', name: 'Home', parent: null, color: '#5f8a55', order: 1, createdAt: 1 }, { kind: 'merge', node: 'work', into: 'home' }]);
const chain = S.peekIntentState();
T.check('merge chain: Tooling → Work → Home', g2.ok && I.resolveAssignment(chain.assign, 'r_1', 'R', chain.alias).ids[0] === 'home');
const O = await loadShared('src/shared/intentOps.ts');
const h = S.getIntentHistory();
const firstMerge = h.entries.findIndex((o) => o.kind === 'group');
const aliasAt = (idx) => O.aliasFromLww(O.historyAt(h.intents, h.assign, h.entries, idx).intents);
T.check('past view: the alias of that time (Tooling → Work, not Home)', I.resolveAssignment(chain.assign, 'r_1', 'R', aliasAt(firstMerge)).ids[0] === 'work');
T.check('past view before any merge: filed where it was filed', I.resolveAssignment(chain.assign, 'r_1', 'R', aliasAt(firstMerge - 1)).ids[0] === 'tools');
T.check('event-intents.json still NOT rewritten after the chain', disk.get('event-intents.json') === assignBody);

const cli = fs.readFileSync(path.join(ROOT, 'src/main/cli.ts'), 'utf8');
const i = cli.indexOf('async function cmdIntents(');
T.check('cmdIntents prints buildIntentsReport (alias-aware) from peekIntentState', /buildIntentsReport\(state,/.test(cli.slice(i, i + 2500)));
T.done();
