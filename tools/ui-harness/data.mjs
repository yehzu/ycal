// UI harness data loaders. Dev-only: never imported by the app build.
//
// Two sources, chosen at serve time by env (data is read from disk on every
// request and is never copied into the repo):
//   YCAL_HARNESS_DATA=<dir>        a read-only `ycal ... --format json` export:
//                                  <dir>/{accounts,calendars,events}.json
//   YCAL_HARNESS_DEMO=intents      a synthetic, fictional dataset for the
//                                  intents feature (demo-intents.mjs).
//   YCAL_HARNESS_PROTOTYPE=<file>  the B-redesign prototype HTML; its demo
//                                  arrays (CALS / EV / AD / MEV / NOTES …) are
//                                  evaluated to build a matching dataset.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadIntentsDemo } from './demo-intents.mjs';

const PALETTE = [
  '#286960', '#986026', '#5f61a1', '#4f8a7c', '#7b8a3e', '#3f6f8f', '#6b7f6a',
  '#b0574a', '#a0782f', '#c07a8f', '#8a6aa6', '#4d7a9a', '#7a7f9e', '#5d7f5a',
];
const hashIdx = (s, n) => parseInt(createHash('sha1').update(s).digest('hex').slice(0, 8), 16) % n;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// All-day dates use the app's shape (`YYYY-MM-DDT00:00:00`, local), see
// isoFromGoogleDate in src/main/calendar.ts.
const day0 = (d) => `${ymd(d)}T00:00:00`;
const isoLocal = (d) => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
const calKey = (a, c) => `${a}|${c}`; // must match src/renderer/src/store.ts

const baseRhythm = { defaults: [{ fromDate: '0000-01-01', wakeMin: 450, sleepMin: 1350 }], overrides: {} };

// ── real export ────────────────────────────────────────────────────────────
export function loadReal(dir) {
  const read = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const accounts = read('accounts.json').accounts.map((a) => ({
    id: a.id, email: a.email, name: a.name ?? null, picture: null,
  }));
  const byEmail = new Map(accounts.map((a) => [a.email, a.id]));
  const calsRaw = read('calendars.json').calendars;
  const calendars = calsRaw.map((c) => ({
    id: c.id,
    accountId: c.accountId ?? byEmail.get(c.account),
    name: c.name,
    description: c.description ?? null,
    primary: !!c.primary,
    selected: c.selected !== false,
    color: PALETTE[hashIdx(c.id, PALETTE.length)],
    foregroundColor: '#ffffff',
    accessRole: c.accessRole ?? 'reader',
  }));
  const calVisible = {};
  const calRoles = {};
  for (const c of calsRaw) {
    const k = calKey(c.accountId ?? byEmail.get(c.account), c.id);
    calVisible[k] = c.visible !== false;
    if (c.role && c.role !== 'normal') calRoles[k] = c.role;
  }
  const colorOf = new Map(calendars.map((c) => [calKey(c.accountId, c.id), c.color]));
  const events = read('events.json').events.map((e) => {
    const accountId = byEmail.get(e.calendar?.account) ?? accounts[0]?.id;
    const calendarId = e.calendar?.id ?? 'primary';
    return {
      id: e.id,
      calendarId,
      accountId,
      start: e.start,
      end: e.end,
      allDay: !!e.allDay,
      title: e.title ?? '(no title)',
      location: e.location ?? null,
      description: e.description ?? null,
      color: colorOf.get(calKey(accountId, calendarId)) ?? PALETTE[0],
      colorId: null,
      htmlLink: e.url ?? null,
      status: e.status ?? 'confirmed',
      eventType: e.eventType ?? 'default',
      rsvp: e.rsvp ?? null,
      meetUrl: e.meetUrl ?? e.hangoutLink ?? undefined,
      attendees: e.attendees ?? undefined,
    };
  });
  const accountsActive = Object.fromEntries(accounts.map((a) => [a.id, true]));
  const { notes, noteBodies } = loadRealNotes(join(dir, 'notes'));
  return {
    now: null,
    accounts, calendars, events,
    ui: { accountsActive, calVisible, calRoles, showWeather: true, units: 'C', showWeekNums: false },
    rhythm: baseRhythm, weather: [], notes, noteBodies,
  };
}

