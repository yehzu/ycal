// Cross-meeting voiceprints (記住講者的聲音) — the pure half.
//
// Two synced files (cloudStore CLOUD_FILES + Drive appdata, like
// meeting-notes.json):
//   voiceprints.json     the library: people (name, ≤ VOICE_MAX_VECTORS_PER_PERSON
//                        vectors, each with its source meeting) and the
//                        rejected pairings (不是他).
//   meeting-voices.json  per meeting id, per speaker label: the vector and
//                        how many seconds of speech it came from, plus the
//                        library match made at processing time. Only the
//                        last VOICE_MEETING_RETAIN_DAYS days; older meetings
//                        are pruned.
//
// Both ride the same two whole-file last-writer-wins channels as the Notes
// overlay, and yCal has already lost data to "a stale peer copy writes a
// cleared value back" — so both use the notesOverlayStore pattern
// (CLAUDE.md invariant #11): every key carries a logical clock, a delete
// leaves a clock with no value, a group delete (one person / one meeting)
// and a clear-all leave tombstones, and combining two copies is a per-key
// LWW union (`mergeKeyed`). Main is the only stamper.
//
// Pure: no I/O, no clock — `now` is always passed in.

// ── Thresholds — the ONE place they are defined ─────────────────────────
// Measured with CAM++ on the owner's own recordings (T-729 measurement
// report): owner same-person scores p1 0.756 at 8 s; other people max 0.437
// (0.489 for someone in the same room) — hence an auto bar with headroom
// above the closest stranger and a required lead over the runner-up.
// post-meet.sh's python side (tools/recording/voiceprint.py) receives these
// inside the library snapshot and has no defaults of its own.

/** Auto-fill a name only at or above this cosine score… */
export const VOICE_AUTO_SCORE = 0.65;
/** …and only when it leads the runner-up person by at least this much. */
export const VOICE_AUTO_LEAD = 0.2;
/** At or above this (and not auto): "可能是某某？" — shown, never filled. */
export const VOICE_CANDIDATE_SCORE = 0.5;
/** A speaker needs this much clean speech (seconds) to get a vector. */
export const VOICE_MIN_SPEECH_S = 8;
/** A person is never suggested for a voice at least this similar to one
 *  the user rejected for them (不是他) — as close as a candidate would be —
 *  and closer to that rejected voice than to the person's own print. */
export const VOICE_NEGATIVE_BLOCK = 0.5;
// Who is on the mic of an online meeting (voiceprint.py#split_mic). Measured
// on 15 of the owner's recordings (T-764), as the share of a mic voice's
// speech with system-channel speech under it at the known channel lag: 50
// loudspeaker voices 0.73–0.97, the colleague in the room 0.12 and 0.17, and
// four voices in between (0.42–0.63) that could not be told — those must
// never become a person in the room. Against the owner's print: the owner
// 0.66–0.75, the colleague ≤ 0.29.
/** At least this much of a mic voice under system speech = playback. */
export const MIC_ECHO_MIN_COVER = 0.7;
/** Somebody else in the user's room: at most this much… */
export const MIC_ROOM_MAX_COVER = 0.3;
/** …and at least this share of the voice's speech is clear of every other voice. */
export const MIC_ROOM_MIN_CLEAN = 0.33;
/** A line goes to a voice only with this much speech under it (seconds)… */
export const MIC_LINE_MIN_SPEECH_S = 0.5;
/** …and this share of it that voice's; anything less is [Unsure]. */
export const MIC_LINE_MIN_SHARE = 0.6;
/** Vectors kept per person (newest win). */
export const VOICE_MAX_VECTORS_PER_PERSON = 30;
/** meeting-voices.json keeps meetings this recent. */
export const VOICE_MEETING_RETAIN_DAYS = 30;
/** Only in meeting-voices.json: a per-key delete (a pruned or replaced
 *  speaker vector) older than this is compacted away. Person deletions,
 *  clears and negatives are never garbage-collected. */
export const VOICE_TOMBSTONE_RETAIN_MS = 60 * 24 * 60 * 60 * 1000;

// Taking a mic line out of the transcript as loudspeaker playback
// (voiceprint.py#prove_playback, only with recorderRelabelPlayback).
/** The mic's voice is the one the system channel plays at that moment. Real
 *  lines (2026-12): playback 0.63–0.90 on a clear mic, 0.16–0.61 on a very
 *  quiet one; the user against other people's speech at most 0.34. */
