// 記住講者的聲音 — cross-meeting voiceprints, framework-free like the other
// suites.
//
//   npm run test:voiceprint
//
// Its way of being wrong is quiet in both directions: a stranger's voice
// silently given a colleague's name (and the summary written around it), or
// a cleared / rejected voiceprint coming back from the other Mac's older
// copy. And, with the setting off, ANY difference at all from today.
//
// Four layers, all on synthetic data — no recording, transcript or name of
// a real person anywhere:
//   1. the pure merge + learning rules (@shared/voiceprint) — esbuild
//      supplies only the `@shared/*` alias;
//   2. the matcher (tools/recording/voiceprint.py) run by python3 on
//      synthetic vectors, with the thresholds coming from the TS snapshot;
//   3. the main-process store (src/main/voiceprintStore.ts) in a throwaway
//      userData dir, `electron` replaced by a stub that only answers
//      app.getPath — the off switch writes nothing, the stale-peer cases;
//   4. the REAL post-meet.sh + diarize.py on synthetic stereo audio with
//      whisper, claude and the diarization model stubbed as in
//      tests/speakers, and the speaker embedder replaced by a spectral
//      stand-in (YCAL_VOICEPRINT_FAKE_EMBED=1) — and, setting off, a
//      byte-for-byte comparison against the pre-feature scripts from git.
// Needs ffmpeg + python3 (with numpy) on PATH. Optionally, with
// VOICEPRINT_TEST_VENV_PY (a python with torch + torchaudio) and
// VOICEPRINT_TEST_WEIGHTS (campplus_cn_common.bin), the real CAM++ path is
// checked too: the in-house Kaldi filterbank against torchaudio's.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REC = path.join(ROOT, 'tools/recording');
const POST_SH = path.join(REC, 'post-meet.sh');
const DIARIZE_PY = path.join(REC, 'diarize.py');
const VOICEPRINT_PY = path.join(REC, 'voiceprint.py');
// The last commit before this feature: "off" must equal it byte for byte.
const PRE_FEATURE = '63486572d9d712ac1f2374ff83a25d58b52154c8';
// main before the mic of an online meeting was told apart (T-764).
const PRE_ROOM = '6ba3bad';
/** The last commit before the user was looked for among the remote speakers. */
const PRE_OWNER_ONLINE = '8ab3d85';

for (const bin of ['ffmpeg', 'python3']) {
  if (spawnSync('/bin/sh', ['-c', `command -v ${bin}`]).status !== 0) {
    console.error(`ERROR: ${bin} not on PATH`);
    process.exit(1);
  }
}
if (spawnSync('python3', ['-c', 'import numpy']).status !== 0) {
  console.error('ERROR: python3 has no numpy — the voiceprint suite needs it for its stand-in embedder');
  process.exit(1);
}

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok   ${name}`); }
  else { fail++; console.error(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`); }
};
const read = (p) => { try { return fs.readFileSync(p, 'utf-8'); } catch { return ''; } };
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

async function bundle(entry, extraAlias = {}) {
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared'), ...extraAlias },
  });
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}

const VP = await bundle('src/shared/voiceprint.ts');
const { sortPlaybackLines, renderPlaybackCheck, namesByLabel, REMOVED_LINES_MARK, REMOVED_LINES_NOTICE, removedLinesIn } = await bundle('src/shared/playbackCheck.ts');
const { parseTranscript } = await bundle('src/shared/noteTranscript.ts');
const { transcriptPart } = await bundle('src/shared/continuousRecording.ts');
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const {
  VOICE_AUTO_SCORE, VOICE_AUTO_LEAD, VOICE_CANDIDATE_SCORE, VOICE_MIN_SPEECH_S,
  VOICE_MAX_VECTORS_PER_PERSON, VOICE_MEETING_RETAIN_DAYS, VOICE_THRESHOLDS,
  emptyKeyed, mergeKeyed, applyKeyedOps, tombstoneGroup, clearKeyed, learnOps, learnOwnerOps,
  rejectOps, libraryPeople, librarySnapshot, meetingVoicesOps, meetingVoicesOf,
  pruneMeetingVoicesOps, personIdFor, resolveSpeakerName, speakerIdOf, cosine,
} = VP;

// ── synthetic vectors ────────────────────────────────────────────────────
const rng = (seed) => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const DIM = 192;
const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
const randVec = (seed) => { const r = rng(seed); return unit(Array.from({ length: DIM }, () => r() * 2 - 1)); };
/** A vector with cosine exactly `c` to `base` (orthogonal noise from `seed`). */
function withCos(base, c, seed) {
  const n = randVec(seed);
  const d = n.reduce((s, x, i) => s + x * base[i], 0);
  const o = unit(n.map((x, i) => x - d * base[i]));
  return base.map((x, i) => c * x + Math.sqrt(1 - c * c) * o[i]);
}
const ALICE = randVec(11);
const BOB = randVec(22);
const OWNER = randVec(33);

// The matcher is python; run it on a snapshot built by the TS side.
function pyMatch(speakers, snapshot, mode = 'remote') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-match-'));
  fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify(speakers));
  fs.writeFileSync(path.join(dir, 'l.json'), JSON.stringify(snapshot));
  const r = spawnSync('python3', [VOICEPRINT_PY, 'match', path.join(dir, 's.json'), path.join(dir, 'l.json'), mode], { encoding: 'utf-8' });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.status !== 0) return { error: r.stderr };
  return JSON.parse(r.stdout);
}

const T0 = 1_800_000_000_000;
const learn = (lib, name, mid, label, v, at) => applyKeyedOps(lib, learnOps(lib, name, mid, label, { v, secs: 30 }, at), at);

// ══ AC4 · thresholds in one place ═══════════════════════════════════════
check('AC4: thresholds are auto 0.65 / lead 0.20 / candidate 0.50 / min speech 8 s',
  VOICE_AUTO_SCORE === 0.65 && VOICE_AUTO_LEAD === 0.2 && VOICE_CANDIDATE_SCORE === 0.5 && VOICE_MIN_SPEECH_S === 8);
