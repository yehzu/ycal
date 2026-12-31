#!/usr/bin/env node
// End-to-end check of the intents feature against the REAL Electron app, fully
// isolated (see launch.cjs for the safety rules). Needs a display, a built tree
// (`npm run build`) and puppeteer-core (not a dependency — `npm i --no-save
// puppeteer-core`, or PUPPETEER_MODULE=/abs/path/to/puppeteer-core).
//
//   YCAL_E2E_ROOT=/tmp/ycal-e2e YCAL_E2E_SHOTS=/tmp/ycal-e2e-shots node tests/e2e/intents-electron.cjs
//
// Drags are continuous CDP mouse moves (12 steps per leg), never synthetic
// drop events. Inspection goes through the canvas's `__imap` hooks, enabled by
// setting data-harness=1 on <html> before the tab mounts.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { prepare, launch, assertSafe, REPO, sleep } = require('./launch.cjs');

const ROOT = path.resolve(process.env.YCAL_E2E_ROOT || '/tmp/ycal-e2e');
const ROOT_UP = ROOT + '-up';
const SHOTS = path.resolve(process.env.YCAL_E2E_SHOTS || ROOT + '-shots');
fs.mkdirSync(SHOTS, { recursive: true });
// Optional owner screenshot set (light theme, taken at the same moments, in
// the same operation order): YCAL_E2E_OWNER_SHOTS=<dir>.
const OWNER = process.env.YCAL_E2E_OWNER_SHOTS ? path.resolve(process.env.YCAL_E2E_OWNER_SHOTS) : null;
if (OWNER) fs.mkdirSync(OWNER, { recursive: true });
const OWNER_NAMES = {
  '03-drag-rebase': '02-dragging', '08-draft-panel': '03-draft-list', '09-applied': '04-after-apply',
  '08b-fork-carry-ui': '05-fork-carry', '12-history': '06-history-past', '11-settings-rename': '07-settings-intents',
};

let pass = 0, fail = 0;
const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

function opFile(env) {
  const dir = path.join(env.userData, 'intent-ops');
  const dj = path.join(env.userData, 'device.json');
  const dev = (fs.existsSync(dj) && readJson(dj).deviceId) || 'none';
  const f = path.join(dir, `${dev}.json`);
  assertSafe(f, env.root, 'op file');
  return f;
}
/** This device's history entries (intent-ops/<deviceId>.json), [] before the first one. */
const diskOps = (env) => { const f = opFile(env); return fs.existsSync(f) ? readJson(f).entries : []; };
const carryOf = (e) => (e.changes || []).filter((c) => c.f === 'a');
const diskAssign = (env) => readJson(path.join(env.userData, 'event-intents.json')).entries;
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
/** LWW intents.json → { id: { name, parent, archived, ... } } */
function diskTree(env) {
  const e = readJson(path.join(env.userData, 'intents.json')).entries;
  const out = {};
  for (const [k, v] of Object.entries(e)) {
    const m = /^i\|([^|]+)\|(\w+)$/.exec(k); if (!m) continue;
    (out[m[1]] ||= {})[m[2]] = v.v;
  }
  return out;
}

