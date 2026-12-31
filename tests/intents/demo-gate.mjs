// Dev-only demo-data mode (YCAL_DEMO_DATA): its way of being wrong is a
// production install serving fictional data — or skipping Google — because
// an env var leaked into its environment. Checks the pure gate, the shared
// dataset + time shift + seed, and source tripwires that every data entry
// point goes through the gate and the gate reads app.isPackaged.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = async (entry) => {
  const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') } });
  return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
};
const D = await load(path.join(ROOT, 'src/shared/demoData.ts'));
const I = await load(path.join(ROOT, 'src/shared/intents.ts'));
const { loadIntentsDemo } = await import(path.join(ROOT, 'tools/ui-harness/demo-intents.mjs'));
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}`); } };

// ── the gate ──
check('packaged build ignores YCAL_DEMO_DATA entirely', D.demoDataActive({ YCAL_DEMO_DATA: '1' }, true) === false);
check('unpackaged + YCAL_DEMO_DATA=1 → on', D.demoDataActive({ YCAL_DEMO_DATA: '1' }, false) === true);
check('unset / empty / 0 / false → off', ['', '0', 'false', undefined].every((v) => !D.demoDataActive({ YCAL_DEMO_DATA: v }, false)));
check('YCAL_DEMO_EMPTY=1 starts empty', D.demoStartsEmpty({ YCAL_DEMO_EMPTY: '1' }) && !D.demoStartsEmpty({}));

// ── tripwires: main reads the gate through app.isPackaged, at every entry ──
const demoMain = src('src/main/demoData.ts');
check('main gate passes app.isPackaged', /demoDataActive\(process\.env,\s*app\.isPackaged\)/.test(demoMain));
check('main imports the harness dataset (one dataset, not a fork)', demoMain.includes("tools/ui-harness/demo-intents.mjs"));
const cal = src('src/main/calendar.ts');
for (const fn of ['listAccountSummaries', 'listAllCalendars', 'listEvents', 'findEventAccount']) {
  const i = cal.indexOf(`function ${fn}(`);
  check(`calendar.${fn} checks isDemoMode() first`, i > 0 && cal.slice(i, i + 400).includes('isDemoMode()'));
}
const notes = src('src/main/notesStore.ts');
{
  const i = notes.indexOf('function listNotes(');
  check('notesStore.listNotes delegates to listNotesWithRemote', i > 0 && /return \(await listNotesWithRemote\(\)\)\.notes;/.test(notes.slice(i, i + 200)));
}
for (const fn of ['getNote', 'listNotesLocal', 'listNotesWithRemote']) {
  const i = notes.indexOf(`function ${fn}(`);
  check(`notesStore.${fn} checks isDemoMode() first`, i > 0 && notes.slice(i, i + 400).includes('isDemoMode()'));
}
const idx = src('src/main/index.ts');
check('demo mode skips updater, recorder, Drive sync and the Apple mirror',
  /if \(!demo\) setupAutoUpdater/.test(idx) && /if \(!demo\) startMeetRecorder/.test(idx)
  && /if \(demo\) return;\s*try \{ startDriveSync/.test(idx));

// ── dataset, shift, seed ──
const raw = loadIntentsDemo();
const realNow = new Date(2027, 2, 3, 9, 41).getTime();
const sh = D.shiftDemoData(raw, realNow);
const rh = sh.events.find((e) => e.id === 'pinwheel');
check('shift: pinned now becomes the real now (to the minute)', new Date(sh.now).getTime() === realNow);
check('shift: the just-ended meeting still ended 20 min before now (red dot)',
  realNow - Date.parse(rh.end) === 20 * 60_000);
check('shift: all-day events stay at midnight', sh.events.filter((e) => e.allDay).every((e) => e.start.endsWith('T00:00:00')));
check('shift: note dates follow their meetings', sh.notes.every((n) => {
  const ev = sh.events.find((e) => e.id === n.eventId);
  // An ad-hoc recording has no event: its date follows its own start.
  if (!ev) return n.eventId.startsWith('meet-') && n.date === new Date(n.startedAt).toLocaleDateString('sv-SE');
  return n.date === ev.start.slice(0, 10);
}));
const seed = D.seedDemoIntents(sh.intentsDemo);
const since = I.inboxSince(seed.intents, seed.assign);
check('seed: intents created 4 days before now (Backfill has work to do)', realNow - since === 4 * 86_400_000);
const inbox = I.buildInbox(sh.events, seed.assign, since, realNow);
check('seed: the inbox has unfiled rows incl. the fresh one', inbox.unfiled.some((r) => r.event.id === 'pinwheel' && I.isFreshUnfiled(r.endMs, r.assignment, realNow)));
check('seed: series rule files the other Chair instances', I.resolveAssignment(seed.assign, 'chair_18', 'chair').state === 'filed');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
