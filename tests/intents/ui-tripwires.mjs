// Source tripwires for the renderer side of the review fixes (items 4, 6,
// 7, 14, 15). The behaviour behind 7 is unit-tested in check.mjs
// (groupUnfiledSeries); these pin that the UI is wired to it.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const hook = src('src/renderer/src/intents.ts');
const ui = src('src/renderer/src/components/IntentsUI.tsx');
const app = src('src/renderer/src/App.tsx');

let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}`); } };

check('item 4: the calendar\'s copy of an event wins over the inbox\'s own fetch',
  /for \(const e of calendarEvents\)[^\n]*out\.set\(e\.id, e\)[\s\S]{0,200}for \(const e of visibleFilter\(ownEvents\)\) if \(!out\.has\(e\.id\)\)/.test(hook));
check('item 4: the own window is re-fetched when the calendar refreshes',
  /\}, \[hasIntents, nowHour, windowStart, calendarEvents\]\);/.test(hook));
check('item 5: fetch window and inbox capped at INTENT_WINDOW_DAYS = 60',
  /INTENT_WINDOW_DAYS = 60/.test(hook) && /Math\.max\(since, windowStart\)/.test(hook) && /at >= store\.windowStart/.test(ui));
check('item 5: local guesses come from a prebuilt index, cached per event',
  /buildGuessIndex\(history, intents\)/.test(hook) && /guessCache\.get\(e\.id\)/.test(hook));
check('item 6: useIntents returns a memoized object',
  /return useMemo\(\(\) => \(\{\s*state, intents/.test(hook));
check('item 6: with no intents, inputs are frozen (no hourly / per-note churn)',
  /const windowStart = hasIntents \?/.test(hook) && /hasIntents \? p\.calendarEvents : NO_EVENTS/.test(hook) && /hasIntents \? new Map\(p\.notes/.test(hook));
check('item 6: the red dot has its own context; calendar cells read only that',
  /export const FreshCtx = createContext/.test(ui) && /const fresh = useContext\(FreshCtx\)/.test(ui)
  && /<FreshCtx\.Provider value=\{intents\.freshIds\}>/.test(app));
check('item 7: unfiled rows are grouped by series, shown with ×N',
  /groupUnfiledSeries\(r\.unfiled, state\.assign\)/.test(hook) && /v\.count > 1 &&/.test(ui));
check('item 8: the intent page fetches each note once, keyed on the note ids',
  /tried\.current\.has\(n\.id\)/.test(ui) && /\}, \[pastNoteKey\]\);/.test(ui));
check('item 14: a refused command is surfaced (store.error), and Enter / N move on only after success',
  /setError\(r\.error\)/.test(hook) && /Couldn’t file: \{store\.error\}/.test(ui) && /if \(res\.ok\) \{ setCur\(next\)/.test(ui));
check('item 15: the inbox keeps the Notes list\'s loading / error states and note pips',
  /notes\.loading \? 'Loading meetings…'/.test(ui) && /notes\.error &&/.test(ui) && /className="f-pip"/.test(ui));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