export const PLAYBACK_MIN_MATCH = 0.45;
/** … asked again of every 1.5 s of the line, and by how much each must be
 *  closer to what was playing than to the user. */
export const PLAYBACK_PIECE_MATCH = 0.4;
export const PLAYBACK_PIECE_LEAD = 0.05;
/** Share of the line's speech with speech online under it. */
export const PLAYBACK_MIN_COVER = 0.9;
/** Seconds of another voice, or of a sound nothing online explains, that keep it. */
export const PLAYBACK_MAX_FOREIGN_S = 0.3;
/** The test that does not go by voices (voiceprint.py#unexplained_db): sound on
 *  the mic this far above what the loudspeakers can account for, for this long
 *  in all, is somebody in the room. Real speech laid over playback
 *  (2026-12): short words start to go unnoticed about 12 dB under it (the
 *  numbers: tools/recording/README.md). */
export const PLAYBACK_EXTRA_DB = 5;
export const PLAYBACK_MAX_EXTRA_S = 0.08;

// The user among the remote speakers, through a room device in the same call
// (voiceprint.py#find_owner_online, only with recorderOwnerOnline).
/** Share of the user's speech on the mic with speech online under it. Real
 *  meetings (2026-12): 0.80–0.95 in six with a device in the room, at most 0.55
 *  in ten without (nine of them at most 0.12). */
export const OWNER_ONLINE_MIN_COVER = 0.7;
/** … and the other way round: share of that remote speaker's time with the
 *  user's voice on the mic. The same five meetings: 0.79–0.96. */
export const OWNER_ONLINE_MIN_HEARD = 0.7;
/** The same share again by the print alone, over pieces of 1.5 s: a piece is the
 *  user's from this likeness on. There: 87–94 % of the user's pieces, at most
 *  11 % of the others'. */
export const OWNER_ONLINE_PIECE_MATCH = 0.45;
/** … and the share of the pieces (0–1, not how many) that must be the user's. */
export const OWNER_ONLINE_MIN_PIECES = 0.8;
/** Share of a line a speaker's turn must hold for the line to be theirs. */
export const OWNER_ONLINE_LINE_SHARE = 0.3;

export const VOICE_THRESHOLDS = {
  auto: VOICE_AUTO_SCORE,
  lead: VOICE_AUTO_LEAD,
  candidate: VOICE_CANDIDATE_SCORE,
  minSpeechS: VOICE_MIN_SPEECH_S,
  negativeBlock: VOICE_NEGATIVE_BLOCK,
  echoMinCover: MIC_ECHO_MIN_COVER,
  roomMaxCover: MIC_ROOM_MAX_COVER,
  roomMinClean: MIC_ROOM_MIN_CLEAN,
  lineMinSpeechS: MIC_LINE_MIN_SPEECH_S,
  lineMinShare: MIC_LINE_MIN_SHARE,
  playbackMinMatch: PLAYBACK_MIN_MATCH,
  playbackPieceMatch: PLAYBACK_PIECE_MATCH,
  playbackPieceLead: PLAYBACK_PIECE_LEAD,
  playbackMinCover: PLAYBACK_MIN_COVER,
  playbackMaxForeignS: PLAYBACK_MAX_FOREIGN_S,
  playbackExtraDb: PLAYBACK_EXTRA_DB,
  playbackMaxExtraS: PLAYBACK_MAX_EXTRA_S,
  ownerOnlineMinCover: OWNER_ONLINE_MIN_COVER,
  ownerOnlineMinHeard: OWNER_ONLINE_MIN_HEARD,
  ownerOnlinePieceMatch: OWNER_ONLINE_PIECE_MATCH,
  ownerOnlineMinPieces: OWNER_ONLINE_MIN_PIECES,
  ownerOnlineLineShare: OWNER_ONLINE_LINE_SHARE,
} as const;

export const VOICEPRINTS_FILE = 'voiceprints.json';
export const MEETING_VOICES_FILE = 'meeting-voices.json';
/** The owner's own print (accumulated from online meetings' mic channel). */
export const OWNER_PERSON_ID = 'owner';