check('AC4: the snapshot carries exactly those thresholds to python',
  JSON.stringify(librarySnapshot(emptyKeyed()).thresholds) === JSON.stringify(VOICE_THRESHOLDS));
{
  const py = read(VOICEPRINT_PY);
  check('AC4: voiceprint.py defines no threshold of its own (only reads the snapshot)',
    !/0\.65|0\.50?\b(?!\d)|\b8\.0\b/.test(py.replace(/^\s*#.*$/gm, '').replace(/"""[\s\S]*?"""/g, '')));
  const r = pyMatch({ SPK1: { v: ALICE, secs: 20 } }, { people: [], negatives: [] });
  check('AC4: the matcher refuses a snapshot without thresholds', !!r.error && /threshold/.test(r.error), JSON.stringify(r));
  const others = ['src/main', 'src/renderer', 'tools/recording'].flatMap((d) => {
    const walk = (p) => fs.statSync(p).isDirectory() ? fs.readdirSync(p).flatMap((n) => walk(path.join(p, n))) : [p];
    return walk(path.join(ROOT, d));
  }).filter((f) => /\.(ts|tsx|py|sh)$/.test(f) && fs.readFileSync(f, 'utf-8').includes('VOICE_AUTO_SCORE ='));
  check('AC4: VOICE_AUTO_SCORE is declared nowhere but @shared/voiceprint', others.length === 0, others.join(', '));
}

// ══ AC1 · learn on rename / 是他, auto-fill later, candidate never fills ══
{
  let lib = emptyKeyed();
  lib = learn(lib, 'Alice Example', 'm1', 'SPK2', ALICE, T0);
  const people = libraryPeople(lib);
  check('AC1: a rename learns that meeting\'s vector for the person',
    people.length === 1 && people[0].name === 'Alice Example' && people[0].vectors[0].meetingId === 'm1'
    && people[0].vectors[0].speaker === 'SPK2');
  const snap = librarySnapshot(lib);
  const m = pyMatch({ SPK1: { v: withCos(ALICE, 0.8, 1), secs: 30 }, SPK2: { v: BOB, secs: 30 } }, snap);
  check('AC1: a later meeting with the same voice is auto-filled with the name',
    m.SPK1?.status === 'auto' && m.SPK1?.name === 'Alice Example' && !m.SPK2, JSON.stringify(m));
  const c = pyMatch({ SPK1: { v: withCos(ALICE, 0.58, 2), secs: 30 } }, snap);
  check('AC1: a 0.50–0.65 score is only a candidate', c.SPK1?.status === 'candidate', JSON.stringify(c));
  check('AC1: a candidate never supplies the speaker\'s name (Claude\'s guess, or nothing, stays)',
    resolveSpeakerName({ voice: c.SPK1, claude: 'Claude Guess' }).name === 'Claude Guess'
    && resolveSpeakerName({ voice: c.SPK1 }).name === null);
  const lo = pyMatch({ SPK1: { v: withCos(ALICE, 0.45, 3), secs: 30 } }, snap);
  check('AC1: below 0.50 nothing is suggested', !lo.SPK1, JSON.stringify(lo));
  // 是他 is a rename to the suggested name: same learning path.
  const nv = src('src/renderer/src/components/NotesView.tsx');
  check('AC1: 是他 renames the speaker to the suggested name (the learning path)',
    /const confirmVoice = \(spId: string, name: string\): void => renameSpeaker\(spId, name\);/.test(nv)
    && /onClick=\{\(\) => confirmVoice\(s\.id, v\.name\)\}>是他</.test(nv));
  check('AC1: a candidate is shown as 可能是…？ with 是他 / 不是他', /可能是 \{v\.name\}？/.test(nv) && />不是他</.test(nv));
  const idx = src('src/main/index.ts');
  check('AC1: main learns from every changed speakerNames rename the renderer sends',
    /if \(op\.field !== 'speakerNames' \|\| !op\.key\) continue;[\s\S]{0,400}if \(next\) learnFromRename\(payload\.eventId, op\.key, next, owner\)/.test(idx));
  check('AC1: Notes speaker ids match the store\'s (speakerIdOf is notesStore\'s labelId)',
    /const labelId = speakerIdOf;/.test(src('src/main/notesStore.ts')) && speakerIdOf('SPK1') === 'sp-spk1');
  // Two Macs learning the same new name create ONE person.
  const a = learn(emptyKeyed(), 'Alice Example', 'm1', 'SPK2', ALICE, T0);
  const b = learn(emptyKeyed(), ' alice  example ', 'm2', 'SPK1', withCos(ALICE, 0.9, 4), T0 + 5);
  const u = libraryPeople(mergeKeyed(a, b));
  check('AC1: the same name learned on two Macs merges into one person with both vectors',
    u.length === 1 && u[0].vectors.length === 2, JSON.stringify(u.map((p) => [p.name, p.vectors.length])));
  // A later rename of the same speaker moves the vector (manual answer wins).
  let moved = learn(lib, 'Bob Example', 'm1', 'SPK2', ALICE, T0 + 10);
  const pp = libraryPeople(moved);
  check('AC1: renaming the same speaker again moves its vector to the new name',
    pp.find((p) => p.name === 'Alice Example')?.vectors.length !== 1
    && pp.find((p) => p.name === 'Bob Example')?.vectors.length === 1, JSON.stringify(pp.map((p) => [p.name, p.vectors.length])));
  moved = null;
}

// ══ AC4 · lead, one name per meeting ═════════════════════════════════════
{
  let lib = emptyKeyed();
  lib = learn(lib, 'Alice Example', 'm1', 'SPK1', ALICE, T0);
  // A twin: a person whose print is very close to Alice's.
  lib = learn(lib, 'Twin Example', 'm1', 'SPK3', withCos(ALICE, 0.95, 9), T0);
  const m = pyMatch({ SPK1: { v: withCos(ALICE, 0.8, 5), secs: 30 } }, librarySnapshot(lib));
  check('AC4: a high score without a 0.20 lead over the runner-up is only a candidate',
    m.SPK1?.status === 'candidate' && m.SPK1.score >= 0.65 && m.SPK1.lead < 0.2, JSON.stringify(m));
  const lib2 = learn(emptyKeyed(), 'Alice Example', 'm1', 'SPK1', ALICE, T0);
  const two = pyMatch({
    SPK1: { v: withCos(ALICE, 0.75, 6), secs: 30 }, SPK2: { v: withCos(ALICE, 0.9, 7), secs: 30 },
  }, librarySnapshot(lib2));
  check('AC4: one name per meeting — only the better-scoring speaker gets it',
    two.SPK2?.name === 'Alice Example' && !two.SPK1, JSON.stringify(two));
}

// ══ AC3 · 不是他 ═══════════════════════════════════════════════════════
{
  let lib = learn(emptyKeyed(), 'Alice Example', 'm1', 'SPK1', ALICE, T0);
  lib = learn(lib, 'Alice Example', 'm2', 'SPK2', withCos(ALICE, 0.85, 12), T0 + 1);
  const wrong = withCos(ALICE, 0.72, 13);              // a stranger who scores as Alice
  const before = pyMatch({ SPK1: { v: wrong, secs: 30 } }, librarySnapshot(lib));
  check('AC3 (setup): the stranger is suggested as Alice', !!before.SPK1, JSON.stringify(before));
  // The wrong pairing was also learned (e.g. 是他 pressed by mistake), then 不是他.
  lib = learn(lib, 'Alice Example', 'm3', 'SPK1', wrong, T0 + 2);
  const pid = personIdFor('Alice Example');
  lib = applyKeyedOps(lib, rejectOps(lib, pid, 'm3', 'SPK1', { v: wrong }, T0 + 3), T0 + 3);
  const alice = libraryPeople(lib).find((p) => p.id === pid);
  check('AC3: 不是他 records a negative pair', alice.negatives.length === 1 && alice.negatives[0].meetingId === 'm3');
  check('AC3: …and removes the vector if it had been learned', !alice.vectors.some((v) => v.meetingId === 'm3'));
  const again = pyMatch({ SPK4: { v: wrong, secs: 30 } }, librarySnapshot(lib));
  check('AC3: the same voice is never suggested as that person again', !again.SPK4, JSON.stringify(again));
  const near = pyMatch({ SPK1: { v: withCos(wrong, 0.9, 14), secs: 30 } }, librarySnapshot(lib));
  check('AC3: nor is that voice from another meeting', !near.SPK1 || near.SPK1.personId !== pid, JSON.stringify(near));
  const real = pyMatch({ SPK1: { v: withCos(ALICE, 0.8, 15), secs: 30 } }, librarySnapshot(lib));
  check('AC3: the real person is still recognised', real.SPK1?.personId === pid && real.SPK1.status === 'auto', JSON.stringify(real));
  const peer = learn(emptyKeyed(), 'Alice Example', 'm3', 'SPK1', wrong, T0 + 2);   // a Mac that never heard the 不是他
  const merged = libraryPeople(mergeKeyed(peer, lib)).find((p) => p.id === pid);
  check('AC3: a peer\'s older copy of the learned vector does not come back after 不是他',
    !merged.vectors.some((v) => v.meetingId === 'm3') && merged.negatives.length === 1);
}

// ══ AC2 · owner ═══════════════════════════════════════════════════════════
{
  let lib = emptyKeyed();
  for (let i = 0; i < 3; i++) lib = applyKeyedOps(lib, learnOwnerOps(lib, `on${i}`, { v: withCos(OWNER, 0.9, 40 + i), secs: 60 }, T0 + i), T0 + i);
  lib = learn(lib, 'Alice Example', 'm1', 'SPK1', ALICE, T0);
  const owner = libraryPeople(lib).find((p) => p.owner);
  check('AC2: online meetings\' [Me] vectors accumulate into an owner print', owner?.vectors.length === 3);
  const snap = librarySnapshot(lib);
  const room = pyMatch({ SPK1: { v: ALICE, secs: 30 }, SPK2: { v: withCos(OWNER, 0.8, 50), secs: 60 } }, snap, 'room');
  check('AC2: in room mode the owner is recognised', room.SPK2?.owner === true && room.SPK2.status === 'auto', JSON.stringify(room));
  check('AC2: …and labelled Me (the user\'s own name), over Claude\'s guess',
    resolveSpeakerName({ voice: room.SPK2, claude: 'Someone', ownerName: 'Test User' }).name === 'Test User'
    && resolveSpeakerName({ voice: room.SPK2 }).name === 'Me');
  const remote = pyMatch({ SPK1: { v: withCos(OWNER, 0.8, 51), secs: 30 } }, snap, 'remote');
  check('AC2: in a remote meeting no system-channel speaker is labelled the owner', !remote.SPK1, JSON.stringify(remote));
  // Owner speech selection: [Me?] never, system speech (same time or lag-shifted) never.
  const py = spawnSync('python3', ['-c', `
import sys, json; sys.path.insert(0, ${JSON.stringify(REC)})
import voiceprint as V
me = [(0.0, 10.0), (20.0, 30.0)]
sys_raw = [(14.0, 17.0)]   # system speech; with a 5 s lag the mic heard it at 9–12
print(json.dumps(V.owner_spans(me, sys_raw, 0.0, 5.0)))
`], { encoding: 'utf-8' });
  const spans = JSON.parse(py.stdout || '[]');
  check('AC2: owner speech excludes the system→mic bleed lag window (+0.3 s guard)',
    JSON.stringify(spans) === JSON.stringify([[0, 8.7], [20, 30]]), py.stdout + py.stderr);
  const dz = read(DIARIZE_PY);
  check('AC2: only lines labelled exactly Me (never [Me?]) feed the owner print',
    /if d\.get\("label"\) == "Me" and d\.get\("dur"\):/.test(dz));
  check('AC2: post-meet.sh passes the bleed lag from speakers.json merge.bleed.lagMs',
    /get\("bleed"\) or \{\}\n\s*print\(int\(b\.get\("lagMs"\) if b\.get\("lagMs"\) is not None/.test(read(POST_SH)) && /--bleed-lag-ms/.test(read(POST_SH)));
  check('AC2: short owner pieces are not used (min piece 1 s, total ≥ minSpeechS)',
    /MIN_PIECE_S = 1\.0/.test(read(VOICEPRINT_PY)) && /if total >= min_speech:/.test(read(VOICEPRINT_PY)));
  const store = src('src/main/voiceprintStore.ts');
  check('AC2: only a non-room meeting\'s [Me] vector is learned as the owner',
    /if \(me && sidecar\.mode !== 'room'\)/.test(store));
}

// ══ AC6 / AC7 · merge, tombstones, clear, retention ═══════════════════════
{
  const lib = learn(learn(emptyKeyed(), 'Alice Example', 'm1', 'SPK1', ALICE, T0), 'Bob Example', 'm1', 'SPK2', BOB, T0);
  const stale = lib;                                   // the other Mac's copy, from before the clear
  const cleared = clearKeyed(lib, T0 + 100);
  const m1 = mergeKeyed(cleared, stale);
  const m2 = mergeKeyed(stale, cleared);
  check('AC6: clear-all survives a stale peer (either merge order)',
    libraryPeople(m1).length === 0 && libraryPeople(m2).length === 0);
  const after = learn(cleared, 'Carol Example', 'm9', 'SPK1', randVec(77), T0 + 200);
  check('AC6: something learned after the clear is kept', libraryPeople(mergeKeyed(after, stale)).map((p) => p.name).join() === 'Carol Example');
  const del = tombstoneGroup(lib, `p:${personIdFor('Alice Example')}`, T0 + 50);
  const md = libraryPeople(mergeKeyed(stale, del)).map((p) => p.name);
  check('AC6: deleting one person survives a stale peer; others stay', md.join() === 'Bob Example', md.join());
  const relearn = learn(del, 'Alice Example', 'm5', 'SPK1', ALICE, T0 + 60);
  const rl = libraryPeople(mergeKeyed(stale, relearn)).find((p) => p.name === 'Alice Example');
  check('AC6: a person re-taught after a delete comes back with only the new vector', rl?.vectors.length === 1 && rl.vectors[0].meetingId === 'm5');
  const ahead = applyKeyedOps(emptyKeyed(), [{ key: 'p:x|name', value: { name: 'X' } }], T0 + 10_000);
  const clr = clearKeyed(ahead, T0);
  check('AC6: a clear lands after a peer clock running ahead', libraryPeople(mergeKeyed(ahead, clr)).length === 0);
  const a = learn(stale, 'Alice Example', 'm2', 'SPK1', withCos(ALICE, 0.9, 1), T0 + 5);
  const b = learn(stale, 'Bob Example', 'm3', 'SPK2', withCos(BOB, 0.9, 2), T0 + 6);
  const ab = libraryPeople(mergeKeyed(a, b));
  check('AC6: concurrent learning on two Macs both survive',
    ab.find((p) => p.name === 'Alice Example').vectors.length === 2 && ab.find((p) => p.name === 'Bob Example').vectors.length === 2);
  // ≤ 30 vectors.
  let big = emptyKeyed();
  for (let i = 0; i < VOICE_MAX_VECTORS_PER_PERSON + 5; i++) big = learn(big, 'Alice Example', `m${i}`, 'SPK1', withCos(ALICE, 0.9, i), T0 + i);
  const live = Object.entries(big.entries).filter(([k, e]) => k.includes('|vec:') && e.v !== undefined).length;
  check('AC7: a person keeps at most 30 vectors (the newest), each with its source meeting',
    live === 30 && libraryPeople(big)[0].vectors.every((v) => /^m\d+$/.test(v.meetingId))
    && !libraryPeople(big)[0].vectors.some((v) => v.meetingId === 'm0'));
  // meeting-voices: per meeting, per speaker vector + seconds; 30-day prune.
  const side = { version: 1, mode: 'remote', speakers: { SPK1: { v: ALICE, secs: 31.5 }, Me: { v: OWNER, secs: 60 } }, matches: {} };
  let mv = applyKeyedOps(emptyKeyed(), meetingVoicesOps(emptyKeyed(), 'old', side, T0), T0);
  mv = applyKeyedOps(mv, meetingVoicesOps(mv, 'new', side, T0 + 29 * 864e5), T0 + 29 * 864e5);
  const got = meetingVoicesOf(mv, 'new');
  check('AC7: meeting-voices keeps per-speaker vectors and speech seconds', got?.speakers.SPK1?.secs === 31.5 && got.speakers.Me.v.length === DIM);
  const now = T0 + (VOICE_MEETING_RETAIN_DAYS + 1) * 864e5;
  mv = applyKeyedOps(mv, pruneMeetingVoicesOps(mv, now), now);
  check('AC7: meetings older than 30 days are pruned, newer kept', !meetingVoicesOf(mv, 'old') && !!meetingVoicesOf(mv, 'new'));
  const re = applyKeyedOps(mv, meetingVoicesOps(mv, 'new', { ...side, speakers: { SPK2: { v: BOB, secs: 9 } } }, now), now);
  check('AC7: a reprocess replaces the meeting\'s speakers (no stale labels)', Object.keys(meetingVoicesOf(re, 'new').speakers).join() === 'SPK2');
  const cloud = src('src/main/cloudStore.ts');
  check('AC7: both files are registered in CLOUD_FILES',
    /export const CLOUD_FILES = \[[\s\S]*'voiceprints\.json',\s*'meeting-voices\.json',\s*\];/.test(cloud));
  const drive = src('src/main/driveSync.ts');
  check('AC6/AC7: Drive pulls of both files merge per key (never a whole-file overwrite)',
    /if \(f === VOICEPRINTS_FILE \|\| f === MEETING_VOICES_FILE\) \{[\s\S]{0,260}ingestRemoteVoiceprints\(body\) : ingestRemoteMeetingVoices\(body\);[\s\S]{0,120}continue;/.test(drive));
  const idx = src('src/main/index.ts');
  check('AC6/AC7: the iCloud watcher merges both files per key',
    /case 'voiceprints\.json':[\s\S]{0,120}ingestRemoteVoiceprints\(body\)/.test(idx)
    && /case 'meeting-voices\.json':[\s\S]{0,120}ingestRemoteMeetingVoices\(body\)/.test(idx));
}

// ══ Review · clock skew and tombstone lifetime ═════════════════════════
{
  const SKEW = 10 * 60 * 1000;   // the peer's clock runs 10 minutes ahead
  const shared = learn(emptyKeyed(), 'Alice Example', 'm1', 'SPK1', ALICE, T0);
  // Mac B (fast clock) learns something new, offline, BEFORE it hears of A's clear.
  const macB = learn(shared, 'Bob Example', 'm2', 'SPK2', BOB, T0 + SKEW);
  const macA = clearKeyed(shared, T0 + 60_000);
  for (const [n, m] of [['A∪B', mergeKeyed(macA, macB)], ['B∪A', mergeKeyed(macB, macA)]]) {
    check(`REVIEW-3 (${n}): a +10 min peer's unsynced entries do not survive a clear`, libraryPeople(m).length === 0,
      JSON.stringify(libraryPeople(m).map((p) => p.name)));
  }
  const synced = mergeKeyed(macB, macA);
  const after = learn(synced, 'Carol Example', 'm3', 'SPK1', randVec(5), T0 + 120_000);
  check('REVIEW-3: what the peer learns after hearing the clear is kept',
    libraryPeople(mergeKeyed(after, macB)).map((p) => p.name).join() === 'Carol Example');
  // Person delete vs a fast-clock peer adding a vector to that person.
  const pid = personIdFor('Alice Example');
  const fast = learn(shared, 'Alice Example', 'm4', 'SPK1', withCos(ALICE, 0.9, 3), T0 + SKEW);
  const del = tombstoneGroup(shared, `p:${pid}`, T0 + 60_000);
  check('REVIEW-3: a +10 min peer\'s new vector for a deleted person does not resurrect them',
    !libraryPeople(mergeKeyed(del, fast)).some((p) => p.id === pid) && !libraryPeople(mergeKeyed(fast, del)).some((p) => p.id === pid));
  const retaught = learn(mergeKeyed(del, fast), 'Alice Example', 'm5', 'SPK1', ALICE, T0 + 120_000);
  const rp = libraryPeople(mergeKeyed(retaught, fast)).find((p) => p.id === pid);
  check('REVIEW-3: a person re-taught after the delete holds only the new vector', rp?.vectors.length === 1 && rp.vectors[0].meetingId === 'm5');
  // Tombstone lifetime: a Mac offline for a year.
  const neg = applyKeyedOps(shared, rejectOps(shared, pid, 'mz', 'SPK9', { v: BOB }, T0 + 1), T0 + 1);
  const offline = learn(neg, 'Dan Example', 'm6', 'SPK1', randVec(8), T0 + 2);   // synced, then offline for a year
  const gone = tombstoneGroup(offline, `p:${personIdFor('Dan Example')}`, T0 + 3);
  const yearLater = T0 + 365 * 864e5;
  const m = mergeKeyed(gone, offline, yearLater);
  check('REVIEW-4: a person deleted a year ago stays deleted when a long-offline Mac returns',
    !libraryPeople(m).some((p) => p.name === 'Dan Example'));
  check('REVIEW-4: negatives are kept forever', libraryPeople(m).find((p) => p.id === pid)?.negatives.length === 1);
  // Re-review 1: generations are per Mac.
  const oldClear = clearKeyed(shared, T0 + 10);
  const fresh = learn(emptyKeyed(), 'Erin Example', 'm7', 'SPK1', randVec(9), T0 + 20);   // new Mac, never synced
  check('RE-1: a fresh Mac keeps what it learned after merging an old clear',
    libraryPeople(mergeKeyed(fresh, oldClear)).some((p) => p.name === 'Erin Example')
    && libraryPeople(mergeKeyed(oldClear, fresh)).some((p) => p.name === 'Erin Example'));
  const forgot = tombstoneGroup(shared, `p:${pid}`, T0 + 30);
  const relearned = learn(forgot, 'Alice Example', 'm8', 'SPK1', ALICE, T0 + 40);
  const rel = libraryPeople(mergeKeyed(relearned, forgot)).find((p) => p.id === pid);
  check('RE-1: relearning after forget keeps the new vectors', rel?.vectors.length === 1 && rel.vectors[0].meetingId === 'm8');
  const macX = learn(emptyKeyed(), 'Fay Example', 'm9', 'SPK1', randVec(10), T0 + 50);
  const macY = learn(emptyKeyed(), 'Fay Example', 'm10', 'SPK2', randVec(11), T0 + 51);
  const syncedXY = mergeKeyed(macX, macY);
  const fayGone = tombstoneGroup(syncedXY, `p:${personIdFor('Fay Example')}`, T0 + 60);
  check('RE-1: same person created on two Macs, then forgotten on a synced Mac, is gone from both copies',
    !libraryPeople(mergeKeyed(fayGone, macX)).some((p) => p.name === 'Fay Example')
    && !libraryPeople(mergeKeyed(macY, fayGone)).some((p) => p.name === 'Fay Example'));
  check('REVIEW-4: the GC rule is documented in the README', /VOICE_TOMBSTONE_RETAIN_MS|60 days/.test(read(path.join(ROOT, 'README.md'))));
}

// ══ AC8 · priority and prompts ════════════════════════════════════════════
{
  const auto = { personId: 'p', name: 'Voice Name', score: 0.8, lead: 0.4, status: 'auto' };
  check('AC8: manual rename beats voiceprint beats Claude',
    resolveSpeakerName({ manual: 'Manual Name', voice: auto, claude: 'Claude Name' }).name === 'Manual Name'
    && resolveSpeakerName({ voice: auto, claude: 'Claude Name' }).name === 'Voice Name'
    && resolveSpeakerName({ claude: 'Claude Name' }).name === 'Claude Name');
  const nv = src('src/renderer/src/components/NotesView.tsx');
  check('AC8: Notes applies the manual name over the base (voice/Claude) name',
    /const nm = names\[s\.id\];\s*return nm \? \{ \.\.\.s, name: nm/.test(nv));
  const ns = src('src/main/notesStore.ts');
  check('AC8: notesStore resolves voice over Claude when building speakers',
    /resolveSpeakerName\(\{ voice: match, claude, ownerName: meName \}\)/.test(ns));
  // Both prompt templates carry the placeholder, and are otherwise the same.
  const ts = src('src/shared/recorderPrompt.ts');
  const tsTmpl = ts.slice(ts.indexOf('DEFAULT_SUMMARY_PROMPT = `') + 26, ts.lastIndexOf('`')).replace(/\\`/g, '`');
  const sh = read(POST_SH);
  const marker = "read -r -d '' prompt_template <<'TMPL' || true\n";
  const shTmpl = sh.slice(sh.indexOf(marker) + marker.length, sh.indexOf('\nTMPL\nfi'));
  check('AC8: both summary prompts (post-meet.sh, recorderPrompt.ts) carry __VOICES__ on its own line',
    /\n__VOICES__\n/.test(tsTmpl) && /\n__VOICES__\n/.test(shTmpl));
  check('AC8: …and the two templates are still identical', tsTmpl.trim() === shTmpl.trim(),
    `ts ${tsTmpl.length} bytes vs sh ${shTmpl.length} bytes`);
  // Claude-guessed names are never learned: the only learning call site is
  // the renderer's overlay-ops handler (the user's own edits).
  const callers = ['src/main', 'src/shared'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).map((n) => path.join(d, n)))
    .filter((f) => f.endsWith('.ts') && /learnFromRename\(/.test(src(f)) && !f.endsWith('voiceprintStore.ts'));
  check('AC8: learnFromRename is called only from the Notes overlay handler (never from speakerMap)',
    callers.join() === 'src/main/index.ts', callers.join());
  check('AC8: notesStore never feeds speakerMap names to the learner', !/learn/i.test(ns.replace(/\/\/.*$/gm, '')));
}

// ══ AC9 · backfill: manual only, never re-summarises ═════════════════════
{
  const mr = src('src/main/meetRecorder.ts');
  const body = mr.slice(mr.indexOf('async function backfillOneMeeting'));
  check('AC9: the backfill runs diarize.py only (no post-meet.sh, no claude, no summary)',
    !/POST_SH|postProcess\(|resummarize|YCAL_SUMMARY/.test(body) && /DIARIZE_PY/.test(body));
  const callers = ['src/main', 'src/renderer/src'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).map((n) => path.join(d, n)))
    .filter((f) => /\.(ts|tsx)$/.test(f) && /startVoiceBackfill\(/.test(src(f)) && !f.endsWith('meetRecorder.ts'));
  check('AC9: the backfill starts only from the CLI command', callers.join() === 'src/main/cli.ts', callers.join());
  check('AC9: `ycal voiceprint backfill` exists', /if \(action === 'backfill'\)[\s\S]{0,400}startVoiceBackfill\(\)/.test(src('src/main/cli.ts')));
}

// ══ Layer 3 · the main-process store in a throwaway userData ═════════════
{
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-userdata-'));
  fs.writeFileSync(path.join(userData, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-electron-'));
  fs.writeFileSync(path.join(stubDir, 'electron.mjs'),
    `export const app = { getPath: () => ${JSON.stringify(userData)} };\n`);
  const S = await bundle('src/main/voiceprintStore.ts', { electron: path.join(stubDir, 'electron.mjs') });
  const settingsPath = path.join(userData, 'settings.json');
  const setOn = (on) => fs.writeFileSync(settingsPath, JSON.stringify({ ui: { recorderDiarize: { enabled: true, hfToken: null }, ...(on ? { recorderVoiceprint: { enabled: true } } : {}) } }));
  const vpFiles = () => fs.readdirSync(userData).filter((n) => /voice/.test(n)).sort();
  const sidecarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-rec-'));
  const sidecar = path.join(sidecarDir, 'meeting.voices.json');
  const writeSidecar = (s) => fs.writeFileSync(sidecar, JSON.stringify(s));
  const SIDE = { version: 1, mode: 'remote', speakers: { SPK1: { v: ALICE, secs: 40 }, Me: { v: OWNER, secs: 90 } },
    matches: { SPK1: { personId: 'nx', name: 'Someone', score: 0.58, lead: 0.3, status: 'candidate' } } };

  setOn(false);
  check('AC5: off — no library snapshot is produced', S.writeLibrarySnapshot() === null);
  writeSidecar(SIDE);
  check('AC5: off — nothing is stored from a sidecar', S.ingestVoicesSidecar('m1', sidecar, T0) === null);
  check('AC5: off — a rename learns nothing', S.learnFromRename('m1', 'sp-spk1', 'Alice Example') === false);
  check('AC5: off — no voiceprint file is written', vpFiles().length === 0, vpFiles().join());
  check('AC5: off — voices are not shown in Notes', S.voicesForMeeting('m1') === null);
  S.clearAllVoiceprints();
  check('REVIEW-5: off, no files — clear is a no-op and creates no file', vpFiles().length === 0, vpFiles().join());
  check('REVIEW-5: off, no files — forget is a no-op and creates no file',
    S.deleteVoicePerson('Alice Example').ok === false && vpFiles().length === 0, vpFiles().join());
  const peerBody = JSON.stringify(applyKeyedOps(emptyKeyed(), learnOps(emptyKeyed(), 'Alice Example', 'mx', 'SPK1', { v: ALICE }, T0), T0));
  const relay = S.ingestRemoteVoiceprints(peerBody);
  S.ingestRemoteMeetingVoices(peerBody);
  check('REVIEW-5: off, no files — a remote copy is neither stored nor relayed',
    relay.changed === false && vpFiles().length === 0, vpFiles().join());
  const s0 = fs.readFileSync(settingsPath, 'utf-8');
  check('AC5: off — settings.json is untouched', s0 === fs.readFileSync(settingsPath, 'utf-8'));

  setOn(true);
  writeSidecar(SIDE);
  const stored = S.ingestVoicesSidecar('m1', sidecar, T0 + 1);
  check('AC7: on — the sidecar moves into meeting-voices.json and is deleted',
    stored?.speakers.SPK1?.secs === 40 && !fs.existsSync(sidecar) && vpFiles().join() === 'meeting-voices.json,voiceprints.json', vpFiles().join());
  check('AC2: on — the online meeting\'s [Me] vector feeds the owner print',
    S.listVoicePeople().some((p) => p.owner && p.vectors === 1));
  check('AC1: on — a rename learns the voice', S.learnFromRename('m1', 'sp-spk1', 'Alice Example', 'Test User') === true
    && S.listVoicePeople().some((p) => p.name === 'Alice Example' && p.vectors === 1));
  const snapFile = S.writeLibrarySnapshot();
  const snap = JSON.parse(fs.readFileSync(snapFile, 'utf-8'));
  fs.unlinkSync(snapFile);
  check('AC1: on — the snapshot handed to post-meet.sh holds the learned person + owner',
    snap.people.some((p) => p.name === 'Alice Example') && snap.people.some((p) => p.owner));
  // 不是他 on the candidate match recorded for SPK1 (pointing at another person).
  const rj = S.rejectVoiceMatch('m1', 'sp-spk1', null);
  check('AC3: on — 不是他 drops the shown match', rj.ok && !S.voicesForMeeting('m1').matches.SPK1);
  check('AC3: on — rejecting the learned person unlearns the vector',
    S.rejectVoiceMatch('m1', 'sp-spk1', personIdFor('Alice Example')).ok
    && S.listVoicePeople().find((p) => p.name === 'Alice Example')?.vectors === 0);
  check('REVIEW-1: a default label ("Speaker 2", "Other speaker") is never learned',
    S.learnFromRename('m1', 'sp-spk1', 'Speaker 2') === false && S.learnFromRename('m1', 'sp-spk1', 'Other speaker') === false
    && !S.listVoicePeople().some((p) => /speaker/i.test(p.name)));
  const ownBefore = S.listVoicePeople().find((p) => p.owner)?.vectors ?? 0;
  check('RE-3: renaming a room speaker to "Me" feeds the owner print',
    S.learnFromRename('m1', 'sp-spk1', 'Me') === true && S.listVoicePeople().find((p) => p.owner)?.vectors === ownBefore + 1);
  S.unlearnRename('m1', 'sp-spk1', 'Me');
  check('RE-3: …and removing that rename unlearns it from the owner print',
    S.listVoicePeople().find((p) => p.owner)?.vectors === ownBefore);
  S.learnFromRename('m1', 'sp-spk1', 'First Pick');
  const libBefore = read(path.join(userData, 'voiceprints.json'));
  S.unlearnRename('m1', 'sp-spk1', 'First Pick');
  S.learnFromRename('m1', 'sp-spk1', 'Second Pick');
  check('REVIEW-2: changing a manual rename moves the vector: old person has none, new one has it',
    S.listVoicePeople().find((p) => p.name === 'First Pick')?.vectors === 0
    && S.listVoicePeople().find((p) => p.name === 'Second Pick')?.vectors === 1);
  S.ingestRemoteVoiceprints(libBefore);
  check('REVIEW-2: …and the unlearn syncs (a peer copy still holding it does not restore it)',
    S.listVoicePeople().find((p) => p.name === 'First Pick')?.vectors === 0);
  S.unlearnRename('m1', 'sp-spk1', 'Second Pick');
  check('REVIEW-2: removing a manual rename unlearns its vector',
    S.listVoicePeople().find((p) => p.name === 'Second Pick')?.vectors === 0);
  // Summary-only: manual names go in as fixed, ahead of the voice.
  S.learnFromRename('m1', 'sp-spk1', 'Alice Example');
  const sumFile = path.join(sidecarDir, 'sum.voices.json');
  S.writeSummaryVoicesFile('m1', sumFile, { 'sp-spk1': 'Manual Name' });
  const sum = JSON.parse(read(sumFile) || '{}');
  check('AC8: a summary-only re-run gets the manual name as fixed (no vectors in the file)',
    sum.matches?.SPK1?.name === 'Manual Name' && sum.matches.SPK1.status === 'auto' && Object.keys(sum.speakers).length === 0);

  // The stale-peer bug: Mac B still has the old file; Mac A clears.
  const stalePeer = read(path.join(userData, 'voiceprints.json'));
  const staleMeetings = read(path.join(userData, 'meeting-voices.json'));
  S.clearAllVoiceprints();
  check('AC6: clear empties the library and the meeting vectors',
    S.listVoicePeople().length === 0 && S.voicesForMeeting('m1') === null);
  const back = S.ingestRemoteVoiceprints(stalePeer);
  S.ingestRemoteMeetingVoices(staleMeetings);
  check('AC6: a stale peer copy arriving after the clear does not write it back',
    S.listVoicePeople().length === 0 && S.voicesForMeeting('m1') === null && back.changed === true);
  const disk = JSON.parse(read(path.join(userData, 'voiceprints.json')));
  check('AC6: the disk keeps the clear marker (so it propagates on the next push)', disk.deadEpochs?.length > 0 && Object.keys(disk.entries).length === 0);
  // Overwrite the file wholesale with the stale copy, as iCloud would.
  fs.writeFileSync(path.join(userData, 'voiceprints.json'), stalePeer);
  check('AC6: even a stale blob replacing the file on disk is merged away on the next read',
    S.listVoicePeople().length === 0 && JSON.parse(read(path.join(userData, 'voiceprints.json'))).deadEpochs?.length > 0);
  // Per-person delete.
  writeSidecar({ ...SIDE, matches: {} });
  S.ingestVoicesSidecar('m2', sidecar, T0 + 2);
  S.learnFromRename('m2', 'sp-spk1', 'Alice Example');
  const beforeDel = read(path.join(userData, 'voiceprints.json'));
  check('AC6: forget one person', S.deleteVoicePerson('Alice Example').ok && !S.listVoicePeople().some((p) => p.name === 'Alice Example')
    && S.listVoicePeople().some((p) => p.owner));
  S.ingestRemoteVoiceprints(beforeDel);
  check('AC6: …and a stale peer cannot bring that person back', !S.listVoicePeople().some((p) => p.name === 'Alice Example'));
  // One sample of several.
  {
    const near = withCos(OWNER, 0.9, 71);
    writeSidecar({ ...SIDE, speakers: { Me: { v: near, secs: 60 } }, matches: {} });
    S.ingestVoicesSidecar('good-1', sidecar, T0 + 10);
    writeSidecar({ ...SIDE, speakers: { Me: { v: withCos(OWNER, 0.95, 72), secs: 50 } }, matches: {} });
    S.ingestVoicesSidecar('good-2', sidecar, T0 + 11);
    writeSidecar({ ...SIDE, speakers: { Me: { v: ALICE, secs: 12 } }, matches: {} });
    S.ingestVoicesSidecar('bad-1', sidecar, T0 + 12);
    const list = S.listVoiceSamples('me');
    const by = (id) => list.find((x) => x.meetingId === id);
    check('samples: each is listed with its meeting, seconds and how much it is like the others — the bad one stands out',
      by('bad-1').secs === 12 && by('bad-1').likeOthers < 0.3 && by('good-1').likeOthers > 0.6 && by('bad-1').id === 'bad-1:Me', JSON.stringify(list));
    const peer = read(path.join(userData, 'voiceprints.json'));
    check('samples: a wrong id or person deletes nothing', !S.deleteVoiceSample('me', 'nope:Me').ok && !S.deleteVoiceSample('Nobody', 'bad-1:Me').ok && S.listVoiceSamples('me').length === list.length);
    const r = S.deleteVoiceSample('me', 'bad-1:Me');
    check('samples: one is deleted, the others and the person stay', r.ok && r.left === list.length - 1 && !S.listVoiceSamples('me').some((x) => x.meetingId === 'bad-1') && S.listVoicePeople().some((p) => p.owner));
    S.ingestRemoteVoiceprints(peer);
    const kept = path.join(userData, 'voiceprint-removed.json');
    check('samples: the deleted one is kept on this Mac only, readable by the user only', S.voiceSamplesAside('me').removed.map((x) => x.id).join() === 'bad-1:Me' && (fs.statSync(kept).mode & 0o077) === 0);
    check('samples: another Mac\'s older copy does not bring it back', !S.listVoiceSamples('me').some((x) => x.meetingId === 'bad-1') && S.listVoiceSamples('me').length === list.length - 1);
  }
  {
    const kept = path.join(userData, 'voiceprint-removed.json');
    const ids = () => S.listVoiceSamples('me').map((x) => x.id).sort().join();
    const old = ids();
    check('samples: a deleted one can be put back, once', S.restoreVoiceSample('me', 'bad-1:Me').ok && S.listVoiceSamples('me').some((x) => x.id === 'bad-1:Me' && x.secs === 12)
      && !S.restoreVoiceSample('me', 'bad-1:Me').ok && S.voiceSamplesAside('me').removed.length === 0 && !fs.existsSync(kept));
    S.deleteVoiceSample('me', 'bad-1:Me');
    check('samples: …and the delete again leaves the same print', ids() === old);
    writeSidecar({ ...SIDE, speakers: {}, matches: {}, refused: { Me: { like: 0.31, secs: 44.2 } } });
    S.ingestVoicesSidecar('odd-1', sidecar, T0 + 13);
    writeSidecar({ ...SIDE, speakers: {}, matches: {}, refused: { Me: { like: 0.29, secs: 44 } } });
    S.ingestVoicesSidecar('odd-1', sidecar, T0 + 13);
    check('samples: a refused sample is listed (once per meeting) and not stored', eq(S.voiceSamplesAside('me').refused, [{ eventId: 'odd-1', at: T0 + 13, like: 0.29, secs: 44 }]) && ids() === old, JSON.stringify(S.voiceSamplesAside('me')));
    // Cleared on another Mac: the vector kept here must not outlive it.
    const before = read(path.join(userData, 'voiceprints.json'));
    S.ingestRemoteVoiceprints(JSON.stringify(clearKeyed(JSON.parse(before), T0 + 99)));
    check('samples: a clear on another Mac also drops the deleted sample kept here', !fs.existsSync(kept) && S.voiceSamplesAside('me').removed.length === 0);
    writeSidecar({ ...SIDE, matches: {} }); S.ingestVoicesSidecar('good-9', sidecar, T0 + 14);
    writeSidecar({ ...SIDE, matches: {} }); S.ingestVoicesSidecar('good-8', sidecar, T0 + 15);
    S.deleteVoiceSample('me', 'good-8:Me');
    const had = fs.existsSync(kept);
    S.ingestRemoteVoiceprints(JSON.stringify(tombstoneGroup(JSON.parse(read(path.join(userData, 'voiceprints.json'))), 'p:owner', T0 + 100)));
    check('samples: so does forgetting the person on another Mac', had && !fs.existsSync(kept));
    writeSidecar({ ...SIDE, matches: {} }); S.ingestVoicesSidecar('good-7', sidecar, T0 + 16);
    writeSidecar({ ...SIDE, matches: {} }); S.ingestVoicesSidecar('good-6', sidecar, T0 + 17);
    S.deleteVoiceSample('me', 'good-6:Me');
  }
  check('AC6: forget "me" removes the owner print', S.deleteVoicePerson('me').ok && !S.listVoicePeople().some((p) => p.owner));
  check('samples: forget "me" takes the kept and the refused along', !fs.existsSync(path.join(userData, 'voiceprint-removed.json')) && !fs.existsSync(path.join(userData, 'voiceprint-refused.json')));
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(stubDir, { recursive: true, force: true });
  fs.rmSync(sidecarDir, { recursive: true, force: true });

  {
    const nv = src('src/renderer/src/components/NotesView.tsx');
    check('REVIEW-1: Rename with the name already shown submits nothing',
      /if \(name\.trim\(\) && name\.trim\(\) !== cur\?\.name\) onRename\(pop\.spId, name\.trim\(\)\);/.test(nv));
    const idx = src('src/main/index.ts');
    check('REVIEW-1/2: main learns only a changed name, and unlearns the previous manual one',
      /if \(prev === next\) continue;[\s\S]{0,200}if \(prev\) unlearnRename\([\s\S]{0,120}if \(next\) learnFromRename\(/.test(idx)
      && /const prevNames = getNotesOverlayFile\(\)\.notes\[payload\.eventId\]\?\.speakerNames/.test(idx));
    check('REVIEW-4: only meeting-voices.json is ever compacted',
      /new KeyedStore\(VOICEPRINTS_FILE\)/.test(src('src/main/voiceprintStore.ts')) && /new KeyedStore\(MEETING_VOICES_FILE, true\)/.test(src('src/main/voiceprintStore.ts')));
  }
  const set = src('src/renderer/src/components/SettingsModal.tsx');
  check('AC5/AC6: Settings has the 記住講者的聲音 switch, a Clear-all button and per-person Forget',
    /label="記住講者的聲音"/.test(set) && /window\.ycal\.voiceprintClear\(\)/.test(set) && /window\.ycal\.voiceprintDeletePerson\(/.test(set));
  const cli = src('src/main/cli.ts');
  check('AC6: CLI `ycal voiceprint clear --yes` and `forget <name>`',
    /if \(action === 'clear'\)[\s\S]{0,200}clearAllVoiceprints\(\)/.test(cli) && /if \(action === 'forget'\)[\s\S]{0,300}deleteVoicePerson\(who\)/.test(cli));
  check('samples: the CLI deletes one with a word of its own, so an older app refuses instead of forgetting the person',
    /if \(action === 'forget-sample'\)[\s\S]{0,300}deleteVoiceSample\(who, id\)/.test(cli) && !/flags\.sample/.test(cli));
  const keys = src('src/main/configKeys.ts');
  check('AC5: the setting defaults to off', /key: 'recorderVoiceprint\.enabled',\s*type: 'boolean',\s*default: false,/.test(keys));
  const app = src('src/renderer/src/App.tsx');
  check('AC5: the renderer never writes the setting until the user touches it',
    /\.\.\.\(recorderVoiceprint !== undefined \? \{ recorderVoiceprint \} : \{\}\)/.test(app));
  const mr = src('src/main/meetRecorder.ts');
  check('AC5: post-meet.sh gets YCAL_VOICEPRINT only when diarization runs AND the setting is on',
    /if \(envExtras\.YCAL_DIARIZE_ENABLED === '1' && isVoiceprintEnabled\(\)\) \{/.test(mr)
    && (mr.match(/envExtras\.YCAL_VOICEPRINT = '1'/g) || []).length === 2);
}

// ══ Layer 4 · the real scripts on synthetic audio ════════════════════════
const SR = 16000;
function voice(buf, fromS, toS, { f0, seed, amp = 0.25 }) {
  const r = rng(seed + Math.round(fromS * 1000));
  let t = fromS;
  while (t < toS - 0.12) {
    const dur = Math.min(0.12 + r() * 0.18, toS - t);
    const a = amp * (0.35 + 0.65 * r());
    const n = Math.floor(dur * SR);
    const start = Math.floor(t * SR);
    for (let i = 0; i < n && start + i < buf.length; i++) {
      const env = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
      const x = (start + i) / SR;
      const s = Math.sin(2 * Math.PI * f0 * x) + 0.5 * Math.sin(2 * Math.PI * 2 * f0 * x)
        + 0.25 * Math.sin(2 * Math.PI * 3 * f0 * x);
      buf[start + i] += (a * env * s) / 1.75;
    }
    t += dur + 0.03 + r() * 0.08;
  }
}
function noise(buf, amp, seed) { const r = rng(seed); for (let i = 0; i < buf.length; i++) buf[i] += amp * (2 * r() - 1); }
const track = (s) => new Float32Array(Math.round(s * SR));
function writeRecording(file, channels) {
  const n = channels[0].length;
  const pcm = Buffer.alloc(n * channels.length * 2);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels.length; c++) {
      pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, channels[c][i])) * 32767), (i * channels.length + c) * 2);
    }
  }
  fs.writeFileSync(`${file}.s16`, pcm);
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', String(SR),
    '-ac', String(channels.length), '-i', `${file}.s16`, '-c:a', 'aac', '-b:a', '128k', file]);
  fs.unlinkSync(`${file}.s16`);
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}
const seg = (fromS, toS, text) => ({ offsets: { from: Math.round(fromS * 1000), to: Math.round(toS * 1000) }, text: ` ${text}` });

const WHISPER_STUB = `#!/bin/bash
base=""; prev=""
for a in "$@"; do [[ "$prev" == "-of" ]] && base="$a"; prev="$a"; done
ch="\${base##*.}"
if [[ -f "$STUB_DIR/$ch.json" ]]; then cp "$STUB_DIR/$ch.json" "$base.json"; else echo '{"transcription":[]}' > "$base.json"; fi
`;
const CLAUDE_STUB = `#!/bin/bash
cat > "$STUB_DIR/prompt.txt"
echo "stub note"
`;
const DIARIZE_STUB = `#!/bin/bash
mic=()
case " $* " in *" --room-speakers "*|*" --relabel-playback "*|*" --playback-report "*|*" --owner-online "*) mic=(--mic-turns "$STUB_DIR/mic-turns.json");; esac
exec python3 "$@" --turns "$STUB_DIR/turns.json" \${mic[@]+"\${mic[@]}"}
`;

function runPost({ channels, mic, sys, turns, micTurns = [], env = {}, post = POST_SH, diarize = DIARIZE_PY, keep = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-post-'));
  const stub = path.join(dir, 'stub');
  fs.mkdirSync(stub);
  const exe = (name, body) => { const p = path.join(stub, name); fs.writeFileSync(p, body, { mode: 0o755 }); return p; };
  const audio = path.join(dir, 'meeting.m4a');
  writeRecording(audio, channels);
  fs.writeFileSync(path.join(stub, 'mic.json'), JSON.stringify({ transcription: mic }));
  fs.writeFileSync(path.join(stub, 'sys.json'), JSON.stringify({ transcription: sys }));
  fs.writeFileSync(path.join(stub, 'turns.json'), JSON.stringify(turns));
  fs.writeFileSync(path.join(stub, 'mic-turns.json'), typeof micTurns === 'string' ? micTurns : JSON.stringify(micTurns));
  fs.writeFileSync(path.join(dir, 'meeting.context.json'), JSON.stringify({ me: { name: 'Test User', email: 'user@example.com' } }));
  fs.writeFileSync(path.join(stub, 'model.bin'), 'not a model');
  const full = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('YCAL_'))),
    STUB_DIR: stub,
    YCAL_WHISPER_BIN: exe('whisper-cli', WHISPER_STUB),
    YCAL_CLAUDE_BIN: exe('claude', CLAUDE_STUB),
    YCAL_WHISPER_MODEL: path.join(stub, 'model.bin'),
    YCAL_DIARIZE_ENABLED: '1',
    YCAL_DIARIZE_PY: diarize,
    YCAL_DIARIZE_VENV_PY: exe('venv-python', DIARIZE_STUB),
    ...env,
  };
  const r = spawnSync('/bin/bash', [post, audio, 'Synthetic meeting'], { encoding: 'utf-8', env: full });
  const files = fs.readdirSync(dir).filter((n) => n !== 'stub').sort();
  const out = {
    code: r.status, stderr: r.stderr, files,
    transcript: read(path.join(dir, 'meeting.transcript.txt')),
    speakers: read(path.join(dir, 'meeting.speakers.json')),
    summary: read(path.join(dir, 'meeting.summary.md')),
    prompt: read(path.join(stub, 'prompt.txt')),
    log: read(path.join(dir, 'meeting.speakers.log')),
    removed: fs.existsSync(path.join(dir, 'meeting.removed.txt')) ? read(path.join(dir, 'meeting.removed.txt')) : '',
    voices: (() => { try { return JSON.parse(read(path.join(dir, 'meeting.voices.json'))); } catch { return null; } })(),
    dir, env: full,
  };
  if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

// A remote meeting: two remote voices on the system channel, the owner on the mic.
function remoteMeeting(seedShift = 0) {
  const mic = track(90); const sys = track(90);
  voice(sys, 5, 30, { f0: 220, seed: 1 + seedShift });
  voice(sys, 35, 60, { f0: 330, seed: 2 + seedShift });
  voice(mic, 62, 88, { f0: 140, seed: 3 + seedShift });
  noise(mic, 0.0005, 4); noise(sys, 0.0005, 5);
  return {
    channels: [mic, sys],
    mic: [seg(62, 75, 'owner speaks'), seg(75, 88, 'owner goes on')],
    sys: [seg(5, 17, 'first remote'), seg(17, 30, 'first remote more'), seg(35, 47, 'second remote'), seg(47, 60, 'second remote more')],
    turns: [{ Start: 5, End: 30, Speaker: 0 }, { Start: 35, End: 60, Speaker: 1 }],
  };
}

{
  // AC5: off is byte-identical to the scripts before this feature.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-old-'));
  const show = (rel) => spawnSync('git', ['-C', ROOT, 'show', `${PRE_FEATURE}:${rel}`], { encoding: 'utf-8', maxBuffer: 1 << 26 });
  const oldPost = show('tools/recording/post-meet.sh');
  const oldDiar = show('tools/recording/diarize.py');
  if (oldPost.status !== 0 || oldDiar.status !== 0) {
    check('AC5: pre-feature scripts available from git', false, `git show ${PRE_FEATURE} failed (shallow clone? run git fetch --unshallow)`);
  } else {
    fs.writeFileSync(path.join(tmp, 'post-meet.sh'), oldPost.stdout, { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'diarize.py'), oldDiar.stdout, { mode: 0o755 });
    for (const [name, env] of [['setting off', {}], ['setting off, library env left behind', { YCAL_VOICE_LIBRARY: '/nonexistent' }]]) {
      const m = remoteMeeting();
      const before = runPost({ ...m, post: path.join(tmp, 'post-meet.sh'), diarize: path.join(tmp, 'diarize.py') });
      const after = runPost({ ...m, env });
      const same = ['code', 'transcript', 'speakers', 'summary', 'prompt'].filter((k) => before[k] !== after[k]);
      check(`AC5 (${name}): transcript, speakers.json, summary and the claude prompt are byte-identical to before`,
        before.code === 0 && same.length === 0, `differs: ${same.join(', ')} (exit ${before.code}/${after.code})\n${after.stderr.slice(-600)}`);
      check(`AC5 (${name}): exactly the same files appear (no voices.json)`,
        before.files.join() === after.files.join() && !after.files.some((f) => /voice/.test(f)), `${before.files} vs ${after.files}`);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

{
  // Somebody else in the user's room, others on the line (T-764): the mic is
  // told apart too. The way of being wrong is a colleague's words credited to
  // the user — or, far worse because it is nearly every meeting, a second
  // person invented when the user sits alone.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-room-'));
  const libFile = path.join(dir, 'library.json');
  const teach = runPost({ ...remoteMeeting(), env: (() => { fs.writeFileSync(libFile, JSON.stringify(librarySnapshot(emptyKeyed()))); return { YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: libFile, YCAL_VOICEPRINT_FAKE_EMBED: '1' }; })() });
  const lib = applyKeyedOps(emptyKeyed(), learnOwnerOps(emptyKeyed(), 'meet-1', teach.voices.speakers.Me, T0), T0);
  const env = (library, room = true, playback = false) => {
    fs.writeFileSync(libFile, JSON.stringify(librarySnapshot(library)));
    return { YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: libFile, YCAL_VOICEPRINT_FAKE_EMBED: '1', ...(room ? { YCAL_ROOM_SPEAKERS: '1' } : {}), ...(playback ? { YCAL_RELABEL_PLAYBACK: '1' } : {}) };
  };
  // 5–30 a remote voice, heard again by the mic; 45–65 the user; 70–95 (guest) a colleague beside them.
  const meeting = ({ guest = true, owner = true, micTurns } = {}) => {
    const mic = track(110); const sys = track(110);
    voice(sys, 5, 30, { f0: 220, seed: 21 });
    voice(mic, 5, 30, { f0: 220, seed: 21, amp: 0.02 });
    if (owner) voice(mic, 45, 65, { f0: 140, seed: 22 });
    if (guest) voice(mic, 70, 95, { f0: 260, seed: 23 });
    noise(mic, 0.0005, 24); noise(sys, 0.0005, 25);
    const turns = [{ Start: 5, End: 30, Speaker: 0 }];
    return {
      channels: [mic, sys],
      mic: [seg(6, 28, 'misheard playback words'), ...(owner ? [seg(45, 55, 'owner speaks'), seg(55, 64, 'owner goes on')] : []),
        ...(guest ? [seg(70, 82, 'colleague speaks'), seg(82, 95, 'colleague goes on'), seg(95.1, 97, 'tiny')] : [])],
      sys: [seg(5, 17, 'first remote'), seg(17, 30, 'something else entirely')],
      turns,
      micTurns: micTurns ?? [{ Start: 5, End: 30, Speaker: 0 }, ...(owner ? [{ Start: 45, End: 65, Speaker: 1 }] : []),
        ...(guest ? [{ Start: 70, End: 95, Speaker: 2 }, { Start: 95.2, End: 95.5, Speaker: 2 }] : [])],
    };
  };
  const labelOf = (r, words) => r.transcript.split('\n').find((l) => l.includes(words))?.match(/\] ([^:]+):/)?.[1];

  const on = runPost({ ...meeting(), env: env(lib) });
  check('room: the user stays Me, the colleague beside them becomes Room·1',
    on.code === 0 && labelOf(on, 'owner speaks') === 'Me' && labelOf(on, 'owner goes on') === 'Me'
      && labelOf(on, 'colleague speaks') === 'Room·1' && labelOf(on, 'colleague goes on') === 'Room·1', on.transcript + on.log);
  check('room: a line too short to tell is Unsure, never Me', labelOf(on, 'tiny') === 'Unsure', on.transcript);
  check('room: the loudspeakers heard by the mic go to the remote speaker, not to Me', ['Other', 'SPK1'].includes(labelOf(on, 'misheard playback')), on.transcript);
  {
    // The channels are 5 s apart but the transcript was not aligned: playback
    // at 12 s is the system channel's 17 s — the second remote speaker.
    const f = (n, v) => { const p = path.join(dir, n); fs.writeFileSync(p, v); return p; };
    const wav = path.join(dir, 'mic.wav');
    const pcm = track(110); voice(pcm, 45, 65, { f0: 140, seed: 22 }); voice(pcm, 70, 95, { f0: 260, seed: 23 });
    writeRecording(path.join(dir, 'mic.m4a'), [pcm, track(110)]);
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, 'mic.m4a'), '-af', 'pan=mono|c0=c0', '-ar', '16000', wav]);
    env(lib);
    const line = (from, to, text) => JSON.stringify({ off: from * 1000, dur: (to - from) * 1000, label: 'Me', text });
    const run = (lag) => {
      const r = spawnSync('python3', [DIARIZE_PY, '--audio', wav, '--mic-audio', wav, '--transcript', f('t.txt', ''), '--out', path.join(dir, 'o.txt'),
        '--segments', f('s.jsonl', [line(12, 15, 'played back'), line(46, 60, 'owner'), line(72, 90, 'guest')].join('\n')),
        '--turns', f('sys.json', JSON.stringify([{ Start: 5, End: 16, Speaker: 0 }, { Start: 16.5, End: 30, Speaker: 1 }])),
        '--mic-turns', f('mic.json', JSON.stringify([{ Start: 0.5, End: 25, Speaker: 0 }, { Start: 45, End: 65, Speaker: 1 }, { Start: 70, End: 95, Speaker: 2 }])),
        '--voices-out', path.join(dir, 'v.json'), '--voice-library', libFile, '--voice-mode', 'remote', '--room-speakers', ...lag],
      { encoding: 'utf-8', env: { ...process.env, YCAL_VOICEPRINT_FAKE_EMBED: '1' } });
      return read(path.join(dir, 'o.txt')) + r.stderr;
    };
    const known = run(['--bleed-lag-ms', '5000']);
    check('room: playback is looked up at the bleed lag, not at the transcript\'s own offset', /\] SPK2: played back/.test(known) && /\] Room·1: guest/.test(known), known);
    // Alone at the mic: only the playback line moves; the user talking over
    // the others (voice 1 also under system speech) is still the user.
    // What was online (5 s later on that channel) is what the mic hears at 5–25 s.
    const gone = path.join(dir, 'gone.txt');
    const toWav = (name, pcmTrack) => {
      writeRecording(path.join(dir, `${name}.m4a`), [pcmTrack, track(110)]);
      spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, `${name}.m4a`), '-af', 'pan=mono|c0=c0', '-ar', '16000', path.join(dir, `${name}.wav`)]);
      return path.join(dir, `${name}.wav`);
    };
    const played = track(110); voice(played, 5, 25, { f0: 220, seed: 21 });
    const online = track(110); online.set(played.subarray(0, 105 * SR), 5 * SR);
    const heard = track(110); played.forEach((x, i) => { heard[i] = x * 0.2; });
    voice(heard, 45, 65, { f0: 140, seed: 22 }); voice(heard, 70, 95, { f0: 260, seed: 23 });
    const [onlineWav, heardWav] = [toWav('online', online), toWav('heard', heard)];
    const alone = (sysTurns, extra = [], remote = true) => {
      fs.rmSync(gone, { force: true });
      const args = ['--segments', f('s.jsonl', [line(12, 15, 'played back'), line(46, 60, 'owner'), line(66, 67, 'faint')].join('\n')), ...extra];
      // The remote side's own words over that stretch, unless the case is about them missing.
      const segs = args.lastIndexOf('--segments') + 1;
      if (remote) args[segs] = f('with-remote.jsonl', `${read(args[segs])}\n${JSON.stringify({ off: 10000, dur: 20000, label: 'Other', text: 'their own words' })}`);
      const r = spawnSync('python3', [DIARIZE_PY, '--audio', onlineWav, '--mic-audio', heardWav, '--transcript', f('t.txt', ''), '--out', path.join(dir, 'o.txt'),
        '--turns', f('sys.json', JSON.stringify(sysTurns)),
        '--mic-turns', f('mic.json', JSON.stringify([{ Start: 0.5, End: 25, Speaker: 0 }, { Start: 45, End: 65, Speaker: 1 }])),
        '--voices-out', path.join(dir, 'v.json'), '--voice-library', libFile, '--voice-mode', 'remote', '--bleed-lag-ms', '5000', '--removed-out', gone, ...args],
      { encoding: 'utf-8', env: { ...process.env, YCAL_VOICEPRINT_FAKE_EMBED: '1' } });
      return read(path.join(dir, 'o.txt')) + r.stderr;
    };
    const sys2 = [{ Start: 5, End: 16, Speaker: 0 }, { Start: 16.5, End: 30, Speaker: 1 }];
    const on2 = ['--room-speakers', '--relabel-playback'];
    const lost = () => (fs.existsSync(gone) ? read(gone) : '');
    const solo = alone(sys2, on2);
    check('alone: playback leaves the transcript, everything else stays Me (no Room, no Unsure)',
      !/played back/.test(solo) && /\] Me: owner faint/.test(solo) && !/Room·|\] (Unsure|Me\?):/.test(solo) && /1 of 3 \[Me\] lines are loudspeaker playback/.test(solo), solo);
    check('alone: … and is kept in full beside the recording, with its time, who was playing and how to put it back',
      /^1 lines your microphone picked up/.test(lost()) && /\[00:12\] Me: played back\n +3\.0 s; the voice of SPK2 playing/.test(lost()) && /To put one back/.test(lost()), lost());
    check('alone: the log counts what was taken out', /1 lines are the loudspeakers beyond doubt → taken out \(0 of them were \[Me\?\]\)/.test(solo), solo);
    {
      // The merge's own [Me?] marks: the proven one goes, the user's words stay.
      const marks = f('marks.jsonl', [line(12, 15, 'marked playback').replace('"Me"', '"Me?"'), line(47, 50, 'marked but mine').replace('"Me"', '"Me?"'), line(52, 60, 'owner')].join('\n'));
      const m = alone(sys2, [...on2, '--segments', marks]);
      check('alone: a line the merge marked Me? goes when it is proven, stays when it is not', !/marked playback/.test(m) && /\] Me\?: marked but mine/.test(m) && /\] Me\?: marked playback/.test(lost()), m + lost());
      const off = alone(sys2, ['--room-speakers', '--segments', marks]);
      check('alone: switched off, a marked line stays marked and no file appears', /\] Me\?: marked playback/.test(off) && lost() === '', off);
      const noFile = alone(sys2, [...on2, '--removed-out', path.join(dir, 'no-such-folder', 'x.txt')]);
      check('alone: the lines cannot be kept on disk — none is taken out', /\] Me\?: played back/.test(noFile) && /could not keep the 1 loudspeaker lines on disk/.test(noFile), noFile);
      // Another voice was playing than the one the mic heard.
      const other = track(110); voice(other, 10, 30, { f0: 180, seed: 31 });
      const wrong = alone(sys2, [...on2, '--audio', toWav('other', other)]);
      check('alone: not the voice that was playing at that moment — kept as Me?', /\] Me\?: played back/.test(wrong) && lost() === '' && /not clearly the voice online|1 may be you/.test(wrong), wrong);
      const hush = alone(sys2, [...on2, '--audio', toWav('hush', track(110))]);
      check('alone: a sound nothing online explains — kept as Me?', /\] Me\?: played back/.test(hush) && lost() === '', hush);
      const unheard = alone(sys2, on2, false);
      check('alone: the remote side has no words written down there — kept as Me?, or nobody would have them',
        /\] Me\?: played back/.test(unheard) && lost() === '' && /1 not written down for the remote side/.test(unheard), unheard);
      // 6 s of a voice under the others: too little to say it is not the user.
      const some = f('some.json', JSON.stringify([{ Start: 0.5, End: 13, Speaker: 0 }, { Start: 13, End: 19, Speaker: 2 }, { Start: 19, End: 25, Speaker: 0 }, { Start: 45, End: 65, Speaker: 1 }]));
      const unsure = alone(sys2, [...on2, '--mic-turns', some, '--segments', f('some.jsonl', [line(12, 15, 'marked').replace('"Me"', '"Me?"'), line(46, 60, 'owner')].join('\n'))]);
      check('alone: a voice with too little speech to compare with the user keeps the line it is in',
        /voice 2: too little of it is clear/.test(unsure) && /\] Me\?: marked/.test(unsure) && /1 another voice in it/.test(unsure), unsure);
      // Somebody else in the room too: the same proof, and the report shows it.
      const three = f('three.json', JSON.stringify([{ Start: 0.5, End: 25, Speaker: 0 }, { Start: 45, End: 65, Speaker: 1 }, { Start: 70, End: 95, Speaker: 2 }]));
      const roomSegs = f('room.jsonl', [line(12, 15, 'played back'), line(46, 60, 'owner'), line(72, 90, 'guest')].join('\n'));
      const rep2 = path.join(dir, 'report2.json');
      const withGuest = alone(sys2, [...on2, '--mic-turns', three, '--segments', roomSegs]);
      check('room: playback leaves the transcript with a colleague there too', /\] Me: owner/.test(withGuest) && /\] Room·1: guest/.test(withGuest) && !/played back/.test(withGuest) && /Me: played back/.test(lost()), withGuest);
      alone(sys2, ['--room-speakers', '--playback-report', rep2, '--mic-turns', three, '--segments', roomSegs]);
      const r2 = JSON.parse(read(rep2));
      check('room: … and check-playback lists it', eq(r2.lines.map((l) => [l.text, l.was, l.remove]), [['played back', 'Me', true]]) && r2.me === 2 && lost() === '', JSON.stringify(r2));

      // prove_playback by itself, with an embedder that is exact: the share of
      // each of two tones. 440 Hz is played online 3 s later, 880 Hz is the user.
      const py = `
import json, sys, numpy as np
sys.path.insert(0, sys.argv[1])
import voiceprint as v
SR = v.SR
t = np.arange(60 * SR) / SR
tone = lambda f, a, b, amp: np.where((t >= a) & (t < b), amp * np.sin(2 * np.pi * f * t), 0)
def embed(x):
    p = lambda f: abs(np.dot(x, np.exp(-2j * np.pi * f * np.arange(len(x)) / SR))) ** 2 / len(x)
    return [float(p(440)), float(p(880))] if len(x) > SR // 2 else []
online = tone(440, 13, 28, .5).astype(np.float32)
def ask(mic, lines, turns={0: [(10, 25)]}, foreign=(), sys_turns=[(13, 28)]):
    mic = (mic + 1e-4 * np.random.default_rng(1).standard_normal(len(t))).astype(np.float32)
    return [h["why"] for h in v.prove_playback(lines, mic=mic, online=online, lag_s=3.0, mic_turns=turns, sys_turns=sys_turns,
                                               foreign=foreign, prints=[[0.0, 1.0]], embed=embed, th=json.loads(sys.argv[2]))]
echo = tone(440, 10, 25, .1)
hole = echo - tone(440, 17, 18, .1)
print(json.dumps({
  "clean": ask(echo, [(10, 25), (12, 13.6)]),
  "short": ask(echo, [(12, 13.4)]),
  "second": ask(hole + tone(880, 17, 18, .1), [(10, 25)]),
  "tail": ask(tone(440, 10, 24, .1) + tone(880, 24, 25, .1), [(10, 25)]),
  "user": ask(tone(880, 10, 25, .1), [(10, 25)]),
  "otherVoice": ask(echo, [(10, 25)], turns={0: [(10, 24)], 1: [(24, 25)]}, foreign=[1]),
  "notOnline": ask(echo + tone(440, 25, 25.9, .1), [(10.5, 25.9)], turns={0: [(10, 25.9)]}),
  "uncovered": ask(echo, [(10, 25)], sys_turns=[(13, 25)]),
  "noSpeech": ask(echo, [(30, 33)]),
  "quiet": ask(tone(440, 10, 25, 1e-5), [(10, 25)]),
  "word": ask(echo + tone(880, 17, 17.3, .05), [(10, 25), (16, 20)]),
  "pause": ask(hole + tone(880, 17.2, 17.5, .1), [(10, 25)]),
  "under": ask(echo + tone(880, 10, 25, .03), [(10, 25)]),
  "colleague": ask(echo + tone(660, 10, 25, .1), [(10, 25)]) + ask(echo + tone(660, 17, 18, .05), [(10, 25)]),
  "faint": ask(echo * .01 + tone(880, 17, 18, .001), [(10, 25)]),
}))`;
      const r = spawnSync('python3', ['-c', py, path.dirname(VOICEPRINT_PY), JSON.stringify(VOICE_THRESHOLDS)], { encoding: 'utf-8' });
      const why = JSON.parse(r.stdout || '{}');
      const is = (name, k, want) => check(`proof: ${name}`, eq(why[k], want), `${JSON.stringify(why[k])} ${r.stderr}`);
      is('a line that is what was playing is proven, long or 1.6 s', 'clean', [null, null]);
      is('under 1.5 s is not asked', 'short', ['too short']);
      is('one second of the user inside 15 s of playback keeps the line', 'second', ['a piece of it may be somebody else']);
      is('… and at its end', 'tail', ['a piece of it may be somebody else']);
      is('the user talking over the others keeps the line', 'user', ['may be you']);
      // Each number by itself: vectors handed in, [mic, online] per call; the user is [0, 1, 0].
      const only = (name, m, o, want) => {
        const code = py.slice(0, py.indexOf('online = tone')) + `
m, o = json.loads(sys.argv[3])
sound = (tone(440, 5, 20, .1) + 1e-3 * np.random.default_rng(1).standard_normal(len(t))).astype(np.float32)
calls = iter(range(10 ** 6))
print(json.dumps(v.prove_playback([(10, 11.5)], mic=sound, online=sound, lag_s=0.0, mic_turns={0: [(5, 20)]}, sys_turns=[(5, 20)], foreign=[],
      prints=[[0.0, 1.0, 0.0]], embed=lambda x: (m if (k := next(calls)) % 2 == 0 else o)[min(k // 2, 1)], th=json.loads(sys.argv[2]))[0]["why"]))`;
        const got = spawnSync('python3', ['-c', code, path.dirname(VOICEPRINT_PY), JSON.stringify(VOICE_THRESHOLDS), JSON.stringify([m, o])], { encoding: 'utf-8' });
        check(`proof: ${name}`, eq(JSON.parse(got.stdout || '"?"'), want), got.stdout + got.stderr);
      };
      const at = (deg) => [Math.cos((deg * Math.PI) / 180), 0, Math.sin((deg * Math.PI) / 180)];
      const you = (share) => [Math.sqrt(1 - share * share), share, 0];
      only('0.50 alike passes', [at(0), at(0)], [at(60), at(60)], null);
      only('0.42 alike is not clearly the voice online', [at(0), at(0)], [at(65), at(65)], 'not clearly the voice online');
      only('0.55 like the user keeps it, however alike the online voice is', [you(0.55), you(0.55)], [you(0.55), you(0.55)], 'may be you');
      only('closer to the user than to what was online keeps it', [you(0.48), you(0.48)], [at(59), at(59)], 'may be you');
      only('a piece only 0.34 alike keeps it', [at(0), at(0)], [at(30), at(70)], 'a piece of it may be somebody else');
      only('a piece 0.42 alike but 0.40 the user keeps it', [at(0), you(0.4)], [at(30), at(62.7)], 'a piece of it may be somebody else');
      is('a second under a voice that is not the loudspeakers keeps it', 'otherVoice', ['another voice in it']);
      is('a sound that was not online keeps it', 'notOnline', ['a sound that was not online']);
      is('speech with nobody speaking online under it keeps it', 'uncovered', ['not all of it under speech online']);
      is('no speech at all: not asked', 'noSpeech', ['too short']);
      is('hardly any sound: not asked', 'quiet', ['too quiet to tell']);
      // The test that does not go by voices: what the loudspeakers can't account for.
      const more = 'more on the mic than the loudspeakers';
      is('0.3 s of the user at half the level of the playback keeps the line', 'word', [more, more]);
      is('… and 0.3 s in a pause of it', 'pause', [more]);
      is('… and the user all through it at a third of its level', 'under', [more]);
      is('somebody else in the room over it, whose voice nobody knows, keeps it', 'colleague', [more, more]);
      is('… on a mic 40 dB down too', 'faint', [more]);
    }
    // Everything the user says lies under the others' speech, and long enough to hear whose voice it is.
    const all = [...sys2, { Start: 49, End: 75, Speaker: 0 }];
    const over = alone(all, on2);
    const cover = (r, v) => Number(new RegExp(`voice ${v}: [\\d.]+ s, (\\d+)% under system speech`).exec(r)?.[1]);
    check('alone: the user talking over the others all along is never called playback',
      cover(over, 1) >= 90 && /voice 1: .*owner score 0\.[5-9]\d* → unknown|voice 1: .*owner score 1\.00 → unknown/.test(over) && /\] Me: owner faint/.test(over), over);
    // The same with 6 s of it: too little to compare, so nothing is moved on that voice.
    const few = f('few.json', JSON.stringify([{ Start: 0.5, End: 25, Speaker: 0 }, { Start: 45, End: 51, Speaker: 1 }]));
    const brief = alone(all, [...on2, '--mic-turns', few, '--segments', f('few.jsonl', [line(12, 15, 'played back'), line(46, 50, 'owner')].join('\n'))]);
    check('alone: a voice under the others with too little speech to compare with the user is left alone',
      cover(brief, 1) >= 90 && /voice 1: too little of it is clear/.test(brief) && /\] Me: owner/.test(brief) && /\] Me\?: played back/.test(brief) && lost() === '', brief);
    // The lag was not measured: the offset the transcript was aligned by is no stand-in for it.
    const noLag = (() => { const r = spawnSync('python3', [DIARIZE_PY, '--audio', wav, '--mic-audio', wav, '--transcript', f('t.txt', ''), '--out', path.join(dir, 'o.txt'),
      '--segments', f('s.jsonl', [line(12, 15, 'played back'), line(46, 60, 'owner')].join('\n')), '--turns', f('sys.json', JSON.stringify(sys2)),
      '--mic-turns', f('mic.json', JSON.stringify([{ Start: 0.5, End: 25, Speaker: 0 }, { Start: 45, End: 65, Speaker: 1 }])),
      '--voices-out', path.join(dir, 'v.json'), '--voice-library', libFile, '--voice-mode', 'remote', '--sys-offset-ms', '5000', ...on2], { encoding: 'utf-8', env: { ...process.env, YCAL_VOICEPRINT_FAKE_EMBED: '1' } }); return read(path.join(dir, 'o.txt')) + r.stderr; })();
    check('alone: the lag not measured, only an alignment offset — no line moves', /\] Me: played back owner/.test(noLag) && /voice 0: .*→ echo/.test(noLag) && /channel lag not measured/.test(noLag), noLag);
    check('alone: the user not clearly recognised on this mic — no line of the recording is taken out',
      /your voice was not clearly recognised in this recording \(best 0\.\d\d\) — no line is taken out/.test(brief) && /1 your voice was not recognised/.test(brief), brief);
    // Under the playback voice, but nobody online within 2 s (sys 5–14 and 20–30 = mic 0–9 and 15–25).
    const empty = alone([{ Start: 5, End: 14, Speaker: 0 }, { Start: 20, End: 30, Speaker: 1 }], [...on2, '--segments', f('gap.jsonl', [line(11.5, 14, 'into the gap'), line(18, 21, 'played back'), line(46, 60, 'owner')].join('\n'))]);
    check('alone: nobody online at that moment — the line stays Me, never Other', /\] Me: into the gap/.test(empty) && !/\] Other/.test(empty) && /1 with no remote speaker/.test(empty) && !/into the gap/.test(lost()), empty);
    // The model put one sentence of the user's under the playback voice.
    const mixed = track(110);
    voice(mixed, 5, 25, { f0: 220, seed: 21, amp: 0.05 }); mixed.fill(0, 12 * SR, 15 * SR); voice(mixed, 12, 15, { f0: 140, seed: 22 }); voice(mixed, 45, 65, { f0: 140, seed: 22 });
    writeRecording(path.join(dir, 'mixed.m4a'), [mixed, track(110)]);
    const mixedWav = path.join(dir, 'mixed.wav');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, 'mixed.m4a'), '-af', 'pan=mono|c0=c0', '-ar', '16000', mixedWav]);
    const own = alone(sys2, [...on2, '--mic-audio', mixedWav]);
    const yes = alone(sys2, [...on2, '--mic-audio', mixedWav, '--segments', f('yes.jsonl', [line(13, 14, 'yes'), line(20, 23, 'played back'), line(46, 60, 'owner')].join('\n'))]);
    check('alone: a one-second "yes" of the user under a playback voice stays Me', /\] Me: yes/.test(yes) && !/yes/.test(lost()), yes);
    check('alone: a line under a playback voice that itself sounds like the user stays Me',
      /\] Me: played back/.test(own) && /kept as \[Me\]: 1 sound like the owner/.test(own), own);
    // Whisper ran one line on for 20 s: the loudspeakers for 15, then the user.
    const late = track(110);
    voice(late, 5, 20, { f0: 220, seed: 21, amp: 0.05 }); voice(late, 20, 25, { f0: 140, seed: 22 }); voice(late, 45, 65, { f0: 140, seed: 22 });
    writeRecording(path.join(dir, 'late.m4a'), [late, track(110)]);
    const lateWav = path.join(dir, 'late.wav');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, 'late.m4a'), '-af', 'pan=mono|c0=c0', '-ar', '16000', lateWav]);
    const tail = (to) => alone(sys2, [...on2, '--mic-audio', lateWav, '--segments', f('late.jsonl', [line(5, to, 'ran on'), line(46, 60, 'owner')].join('\n'))]);
    check('alone: a long line under a playback voice stays Me when the user is only heard at its end',
      /\] Me: ran on/.test(tail(25)) && /1 sound like the owner/.test(tail(25)), tail(25));
    check('alone: … and goes when they are not in it', !/ran on/.test(tail(20)) && /Me: ran on/.test(lost()), tail(20));
    // One line that runs on 25 s after the user stopped: the sample is the speech.
    const long = f('long.jsonl', line(46, 90, 'a line that runs on'));
    const secs = (extra) => { alone(sys2, ['--segments', long, ...extra]); return JSON.parse(read(path.join(dir, 'v.json'))).speakers.Me?.secs; };
    const [tight, loose] = [secs(['--room-speakers']), secs([])];
    check('owner print: the sample is made of speech, not of the silence whisper\'s lines run over', tight > 17 && tight <= 19.1 && loose > 40, `${tight} / ${loose}`);
    const off = alone(sys2);
    check('alone: switched off, the playback line stays Me', /\] Me: played back owner faint/.test(off), off);
    const voicesOf = (extra) => { alone(sys2, extra); return read(path.join(dir, 'v.json')); };
    check('alone: the owner\'s sample is the same whether playback is relabelled or not', voicesOf(['--room-speakers']) === voicesOf(on2));
    // The report: the same lines and labels as the relabelling gives, with
    // nothing relabelled; a line under 1.5 s is said to be unchecked.
    const rep = path.join(dir, 'report.json');
    const short = f('short.jsonl', [line(12, 15, 'played back'), line(20, 21, 'brief'), line(46, 60, 'owner'),
      JSON.stringify({ off: 17500, dur: 3000, label: 'Other', text: 'said online' })].join('\n'));
    const report = (extra) => { const text = alone(sys2, ['--segments', short, '--playback-report', rep, ...extra], false); return { text, r: JSON.parse(read(rep)) }; };
    const dry = report(['--room-speakers']);
    check('report: lists the lines, changes none', /\] Me: played back/.test(dry.text) && !/SPK\d: (played back|brief)/.test(dry.text) && dry.r.me === 3
      && dry.r.lines.map((l) => `${l.text}→${l.to} ${l.keep}`).join() === 'played back→SPK2 null,brief→SPK2 short' && dry.r.lines[0].remove && dry.r.lines[0].was === 'Me' && lost() === '', JSON.stringify(dry.r) + dry.text);
    check('report: a line too short to check says so, a longer one has its likeness', dry.r.lines[1].like === null && dry.r.lines[0].like < 0.5, JSON.stringify(dry.r));
    check('report: what was said online at that moment', dry.r.lines[0].remote === 'said online', JSON.stringify(dry.r));
    check('report: the same with relabelling on, and without the room setting', eq(report(on2).r, dry.r) && eq(report([]).r, dry.r));
    const kept = (alone(sys2, ['--room-speakers', '--playback-report', rep, '--mic-audio', mixedWav]), JSON.parse(read(rep)));
    check('report: a line that sounds like the user is listed as staying Me', kept.lines[0].keep === 'own' && kept.lines[0].like >= 0.5, JSON.stringify(kept));
    const c = sortPlaybackLines(dry.r);
    const md = renderPlaybackCheck('Weekly', c, new Map([['SPK2', 'Pat | Example']]));
    const said = [{ id: 'sp-spk1', label: 'SPK1', name: 'Guess One' }, { id: 'sp-spk2', label: 'SPK2', name: 'Guess Two' }];
    check('report: a name the user gave in Notes beats the guessed one', eq([...namesByLabel(said, { 'sp-spk2': 'Pat Example' })], [['SPK1', 'Guess One'], ['SPK2', 'Pat Example']])
      && /namesByLabel\(note\?\.speakers \?\? \[\], got\.eventId \? getNotesOverlayFile\(\)/.test(src('src/main/cli.ts')));
    check('report: a likely line that is not proven is listed as becoming Me?', /## Would become Me\? \(1\)[\s\S]*played back/.test(renderPlaybackCheck('W', sortPlaybackLines({ ...dry.r, lines: dry.r.lines.map((l) => ({ ...l, remove: false })) }))));
    check('report: worded as a list, the unchecked lines apart', /1 would be taken out of the transcript, 0 of the 3 "Me" lines would become "Me\?"\. Nothing was changed/.test(md) && /## Would be taken out \(1\)[\s\S]*\| 00:12 \| played back \| Pat \\\| Example \(SPK2\) \| said online \|[\s\S]*## Stays Me, not checked \(1\)[\s\S]*\| 00:20 \| brief/.test(md), md);
    const unknown = run([]);
    check('room: with no known lag, playback names no remote speaker', /\] Other: played back/.test(unknown) && /\] Room·1: guest/.test(unknown), unknown);
  }
  check('room: no line is lost or reworded', ['misheard playback words', 'owner speaks', 'owner goes on', 'colleague speaks', 'colleague goes on', 'tiny', 'first remote', 'something else entirely'].every((w) => on.transcript.includes(w)));
  check('room: speakers.log has each voice, the line counts and the Unsure threshold',
    /room speakers: voice 2: .* → room/.test(on.log) && /5 \[Me\] lines|6 \[Me\] lines/.test(on.log) && /Unsure: 1 lines with under 0\.5 s of speech/.test(on.log), on.log);
  check('room: the colleague gets a vector to learn a name from, and the owner print only hears the owner',
    on.voices?.speakers['Room·1']?.v.length === 192 && on.voices.speakers.Me.secs <= 20.5, JSON.stringify(on.voices && Object.fromEntries(Object.entries(on.voices.speakers).map(([k, v]) => [k, v.secs]))));
  check('room: the summary is told who Room·n and Unsure are', /Note on \[Room·n\] and \[Unsure\] lines/.test(on.prompt));
  const named = applyKeyedOps(lib, learnOps(lib, 'Gina Example', 'meet-1', 'Room·1', on.voices.speakers['Room·1'], T0), T0);
  const next = runPost({ ...meeting(), env: env(named) });
  check('room: once named, the colleague is recognised in the next meeting',
    next.voices?.matches['Room·1']?.status === 'auto' && /- \[Room·1\] — Gina Example/.test(next.prompt), JSON.stringify(next.voices?.matches));

  // Everything below must read exactly as with the switch off.
  const same = (name, m, library, why, { sample = 'same' } = {}) => {
    const off = runPost({ ...m, env: env(library, false) });
    const got = runPost({ ...m, env: env(library) });
    const diff = ['code', 'transcript', 'speakers', 'summary', 'prompt'].filter((k) => off[k] !== got[k]);
    check(`room: ${name} — identical to the switch off`, off.code === 0 && !diff.length && why.test(got.log)
      && (sample === 'any' ? true : sample === 'speech only' ? got.voices.speakers.Me.secs <= off.voices.speakers.Me.secs : JSON.stringify(off.voices) === JSON.stringify(got.voices)),
      `differs: ${diff} ${got.transcript}${got.log}`);
  };
  // …except a line that is the loudspeakers beyond doubt, which leaves the transcript.
  const onlyPlayback = (name, m, why) => {
    const off = runPost({ ...m, env: env(lib, false) });
    const got = runPost({ ...m, env: env(lib, true, true) });
    const words = (r) => r.transcript.split('\n').flatMap((l) => { const x = l.match(/\] ([^:]+): (.*)/); return x ? x[2].split(' ').map((w) => `${x[1]}:${w}`) : []; }).sort().join();
    check(`room: ${name} — only the playback line changes`,
      off.code === 0 && got.code === 0 && labelOf(off, 'misheard playback') === 'Me' && labelOf(got, 'misheard playback') === undefined && why.test(got.log)
        && /\[00:06\] Me: misheard playback words/.test(got.removed) && off.removed === ''
        && /^\[loudspeaker lines left out: 1 — kept in meeting\.removed\.txt on the Mac that recorded this\]\n\[00:05\]/.test(got.transcript)
        && /^> Loudspeaker lines left out: 1 — kept in meeting\.removed\.txt on the Mac that recorded this\.\n\n/.test(got.summary) && /written by the recorder, not said by anybody/.test(got.prompt)
        && !/left out/.test(off.transcript + off.summary)
        && words(got) === words({ transcript: off.transcript.replace('Me: misheard playback words', 'Me: ') }).split(',').filter((w) => w !== 'Me:').join(), got.transcript + off.transcript + got.log);
  };
  // Relabelling is its own switch, off by default: then not a word of the
  // transcript differs from the one without this step.
  same('the user alone, relabelling playback off', meeting({ guest: false }), lib, /loudspeaker playback — left as \[Me\], relabelling is switched off/, { sample: 'speech only' });
  same('owner never recognised, relabelling playback off', meeting({ owner: false }), lib, /left as \[Me\]/, { sample: 'any' });
  {
    const m = meeting();
    const off = runPost({ ...m, env: env(lib, false) });
    const got = runPost({ ...m, env: env(lib, false, true) });
    check('room: only relabelling playback on — the colleague is not told apart, playback still goes',
      got.code === 0 && (/misheard playback words/.test(got.removed) && labelOf(got, 'misheard playback') === undefined && labelOf(got, 'colleague speaks') === 'Me' && !/Room·|Unsure/.test(got.transcript)), got.transcript + got.log);
  }
  {
    // Reprocess that fails before there is a new transcript: the old one still
    // lacks those lines, so the file that has them must stay.
    const m = meeting({ guest: false });
    const first = runPost({ ...m, env: env(lib, true, true), keep: true });
    const broken = path.join(first.dir, 'stub', 'broken');
    fs.writeFileSync(broken, '#!/bin/bash\nexit 1\n', { mode: 0o755 });
    const again = (extra) => spawnSync('/bin/bash', [POST_SH, path.join(first.dir, 'meeting.m4a'), 'Synthetic meeting'], { encoding: 'utf-8', env: { ...first.env, ...extra } });
    const left = () => ({ t: read(path.join(first.dir, 'meeting.transcript.txt')), r: fs.existsSync(path.join(first.dir, 'meeting.removed.txt')) ? read(path.join(first.dir, 'meeting.removed.txt')) : '' });
    const failed = again({ YCAL_WHISPER_BIN: broken });
    check('removed: a reprocess that fails keeps the lines of the run before', failed.status !== 0 && /misheard playback words/.test(first.removed)
      && left().t === first.transcript && left().r === first.removed, `${failed.status} ${JSON.stringify(left())}`);
    const off = again({ YCAL_RELABEL_PLAYBACK: '' });
    check('removed: reprocessed with the switch off, every line is back and the file is gone', off.status === 0 && /misheard playback words/.test(left().t) && left().r === '', `${off.status} ${JSON.stringify(left())}`);
    fs.rmSync(first.dir, { recursive: true, force: true });
  }
  {
    // The line that says lines are missing is nobody's words, wherever it stands.
    const mark = `${REMOVED_LINES_MARK}2 — kept in a.removed.txt on the Mac that recorded this]`;
    const part = transcriptPart(`${mark}\n[00:05] Me: two\n`, 600, false, (x) => x);
    const got = parseTranscript(`${mark}\n[00:01] Me: one\n${part.join('\n')}\n`);
    check('removed: Notes and a merge keep the marker out of what was said', eq(got.lines.map((l) => [l.t, l.text]), [[1, 'one'], [605, 'two']]) && part[0] === mark, JSON.stringify([got, part]));
    check('removed: the script, diarize.py and the app mean the same marker', src('tools/recording/post-meet.sh').includes(`REMOVED_LINES_MARK='${REMOVED_LINES_MARK}'`)
      && src('tools/recording/diarize.py').includes(`f"${REMOVED_LINES_MARK}{`) && REMOVED_LINES_NOTICE === REMOVED_LINES_MARK.replace('[l', '> L'));
  }
  {
    // Notes says so on every Mac, from the transcript alone; a merged one has a line per recording.
    const line = (n, f) => `${REMOVED_LINES_MARK}${n} — kept in ${f}.removed.txt on the Mac that recorded this]`;
    const got = removedLinesIn(`${line(2, 'a on b')}\n[00:01] Me: one\n[gap 10:00–10:05]\n${line(1, 'c')}\r\n[10:01] Me: ${line(9, 'said')}\n`);
    check('removed: Notes counts them, per recording', eq(got, [{ count: 2, file: 'a on b.removed.txt' }, { count: 1, file: 'c.removed.txt' }]) && eq(removedLinesIn('[00:01] Me: one\n'), []), JSON.stringify(got));
    check('removed: nothing that goes along with a shared note names the Mac', !/ComputerName|mac-name|mac_name/.test(src('tools/recording/post-meet.sh') + src('tools/recording/diarize.py')));
    check('removed: the note carries it to the window', /linesLeftOut = removedLinesIn\(transcript/.test(src('src/main/notesStore.ts')) && /base\.linesLeftOut/.test(src('src/renderer/src/components/NotesView.tsx')));
  }
  onlyPlayback('the user alone (with loudspeakers)', meeting({ guest: false }), /nobody else heard in the room/);
  onlyPlayback('the user split over two voices by the model', meeting({ guest: false, micTurns: [{ Start: 5, End: 30, Speaker: 0 }, { Start: 45, End: 55, Speaker: 1 }, { Start: 55, End: 65, Speaker: 2 }] }), /nobody else heard in the room/);
  {
    const m = meeting({ owner: false });
    const [off, got] = [runPost({ ...m, env: env(lib, false) }), runPost({ ...m, env: env(lib, true, true) })];
    check('room: a voice in the room but the owner never recognised — playback is only marked, nothing taken out',
      got.code === 0 && got.transcript === off.transcript.replace('Me: misheard playback words', 'Me?: misheard playback words') && got.removed === '' && /the owner's was not recognised/.test(got.log), got.transcript + got.log);
  }
  same('no print of the owner yet', meeting(), emptyKeyed(), /no print of the owner/, { sample: 'speech only' });
  same('the mic cannot be diarized', meeting({ micTurns: 'not json' }), lib, /failed, nothing changed/);

  // The system kills the process while it reads the mic (memory): the mic
  // turns are a pipe nobody writes to, so it hangs there until it is killed.
  {
    const slow = path.join(dir, 'slow-python');
    fs.writeFileSync(slow, `#!/bin/bash
out=""; prev=""; for a in "$@"; do [[ "$prev" == "--out" ]] && out="$a"; prev="$a"; done
mkfifo "$STUB_DIR/pipe"
python3 "$@" --turns "$STUB_DIR/turns.json" --mic-turns "$STUB_DIR/pipe" & pid=$!
for i in $(seq 200); do [[ -s "$out" ]] && break; sleep 0.05; done
kill -9 $pid; wait $pid
`, { mode: 0o755 });
    const m = meeting();
    const killed = runPost({ ...m, env: { ...env(lib), YCAL_DIARIZE_VENV_PY: slow } });
    const plain = runPost({ ...m, env: env(lib, false) });
    check('room: killed while reading the mic — the transcript is the one without this step, remote speakers named',
      killed.code === 0 && killed.transcript === plain.transcript && /SPK1/.test(killed.transcript) && /cut short \(exit 137\)/.test(killed.log) && /"diarization": "ok"/.test(killed.speakers), killed.transcript + killed.log + killed.stderr.slice(-300));
  }

  // The owner print: a sample that does not sound like it is not added.
  {
    const three = ['a', 'b', 'c'].reduce((l, id) => applyKeyedOps(l, learnOwnerOps(l, `meet-${id}`, teach.voices.speakers.Me, T0), T0), emptyKeyed());
    const stranger = (library) => { const m = remoteMeeting(); const mic = track(90); voice(mic, 62, 88, { f0: 320, seed: 9 }); noise(mic, 0.0005, 4); return runPost({ ...m, channels: [mic, m.channels[1]], env: env(library, false) }); };
    const no = stranger(three);
    check('owner print: a [Me] voice unlike three stored samples is not kept, and the log says so',
      no.code === 0 && no.voices && !no.voices.speakers.Me && /not kept as a sample of the owner/.test(no.stderr), no.stderr.slice(-500));
    check('owner print: what was refused is handed on, for `voiceprint samples` to show', no.voices.refused?.Me.like < 0.5 && no.voices.refused.Me.secs > 8 && !JSON.stringify(no.voices.refused).includes('"v"'), JSON.stringify(no.voices.refused));
    check('owner print: the transcript is the same either way', no.transcript === stranger(emptyKeyed()).transcript);
    check('owner print: with fewer than three samples every one is kept (a bad first one must not lock the real voice out)', !!stranger(lib).voices?.speakers.Me);
    check('owner print: the user\'s own voice is still added', !!runPost({ ...remoteMeeting(), env: env(three, false) }).voices?.speakers.Me);
  }

  // Switch off = the scripts as they were before it existed.
  const old = path.join(dir, 'old');
  fs.mkdirSync(old);
  let have = true;
  for (const f of ['post-meet.sh', 'diarize.py', 'voiceprint.py']) {
    const r = spawnSync('git', ['-C', ROOT, 'show', `${PRE_ROOM}:tools/recording/${f}`], { encoding: 'utf-8', maxBuffer: 1 << 26 });
    have &&= r.status === 0;
    fs.writeFileSync(path.join(old, f), r.stdout, { mode: 0o755 });
  }
  const was = have && runPost({ ...meeting(), env: env(lib, false), post: path.join(old, 'post-meet.sh'), diarize: path.join(old, 'diarize.py') });
  const off = runPost({ ...meeting(), env: env(lib, false) });
  const diff = was ? ['code', 'transcript', 'speakers', 'log', 'summary', 'prompt'].filter((k) => was[k] !== off[k]) : ['git show failed'];
  check('room: switched off, every output is byte-identical to the scripts before it', !diff.length && JSON.stringify(was.voices) === JSON.stringify(off.voices), `differs: ${diff}`);

  // Labels elsewhere.
  const CR = await bundle('src/shared/continuousRecording.ts');
  check('room: merged recordings keep each one\'s Room·1 apart', CR.namespaceSpeaker('Room·1: hi', 2) === 'S2·Room·1: hi' && CR.namespaceSpeaker('Me: hi', 2) === 'Me: hi' && CR.namespaceSpeaker('Unsure: hi', 2) === 'Unsure: hi');
  check('room: placeholder names are never learned as people', ['Room 1', 'Room·2', 'Unsure'].every(VP.isDefaultSpeakerName) && !VP.isDefaultSpeakerName('Roomy'));
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // The meeting room's own device is in the call too, so the user comes back on
  // the system channel and is one of the [SPKn] there. The way of being wrong
  // that matters is somebody else's words credited to the user; then the whole
  // meeting must stay as it is.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-owner-'));
  const libFile = path.join(dir, 'library.json');
  const setLib = (library) => fs.writeFileSync(libFile, JSON.stringify(librarySnapshot(library)));
  setLib(emptyKeyed());
  const teach = runPost({ ...remoteMeeting(), env: { YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: libFile, YCAL_VOICEPRINT_FAKE_EMBED: '1' } });
  const taught = (ids) => ids.reduce((l, id) => applyKeyedOps(l, learnOwnerOps(l, `meet-${id}`, teach.voices.speakers.Me, T0), T0), emptyKeyed());
  const lib = taught(['a', 'b', 'c']);
  // Voices by carrier: the user 140, a colleague beside them 260, somebody far away 220.
  // The room's device passes the user on sounding different (180): not their print.
  const USER = 140, COLLEAGUE = 260, FAR = 220;
  const viaRoom = { [USER]: 180, [COLLEAGUE]: 300, [FAR]: FAR };
  // who: [from, to, carrier, SPK channel online]; the mic hears all of it, the far one faintly.
  const scene = [[5, 25, FAR, 0], [30, 50, USER, 1], [55, 75, COLLEAGUE, 2], [80, 95, USER, 1]];
  const LEN = 110;
  const meeting = ({ who = scene, online = who, micTurns, turns } = {}) => {
    const mic = track(LEN); const sys = track(LEN);
    who.forEach(([a, b, f0], i) => voice(mic, a, b, { f0, seed: 40 + i, amp: f0 === FAR ? 0.02 : 0.1 }));
    online.forEach(([a, b, f0], i) => voice(sys, a, b, { f0: viaRoom[f0], seed: 40 + i }));
    noise(mic, 0.0005, 24); noise(sys, 0.0005, 25);
    const chan = [...new Set(who.map((w) => w[2]))];
    return {
      channels: [mic, sys],
      turns: turns ?? online.map(([Start, End, , Speaker]) => ({ Start, End, Speaker })),
      micTurns: micTurns ?? who.map(([Start, End, f0]) => ({ Start, End, Speaker: chan.indexOf(f0) })),
    };
  };
  const wav = (name, pcm) => {
    writeRecording(path.join(dir, `${name}.m4a`), [pcm, track(LEN)]);
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, `${name}.m4a`), '-af', 'pan=mono|c0=c0', '-ar', '16000', path.join(dir, `${name}.wav`)]);
    return path.join(dir, `${name}.wav`);
  };
  const L = (from, to, label, text) => ({ off: from * 1000, dur: (to - from) * 1000, label, text });
  const said = [
    L(6, 12, 'Other', 'far one'), L(7, 12, 'Me', 'mic-far one'),
    L(31, 40, 'Other', 'user one'), L(31.2, 40, 'Me', 'mic-user one'),
    L(56, 65, 'Other', 'colleague one'), L(56.2, 65, 'Me', 'mic-colleague one'), L(66, 74, 'Me?', 'mic-colleague two'),
    L(82, 90, 'Other', 'user two'), L(100, 101, 'Me', 'mic-nobody'),
  ];
  let n = 0;
  const label = (m, { segs = said, args = ['--owner-online'], lag = 0, offset = 0, library = libFile } = {}) => {
    const f = (name, v) => { const p = path.join(dir, `${n}-${name}`); fs.writeFileSync(p, v); return p; };
    n += 1;
    const [micWav, sysWav] = [wav(`${n}-mic`, m.channels[0]), wav(`${n}-sys`, m.channels[1])];
    const log = path.join(dir, `${n}-log`), out = path.join(dir, `${n}-out`), voices = path.join(dir, `${n}-voices`);
    const r = spawnSync('python3', [DIARIZE_PY, '--audio', sysWav, '--mic-audio', micWav, '--transcript', f('t', ''), '--out', out, '--segments', f('s', segs.map((x) => JSON.stringify(x)).join('\n')),
      '--turns', f('sys', JSON.stringify(m.turns)), '--mic-turns', f('mic', typeof m.micTurns === 'string' ? m.micTurns : JSON.stringify(m.micTurns)), '--voices-out', voices, '--voice-library', library,
      '--voice-mode', 'remote', '--sys-offset-ms', String(offset), ...(lag === null ? [] : ['--bleed-lag-ms', String(lag)]), '--speakers-log', log, ...args],
    { encoding: 'utf-8', env: { ...process.env, YCAL_VOICEPRINT_FAKE_EMBED: '1' } });
    const text = fs.existsSync(out) ? read(out) : '';
    // Same-label neighbours are joined, so the label of a phrase is that of its line.
    const of = (words) => text.split('\n').find((l) => new RegExp(`(: | )${words}( |$)`).test(l))?.match(/\] ([^:]+):/)?.[1];
    return { code: r.status, text, of, log: fs.existsSync(log) ? read(log) : '', stderr: r.stderr, voices: fs.existsSync(voices) ? JSON.parse(read(voices)) : null };
  };
  setLib(lib);
  const same = (name, m, why, opts = {}) => {
    const off = label(m, { ...opts, args: [] });
    const got = label(m, opts);
    check(`owner online: ${name} — nothing changes, and the log says why`, off.code === 0 && got.code === 0 && got.text === off.text && off.text.includes('far one')
      && why.test(got.log) && got.log.trim().split('\n').length === 1 && eq(got.voices, off.voices), got.text + got.log + got.stderr.slice(-300));
  };
  const words = (t) => t.split('\n').flatMap((l) => l.replace(/^\[[^\]]*\] [^:]+: /, '').split(' ')).filter(Boolean).sort().join(' ');

  const on = label(meeting());
  const off = label(meeting(), { args: [] });
  check('owner online: the remote speaker who is the user becomes Me', off.of('user one') === 'SPK2' && on.of('user one') === 'Me' && on.of('user two') === 'Me' && on.of('mic-user one') === 'Me', on.text + on.log);
  check('owner online: two people in the same room — the colleague is never Me, not on the mic either',
    off.of('mic-colleague one') === 'Me' && ['colleague one', 'mic-colleague one', 'mic-colleague two'].every((w) => on.of(w) === 'SPK3'), on.text + on.log);
  check('owner online: what the far side said near the mic goes to them', off.of('mic-far one') === 'Me' && on.of('mic-far one') === 'SPK1' && on.of('far one') === 'SPK1', on.text);
  check('owner online: a mic line nobody can be named for is Me?, not Me', on.of('mic-nobody') === 'Me?', on.text);
  check('owner online: no word is lost or added', words(on.text) === words(off.text), on.text);
  check('owner online: the log has who, the scores and the counts', /owner online: SPK2 is you \(the mic while each talks, likeness to you: SPK2 0\.\d+, /.test(on.log) && /\d Me → SPK3/.test(on.log), on.log);
  check('owner online: the copy through the room is no sample of anybody, the others\' stay', !on.voices.speakers.SPK2 && !!off.voices.speakers.SPK2 && !!on.voices.speakers.SPK3 && eq(on.voices.speakers.SPK3, off.voices.speakers.SPK3), JSON.stringify(Object.keys(on.voices.speakers)));

  {
    // The model gives a stretch of the colleague's to the user's channel online:
    // 5 s beside the user's 35, well over four in five the user's (at a fifth
    // the whole meeting stays as it is, below).
    const turns = [{ Start: 5, End: 25, Speaker: 0 }, { Start: 30, End: 50, Speaker: 1 }, { Start: 55, End: 70, Speaker: 2 }, { Start: 70, End: 75, Speaker: 1 }, { Start: 80, End: 95, Speaker: 1 }];
    const m = label(meeting({ turns }), { segs: [...said.filter((x) => x.text !== 'mic-colleague two'), L(70.5, 74.5, 'Other', 'colleague late'), L(70.5, 74.5, 'Me?', 'mic-colleague two')].sort((a, b) => a.off - b.off) });
    check('owner online: a line on the user\'s turn in somebody else\'s voice is Me?, never Me', m.of('user one') === 'Me' && m.of('user two') === 'Me' && m.of('far one') === 'SPK1' && m.of('colleague one') === 'SPK3' && m.of('colleague late') === 'Me?' && m.of('mic-colleague two') === 'Me?', m.text + m.log);
    // The colleague has no turns of their own online at all: there is nobody
    // else's voice in this recording to be nearer to, only the user's print.
    const swallowed = (to) => {
      const turns = [{ Start: 5, End: 25, Speaker: 0 }, { Start: 30, End: 50, Speaker: 1 }, { Start: 55, End: to, Speaker: 1 }, { Start: 80, End: 95, Speaker: 1 }];
      return { turns, who: [scene[0], scene[1], [55, to, COLLEAGUE, 1], scene[3]] };
    };
    const segs = said.filter((x) => x.text !== 'mic-colleague two').map((x) => (/colleague/.test(x.text) ? { ...x, dur: 3500 } : x));
    for (const [name, onOne] of [['their own voice on the mic', false], ['one voice with the user on the mic too', true]]) {
      const m = (to) => meeting({ ...swallowed(to), micTurns: onOne ? swallowed(to).turns : undefined });
      const got = label(m(60), { segs });
      check(`owner online: a colleague taken for the user online, ${name} — their words are Me?`, got.of('user one') === 'Me' && got.of('user two') === 'Me' && got.of('far one') === 'SPK1' && got.of('colleague one') === 'Me?' && got.of('mic-colleague one') === 'Me?', got.text + got.log);
      // 23 of 29 pieces are the user's: under four in five.
      same(`a colleague taken for the user online for a fifth of the time, ${name}`, m(65), /nothing changed: SPK2 also talks when you do not: .* 23 of 29 pieces/, { segs });
    }
    // A short word in the user's turn online while the mic hears no user.
    const word = label(meeting({ micTurns: meeting().micTurns.map((t) => (t.Start === 80 ? { ...t, Start: 84 } : t)) }), { segs: [...said.filter((x) => x.text !== 'user two'), L(81, 81.7, 'Other', 'short word'), L(85, 90, 'Other', 'user two')].sort((a, b) => a.off - b.off) });
    check('owner online: a word too short for the voice needs the mic\'s turns too', word.of('user two') === 'Me' && word.of('short word') === 'Me?', word.text + word.log);
    // Both at once: neither the user's nor the colleague's.
    const both = label(meeting({ turns: [...meeting().turns, { Start: 31, End: 41, Speaker: 2 }] }));
    check('owner online: two people talking at once is nobody\'s line', both.of('user two') === 'Me' && both.of('mic-user one') === 'Me?' && both.of('user one') !== 'SPK3', both.text + both.log);
    const plain = label(meeting({ turns: [...meeting().turns, { Start: 31, End: 41, Speaker: 2 }] }), { args: [] });
    check('owner online: the others\' samples stay clear of the user\'s speech', both.voices.speakers.SPK3 && eq(both.voices.speakers.SPK3, plain.voices.speakers.SPK3), JSON.stringify(both.voices.speakers.SPK3?.secs));
    // …and on the mic both of them on one channel.
    const one = meeting().micTurns.map((t) => (t.Speaker === 0 ? t : { ...t, Speaker: 1 }));
    const mixed = label(meeting({ micTurns: one }));
    check('owner online: the mic\'s model takes both for one voice — the colleague is still never Me', !['colleague one', 'mic-colleague one', 'mic-colleague two'].some((w) => mixed.of(w) === 'Me' && off.of(w) !== 'Me'), mixed.text + mixed.log);
  }
  {
    // The channels some seconds apart, and the transcript aligned by a little less than the mic hears it.
    const shift = (m, s) => { const sys = track(LEN); sys.set(m.channels[1].subarray(0, (LEN - s) * SR), s * SR); return { ...m, channels: [m.channels[0], sys], turns: m.turns.map((t) => ({ ...t, Start: t.Start + s, End: t.End + s })) }; };
    const m = label(shift(meeting(), 4), { lag: 4000, offset: 3800 });
    const early = label(shift(meeting(), 4), { lag: 4000, offset: 0, segs: [L(0.5, 2, 'Other', 'far early'), L(0.2, 3.5, 'Other', 'far early two'), ...said.map((x) => (x.label === 'Other' ? { ...x, off: x.off + 4000 } : x))].sort((a, b) => a.off - b.off) });
    check('owner online: a line from before the mic began stops nothing', early.of('user one') === 'Me' && !['far early', 'far early two'].some((w) => early.of(w) === 'Me'), early.text + early.log);
    check('owner online: lines and voices are looked up at the lag between the channels', m.of('user one') === 'Me' && m.of('mic-colleague one') === 'SPK3' && m.of('colleague one') === 'SPK3', m.text + m.log);
  }

  same('the user never spoke', meeting({ who: [[5, 25, FAR, 0], [30, 50, COLLEAGUE, 1], [55, 75, FAR, 0]] }), /nothing changed: .*(not recognised|could be compared).*/);
  same('the user at a desk of their own', meeting({ online: [scene[0]], turns: [{ Start: 5, End: 25, Speaker: 0 }] }), /nothing changed: you are heard on the mic with nobody online speaking \(best 0\.\d+\)/);
  same('no print of the user yet', (setLib(emptyKeyed()), meeting()), /nothing changed: no print of your voice yet/);
  setLib(lib);
  same('two remote speakers both sound like the user on the mic', meeting({ turns: [{ Start: 5, End: 25, Speaker: 0 }, { Start: 30, End: 50, Speaker: 1 }, { Start: 55, End: 75, Speaker: 2 }, { Start: 80, End: 95, Speaker: 3 }] }),
    /nothing changed: no remote speaker is clearly you \(.*(SPK2 [01]\.\d+, SPK4|SPK4 [01]\.\d+, SPK2) [01]\.\d+/);
  same('a print that stands on one sample', (setLib(taught(['a'])), meeting()), /nothing changed: your print stands on 1 samples, fewer than 3/);
  setLib(lib);
  // At a desk of their own, the far end on loudspeakers sends the user back and
  // the model takes that echo and the far speaker for one.
  const echo = [[5, 25, USER, 0], [30, 60, FAR, 0], [65, 80, USER, 0]];
  const quiet = (m) => { for (let i = 30 * SR; i < 60 * SR; i++) m.channels[0][i] *= 0.01; return m; };
  same('one far speaker who echoes the user', quiet(meeting({ who: echo })), /nothing changed: 1 remote speakers talked long enough to compare, it takes two/);
  same('… and with a second one on the line', quiet(meeting({ who: [...echo, [85, 100, COLLEAGUE, 1]] })), /nothing changed: SPK1 also talks when you do not: your voice is on the mic for 5\d% of their time/);
  // The user talks over one of them for part of the time, wearing headphones.
  same('the user talking over a remote speaker', (() => {
    const m = meeting({ who: [[5, 35, FAR, 0], [60, 80, COLLEAGUE, 1]], turns: [{ Start: 5, End: 35, Speaker: 0 }, { Start: 60, End: 80, Speaker: 1 }], micTurns: [{ Start: 10, End: 25, Speaker: 0 }] });
    const mic = track(LEN); voice(mic, 10, 25, { f0: USER, seed: 50 }); noise(mic, 0.0005, 24);
    return { ...m, channels: [mic, m.channels[1]] };
  })(), /nothing changed: SPK1 also talks when you do not: your voice is on the mic for 50% of their time/);
  // …and the mic's model takes the loudspeakers and the user for one voice, so
  // that voice is there all the time the far one talks.
  same('the user talking over a remote speaker, one voice on the mic', (() => {
    const m = meeting({ who: [[5, 35, FAR, 0], [60, 80, COLLEAGUE, 1]], turns: [{ Start: 5, End: 35, Speaker: 0 }, { Start: 60, End: 80, Speaker: 1 }], micTurns: [{ Start: 5, End: 35, Speaker: 0 }] });
    const mic = track(LEN); voice(mic, 10, 25, { f0: USER, seed: 50 }); voice(mic, 5, 35, { f0: FAR, seed: 40, amp: 0.01 }); noise(mic, 0.0005, 24);
    return { ...m, channels: [mic, m.channels[1]] };
  })(), /nothing changed: SPK1 also talks when you do not: your voice is on the mic for 100% of their time, 1\d of 20 pieces/);
  same('the lag was not measured', meeting(), /nothing changed: the lag between the channels was not measured/, { lag: null });
  same('the mic cannot be read', { ...meeting(), micTurns: 'not json' }, /nothing changed: failed/);
  {
    const gone = label(meeting(), { library: path.join(dir, 'no-such-file.json') });
    check('owner online: the voiceprint file is missing — nothing changes', gone.code === 0 && gone.text === off.text && /nothing changed: failed/.test(gone.log), gone.text + gone.log);
  }
  {
    // As the app runs it unless told otherwise: with --room-speakers, which
    // looks at the mic's lines first.
    const args = ['--owner-online', '--room-speakers'];
    const roomOnly = label(meeting(), { args: ['--room-speakers'] });
    const both = label(meeting(), { args });
    const want = { 'far one': 'SPK1', 'mic-far one': 'SPK1', 'user one': 'Me', 'mic-user one': 'Me', 'colleague one': 'SPK3', 'mic-colleague one': 'SPK3', 'mic-colleague two': 'SPK3', 'user two': 'Me', 'mic-nobody': 'Me?' };
    const got = Object.fromEntries(Object.keys(want).map((w) => [w, both.of(w)]));
    check('owner online: with --room-speakers, as the app runs it — every line has the label it should', eq(got, want) && roomOnly.of('user one') === 'SPK2' && roomOnly.of('mic-colleague one') === 'Me'
      && words(both.text) === words(off.text) && /^room speakers: /m.test(both.log), both.text + both.log);
    // A voiceprint file that is there but damaged.
    const file = path.join(dir, 'damaged.json');
    for (const [name, text] of [['cut off in the middle', JSON.stringify(librarySnapshot(lib)).slice(0, 400)], ['empty', ''], ['without a list of people', '{"version":1,"people":7}']]) {
      fs.writeFileSync(file, text);
      const m = label(meeting(), { args, library: file });
      check(`owner online: the voiceprint file is ${name} — the transcript is there, nothing changes`, m.code === 0 && m.text === off.text && /^owner online: nothing changed: failed/m.test(m.log), m.text + m.log);
    }
    // One written by a yCal that did not know a threshold yet.
    for (const k of ['auto', 'lead', 'candidate', 'ownerOnlineMinCover', 'ownerOnlineMinHeard', 'ownerOnlinePieceMatch', 'ownerOnlineMinPieces', 'ownerOnlineLineShare']) {
      const l = JSON.parse(JSON.stringify(librarySnapshot(lib)));
      delete l.thresholds[k];
      fs.writeFileSync(file, JSON.stringify(l));
      const m = label(meeting(), { library: file });
      check(`owner online: the threshold ${k} is missing — nothing changes`, m.code === 0 && m.text === off.text && m.log === `owner online: nothing changed: failed ('${k}')\n`, m.text + m.log);
    }
  }

  // The whole script: the switch, what the summary is told, and off = as before.
  const post = { ...meeting(), mic: said.filter((l) => l.label !== 'Other').map((l) => seg(l.off / 1000, (l.off + l.dur) / 1000, l.text)), sys: said.filter((l) => l.label === 'Other').map((l) => seg(l.off / 1000, (l.off + l.dur) / 1000, l.text)) };
  const env = (extra) => ({ YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: libFile, YCAL_VOICEPRINT_FAKE_EMBED: '1', YCAL_ROOM_SPEAKERS: '1', YCAL_RELABEL_PLAYBACK: '1', ...extra });
  const full = runPost({ ...post, env: env({ YCAL_OWNER_ONLINE: '1' }) });
  const without = runPost({ ...post, env: env() });
  check('owner online (pipeline): the step runs only when asked, and always leaves a line in the log', /owner online: /.test(full.log) && !/owner online/.test(without.log + without.prompt), full.log);
  {
    // [Me?] lines mean one thing in such a meeting and another in any other:
    // the summary is told one of the two.
    const mixed = { ...post, turns: [...post.turns, { Start: 31, End: 41, Speaker: 2 }] };
    const notes = (x) => [/the only copy of what was said/, /PROBABLY the loudspeakers/].map((re) => re.test(x.prompt));
    const here = runPost({ ...mixed, env: env({ YCAL_OWNER_ONLINE: '1' }) });
    const elsewhere = runPost({ ...mixed, env: env() });
    check('owner online (pipeline): the summary gets one note on [Me?] lines, the one that fits', [here, elsewhere].every((x) => /\] Me\?:/.test(x.transcript)) && eq(notes(here), [true, false]) && eq(notes(elsewhere), [false, true]), JSON.stringify([notes(here), notes(elsewhere)]) + here.transcript + elsewhere.transcript);
  }
  const only = runPost({ ...post, env: { ...env({ YCAL_OWNER_ONLINE: '1' }), YCAL_ROOM_SPEAKERS: '', YCAL_RELABEL_PLAYBACK: '' } });
  check('owner online (pipeline): works with the other two switches off', /owner online: /.test(only.log) && !/room speakers: /.test(only.log) && !/failed/.test(only.log), only.log);
  const old = path.join(dir, 'old');
  fs.mkdirSync(old);
  const have = ['post-meet.sh', 'diarize.py', 'voiceprint.py'].every((f) => {
    const r = spawnSync('git', ['-C', ROOT, 'show', `${PRE_OWNER_ONLINE}:tools/recording/${f}`], { encoding: 'utf-8', maxBuffer: 1 << 26 });
    fs.writeFileSync(path.join(old, f), r.stdout, { mode: 0o755 });
    return r.status === 0;
  });
  const was = have && runPost({ ...post, env: env(), post: path.join(old, 'post-meet.sh'), diarize: path.join(old, 'diarize.py') });
  const diff = was ? ['code', 'transcript', 'speakers', 'log', 'summary', 'prompt', 'removed'].filter((k) => was[k] !== without[k]) : ['git show failed'];
  check('owner online: switched off, every output is byte-identical to the scripts before it, loudspeaker lines included', !diff.length && eq(was.voices, without.voices), `differs: ${diff}`);
  check('owner online: what is taken out as loudspeakers is the same with it on', full.removed === without.removed, full.removed);
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // On: meeting 1 teaches, meeting 2 recognises.
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-vp-lib-'));
  const libFile = path.join(libDir, 'library.json');
  const ON = (lib) => { fs.writeFileSync(libFile, JSON.stringify(librarySnapshot(lib))); return { YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: libFile, YCAL_VOICEPRINT_FAKE_EMBED: '1' }; };
  const m1 = runPost({ ...remoteMeeting(), env: ON(emptyKeyed()) });
  const v1 = m1.voices;
  check('pipeline: with the setting on, diarization writes per-speaker vectors (SPK1, SPK2) and the owner\'s [Me]',
    m1.code === 0 && v1 && ['Me', 'SPK1', 'SPK2'].every((k) => v1.speakers[k]?.v?.length === 192), `${m1.stderr.split('\n').filter((l) => /voiceprint|diarize/.test(l)).join('\n')}`);
  check('pipeline: speech seconds are recorded per speaker', v1 && v1.speakers.SPK1.secs >= 20 && v1.speakers.Me.secs >= 8, JSON.stringify(v1 && Object.fromEntries(Object.entries(v1.speakers).map(([k, s]) => [k, s.secs]))));
  check('pipeline: an empty library matches nobody, and the prompt is unchanged',
    v1 && Object.keys(v1.matches).length === 0 && !/identified by voice/.test(m1.prompt) && !/__VOICES__/.test(m1.prompt));
  if (v1) {
    let lib = applyKeyedOps(emptyKeyed(), learnOps(emptyKeyed(), 'Alice Example', 'meet-1', 'SPK1', v1.speakers.SPK1, T0), T0);
    lib = applyKeyedOps(lib, learnOwnerOps(lib, 'meet-1', v1.speakers.Me, T0), T0);
    const m2 = runPost({ ...remoteMeeting(100), env: ON(lib) });
    const v2 = m2.voices;
    check('AC1 (pipeline): the next meeting with the same voice auto-fills the learned name',
      v2?.matches?.SPK1?.status === 'auto' && v2.matches.SPK1.name === 'Alice Example', JSON.stringify(v2?.matches));
    check('AC1 (pipeline): a different voice is not given that name', !v2?.matches?.SPK2, JSON.stringify(v2?.matches));
    check('AC8 (pipeline): the recognised name reaches the summary prompt as FIXED',
      /Speakers identified by voice \(FIXED[^\n]*\n- \[SPK1\] — Alice Example\n/.test(m2.prompt), m2.prompt.slice(0, 1500));
    // Same meeting, custom prompt without the placeholder: block lands in the context.
    const custom = path.join(libDir, 'custom.txt');
    fs.writeFileSync(custom, 'Custom template\n__CONTEXT__\nTranscript:\n__TRANSCRIPT__\n');
    const m3 = runPost({ ...remoteMeeting(100), env: { ...ON(lib), YCAL_SUMMARY_PROMPT: custom } });
    check('AC8 (pipeline): a custom template without __VOICES__ still gets the fixed names',
      /- \[SPK1\] — Alice Example/.test(m3.prompt));
    // Candidate: not in the prompt.
    const weak = { version: 1, thresholds: VOICE_THRESHOLDS, people: [{ id: 'nw', name: 'Weak Match', owner: false, centroid: withCos(v1.speakers.SPK1.v, 0.55, 3), n: 1 }], negatives: [] };
    fs.writeFileSync(libFile, JSON.stringify(weak));
    const m4 = runPost({ ...remoteMeeting(100), env: { YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: libFile, YCAL_VOICEPRINT_FAKE_EMBED: '1' } });
    check('AC1/AC8 (pipeline): a candidate is recorded but never given to claude as a name',
      m4.voices?.matches?.SPK1?.status === 'candidate' && !/Weak Match/.test(m4.prompt), JSON.stringify(m4.voices?.matches));

    // Room mode: the owner, learned from the online meeting, is recognised as Me.
    const mic = track(80); const sys = track(80);
    voice(mic, 2, 35, { f0: 140, seed: 7 });
    voice(mic, 40, 76, { f0: 260, seed: 8 });
    noise(mic, 0.0005, 9);
    const room = runPost({
      channels: [mic, sys],
      mic: [seg(2, 18, 'owner in the room'), seg(18, 35, 'owner more'), seg(40, 58, 'guest talks'), seg(58, 76, 'guest more')],
      sys: [], turns: [{ Start: 2, End: 35, Speaker: 0 }, { Start: 40, End: 76, Speaker: 1 }],
      env: ON(lib),
    });
    const rv = room.voices;
    check('AC2 (pipeline): room mode recognises the owner from the online-meeting print',
      /"mode": "room"/.test(room.speakers) && rv?.matches?.SPK1?.owner === true && rv.matches.SPK1.status === 'auto', JSON.stringify(rv?.matches));
    check('AC2 (pipeline): room mode has no [Me] vector (nothing to learn as the owner there)', rv && !rv.speakers.Me);
    check('AC2 (pipeline): the prompt tells claude that speaker is the user',
      /- \[SPK1\] — the user \("You" above\)/.test(room.prompt));

    // Min speech: a speaker with < 8 s of clean speech gets no vector.
    const mic5 = track(60); const sys5 = track(60);
    voice(sys5, 2, 30, { f0: 220, seed: 11 });
    voice(sys5, 32, 38, { f0: 330, seed: 12 });
    const short = runPost({
      channels: [mic5, sys5], mic: [],
      sys: [seg(2, 30, 'long talker'), seg(32, 38, 'short talker')],
      turns: [{ Start: 2, End: 30, Speaker: 0 }, { Start: 32, End: 38, Speaker: 1 }],
      env: ON(emptyKeyed()),
    });
    check('AC4 (pipeline): a speaker with under 8 s of speech gets no vector (and so no name)',
      short.voices?.speakers?.SPK1 && !short.voices.speakers.SPK2, JSON.stringify(short.voices && Object.keys(short.voices.speakers)));
    // A failing embedder never costs the transcript.
    const broken = runPost({ ...remoteMeeting(), env: { ...ON(emptyKeyed()), YCAL_VOICEPRINT_FAKE_EMBED: '0', YCAL_VOICEPRINT_WEIGHTS: '/nonexistent/weights.bin' } });
    const plain = runPost({ ...remoteMeeting() });
    check('pipeline: a voiceprint failure leaves the transcript exactly as without it',
      broken.code === 0 && broken.transcript === plain.transcript && !broken.voices, broken.stderr.slice(-400));
  }
  fs.rmSync(libDir, { recursive: true, force: true });
}

// ══ Optional · the real CAM++ front end ══════════════════════════════════
if (process.env.VOICEPRINT_TEST_VENV_PY && process.env.VOICEPRINT_TEST_WEIGHTS) {
  const r = spawnSync(process.env.VOICEPRINT_TEST_VENV_PY, ['-I', '-c', `
import sys, os, json, numpy as np, torch
sys.path.insert(0, ${JSON.stringify(REC)})
import voiceprint as V
os.environ["YCAL_VOICEPRINT_WEIGHTS"] = ${JSON.stringify(process.env.VOICEPRINT_TEST_WEIGHTS)}
t = np.arange(16000 * 6) / 16000
x = (0.2 * np.sin(2 * np.pi * 180 * t)).astype(np.float32)
out = {}
try:
    import torchaudio.compliance.kaldi as K
    a = V.kaldi_fbank(torch.from_numpy(x)); b = K.fbank(torch.from_numpy(x).unsqueeze(0), num_mel_bins=80, sample_frequency=16000, dither=0.0)
    out["fbank"] = float((a - b).abs().max())
except ImportError:
    out["fbank"] = None
e = V.load_embedder()
v1, v2 = e(x), e(x)
out["dim"] = len(v1); out["same"] = V.cosine(v1, v2)
print(json.dumps(out))
`], { encoding: 'utf-8' });
  let o = {};
  try { o = JSON.parse(r.stdout); } catch { /* */ }
  check('real CAM++: the in-house Kaldi filterbank matches torchaudio\'s', o.fbank === null || o.fbank < 1e-3, r.stdout + r.stderr.slice(-400));
  check('real CAM++: pinned weights load and give a deterministic 192-d vector', o.dim === 192 && o.same > 0.9999, r.stdout + r.stderr.slice(-400));
} else {
  console.log('skip real CAM++ checks (set VOICEPRINT_TEST_VENV_PY + VOICEPRINT_TEST_WEIGHTS)');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