// Real notes: <dir>/notes/<eventId>.json, each the output of the read-only
// `ycal note <id> --include-transcript --format json`.
// YCAL_HARNESS_FAKE_VOICE=1 adds one voiceprint *candidate* to the first
// named speaker so the 是他／不是他 controls can be shown — simulated, since
// a library with no learned people never produces one.
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function loadRealNotes(dir) {
  const notes = [];
  const noteBodies = {};
  if (!existsSync(dir)) return { notes, noteBodies };
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const n = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const started = Date.parse(n.startedAt);
    const speakers = (n.speakers ?? []).map((sp, k) => ({
      id: sp.label, label: sp.label, name: sp.name, initials: String(sp.name).slice(0, 1),
      role: sp.role ?? null, hue: (140 + k * 47) % 360,
    }));
    const byName = new Map(speakers.map((sp) => [sp.name, sp.id]));
    const segments = (n.transcript ?? []).map((g, k) => ({
      id: `g${k}`, speakerId: byName.get(g.speaker) ?? g.speaker, t: g.t, html: esc(g.text),
    }));
    if (process.env.YCAL_HARNESS_FAKE_VOICE === '1') {
      const sp = speakers.find((x) => /^SPK/.test(x.id));
      if (sp) sp.voice = { status: 'candidate', name: sp.name, personId: 'p-fake', score: 0.58 };
    }
    const sum = {
      id: n.eventId, eventId: n.eventId, accountId: n.accountId, title: n.title, date: n.date,
      startedAt: started, durationSec: (n.durationMinutes ?? 0) * 60, status: 'review',
      speakerInitials: speakers.slice(0, 4).map((x) => x.initials), pendingTermCount: 0, stale: false,
      hasAudio: false, hasTranscript: !!n.has?.transcript, hasSummary: !!n.has?.summary,
      hue: 160, updatedAt: started,
    };
    notes.push(sum);
    noteBodies[n.eventId] = {
      ...sum, audioFile: null, summary: n.summary ?? [], decisions: n.decisions ?? [],
      actions: (n.actions ?? []).map((a, k) => ({ id: `a${k}`, text: a.text, owner: a.owner ?? null, done: !!a.done })),
      openQuestions: n.openQuestions ?? [], followups: n.followups ?? [], speakers, segments, terms: [],
      transcribedAt: started, noteAt: started, modelVer: null, correctedBy: null,
      source: n.source ?? 'note-json', peaks: [],
    };
  }
  return { notes, noteBodies };
}

// ── prototype demo ─────────────────────────────────────────────────────────
function evalPrototype(file) {
  const html = readFileSync(file, 'utf8');
  const a = html.indexOf('const CALS=');
  const b = html.indexOf('const S={');
  if (a < 0 || b < 0) throw new Error('prototype data block not found');
  const src = html.slice(a, b);
  // eslint-disable-next-line no-new-func
  return new Function(`${src}; return {CALS,TODAY,NOW,WAKE,SLEEP,PLACE,LOAD,EV,AD,MEV,WX,NOTES,REC};`)();
}