// ── Generic per-key LWW file, with generations ───────────────────────────
//
// Per-key values merge by clock (last writer wins). Deletions that must
// hold no matter whose clock is ahead — clear-all and deleting one person
// (or meeting) — do NOT use timestamps: they use GENERATIONS.
//   - The file has a current generation id (`epoch`); a group (one person,
//     one meeting) has one too (`groupGens[group]`). Every entry records
//     the file epoch (`e`) and group generation (`g`) it was written under.
//   - Clear-all adds every epoch seen to `deadEpochs` and starts a new one;
//     deleting a group adds its generations to `deadGens` and starts a new
//     one. An entry whose `e` or `g` is dead is dropped, whatever its clock —
//     so a Mac with a fast clock, or one that wrote while offline before
//     hearing of the clear, can never bring the data back.
//   - Semantics: a clear / forget removes what THIS Mac knew at that
//     moment. Generation ids are random per Mac, so data another Mac wrote
//     under a generation the clearing Mac never saw survives (e.g. two
//     clears made in a network partition, then a re-clear on one side, can
//     leave an unseen generation alive). Accepted trade-off: a fresh or
//     reinstalled Mac never loses what it learns to an old clear.
//   - The dead sets are grow-only unions and are never garbage-collected
//     (ids are tiny). Only per-key deletes in meeting-voices.json are ever
//     compacted (see compactKeyed).

/** One key: `c` = clock (ms); `v` absent = deleted; `e`/`g` = generations. */
export interface LwwEntry { c: number; v?: unknown; e?: string; g?: string }

export interface KeyedFile {
  version: 2;
  /** `<group>|<rest>` → entry. The group is a person or a meeting. */
  entries: Record<string, LwwEntry>;
  /** Current file generation (new writes carry it). */
  epoch?: string;
  /** Current generation per group. */
  groupGens?: Record<string, string>;
  /** Cleared file generations (grow-only). */
  deadEpochs?: string[];
  /** Deleted group generations (grow-only). */
  deadGens?: string[];
  updatedAt: number;
}

export interface KeyedOp { key: string; value?: unknown; remove?: boolean }

export const emptyKeyed = (): KeyedFile => ({ version: 2, entries: {}, updatedAt: 0 });

export const groupOf = (key: string): string => {
  const i = key.indexOf('|');
  return i < 0 ? key : key.slice(0, i);
};

/** Fresh generation id. */
export const newGenId = (): string =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

const strArr = (x: unknown): string[] =>
  Array.isArray(x) ? [...new Set(x.filter((s): s is string => typeof s === 'string'))].sort() : [];

/** Coerce anything parsed off disk / the network into a file shape. */
export function normalizeKeyed(raw: unknown): KeyedFile {
  const r = (raw && typeof raw === 'object') ? raw as Partial<KeyedFile> : {};
  const entries: Record<string, LwwEntry> = {};
  if (r.entries && typeof r.entries === 'object') {
    for (const [k, e0] of Object.entries(r.entries)) {
      const e = e0 as LwwEntry;
      if (!e || typeof e !== 'object' || !Number.isFinite(e.c)) continue;
      entries[k] = {
        c: e.c,
        ...(e.v !== undefined ? { v: e.v } : {}),
        ...(typeof e.e === 'string' ? { e: e.e } : {}),
        ...(typeof e.g === 'string' ? { g: e.g } : {}),
      };
    }
  }
  const groupGens: Record<string, string> = {};
  if (r.groupGens && typeof r.groupGens === 'object') {
    for (const [k, v] of Object.entries(r.groupGens)) if (typeof v === 'string') groupGens[k] = v;
  }
  const deadEpochs = strArr(r.deadEpochs);
  const deadGens = strArr(r.deadGens);
  return {
    version: 2,
    entries,
    updatedAt: Number.isFinite(r.updatedAt) ? r.updatedAt as number : 0,
    ...(typeof r.epoch === 'string' ? { epoch: r.epoch } : {}),
    ...(Object.keys(groupGens).length ? { groupGens } : {}),
    ...(deadEpochs.length ? { deadEpochs } : {}),
    ...(deadGens.length ? { deadGens } : {}),
  };
}

/** Drop every entry written under a dead generation. */
function dropDead(f: KeyedFile): KeyedFile {
  const de = new Set(f.deadEpochs ?? []);
  const dg = new Set(f.deadGens ?? []);
  const entries: Record<string, LwwEntry> = {};
  for (const [k, e] of Object.entries(f.entries)) {
    if ((e.e && de.has(e.e)) || (e.g && dg.has(e.g))) continue;
    entries[k] = e;
  }
  const groupGens: Record<string, string> = {};
  for (const [g, id] of Object.entries(f.groupGens ?? {})) if (!dg.has(id)) groupGens[g] = id;
  const out: KeyedFile = { ...f, entries };
  if (Object.keys(groupGens).length) out.groupGens = groupGens; else delete out.groupGens;
  if (out.epoch && de.has(out.epoch)) delete out.epoch;
  return out;
}

