// Week start (Sunday default / Monday) — framework-free, like tests/targets.
//
//   npm run test:week-start
//
// Its way of being wrong is silent: the week view, the month grid, the
// mini month and the multi-day ribbons computing week boundaries from
// different days, so a ribbon splits on a Sunday while the row starts on a
// Monday, or a month's last day falls off the grid. Everything reads
// @shared/weekStart; this file checks those helpers and the ribbon split
// (renderer multiday.ts, laid out per rendered week row) for both values.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function load(entry) {
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  });
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}
const W = await load('src/shared/weekStart.ts');
const M = await load('src/renderer/src/multiday.ts');

let passed = 0;
let failed = 0;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function eq(name, got, want) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) { passed++; return; }
  failed++;
  console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`);
}

// Thursday 2026-12-17 (local).
const thu = new Date(2026, 11, 17, 10, 30);
const allDay = (id, from, toExclusive) => ({
  id, title: id, allDay: true, start: `${from}T00:00:00`, end: `${toExclusive}T00:00:00`,
});

const CASES = [
  {
    name: 'sunday',
    pref: 'sunday', ws: 0,
    weekStart: '2026-12-13', weekEnd: '2026-12-19',
    order: [0, 1, 2, 3, 4, 5, 6],
    // Dec 2026: the 1st is a Tuesday → 2 lead days + 31 = 33 → 5 rows.
    decGridStart: '2026-11-29', decRows: 5,
    // Aug 2026: the 1st is a Saturday → 6 + 31 = 37 → 6 rows.
    augRows: 6,
    // A Fri 12/18 → Tue 12/22 ribbon crosses the Sunday boundary (12/20).
    split: [
      { week: '2026-12-13', colStart: 5, colEnd: 7, clippedLeft: false, clippedRight: true },
      { week: '2026-12-20', colStart: 0, colEnd: 3, clippedLeft: true, clippedRight: false },
    ],
  },
  {
    name: 'monday',
    pref: 'monday', ws: 1,
    weekStart: '2026-12-14', weekEnd: '2026-12-20',
    order: [1, 2, 3, 4, 5, 6, 0],
    // Dec 2026 on Monday start: 1 lead day + 31 = 32 → 5 rows.
    decGridStart: '2026-11-30', decRows: 5,
    // Aug 2026 on Monday start: 5 + 31 = 36 → 6 rows; Feb 2027 (Mon 1st) → 4.
    augRows: 6,
    split: [
      { week: '2026-12-14', colStart: 4, colEnd: 7, clippedLeft: false, clippedRight: true },
      { week: '2026-12-21', colStart: 0, colEnd: 2, clippedLeft: true, clippedRight: false },
    ],
  },
];

for (const c of CASES) {
  const n = c.name;
  eq(`${n}: pref → day`, W.weekStartDay(c.pref), c.ws);
  eq(`${n}: week boundaries`, [ymd(W.startOfWeekOn(thu, c.ws)), ymd(W.weekDaysOn(thu, c.ws)[6])], [c.weekStart, c.weekEnd]);
  // A week's first day maps to itself; its last day maps back to the first.
  eq(`${n}: start is idempotent`, ymd(W.startOfWeekOn(W.startOfWeekOn(thu, c.ws), c.ws)), c.weekStart);
  eq(`${n}: last day stays in week`, ymd(W.startOfWeekOn(W.weekDaysOn(thu, c.ws)[6], c.ws)), c.weekStart);
  eq(`${n}: header order`, W.weekdayOrder(c.ws), c.order);
  eq(`${n}: Dec grid start`, ymd(W.monthGridStart(thu, c.ws)), c.decGridStart);
  eq(`${n}: Dec rows`, W.monthGridRows(thu, c.ws), c.decRows);
  eq(`${n}: Aug rows`, W.monthGridRows(new Date(2026, 7, 15), c.ws), c.augRows);
  // Every day of the month is inside the grid, and the grid ends on the
  // weekday before the start day.
  for (const m of [new Date(2026, 1, 1), new Date(2026, 7, 1), new Date(2026, 11, 1), new Date(2027, 1, 1)]) {
    const start = W.monthGridStart(m, c.ws);
    const rows = W.monthGridRows(m, c.ws);
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + rows * 7 - 1);
    const last = new Date(m.getFullYear(), m.getMonth() + 1, 0);
    eq(`${n}: ${ymd(m)} grid covers month`, start <= m && end >= last && rows >= 4 && rows <= 6, true);
    eq(`${n}: ${ymd(m)} grid starts on week start`, start.getDay(), c.ws);
  }
  // Multi-day ribbon split per rendered week row.
  const ev = allDay('trip', '2026-12-18', '2026-12-23');
  for (const s of c.split) {
    const [y, mo, d] = s.week.split('-').map(Number);
    const rowStart = new Date(y, mo - 1, d);
    eq(`${n}: row ${s.week} starts on week start`, rowStart.getDay(), c.ws);
    const got = M.layoutWeekRibbons([ev], rowStart).map((r) => ({
      week: s.week, colStart: r.colStart, colEnd: r.colEnd,
      clippedLeft: r.clippedLeft, clippedRight: r.clippedRight,
    }));
    eq(`${n}: ribbon split in row ${s.week}`, got, [s]);
  }
}
// Monday start: February 2027 begins on a Monday and fits four rows.
eq('monday: Feb 2027 rows', W.monthGridRows(new Date(2027, 1, 10), 1), 4);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
