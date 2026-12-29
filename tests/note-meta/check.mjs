// getNote() for a note that lives only on Drive and that no listing on this
// Mac has cached yet — the shape every Meet-recording import has, since it
// keeps no local take. Its title and start time must come from Drive's meta,
// not fall back to "Untitled meeting" dated today.
//
//   npm run test:note-meta
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENTRY = path.join(ROOT, 'src/main/notesStore.ts');
const SRC = fs.readFileSync(ENTRY, 'utf8');

// Every relative import (and electron) of notesStore becomes a stub whose
// named exports forward to globalThis.__stub, so each case sets behaviour.
const importsOf = (spec) => {
  const re = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'${spec.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'`, 'g');
  const names = new Set();
  for (const m of SRC.matchAll(re)) for (const n of m[1].split(',')) {
    const t = n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (t && !/^type\b/.test(n.trim())) names.add(t);
  }
  return [...names];
};
const stubPlugin = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /^(\.\/|electron$)/ }, (a) => (a.importer === ENTRY ? { path: a.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      contents: importsOf(a.path).map((n) => n === 'app'
        ? `export const app = { getPath: () => globalThis.__stub.userData };`
        : `export const ${n} = (...x) => globalThis.__stub[${JSON.stringify(n)}](...x);`).join('\n'),
      loader: 'js',
    }));
  },
};
const out = await esbuild.build({
  entryPoints: [ENTRY], bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') }, plugins: [stubPlugin],
});
const N = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`ok   ${name}`); } else { fail++; console.error(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); }
};

const EVENT = 'ev_20261221T080000Z';
const START = Date.UTC(2026, 11, 21, 8, 0, 0);
const DRIVE_META = { eventId: EVENT, title: 'EPD Weekly Biz Review', startedAt: START, endsAt: START + 3600_000,
  accountId: 'acct', origin: 'meet-recording' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-note-meta-'));
const localDate = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

function stub(o = {}) {
  const calls = { metaFetch: 0 };
  globalThis.__stub = {
    splitEvents: () => new Map(), lastParts: () => new Set(), splitHintOf: () => null, splitOf: () => null,
    noSoundOf: () => undefined, noSoundPath: (f) => `${f}.no-sound.json`,
    userData: tmp,
    isDemoMode: () => false, demoNote: () => null, demoNotes: () => [],
    listRecentRecordings: () => o.recents ?? [], recordingsDir: () => tmp,
    supersededTakes: () => new Set(), hasMergeRecords: () => false, betterNoteTake: () => false,
    hiddenEventIds: () => new Set(), mergeAwareDuration: () => null, isMergedRecord: () => false, mergedSummaryMissing: () => o.unsummarized === true, awaitsOwnSummary: () => o.unmerged === true, mergedParts: () => null, takesOutside: () => [],
    findAccountForArchive: async () => 'acct',
    fetchMeetingArtifact: async (_e, _a, kind) => { if (kind !== 'transcript') throw new Error('none'); const p = path.join(tmp, 't.txt'); fs.writeFileSync(p, '[00:05] SPK1: hello'); return p; },
    fetchMeetingNoteSidecar: async () => JSON.stringify({ summary: ['s'], decisions: [], actions: [] }),
    readCachedMeta: () => o.cached ?? null,
    fetchArchiveMeta: async () => { calls.metaFetch++; return o.driveMeta === undefined ? DRIVE_META : o.driveMeta; },
    getEffectiveEntries: () => [], getGlossary: () => ({ entries: [] }),
    voicesForMeeting: () => null, isMeetImportTake: () => false,
  };
  return calls;
}

{
  const calls = stub();
  const n = await N.getNote(EVENT, 'acct');
  check('Drive-only, no cached meta → title from Drive meta', n.title, 'EPD Weekly Biz Review');
  check('…start time from Drive meta', n.startedAt, START);
  check('…dated the meeting day, not today', n.date, localDate(START));
  check('…marked as a Meet-recording note', n.origin, 'meet-recording');
  check('…one Drive meta read', calls.metaFetch, 1);
}
{
  const calls = stub({ cached: { ...DRIVE_META, title: 'Cached title' } });
  const n = await N.getNote(EVENT, 'acct');
  check('cached meta present → used, Drive not asked', [n.title, calls.metaFetch], ['Cached title', 0]);
}
{
  stub({ driveMeta: null });
  const n = await N.getNote(EVENT, 'acct');
  check('Drive has no meta either → the old fallback still holds', n.title, 'Untitled meeting');
}
{
  const audio = path.join(tmp, `2026-12-21_1600__Local-Take__${EVENT}.m4a`);
  const calls = stub({ recents: [{ eventId: EVENT, baseName: path.basename(audio, '.m4a'), audioFile: audio,
    transcriptFile: null, summaryFile: null, hasTranscript: false, hasSummary: false }] });
  await N.getNote(EVENT, 'acct');
  check('a local take keeps its filename fallback — no extra Drive read', calls.metaFetch, 0);
  check('…read from the filename', (await N.getNote(EVENT, 'acct')).title, 'Local Take');
  fs.writeFileSync(audio.replace('.m4a', '.context.json'), JSON.stringify({ title: '金叔讀書會' }));
  check('…unless its context.json has the real title (a filename keeps no Chinese)', [(await N.getNote(EVENT, 'acct')).title, N.listNotesLocal()[0].title], ['金叔讀書會', '金叔讀書會']);
  fs.rmSync(audio.replace('.m4a', '.context.json'));
}

{
  // A merge whose own summary has not landed: what is on disk is one part's.
  const base = path.join(tmp, `2026-12-21_1600__Merged__${EVENT}`);
  fs.writeFileSync(`${base}.transcript.txt`, '[00:05] SPK1: hello');
  fs.writeFileSync(`${base}.note.json`, JSON.stringify({ summary: ['one part only'], decisions: ['d'], actions: [] }));
  fs.writeFileSync(`${base}.summary.md`, '## TL;DR\none part only\n');
  const rec = { eventId: EVENT, baseName: path.basename(base), audioFile: `${base}.m4a`, transcriptFile: `${base}.transcript.txt`, summaryFile: `${base}.summary.md`, hasTranscript: true, hasSummary: true };
  stub({ recents: [rec], unsummarized: true });
  const n = await N.getNote(EVENT, 'acct');
  check('merged, its summary still missing → no summary shown, not one part\'s, not Drive\'s', [n.summary, n.decisions, n.hasSummary, n.source], [[], [], false, 'transcript-only']);
  stub({ recents: [rec] });
  check('…once it has landed it shows', (await N.getNote(EVENT, 'acct')).summary, ['one part only']);
  // Unmerged, and its own summary has not worked yet: Drive still has the merged one.
  const bare = { ...rec, summaryFile: null, hasSummary: false };
  fs.rmSync(`${base}.note.json`);
  stub({ recents: [bare], unmerged: true });
  check('unmerged with no summary of its own → none shown, not the merged one from Drive', (await N.getNote(EVENT, 'acct')).summary, []);
  stub({ recents: [bare] });
  check('…any other recording without one still shows what Drive has', (await N.getNote(EVENT, 'acct')).summary, ['s']);
}

{
  // The full text (summary.md) comes along only when asked for.
  const drive = (kinds) => { const asked = []; stub(); const s = globalThis.__stub; s.fetchMeetingArtifact = async (_e, _a, kind) => { asked.push(kind); if (!kinds.includes(kind)) throw new Error('none'); const p = path.join(tmp, `${kind}.txt`); fs.writeFileSync(p, kind === 'summary' ? '## TL;DR\nfull text\n' : '[00:05] SPK1: hello'); return p; }; return asked; };
  let asked = drive(['transcript', 'summary']);
  const plain = await N.getNote(EVENT, 'acct');
  check('not asked → no markdown, and no extra Drive read (`ycal note` is unchanged)', ['markdown' in plain, asked], [false, ['transcript']]);
  asked = drive(['transcript', 'summary']);
  const full = await N.getNote(EVENT, 'acct', { markdown: true });
  check('asked → summary.md as written, the rest of the note the same', [full.markdown, asked, JSON.stringify({ ...full, markdown: undefined, glossaryFixes: undefined }) === JSON.stringify(plain)], ['## TL;DR\nfull text\n', ['transcript', 'summary'], true]);
  globalThis.__stub.fetchMeetingNoteSidecar = async () => JSON.stringify({ summary: ['Akme ships, akme too'], decisions: [], actions: [{ text: 'ask bobb', owner: null }], terms: [{ heard: 'akme', suggestion: null }] });
  globalThis.__stub.getEffectiveEntries = () => [{ id: '1', canonical: 'Acme', aliases: ['Akme', 'Ackme'] }, { id: '2', canonical: 'Bob', aliases: ['bobb'] }];
  check('…with what the glossary corrects in it, a flagged word in another case included, and nothing else', (await N.getNote(EVENT, 'acct', { markdown: true })).glossaryFixes, [{ heard: 'Akme', correct: 'Acme' }, { heard: 'bobb', correct: 'Bob' }, { heard: 'akme', correct: 'Acme' }]);
  check('…not when not asked', ['glossaryFixes', 'meName'].filter((k) => k in plain), []);
  // `ycal note` prints a fixed set of fields, from a getNote that doesn't ask for the window's extras.
  const cli = fs.readFileSync(path.join(ROOT, 'src/main/cli.ts'), 'utf8');
  const cmd = cli.slice(cli.indexOf('async function cmdNote('), cli.indexOf('\n}\n', cli.indexOf('async function cmdNote(')));
  const printed = cmd.slice(cmd.indexOf("command: 'note'"), cmd.indexOf('format,', cmd.indexOf("command: 'note'")));
  check('`ycal note` asks for no extras', [...cmd.matchAll(/getNote\(([^)]*)\)/g)].map((m) => m[1]), ['eventId, accountId']);
  check('…and prints the fields it always did', [...printed.matchAll(/^ {6}(\w+)[:,]/gm)].map((m) => m[1]), ['eventId', 'accountId', 'title', 'date', 'startedAt', 'durationMinutes', 'source', 'has', 'summary', 'decisions', 'actions', 'openQuestions', 'followups', 'speakers', 'termsToConfirm']);
  check('…with a to-do of three', /actions: note\.actions\.map\(\(a\) => \(\{ text: a\.text, owner: a\.owner, done: a\.done \}\)\)/.test(printed), true);
  drive(['transcript']);
  const none = await N.getNote(EVENT, 'acct', { markdown: true });
  check('no summary.md anywhere → the note as before, no error', ['markdown' in none, none.summary, none.source], [false, ['s'], 'note-json']);
  stub({ recents: [{ eventId: EVENT, baseName: 'x', audioFile: path.join(tmp, 'x.m4a'), transcriptFile: null, summaryFile: path.join(tmp, 'summary.txt'), hasTranscript: false, hasSummary: true }], unsummarized: true });
  check('a merge still waiting for its summary → none, not one part\'s', 'markdown' in await N.getNote(EVENT, 'acct', { markdown: true }), false);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