/** Of two live generation ids, the deterministic winner. */
const pickGen = (a: string | undefined, b: string | undefined, dead: Set<string>): string | undefined => {
  const live = [a, b].filter((x): x is string => !!x && !dead.has(x)).sort();
  return live[live.length - 1];
};

/**
 * Union two copies key by key: higher clock wins (a delete is a key with a
 * clock and no value); on a tie the present value wins, then `a`. Dead
 * generation sets union, then wipe what they cover regardless of clocks.
 * `_now` is accepted for call-site symmetry; nothing here expires.
 */
export function mergeKeyed(aRaw: unknown, bRaw: unknown, _now?: number): KeyedFile {
  const a = normalizeKeyed(aRaw);
  const b = normalizeKeyed(bRaw);
  const entries: Record<string, LwwEntry> = {};
  for (const k of new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])) {
    const ea = a.entries[k];
    const eb = b.entries[k];
    if (!ea) entries[k] = eb!;
    else if (!eb) entries[k] = ea;
    else if (ea.c !== eb.c) entries[k] = ea.c > eb.c ? ea : eb;
    else entries[k] = (ea.v === undefined && eb.v !== undefined) ? eb : ea;
  }
  const deadEpochs = [...new Set([...(a.deadEpochs ?? []), ...(b.deadEpochs ?? [])])].sort();
  const deadGens = [...new Set([...(a.deadGens ?? []), ...(b.deadGens ?? [])])].sort();
  const de = new Set(deadEpochs); const dg = new Set(deadGens);
  const groupGens: Record<string, string> = {};
  for (const g of new Set([...Object.keys(a.groupGens ?? {}), ...Object.keys(b.groupGens ?? {})])) {
    const w = pickGen(a.groupGens?.[g], b.groupGens?.[g], dg);
    if (w) groupGens[g] = w;
  }
  const epoch = pickGen(a.epoch, b.epoch, de);
  return dropDead({
    version: 2,
    entries,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
    ...(epoch ? { epoch } : {}),
    ...(Object.keys(groupGens).length ? { groupGens } : {}),
    ...(deadEpochs.length ? { deadEpochs } : {}),
    ...(deadGens.length ? { deadGens } : {}),
  });
}

/** Apply ops, stamping each key strictly after anything it already had,
 *  under the file's current epoch and the key's group generation. */
export function applyKeyedOps(
  file: unknown, ops: readonly KeyedOp[], now: number, newId: () => string = newGenId,
): KeyedFile {
  const base = dropDead(normalizeKeyed(file));
  if (ops.length === 0) return base;
  const entries = { ...base.entries };
  const groupGens = { ...(base.groupGens ?? {}) };
  // Generations are random per Mac: a clear / forget removes exactly the
  // generations the clearing Mac had seen at that moment, never data a Mac
  // it had not heard from writes later (or wrote unseen).
  const epoch = base.epoch ?? newId();
  let stamped = 0;
  for (const op of ops) {
    const grp = groupOf(op.key);
    const g = groupGens[grp] ??= newId();
    const c = Math.max(now, (entries[op.key]?.c ?? 0) + 1);
    stamped = Math.max(stamped, c);
    entries[op.key] = op.remove || op.value === undefined
      ? { c, e: epoch, g } : { c, v: op.value, e: epoch, g };
  }
  return { ...base, entries, epoch, groupGens, updatedAt: Math.max(base.updatedAt, stamped) };
}

/** Delete a whole group (a person, a meeting): its generations die. */
export function tombstoneGroup(
  file: unknown, group: string, now: number, newId: () => string = newGenId,
): KeyedFile {
  const base = normalizeKeyed(file);
  const dead = new Set(base.deadGens ?? []);
  if (base.groupGens?.[group]) dead.add(base.groupGens[group]);
  for (const [k, e] of Object.entries(base.entries)) if (groupOf(k) === group && e.g) dead.add(e.g);
  const groupGens = { ...(base.groupGens ?? {}), [group]: newId() };
  return dropDead({ ...base, groupGens, deadGens: [...dead].sort(), updatedAt: Math.max(base.updatedAt, now) });
}

