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
  // The merge lives in intentEvents.ts (unit-tested in adhoc-recording.mjs);
  // the hook passes the calendar's events first and its own fetch second.
  /for \(const e of calendar\) out\.set\(e\.id, e\);\s*for \(const e of own\) if \(!out\.has\(e\.id\)\)/.test(src('src/renderer/src/intentEvents.ts'))
  && /windowIntentEvents\(\s*calendarEvents\.filter\([\s\S]{0,80}\), visibleFilter\(ownEvents\)/.test(hook));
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

const css = src('src/renderer/src/intents.css');
check('live 1: intents.css has no hard-coded white / light-only colours (dark mode)', !/#fff\b|#ffffff|rgba\(38, ?38, ?31/i.test(css));
check('live 1: tags and the menu mix with theme variables', /var\(--ic\) 22%, var\(--paper\)/.test(css) && /\.f-menu \{[\s\S]{0,200}var\(--paper-2\)/.test(css));
check('live 2: opening an intent page clears the popover and the selected event',
  /const openIntent = useCallback\(\(id: string\) => \{\s*setIntentPage\(\{ id \}\);\s*setPopover\(null\);\s*setSelectedEvent\(null\);/.test(app));
check('live 2: Esc closes the intent page before it clears a selected event',
  app.indexOf('if (intentPage && ev.key === \'Escape\' && !dayModal)') > 0
  && app.indexOf('if (intentPage && ev.key === \'Escape\' && !dayModal)') < app.indexOf('if (selectedEvent && ev.key === \'Escape\')'));
check('live 3: the expanded row\'s 1/2/3 list is frozen while it is open (keys and render)',
  /frozenOpts\.current = \{ key, opts: optionsFor/.test(ui) && /optsOf\(r\.key, e, a\)\[Number\(k\) - 1\]/.test(ui) && /isOpen \? optsOf\(r\.key/.test(ui));
check('live 4: the "…" menu closes after one pick (click and Enter)',
  /onClick=\{\(\) => \{ onToggle\(i\.id\); onClose\(\); \}\}/.test(ui) && /onToggle\(items\[cur\]\.id\); onClose\(\);/.test(ui));
check('live 5: the month red dot is a flex item at the row end, not an overlay',
  /\.evt\.f-fresh-ev::after \{[^}]*flex: none; margin-left: auto/.test(css) && !/\.evt\.f-fresh-ev::after[^{]*\{[^}]*position: absolute/.test(css));

// ── the intents tab (T-743) ─────────────────────────────────────────────
const map = src('src/renderer/src/components/intentsMap.ts');
const view = src('src/renderer/src/components/IntentsView.tsx');
const topbar = src('src/renderer/src/components/TopBar.tsx');
check('tab: intents tab listed after notes, only when intents exist (zero intents = 0.8.57 look)',
  /showIntents\s*\?\s*\['month', 'week', 'day', 'notes', 'intents'\] as const\s*:\s*\['month', 'week', 'day', 'notes'\] as const/.test(topbar)
  && /showIntents=\{intents\.hasIntents\}/.test(app)
  && /if \(view === 'intents' && !intents\.hasIntents\) setView\('month'\)/.test(app));
check('tab: no single-key shortcut opens the intents tab', !/setView\('intents'\)/.test(app) && /intents: '',/.test(topbar));
check('keys: the map listens on its own root (tab focus), never on window keydown',
  /root\.addEventListener\('keydown', onKey\)/.test(map) && !/window\.addEventListener\('keydown'/.test(map));
check('keys: nothing fires while an input is focused',
  /if \(tag === 'INPUT' \|\| tag === 'TEXTAREA' \|\| \(e\.target as HTMLElement\)\.isContentEditable\) return;/.test(map));
check('keys: consumed keys stop propagating (App shortcuts unaffected otherwise)',
  /if \(handleKey\(e\)\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); \}/.test(map));
check('writes: the tab writes only op bodies through applyGroup / undo / redo',
  /host\.applyGroup\(/.test(map) && !/intentsCommand|run\(\{ type:/.test(map) && /window\.ycal\.intentsApplyGroup\(ops, carry\)/.test(hook));
check('counts: meeting counts resolve assignments through the replayed alias',
  /resolveAssignment\(data\.assign, e\.id, e\.rec, rs\.alias\)/.test(map));
check('window listeners are removed on unmount', /removeEventListener\('mousemove', onMove\)/.test(map) && /handleRef\.current\?\.destroy\(\)/.test(view));

check('draft: an edit only stages (no write until Apply)',
  /function stage\(op: Body\): boolean \{[\s\S]{0,700}DRAFT = SENT \? \[\.\.\.DRAFT, op\] : normalize\(\[\.\.\.DRAFT, op\]\)/.test(map)
  && !/function stage\(op: Body\): boolean \{[\s\S]{0,400}host\.applyGroup/.test(map));
check('draft: Apply sends the whole draft as ONE group', /const sent = DRAFT\.slice\(\)/.test(map) && /host\.applyGroup\(sent[,)]/.test(map) && (map.match(/host\.applyGroup\(/g) || []).length === 2 && /host\.applyGroup\(ops\)/.test(map) && /const ops = cycleResolveBodies\(data\.intents\)/.test(map));
check('draft: ⌘Z takes back a pending change before touching the op log',
  /if \(DRAFT\.length\) \{\s*\/\/ a draft exists[\s\S]{0,200}DREDO\.push\(DRAFT\.pop\(\)!\)[\s\S]{0,900}void send\(\(\) => host\.undo\(target\)/.test(map));
check('draft: Discard asks for confirmation', /openDialog\(`Discard \$\{n\} pending change/.test(map));
check('draft: × removes the change and every later one that depends on it', /DRAFT = DRAFT\.filter\(\(_, i\) => !drop\.has\(i\)\)/.test(map) && /li\.classList\.toggle\('doomed'/.test(map));
check('draft: back-and-forth edits cancel (same node + kind replaced, no-op vs applied dropped)', /function normalize\(list: Body\[\]\)/.test(map) && /if \(!noop\) out\.push\(last\)/.test(map));

check('history: the past view walks the current files back (historyAt), with that moment\'s alias + assignments, read-only',
  /const h = historyAt\(data\.intents, data\.assign, data\.entries, idx\);\s*return toSt\(stateFromLww\(h\.intents\), \{ \.\.\.data, assign: h\.assign \}, t\);/.test(map)
  && !/replayOps/.test(map)
  && /const isPast = \(\): boolean => !!VIEW;/.test(map)
  && /if \(isPast\(\)\) \{ toast\(RO_MSG\); return; \}\s*if \(APPLYING !== null\) return;\s*if \(DRAFT\.length\)/.test(map));
check('history: the draft is kept but hidden while viewing the past',
  /const on = !isPast\(\) && DRAFT\.length > 0/.test(map) && /pending change\$\{DRAFT\.length === 1 \? '' : 's'\} kept · hidden while viewing the past/.test(map));
check('history: N / ← / → only act while viewing the past (or ← to enter it)',
  /if \(VIEW\) \{\s*if \(e\.key === 'n' \|\| e\.key === 'N' \|\| e\.key === 'Escape'\) \{ backToNow\(\); return true; \}/.test(map));
check('history: undone ops stay as faded markers', /opacity="\$\{rvd \? 0\.3 : 1\}"/.test(map));

check('history notice: the exact English line, shown only while viewing the past',
  map.includes("HISTORY_NOTICE = 'Edits from older builds or unsynced Macs may be missing · counts ~60 days'")
  && /\$\{VIEW \? `<span class="hnote"[^`]*\$\{esc\(HISTORY_NOTICE\)\}<\/span>` : ''\}/.test(map));
check('undo: the toast carries main\'s notice (keys kept because they were edited since)',
  /toast\(r\.notice \? `\$\{m\} · \$\{r\.notice\}` : m\)/.test(map)
  && /void send\(\(\) => host\.undo\(target\), 'Undid the last applied step'/.test(map));
check('fork carry: a ruled series is ONE entry labelled "Entire series (N occurrences)", keyed s|<series>',
  /const series = a\.via === 'series' && !!e\.rec;/.test(map) && /series \? `s\|\$\{e\.rec\}` : `e\|\$\{e\.id\}`/.test(map)
  && /Entire series \(\$\{c\.n\} occurrence/.test(map));
check('fork carry: the list shows exactly which meetings (checkbox rows), the stepper picks the N newest',
  /role="checkbox" aria-checked=/.test(map) && /PENDING\.bring = PENDING\.cands\.slice\(0, n\)/.test(map));
check('fork carry: staged in the draft, sent with Apply only for forks still in the draft',
  /const carryOf = \(extra: Body\[\]\): CarryRequest\[\] => extra\.flatMap\(\(o\) => \(o\.kind === 'fork'/.test(map)
  && /const carry = carryOf\(sent\)/.test(map) && /host\.applyGroup\(sent, nb \? carry : undefined\)/.test(map));
check('fork carry: main notices (kept later edits) reach the toast', /toast\(r\.notice \? `\$\{m\} · \$\{r\.notice\}` : m\)/.test(map));
check('N1: alias-cycle nodes are shown even when archived, marked .cycle', /if \(arch && !SHOW_ARCH && !GHOSTS\.has\(x\.id\) && !cyc\.has\(x\.id\)\) continue;/.test(map) && /if \(it\.cycle\) out\.push\('cycle'\)/.test(map) && /\.imap \.nd\.cycle/.test(src('src/renderer/src/intents-map.css')));
check('N1: header offers one-click Resolve for a cycle, sent as one Apply', /data-b="resolve">Resolve<\/button>/.test(map) && /case 'resolve': resolveCycles\(\); break;/.test(map));
check('N2: canvas Unarchive is offered for merged intents too', /const selArch = !!sel && sel\.archived;/.test(map) && !/x\.archived && !x\.mergedInto/.test(map));
// PR #18 review items 7, 8, 10 (renderer)
check('review 7: an Apply removes only the ops it sent; edits staged meanwhile stay',
  /SENT = new Set\(sent\)/.test(map) && /DRAFT = DRAFT\.filter\(\(op\) => !sent\.has\(op\)\)/.test(map) && !/DRAFT = \[\]; DREDO = \[\]; DCARRY\.clear\(\); recompute\(\); render\(false\)/.test(map));
check('review 8: empty-draft ⌘Z only targets a step applied from this tab, with a hint otherwise',
  /TAB_APPLIED\.push\(r\.id\)/.test(map) && /\[\.\.\.TAB_APPLIED\]\.reverse\(\)\.find/.test(map) && /Nothing to undo · ⌘Z here undoes steps applied from this tab/.test(map));
check('review 8: the IPC undo carries the target', /intentsUndo\(target\)/.test(hook));
check('review 10: the fork-carry popover is clamped into the visible canvas', /function placeForkbar\(\)[\s\S]{0,900}cv\.getBoundingClientRect\(\)[\s\S]{0,600}forkbar\.style\.transform = `translate/.test(map));
// Re-summarize / to-do wiring (behaviour in resummarize-batch.mjs, action-done.mjs).
const rec = src('src/main/meetRecorder.ts');
const nv = src('src/renderer/src/components/NotesView.tsx');
check('batch: main wires the batch to the SUMMARY-ONLY entry (resummarizeRecording), never reprocessRecording',
  /createResummarizeBatch\(\{\s*resummarize: \(it\) => resummarizeRecording\(/.test(rec) && !/createResummarizeBatch\(\{[\s\S]{0,300}reprocessRecording/.test(rec));
check('batch: the intent page queues through the main batch, not per-meeting IPC calls', /recorderResummarizeBatch\(p\.run\)/.test(ui) && !/recorderResummarize\(m\)/.test(ui));
check('to-do: effectiveNote applies actionDone (no frozen list); both tick paths use toggleActionDone',
  /applyActionDone\(base\.actions, e\.actionDone\)/.test(nv) && /toggleActionDone\(c, base\.actions, a\)/.test(nv) && /toggleActionDone\(c, base\.actions, t\.a\)/.test(ui));
const harness = src('tools/ui-harness/harness.ts');
check('harness matches main: goal / description edits are not recorded as history', /c\.type !== 'goal' && c\.type !== 'description'\) record\(/.test(harness));
// Side panel (intents tab): single click selects + opens it; double-click /
// Enter still rename; the engine's gestures are untouched.
const ivw = src('src/renderer/src/components/IntentsView.tsx');
const panel = src('src/renderer/src/components/IntentSidePanel.tsx');
const mapCss = src('src/renderer/src/intents-map.css');
check('panel: a single click on a node still only selects (setSel) and starts a drag, never a rename',
  /if \(SEL !== id\) \{ setSel\(id\); render\(false\); \}\s*DRAG = \{ mode: 'node'/.test(map));
check('panel: double-click and Enter still rename', /cv\.addEventListener\('dblclick', onDbl\)/.test(map)
  && /const onDbl = [\s\S]{0,300}startRename\(nd\.dataset\.id!\)/.test(map)
  && /if \(e\.key === 'Enter' && SEL && !effArchived\(LIVE, SEL\)\) \{ startRename\(SEL\); return true; \}/.test(map));
check('panel: ⌫ still archives (as a draft) and ⌘Z still undoes', /if \(\(e\.key === 'Backspace' \|\| e\.key === 'Delete'\) && SEL && !effArchived\(LIVE, SEL\)\) \{ archive\(SEL\); return true; \}/.test(map)
  && /if \(mod && e\.key\.toLowerCase\(\) === 'z'\) \{ if \(e\.shiftKey\) redo\(\); else undo\(\); return true; \}/.test(map)
  && /stage\(\{ kind: 'archive', node: id \}\);/.test(map));
check('panel: every user selection change goes through setSel → host.onSelect; a history view clears SEL silently',
  !/[^.]SEL = (?!id && LIVE)[a-z]/.test(map.replace(/const setSel = [^\n]*/, '').replace(/VIEW = v; VIEW_ST = stateAt\(v\.idx, v\.t\); SEL = null;/, ''))
  && /host\.onSelect\?\.\(id\)/.test(map));
check('panel: Esc on the canvas deselects (closes it); history mode reported via onPast', /if \(e\.key === 'Escape' && SEL\) \{ setSel\(null\)/.test(map)
  && /host\.onPast\?\.\(true\)/.test(map) && /host\.onPast\?\.\(false\)/.test(map));
check('panel: the shell routes onSelect / onPast through panelReduce and pushes engineSelect back into the map',
  /onSelect: \(id\) => dispatchRef\.current\(\{ type: 'select', id \}\)/.test(ivw) && /onPast: \(p\) => dispatchRef\.current\(\{ type: 'past', past: p \}\)/.test(ivw)
  && /handleRef\.current\?\.select\(r\.engineSelect\)/.test(ivw) && /readOnly=\{past\}/.test(ivw));
check('panel: outside the map root (its keys never reach the engine), side-open toggled as a class (engine owns with-tl)',
  /<div className="imap" ref=\{rootRef\}[^>]*\/>\s*\{selIntent && \(\s*<IntentSidePanel/.test(ivw) && /classList\.toggle\('side-open', open\)/.test(ivw));
check('panel: the canvas shrinks by the panel width so Fit / zoom stay visible', /\.imap\.side-open \.cv \{ margin-right: var\(--isp-w\); \}/.test(mapCss));
check('panel: goal / description through the same commands as the intent page; read-only hides editing',
  /type: 'goal', id: intent\.id, goal: v/.test(panel) && /type: 'description', id: intent\.id, description: v/.test(panel) && /if \(!readOnly\) setDraft\(value\)/.test(panel));
check('panel: Esc closes, Open page, recent meeting opens its note or the event', /e\.key === 'Escape' && tag !== 'INPUT' && tag !== 'TEXTAREA'\) \{[^}]*onClose\(\)/.test(panel)
  && /Open page →/.test(panel) && /noteIds\.has\(e\.id\) \? onOpenNote\(e\.id\) : onOpenEvent\(e, ev\.currentTarget\)/.test(panel));
check('panel: chip pluralises, map-node hour format, counted with panelCounts', /event\{counts\.own === 1 \? '' : 's'\}/.test(panel) && /Math\.round\(hours\) >= 1/.test(panel) && /panelCounts\(/.test(panel));
check('panel: no open to-dos chip', !/to-dos?/i.test(panel));
check('panel: once opened, the map stays mounted (hidden) under every other view / page (draft survives)',
  /intents\.hasIntents && mapVisited && \(\s*<div className="imap-host" style=\{view === 'intents' && !intentPage \? undefined : \{ display: 'none' \}\}>/.test(app)
  && /if \(root\.offsetParent === null\) \{ STALE = true; return; \}/.test(map) && /if \(STALE && root\.offsetParent !== null\) render\(false\)/.test(map));
check('panel: a saved / cancelled field hands focus back to the map', /onFieldDone=\{focusMap\}/.test(ivw) && /refocus\.current = true/.test(panel) && /settleFocus\(\)/.test(panel));
check('panel css: no hard-coded white', !/#fff\b|#ffffff/i.test(mapCss));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