async function mainRun() {
  const env = prepare(ROOT);
  const app = await launch(env);
  console.log(`launched pid ${app.pid}; storage ${app.storageDir}`);
  const p = app.page;
  const errors = [];
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = async (n) => {
    await p.screenshot({ path: path.join(SHOTS, `e2e-${n}.png`) });
    // the history shot: move the pointer off the marker so its tooltip doesn't cover the notice line
    if (OWNER && n === '12-history') { await p.mouse.move(1400, 400); await sleep(400); }
    if (OWNER && OWNER_NAMES[n]) await p.screenshot({ path: path.join(OWNER, `${OWNER_NAMES[n]}.png`) });
  };
  if (OWNER) await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  const ev = (fn, ...a) => p.evaluate(fn, ...a);
  try {
    await p.waitForSelector('.b-seg button', { timeout: 20000 });
    await sleep(1500);
    const tabs = await ev(() => [...document.querySelectorAll('.b-seg button')].map((b) => b.textContent.trim().toLowerCase()));
    check('1 boot: isolated app up, intents tab visible', tabs.includes('intents'), tabs.join(','));
    check('1 boot: storage is local inside scratch', app.storageDir.startsWith(env.root));
    await shot('01-boot');

    // setup: file one demo meeting under Team adoption so the merge has events to carry
    const asg = await ev(() => window.ycal.intentsCommand({ type: 'assign', eventId: 'office_hours', seriesId: null, ids: ['studio-adopt'] }));
    check('setup: office_hours filed under Team adoption (LWW assignment)', asg && asg.ok !== false, JSON.stringify(asg).slice(0, 80));
    // …and three meetings under Juniper team for the fork-carry round trip
    for (const id of ['blocker', 'hiring']) await ev((id) => window.ycal.intentsCommand({ type: 'assign', eventId: id, seriesId: null, ids: ['juniper'] }), id);
    await p.reload(); await p.waitForSelector('.b-seg button', { timeout: 20000 }); await sleep(1200);
    await ev(() => document.documentElement.setAttribute('data-harness', '1'));
    const clickTab = async (name) => { await ev((n) => [...document.querySelectorAll('.b-seg button')].find((b) => b.textContent.trim().toLowerCase() === n).click(), name); await sleep(700); };
    await clickTab('intents');
    await p.waitForFunction(() => window.__imap, { timeout: 10000 });
    await shot('02-intents');

    const idle = async () => { for (let i = 0; i < 100; i++) { if (!(await ev(() => __imap.busy()))) return; await sleep(30); } };
    const live = () => ev(() => __imap.live());
    const rect = (id) => ev((id) => __imap.nodeRect(id), id);
    const center = async (id) => { const r = await rect(id); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; };
    const laneGap = async (id) => { const l = await ev((id) => __imap.laneRect(id), id); return { x: (l.x0 + l.gapX1) / 2, y: l.nodeY }; };
    const fit = async () => { await p.click('.imap .zoom [data-z="fit"]'); await sleep(250); await idle(); };
    const panel = () => ev(() => __imap.panel());
    const key = async (k, mods = []) => { for (const m of mods) await p.keyboard.down(m); await p.keyboard.press(k); for (const m of [...mods].reverse()) await p.keyboard.up(m); await sleep(300); await idle(); };
    const drag = async (a, pts, hold = 0, name = null) => {
      let multi = 0;
      await p.mouse.move(a.x, a.y); await p.mouse.down();
      let cur = a;
      for (const t of pts) {
        for (let k = 1; k <= 12; k++) {
          await p.mouse.move(cur.x + (t.x - cur.x) * k / 12, cur.y + (t.y - cur.y) * k / 12); await sleep(14);
          const v = await ev(() => [...document.querySelectorAll('.imap .ind-rebase,.imap .ind-slot,.imap .ind-merge')].filter((e) => e.style.display === 'block').length);
          if (v > 1) multi++;
        }
        cur = t;
      }
      if (hold) await sleep(hold);
      const fin = await ev(() => __imap.indicators());
      if (name) await shot(name);
      await p.mouse.up(); await sleep(400); await idle();
      return { fin, multi };
    };

    await fit();
    if (OWNER) await p.screenshot({ path: path.join(OWNER, '01-canvas.png') });
    const ops0 = diskOps(env).length;
    const before = await live();
    // 2a rebase
    let d = await drag(await center('chair'), [await laneGap('juniper')], 120, '03-drag-rebase');
    let pn = await panel();
    check('2 rebase drag: hint "Juniper team", one indicator at a time, draft row staged', d.fin.chip === 'k-rebase' && d.multi === 0 && pn && pn.count === 1, `${d.fin.chipText} multi=${d.multi} rows=${pn && pn.rows}`);
    // 2b sibling reorder
    await fit();
    const slots = await ev(() => __imap.slotRects());
    const pers = slots.filter((x) => x.parent === 'personal');
    // the slot ahead of the first child (before = first sibling, not body itself)
    // demo seed: Body & mind is first under Personal — move Family to the top slot
    const sl = pers.find((x) => !x.before && x.after === 'body');
    if (!sl) throw new Error('no reorder slot: ' + JSON.stringify(pers));
    d = await drag(await center('family'), [{ x: sl.x, y: sl.y }], 80, '04-drag-reorder');
    pn = await panel();
    check('2 sibling reorder: slot hint, draft row 2', d.fin.slot && pn && pn.count === 2, `${d.fin.chipText} rows=${pn && pn.rows}`);
    // 2c merge (dwell + confirm)
    await fit();
    d = await drag(await center('studio-adopt'), [await center('studio-agents')], 700, '05-drag-merge-armed');
    const bub = await ev(() => __imap.bubble());
    check('2 merge: armed after dwell, confirm bubble', d.fin.chip === 'k-merge armed' && bub && /Merge “Team adoption” into “Agent pipeline”\?/.test(bub.text), d.fin.chipText);
    await shot('06-merge-bubble');
    await key('Enter'); await sleep(300);
    pn = await panel();
    check('2 merge confirmed: draft row 3', pn && pn.count === 3, String(pn && pn.rows));
    // 2d fork via handle
    await fit();
    const g = await rect('compass'); const hd = { x: g.x + g.w, y: g.y + g.h / 2 };
    await p.hover('.imap .nd[data-id="compass"]'); await sleep(200);
    await drag(hd, [{ x: hd.x + 220, y: hd.y + 120 }], 60, '07-drag-fork');
    const focused = await ev(() => !!document.activeElement && document.activeElement.classList.contains('ed'));
    await p.keyboard.type('Eval harness'); await key('Enter'); await sleep(300);
    pn = await panel();
    check('2 fork via handle: rename input focused, draft row 4', focused && pn && pn.count === 4, String(pn && pn.rows));
    check('2 nothing written while drafting', diskOps(env).length === ops0);
    await shot('08-draft-panel');
    // Apply
    await p.click('.imap [data-b="apply"]'); await sleep(800); await idle();
    const ops1 = diskOps(env);
    const last = ops1[ops1.length - 1];
    check('2 Apply: exactly one new history entry in intent-ops/<deviceId>.json, a group of 4', ops1.length === ops0 + 1 && last.kind === 'group' && last.ops.length === 4, `${ops0}→${ops1.length} ${last.kind} ${(last.ops || []).map((o) => o.kind)}`);
    const t1 = diskTree(env);
    const forkId = Object.keys(t1).find((k) => t1[k].name === 'Eval harness');
    check('2 intents.json (LWW) written: Chair under Juniper, Eval harness under Compass, Family before Body',
      t1.chair.parent === 'juniper' && forkId && t1[forkId].parent === 'compass' && t1.family.order < t1.body.order, JSON.stringify({ chair: t1.chair.parent, fork: forkId && t1[forkId].parent }));
    check('2 merged source archived, NAME unchanged', t1['studio-adopt'].archived === true && t1['studio-adopt'].name === 'Team adoption', JSON.stringify(t1['studio-adopt']));
    const lv = await live();
    check('2 canvas: merged counts summed', before['studio-adopt'].n > 0 && lv['studio-agents'].n === before['studio-agents'].n + before['studio-adopt'].n, `${before['studio-agents'].n}+${before['studio-adopt'].n}→${lv['studio-agents'].n}`);
    await shot('09-applied');

    // 3 undo / redo
    await p.click('.imap .cv', { offset: { x: 20, y: 20 } });
    await key('z', ['Meta']); await sleep(500);
    let ops = diskOps(env);
    let t = diskTree(env);
    check('3 ⌘Z empty draft: undo entry appended, group reverted in intents.json', ops.length === ops0 + 2 && ops[ops.length - 1].kind === 'undo' && t.chair.parent === 'work' && !t['studio-adopt'].archived, `${ops.length} ${ops[ops.length - 1].kind} chair=${t.chair.parent}`);
    await shot('10-undo');
    await key('z', ['Meta', 'Shift']); await sleep(500);
    ops = diskOps(env); t = diskTree(env);
    check('3 ⇧⌘Z redo: redo entry appended, group back', ops.length === ops0 + 3 && ops[ops.length - 1].kind === 'redo' && t.chair.parent === 'juniper' && t['studio-adopt'].archived, `${ops.length} ${ops[ops.length - 1].kind}`);

    // 3b fork carrying 3 meetings → Apply → ⌘Z round trip
    await fit();
    const preA = diskAssign(env);
    const carryKeys = ['e|compass_sync', 'e|blocker', 'e|hiring'];
    const ga = await rect('juniper'); const ha = { x: ga.x + ga.w, y: ga.y + ga.h / 2 };
    await p.hover('.imap .nd[data-id="juniper"]'); await sleep(200);
    await drag(ha, [{ x: ha.x + 200, y: ha.y + 60 }], 60);
    await p.keyboard.type('Platform');
    const cands0 = await ev(() => __imap.forkCands());
    for (let k = 0; k < 3; k++) await key('ArrowUp');
    const cands = await ev(() => __imap.forkCands());
    await shot('08b-fork-carry-ui');
    check('3b carry UI: lists Juniper’s 3 meetings explicitly; ↑×3 checks all 3',
      cands0 && cands0.length === 3 && cands.filter((c) => c.on).length === 3 && carryKeys.every((k) => cands.some((c) => c.key === k && c.on)),
      JSON.stringify(cands && cands.map((c) => `${c.key}:${c.on}`)));
    await key('Enter'); await sleep(300);
    pn = await panel();
    check('3b carry staged in the draft (row says brings 3), nothing written yet',
      pn && pn.count === 1 && /brings 3 meetings/.test(pn.rows[0]) && canon(diskAssign(env)) === canon(preA), String(pn && pn.rows));
    const nC = diskOps(env).length;
    await p.click('.imap [data-b="apply"]'); await sleep(900); await idle();
    const gC = diskOps(env)[diskOps(env).length - 1];
    const aC = diskAssign(env);
    const forkC = gC.ops && gC.ops[0] && gC.ops[0].node;
    check('3b Apply: one history entry recording the 3 carried assignments (prev + next)', diskOps(env).length === nC + 1 && gC.kind === 'group' && carryOf(gC).length === 3
      && carryKeys.every((k) => canon(carryOf(gC).find((c) => c.key === k).prev) === canon(preA[k].v)), JSON.stringify(carryOf(gC)).slice(0, 160));
    check('3b Apply: the 3 assignments now name the fork (compass_sync keeps Compass)',
      aC['e|blocker'].v.ids.join() === forkC && aC['e|hiring'].v.ids.join() === forkC && aC['e|compass_sync'].v.ids.includes('compass') && aC['e|compass_sync'].v.ids.includes(forkC),
      canon(carryKeys.map((k) => aC[k].v)));
    await shot('08c-fork-carry-applied');
    await p.click('.imap .cv', { offset: { x: 20, y: 20 } });
    await key('z', ['Meta']); await sleep(600);
    const aU = diskAssign(env);
    check('3b ⌘Z: the 3 assignments are back exactly as before', carryKeys.every((k) => canon(aU[k].v) === canon(preA[k].v)) && diskOps(env)[diskOps(env).length - 1].kind === 'undo',
      canon(carryKeys.map((k) => aU[k].v)));
    // 3c undo after a later edit: the edited meeting is kept and the toast says so
    await fit();
    const g3 = await rect('juniper'); const h3 = { x: g3.x + g3.w, y: g3.y + g3.h / 2 };
    await p.hover('.imap .nd[data-id="juniper"]'); await sleep(200);
    await drag(h3, [{ x: h3.x + 200, y: h3.y + 90 }], 60);
    await p.keyboard.type('Hiring loop');
    await key('ArrowUp');
    await key('Enter'); await sleep(300);
    await p.click('.imap [data-b="apply"]'); await sleep(900); await idle();
    const g3e = diskOps(env)[diskOps(env).length - 1];
    const k3 = carryOf(g3e)[0] && carryOf(g3e)[0].key;
    const ev3 = k3 && k3.slice(2);
    const later = await ev((id) => window.ycal.intentsCommand({ type: 'assign', eventId: id, seriesId: null, ids: ['family'] }), ev3);
    await sleep(300);
    await p.click('.imap .cv', { offset: { x: 20, y: 20 } });
    await key('z', ['Meta']); await sleep(500);
    const toast3 = await ev(() => __imap.toast());
    const a3 = diskAssign(env);
    await shot('08e-undo-kept');
    check('3c ⌘Z after a later edit: that meeting is kept (still Family) and the toast says so',
      carryOf(g3e).length === 1 && later && later.ok && canon(a3[k3].v) === canon({ ids: ['family'] }) && /Undid the last applied step · 1 meeting kept — changed again since/.test(toast3 || ''),
      `key=${k3} now=${canon(a3[k3] && a3[k3].v)} toast=${toast3}`);
    // series label: forking from Chair (its meetings come from an s| rule)
    await fit();
    const gs = await rect('chair'); const hs = { x: gs.x + gs.w, y: gs.y + gs.h / 2 };
    await p.hover('.imap .nd[data-id="chair"]'); await sleep(200);
    await drag(hs, [{ x: hs.x + 200, y: hs.y + 80 }], 60);
    const sc = await ev(() => __imap.forkCands());
    const srow = await ev(() => { const r = document.querySelector('.imap .forkbar .cr.series'); return r && r.innerText; });
    await shot('08d-fork-carry-series');
    check('3b series: a ruled series is one row labelled "Entire series (N occurrences)"', !!sc && sc.some((c) => c.series && c.key === 's|chair') && /Entire series \(\d+ occurrences?\)/.test(srow || ''), `${JSON.stringify(sc)} row=${srow}`);
    await key('Escape');

    // 4 Settings rename
    const nS = diskOps(env).length;
    await p.keyboard.down('Meta'); await p.keyboard.press(','); await p.keyboard.up('Meta'); await sleep(600);
    const hasTab = await ev(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Intents' && !x.closest('.b-seg')); if (b) b.click(); return !!b; });
    await sleep(500);
    const renamed = await ev(() => { const b = [...document.querySelectorAll('.pi-name')].find((x) => x.textContent === 'Family'); if (b) b.click(); return !!b; });
    await sleep(200);
    if (renamed) { await ev(() => { const i = document.querySelector('.pi-name-in:focus') || document.querySelector('.pi-row .pi-name-in'); i.focus(); i.select(); }); await p.keyboard.type('Family & home'); await p.keyboard.press('Enter'); await sleep(600); }
    await shot('11-settings-rename');
    ops = diskOps(env); t = diskTree(env);
    const lastS = ops[ops.length - 1] || {};
    check('4 Settings → Intents rename: applied immediately, exactly one history entry', hasTab && renamed && ops.length === nS + 1 && lastS.kind === 'command' && lastS.ops && lastS.ops[0].kind === 'rename' && t.family.name === 'Family & home', `tab=${hasTab} ${nS}→${ops.length} ${lastS.kind} ${t.family.name}`);
    await p.keyboard.press('Escape'); await sleep(400);

    // 5 history scrub
    await clickTab('intents'); await idle();
    const mk = await ev(() => __imap.markers());
    const first = mk.reduce((a, m) => (m.seq < a.seq ? m : a));
    await p.mouse.click(first.x, first.y); await sleep(500); await idle();
    const hdr = await ev(() => __imap.header());
    const hist = await ev(() => __imap.isHistory());
    const pastTree = await ev(() => __imap.view());
    await shot('12-history');
    const hn = await ev(() => __imap.historyNotice());
    check('5 history notice: one line about what history can miss + the ~60-day counts, while viewing the past', hn === 'Edits from older builds or unsynced Macs may be missing · counts ~60 days', String(hn));
    check('5 scrub to earliest marker: read-only banner, past tree = after the Apply, before the Settings rename', hist && /read-only/.test(hdr) && pastTree.family.name === 'Family' && pastTree.chair.parent === 'juniper', hdr.split('\n').slice(0, 2).join(' | ') + ` marker=${first.seq}/${first.kind} of ${mk.map((m) => m.seq + m.kind).join(',')} family=${pastTree.family && pastTree.family.name}`);
    await p.click('.imap .cv', { offset: { x: 20, y: 20 } }).catch(() => {});
    await key('n');
    check('5 N returns to now', !(await ev(() => __imap.isHistory())) && (await live()).family.name === 'Family & home');

    // 7 CLI
    const cli = path.join(env.root, 'ycal.cjs');
    fs.copyFileSync(path.join(REPO, 'bin/ycal'), cli);
    let out = '';
    try {
      out = execFileSync('node', [cli, 'intents', '--format', 'json'], { env: { ...process.env, HOME: env.root, YCAL_NO_LAUNCH: '1', YCAL_APP_PATH: '/nonexistent' }, encoding: 'utf8', timeout: 30000 });
    } catch (e) { out = String(e.stdout || '') + String(e.stderr || ''); }
    fs.writeFileSync(path.join(env.root, 'cli-intents.json'), out);
    let rep = null; try { rep = JSON.parse(out); } catch { /* fail below */ }
    const tgt = rep && rep.intents.find((x) => x.id === 'studio-agents');
    const evIds = tgt ? tgt.events.map((e) => e.id) : [];
    const srcListed = rep && rep.intents.some((x) => x.id === 'studio-adopt');
    check('7 CLI `ycal intents --format json` against isolated socket', !!rep, out.slice(0, 120).replace(/\n/g, ' '));
    check('7 CLI counts merged source events under target', !!tgt && evIds.includes('office_hours') && evIds.length === lv['studio-agents'].n && !srcListed, `target=[${evIds}] canvas=${lv['studio-agents'].n} archivedSourceListed=${srcListed}`);

    // 8 other views + shortcuts
    for (const v of ['month', 'week', 'day', 'notes']) {
      await clickTab(v);
      const on = await ev(() => document.querySelector('.b-seg button.on')?.textContent.trim().toLowerCase());
      const body = await ev(() => document.body.innerText.length);
      await shot(`13-view-${v}`);
      check(`8 ${v} view renders`, on === v && body > 50, `${on} ${body}`);
    }
    await ev(() => document.activeElement && document.activeElement.blur());
    for (const [k, v] of [['s', 'month'], ['d', 'week'], ['f', 'day']]) {
      await p.mouse.click(5, 300).catch(() => {});
      await key(k);
      const on = await ev(() => document.querySelector('.b-seg button.on')?.textContent.trim().toLowerCase());
      check(`8 shortcut ${k} → ${v}`, on === v, on);
    }
    await clickTab('week'); await key('n', []); // move away then today
    await key('t');
    const today = await ev(() => !!document.querySelector('.today, .is-today, [data-today="true"]'));
    await shot('14-today');
    check('8 shortcut t → today visible', today);
    check('console: no renderer errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    try { await app.browser.disconnect(); } catch { /* */ }
    await app.kill();
    fs.writeFileSync(path.join(env.root, 'app.log'), app.logs.join(''));
  }
  return env;
}

async function upgradeRun(fromEnv) {
  const ud = fromEnv.userData;
  const legacyI = fs.readdirSync(ud).find((n) => /^intents\.backup-.+\.json$/.test(n));
  const legacyE = fs.readdirSync(ud).find((n) => /^event-intents\.backup-.+\.json$/.test(n));
  const seed = { 'intents.json': fs.readFileSync(path.join(ud, legacyI), 'utf8'), 'event-intents.json': fs.readFileSync(path.join(ud, legacyE), 'utf8') };
  check('6 legacy fixture is 0.8.58 format (no x| markers, no mergedInto)', !/"x\|/.test(seed['intents.json']) && !/mergedInto/.test(seed['intents.json']));
  const env = prepare(ROOT_UP, { seed });
  const app = await launch(env);
  try {
    await app.page.waitForSelector('.b-seg button', { timeout: 20000 }); await sleep(1500);
    await app.page.screenshot({ path: path.join(SHOTS, 'e2e-15-upgrade.png') });
    const names = fs.readdirSync(env.userData);
    const bi = names.filter((n) => /^intents\.backup-.+\.json$/.test(n));
    const be = names.filter((n) => /^event-intents\.backup-.+\.json$/.test(n));
    check('6 upgrade: one intents.backup-*.json + one event-intents.backup-*.json in userData', bi.length === 1 && be.length === 1, names.filter((n) => /backup/.test(n)).join(','));
    check('6 upgrade: backups are byte-identical to the legacy files', fs.readFileSync(path.join(env.userData, bi[0]), 'utf8') === seed['intents.json'] && fs.readFileSync(path.join(env.userData, be[0]), 'utf8') === seed['event-intents.json']);
    const ops = diskOps(env);
    check('6 upgrade: no history written, intents.json + event-intents.json untouched (byte-identical)', ops.length === 0
      && fs.readFileSync(path.join(env.userData, 'intents.json'), 'utf8') === seed['intents.json'] && fs.readFileSync(path.join(env.userData, 'event-intents.json'), 'utf8') === seed['event-intents.json'], ops.map((o) => o.kind).join(','));
  } finally {
    try { await app.browser.disconnect(); } catch { /* */ }
    await app.kill();
  }
}

(async () => {
  try {
    const env = await mainRun();
    await upgradeRun(env);
  } catch (e) { fail++; console.log('FAIL  aborted — ' + (e && e.stack || e)); }
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail ? 1 : 0);
})();