/** Clear everything: every epoch seen dies, a new one starts. */
export function clearKeyed(file: unknown, now: number, newId: () => string = newGenId): KeyedFile {
  const base = normalizeKeyed(file);
  const dead = new Set(base.deadEpochs ?? []);
  if (base.epoch) dead.add(base.epoch);
  for (const e of Object.values(base.entries)) if (e.e) dead.add(e.e);
  return {
    version: 2, entries: {}, epoch: newId(),
    deadEpochs: [...dead].sort(),
    ...(base.deadGens?.length ? { deadGens: base.deadGens } : {}),
    updatedAt: Math.max(base.updatedAt, now),
  };
}

/** Deterministic serialization (sorted keys) for change detection. */
export function keyedSignature(f: KeyedFile): string {
  const sort = (o: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  return JSON.stringify({
    e: sort(f.entries as Record<string, unknown>),
    ep: f.epoch ?? null,
    gg: sort((f.groupGens ?? {}) as Record<string, unknown>),
    de: f.deadEpochs ?? [], dg: f.deadGens ?? [],
  });
}

// ── Vectors ──────────────────────────────────────────────────────────────

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

export function meanVector(vs: ReadonlyArray<readonly number[]>): number[] {
  const unit = vs.filter((v) => v.length > 0).map((v) => {
    const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return n > 0 ? v.map((x) => x / n) : [...v];
  });
  if (unit.length === 0) return [];
  const dim = unit[0].length;
  const m = Array.from({ length: dim }, (_, i) => unit.reduce((s, v) => s + (v[i] ?? 0), 0) / unit.length);
  const n = Math.sqrt(m.reduce((s, x) => s + x * x, 0));
  return n > 0 ? m.map((x) => x / n) : m;
}

const isVec = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x));

// ── Library (voiceprints.json) ───────────────────────────────────────────
// Keys:  p:<pid>|name                    → { name, owner? }
//        p:<pid>|vec:<meetingId>:<label> → { v, meetingId, speaker, secs, at }
//        p:<pid>|neg:<meetingId>:<label> → { v, meetingId, speaker, at }

export interface VoiceVector { v: number[]; meetingId: string; speaker: string; secs?: number; at: number }
export interface VoicePerson {
  id: string;
  name: string;
  owner: boolean;
  vectors: VoiceVector[];       // newest first, at most VOICE_MAX_VECTORS_PER_PERSON
  negatives: VoiceVector[];
}

/** Normalise a name for identity: trimmed, single-spaced, case-folded. */
export const normalizeName = (name: string): string =>
  name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

/** A person's id is derived from the name, so two Macs that learn the same
 *  new name concurrently create the same person, not two. */