export function loadPrototype(file) {
  const P = evalPrototype(file);
  const ACCTS = { q: 'qingyu', h: 'home', t: 'trail' };
  const accounts = [
    { id: 'qingyu', email: 'lin@qingyu.example', name: '林知遠', picture: null },
    { id: 'home', email: 'lin@home.example', name: '家', picture: null },
    { id: 'trail', email: 'lin@trail.example', name: '山徑', picture: null },
  ];
  const calendars = P.CALS.map((c, i) => ({
    id: `cal${i}`, accountId: ACCTS[c.a], name: c.n, description: null,
    primary: i < 3, selected: true, color: c.c, foregroundColor: '#fff', accessRole: 'owner',
  }));
  const calVisible = {};
  const calRoles = {};
  P.CALS.forEach((c, i) => {
    const k = calKey(ACCTS[c.a], `cal${i}`);
    calVisible[k] = !c.off;
    if (c.ro) calRoles[k] = 'subscribed';
    if (c.tm) calRoles[k] = 'teamOoo';
  });
  const cal = (i) => ({ calendarId: `cal${i}`, accountId: ACCTS[P.CALS[i].a], color: P.CALS[i].c });
  const weekStart = new Date(2026, 11, 14); // Monday of the prototype week
  const at = (dayOff, h) => {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + dayOff);
    d.setHours(Math.floor(h), Math.round((h % 1) * 60), 0, 0);
    return d;
  };
  const base = (id, title) => ({
    id, title, location: null, description: null, colorId: null,
    htmlLink: 'https://calendar.google.com/', status: 'confirmed', eventType: 'default', rsvp: 'accepted',
  });
  const RSVP = { ten: 'tentative', na: 'needsAction', dec: 'declined' };
  const att = (email, name, rsvp, organizer = false) => ({
    email, name, organizer, self: false, rsvp, optional: false, resource: false, additionalGuests: 0,
  });
  const people = [
    att('lin@qingyu.example', '林知遠', 'accepted', true),
    att('chen@home.example', '陳沐晴', 'accepted'),
    att('hsu@trail.example', '許望山', 'tentative'),
  ];
  const events = [];
  for (const e of P.EV) {
    const ev = {
      ...base(e.id, e.t), ...cal(e.c),
      start: isoLocal(at(e.d, e.s)), end: isoLocal(at(e.d, e.e)), allDay: false,
    };
    if (e.loc && e.loc !== '@') ev.location = e.loc;
    if (e.loc === '@') ev.meetUrl = `meet.google.com/abc-${e.id}-xyz`;
    if (e.st && RSVP[e.st]) ev.rsvp = RSVP[e.st];
    if (e.st === 'ooo') ev.eventType = 'outOfOffice';
    if (e.mg) {
      ev.mergedFrom = [
        { id: e.id, calendarId: ev.calendarId, accountId: ev.accountId, color: ev.color, htmlLink: null },
        ...Array.from({ length: e.mg }, (_, k) => ({
          id: `${e.id}-m${k}`, calendarId: `cal${3 + k}`, accountId: 'qingyu', color: P.CALS[3 + k].c, htmlLink: null,
        })),
      ];
    }
    if (P.NOTES[e.id]) ev.attendees = people;
    events.push(ev);
  }
  // All-day + multi-day (dates in December; >31 rolls into January).
  const dec = (n) => (n > 31 ? new Date(2027, 0, n - 31) : new Date(2026, 11, n));
  P.AD.forEach((a, i) => {
    const id = `ad${i}`;
    if (a.sub && /\d\d:\d\d/.test(a.sub)) {
      // Timed overnight event (22:00 – 01:00).
      const [s, e] = a.sub.split('–').map((x) => x.trim());
      const sd = dec(a.a); const ed = dec(a.b);
      sd.setHours(+s.slice(0, 2), +s.slice(3, 5)); ed.setHours(+e.slice(0, 2), +e.slice(3, 5));
      events.push({ ...base(id, a.t), ...cal(a.c), start: isoLocal(sd), end: isoLocal(ed), allDay: false, rsvp: RSVP[a.st] ?? 'accepted' });
      return;
    }
    const end = dec(a.b); end.setDate(end.getDate() + 1);
    const ev = { ...base(id, a.t), ...cal(a.c), start: day0(dec(a.a)), end: day0(end), allDay: true };
    if (a.st === 'ooo' && P.CALS[a.c].tm) ev.title = `${a.t}：${a.sub ?? ''}`;
    else if (a.st === 'ooo') ev.eventType = 'outOfOffice';
    events.push(ev);
  });
  // Month-only timed events: [date, hour, title, cal, status].
  P.MEV.forEach((m, i) => {
    const d = dec(m[0]); d.setHours(Math.floor(m[1]), Math.round((m[1] % 1) * 60));
    const e2 = new Date(d); e2.setHours(e2.getHours() + 1);
    events.push({ ...base(`mev${i}`, m[2]), ...cal(m[3]), start: isoLocal(d), end: isoLocal(e2), allDay: false, rsvp: RSVP[m[4]] ?? 'accepted' });
  });
  // Working-location chips (h = home, o = office) for the prototype week.
  P.PLACE.forEach((p, i) => {
    if (p !== 'h' && p !== 'o') return;
    const d = at(i, 0); const n = new Date(d); n.setDate(n.getDate() + 1);
    events.push({
      ...base(`wl${i}`, p === 'h' ? 'Home' : 'Office'), ...cal(0),
      start: day0(d), end: day0(n), allDay: true, eventType: 'workingLocation', rsvp: null,
      workingLocation: { kind: p === 'h' ? 'home' : 'office', label: p === 'h' ? '在家' : '辦公室' },
    });
  });
  const glyph = { s: 'sun', c: 'cloud', r: 'rain' };
  const weather = Object.entries(P.WX).map(([day, [g, t]]) => ({
    // WeatherDay temps are °F (the app converts for display).
    date: ymd(dec(+day)), glyph: glyph[g] ?? null, hi: Math.round(t * 9 / 5 + 32), lo: Math.round((t - 6) * 9 / 5 + 32), summary: "",
  }));
  // Meeting notes.
  const notes = [];
  const noteBodies = {};
  for (const [id, n] of Object.entries(P.NOTES)) {
    const ev = events.find((e) => e.id === id);
    const started = new Date(ev.start).getTime();
    const sum = {
      id, eventId: id, accountId: ev.accountId, title: n.t, date: ev.start.slice(0, 10),
      startedAt: started, durationSec: (new Date(ev.end) - new Date(ev.start)) / 1000,
      status: 'review', speakerInitials: n.ppl.map((p) => p[0].slice(0, 1)), pendingTermCount: 0,
      stale: false, hasAudio: false, hasTranscript: true, hasSummary: true, hue: 160, updatedAt: started,
    };
    notes.push(sum);
    const speakers = n.ppl.map((p, k) => ({
      id: `S${k}`, label: p[0], name: p[0], initials: p[0].slice(0, 1), role: p[1] || null, hue: 160 + k * 60,
    }));
    const tr = (n.tr ?? []).map(([t, who, text, vp], k) => {
      const [m, s] = t.split(':').map(Number);
      return { id: `g${k}`, speakerId: speakers.find((sp) => sp.name === who)?.id ?? 'S0', t: m * 60 + s, html: text, vp };
    });
    // A voice suggestion on the first speaker, so 是他／不是他 renders.
    if (tr.some((g) => g.vp)) speakers[0].voice = { status: 'candidate', name: speakers[0].name, personId: 'p0', score: 0.6 };
    noteBodies[id] = {
      ...sum, audioFile: null, summary: [n.sum], decisions: n.dec,
      actions: n.act && n.act !== '—' ? [{ id: 'a0', text: n.act, owner: null, done: false }] : [],
      openQuestions: [], followups: [], speakers, segments: tr.map(({ vp, ...g }) => g), terms: [],
      transcribedAt: started, noteAt: started, modelVer: null, correctedBy: null, source: 'note-json', peaks: [],
    };
  }
  return {
    now: isoLocal(at(P.TODAY, P.NOW)),
    accounts, calendars, events,
    ui: {
      accountsActive: { qingyu: true, home: true, trail: true }, calVisible, calRoles,
      showWeather: true, units: 'C', showWeekNums: false,
    },
    rhythm: { defaults: [{ fromDate: '0000-01-01', wakeMin: P.WAKE * 60, sleepMin: P.SLEEP * 60 }], overrides: {} },
    weather, notes, noteBodies,
  };
}

export function loadHarnessData() {
  if (process.env.YCAL_HARNESS_DEMO === 'intents') return loadIntentsDemo();
  if (process.env.YCAL_HARNESS_PROTOTYPE) return loadPrototype(process.env.YCAL_HARNESS_PROTOTYPE);
  if (process.env.YCAL_HARNESS_DATA) return loadReal(process.env.YCAL_HARNESS_DATA);
  throw new Error('Set YCAL_HARNESS_DEMO=intents, YCAL_HARNESS_DATA=<export dir> or YCAL_HARNESS_PROTOTYPE=<yCal-B.html>');
}