export function personIdFor(name: string): string {
  const s = normalizeName(name);
  let h1 = 0x811c9dc5; let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return 'n' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

const pgroup = (pid: string): string => `p:${pid}`;
export const vecKey = (pid: string, meetingId: string, label: string): string =>
  `${pgroup(pid)}|vec:${meetingId}:${label}`;
export const negKey = (pid: string, meetingId: string, label: string): string =>
  `${pgroup(pid)}|neg:${meetingId}:${label}`;
export const nameKey = (pid: string): string => `${pgroup(pid)}|name`;

/** The library as people (live keys only). */
export function libraryPeople(file: KeyedFile): VoicePerson[] {
  const byId = new Map<string, VoicePerson>();
  const get = (pid: string): VoicePerson => {
    let p = byId.get(pid);
    if (!p) { p = { id: pid, name: '', owner: false, vectors: [], negatives: [] }; byId.set(pid, p); }
    return p;
  };
  for (const [k, e] of Object.entries(file.entries)) {
    if (e.v === undefined) continue;
    const g = groupOf(k);
    if (!g.startsWith('p:')) continue;
    const pid = g.slice(2);
    const rest = k.slice(g.length + 1);
    const v = e.v as Record<string, unknown>;
    if (rest === 'name') {
      const p = get(pid);
      p.name = typeof v.name === 'string' ? v.name : '';
      p.owner = v.owner === true;
    } else if ((rest.startsWith('vec:') || rest.startsWith('neg:')) && isVec(v.v)) {
      const item: VoiceVector = {
        v: v.v, meetingId: String(v.meetingId ?? ''), speaker: String(v.speaker ?? ''),
        at: Number(v.at) || e.c, ...(typeof v.secs === 'number' ? { secs: v.secs } : {}),
      };
      (rest.startsWith('vec:') ? get(pid).vectors : get(pid).negatives).push(item);
    }
  }
  const out: VoicePerson[] = [];
  for (const p of byId.values()) {
    if (!p.name && !p.owner) continue;       // vectors of a person whose name key was deleted
    p.vectors.sort((x, y) => y.at - x.at);
    p.vectors = p.vectors.slice(0, VOICE_MAX_VECTORS_PER_PERSON);
    out.push(p);
  }
  return out.sort((x, y) => (x.owner === y.owner ? x.name.localeCompare(y.name) : x.owner ? -1 : 1));
}

/** One stored sample of a person's voice, as `ycal voiceprint samples` lists it. */
export interface VoiceSample { id: string; meetingId: string; speaker: string; at: number; secs: number | null; likeOthers: number | null }

/** A person's samples, newest first. `likeOthers` = how much one sounds like the rest of them (null: it is the only one). */
export function samplesOf(p: VoicePerson): VoiceSample[] {
  return p.vectors.map((x) => {
    const rest = p.vectors.filter((y) => y !== x);
    return {
      id: `${x.meetingId}:${x.speaker}`, meetingId: x.meetingId, speaker: x.speaker, at: x.at, secs: x.secs ?? null,
      likeOthers: rest.length ? Math.round(cosine(x.v, meanVector(rest.map((y) => y.v))) * 100) / 100 : null,
    };
  });
}

/** Ops that drop a person's vectors beyond the newest VOICE_MAX_VECTORS_PER_PERSON. */
function trimOps(file: KeyedFile, pid: string, adding: VoiceVector): KeyedOp[] {
  const all: Array<{ key: string; at: number }> = [{ key: vecKey(pid, adding.meetingId, adding.speaker), at: adding.at }];
  for (const [k, e] of Object.entries(file.entries)) {
    if (e.v === undefined || !k.startsWith(`${pgroup(pid)}|vec:`)) continue;
    if (k === all[0].key) continue;
    all.push({ key: k, at: Number((e.v as { at?: number }).at) || e.c });
  }
  all.sort((x, y) => y.at - x.at);
  return all.slice(VOICE_MAX_VECTORS_PER_PERSON).map((x) => ({ key: x.key, remove: true }));
}

/** Removes of this meeting+label's vector from every person but `pid`. */
function unlearnElsewhereOps(library: KeyedFile, pid: string, meetingId: string, label: string): KeyedOp[] {
  const ops: KeyedOp[] = [];
  for (const [k, e] of Object.entries(library.entries)) {
    if (e.v === undefined) continue;
    const g = groupOf(k);
    if (g !== pgroup(pid) && k === vecKey(g.slice(2), meetingId, label)) ops.push({ key: k, remove: true });
  }
  return ops;
}

/**
 * Learn: this meeting's vector for `label` belongs to `name` (a manual
 * rename in Notes or 是他). Removes the same vector from anyone else it was
 * learned for (the newest manual answer wins), adds it to the person
 * (creating them), and trims to the newest VOICE_MAX_VECTORS_PER_PERSON.
 */
export function learnOps(
  library: KeyedFile, name: string, meetingId: string, label: string,
  vec: { v: number[]; secs?: number }, at: number,
): KeyedOp[] {
  const clean = name.trim().replace(/\s+/g, ' ');
  if (!clean || !isVec(vec.v)) return [];
  const pid = personIdFor(clean);
  const ops: KeyedOp[] = unlearnElsewhereOps(library, pid, meetingId, label);
  if (!library.entries[nameKey(pid)]?.v) ops.push({ key: nameKey(pid), value: { name: clean } });
  const item: VoiceVector = { v: vec.v, meetingId, speaker: label, at, ...(vec.secs !== undefined ? { secs: vec.secs } : {}) };
  ops.push({ key: vecKey(pid, meetingId, label), value: item });
  ops.push(...trimOps(library, pid, item));
  return ops;
}

/** The owner's print: accumulate an online meeting's [Me] vector. */
export function learnOwnerOps(
  library: KeyedFile, meetingId: string, vec: { v: number[]; secs?: number }, at: number,
  label = 'Me',
): KeyedOp[] {
  if (!isVec(vec.v)) return [];
  const ops: KeyedOp[] = unlearnElsewhereOps(library, OWNER_PERSON_ID, meetingId, label);
  if (!library.entries[nameKey(OWNER_PERSON_ID)]?.v) {
    ops.push({ key: nameKey(OWNER_PERSON_ID), value: { name: 'Me', owner: true } });
  }
  const item: VoiceVector = { v: vec.v, meetingId, speaker: label, at, ...(vec.secs !== undefined ? { secs: vec.secs } : {}) };
  ops.push({ key: vecKey(OWNER_PERSON_ID, meetingId, label), value: item });
  ops.push(...trimOps(library, OWNER_PERSON_ID, item));
  return ops;
}

/** 不是他: remember "this voice ≠ this person"; unlearn it if it was learned. */
export function rejectOps(
  library: KeyedFile, personId: string, meetingId: string, label: string,
  vec: { v: number[] }, at: number,
): KeyedOp[] {
  if (!isVec(vec.v)) return [];
  const ops: KeyedOp[] = [
    { key: negKey(personId, meetingId, label), value: { v: vec.v, meetingId, speaker: label, at } },
  ];
  if (library.entries[vecKey(personId, meetingId, label)]?.v !== undefined) {
    ops.push({ key: vecKey(personId, meetingId, label), remove: true });
  }
  return ops;
}

/** What post-meet.sh / voiceprint.py match against. */
export interface VoiceLibrarySnapshot {
  version: 1;
  thresholds: typeof VOICE_THRESHOLDS;
  people: Array<{ id: string; name: string; owner: boolean; centroid: number[]; n: number }>;
  negatives: Array<{ personId: string; v: number[] }>;
}

export function librarySnapshot(file: KeyedFile): VoiceLibrarySnapshot {
  const people = libraryPeople(file);
  return {
    version: 1,
    thresholds: VOICE_THRESHOLDS,
    people: people.filter((p) => p.vectors.length > 0).map((p) => ({
      id: p.id, name: p.name, owner: p.owner,
      centroid: meanVector(p.vectors.map((x) => x.v)).map((x) => Math.round(x * 1e5) / 1e5),
      n: p.vectors.length,
    })),
    negatives: people.flatMap((p) => p.negatives.map((n) => ({ personId: p.id, v: n.v }))),
  };
}

// ── Meeting voices (meeting-voices.json) ─────────────────────────────────
// Keys:  m:<mid>|meta          → { at, mode }
//        m:<mid>|spk:<label>   → { v, secs }
//        m:<mid>|match:<label> → VoiceMatch

export type VoiceMatchStatus = 'auto' | 'candidate';
export interface VoiceMatch {
  personId: string;
  name: string;
  score: number;
  lead: number;
  status: VoiceMatchStatus;
  owner?: boolean;
}

/** post-meet.sh's <base>.voices.json, as diarize.py writes it. */
export interface VoicesSidecar {
  version: 1;
  model?: string;
  mode?: string;
  speakers: Record<string, { v: number[]; secs: number }>;
  matches: Record<string, VoiceMatch>;
  /** Samples not kept because they don't sound like the print (today only `Me`). */
  refused?: Record<string, { like: number; secs: number }>;
}

export interface MeetingVoices {
  meetingId: string;
  at: number;
  mode: string;
  speakers: Record<string, { v: number[]; secs: number }>;
  matches: Record<string, VoiceMatch>;
}

const mgroup = (mid: string): string => `m:${mid}`;
export const meetingGroup = mgroup;
export const matchKey = (mid: string, label: string): string => `${mgroup(mid)}|match:${label}`;

/** Ops recording one processed meeting. Replaces what an earlier run of
 *  the same meeting stored (a reprocess re-labels speakers). */
export function meetingVoicesOps(
  file: KeyedFile, meetingId: string, sidecar: VoicesSidecar, at: number,
): KeyedOp[] {
  const ops: KeyedOp[] = [];
  const keep = new Set<string>();
  ops.push({ key: `${mgroup(meetingId)}|meta`, value: { at, mode: sidecar.mode ?? 'remote' } });
  keep.add(`${mgroup(meetingId)}|meta`);
  for (const [label, s] of Object.entries(sidecar.speakers ?? {})) {
    if (!isVec(s?.v)) continue;
    const k = `${mgroup(meetingId)}|spk:${label}`;
    ops.push({ key: k, value: { v: s.v, secs: Number(s.secs) || 0 } });
    keep.add(k);
  }
  for (const [label, m] of Object.entries(sidecar.matches ?? {})) {
    if (!m || (m.status !== 'auto' && m.status !== 'candidate') || !m.personId) continue;
    const k = matchKey(meetingId, label);
    ops.push({ key: k, value: { ...m } });
    keep.add(k);
  }
  for (const [k, e] of Object.entries(file.entries)) {
    if (groupOf(k) === mgroup(meetingId) && e.v !== undefined && !keep.has(k)) ops.push({ key: k, remove: true });
  }
  return ops;
}

export function meetingVoicesOf(file: KeyedFile, meetingId: string): MeetingVoices | null {
  const g = mgroup(meetingId);
  let found = false;
  const out: MeetingVoices = { meetingId, at: 0, mode: 'remote', speakers: {}, matches: {} };
  for (const [k, e] of Object.entries(file.entries)) {
    if (e.v === undefined || groupOf(k) !== g) continue;
    found = true;
    const rest = k.slice(g.length + 1);
    const v = e.v as Record<string, unknown>;
    if (rest === 'meta') { out.at = Number(v.at) || 0; out.mode = String(v.mode ?? 'remote'); }
    else if (rest.startsWith('spk:') && isVec(v.v)) out.speakers[rest.slice(4)] = { v: v.v, secs: Number(v.secs) || 0 };
    else if (rest.startsWith('match:')) out.matches[rest.slice(6)] = v as unknown as VoiceMatch;
  }
  return found ? out : null;
}

/** Ops that drop meetings older than VOICE_MEETING_RETAIN_DAYS (by their
 *  recorded time). Stamped removes, so the prune itself syncs. */
export function pruneMeetingVoicesOps(file: KeyedFile, now: number): KeyedOp[] {
  const cutoff = now - VOICE_MEETING_RETAIN_DAYS * 24 * 60 * 60 * 1000;
  const old = new Set<string>();
  for (const [k, e] of Object.entries(file.entries)) {
    if (e.v === undefined || !k.endsWith('|meta')) continue;
    const at = Number((e.v as { at?: number }).at) || 0;
    if (at > 0 && at < cutoff) old.add(groupOf(k));
  }
  const ops: KeyedOp[] = [];
  for (const [k, e] of Object.entries(file.entries)) {
    if (old.has(groupOf(k)) && e.v !== undefined) ops.push({ key: k, remove: true });
  }
  return ops;
}

/** meeting-voices.json only: drop per-key deletes older than
 *  VOICE_TOMBSTONE_RETAIN_MS so the file does not grow forever. A
 *  long-offline Mac may then re-send those old meetings' vectors; they are
 *  older than the 30-day window and are pruned again on the next run.
 *  Never used on voiceprints.json. */
export function compactKeyed(file: KeyedFile, now: number): KeyedFile {
  const entries: Record<string, LwwEntry> = {};
  for (const [k, e] of Object.entries(file.entries)) {
    if (e.v === undefined && now - e.c > VOICE_TOMBSTONE_RETAIN_MS) continue;
    entries[k] = e;
  }
  return { ...file, entries };
}

// ── Speaker names: manual > voice > Claude ───────────────────────────────

/** Notes' speaker id for a transcript label (must equal notesStore's). */
export const speakerIdOf = (label: string): string =>
  'sp-' + label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');

/**
 * The name a speaker shows, and where it came from. A manual name (Notes
 * rename / 是他) always wins; then an auto voice match; then Claude's
 * speakerMap guess. A candidate match never supplies the name.
 */
export function resolveSpeakerName(input: {
  manual?: string | null;
  voice?: VoiceMatch | null;
  claude?: string | null;
  ownerName?: string | null;
}): { name: string | null; source: 'manual' | 'voice' | 'claude' | null } {
  if (input.manual && input.manual.trim()) return { name: input.manual.trim(), source: 'manual' };
  if (input.voice && input.voice.status === 'auto') {
    return { name: input.voice.owner ? (input.ownerName || 'Me') : input.voice.name, source: 'voice' };
  }
  if (input.claude && input.claude.trim()) return { name: input.claude.trim(), source: 'claude' };
  return { name: null, source: null };
}

/** Notes' placeholder names ("Speaker 2", "Room 1", "Other speaker", raw labels):
 *  never learned as a person. */
export const isDefaultSpeakerName = (name: string): boolean =>
  /^(speaker\s*\d+|other speaker|other|spk\s*\d+|room[\s·]*\d+|unsure|me\??|unknown|unmapped)$/i.test(name.trim());
