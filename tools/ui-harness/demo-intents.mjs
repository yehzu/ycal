// Synthetic, fictional dataset for the intents feature (no real calendar
// content). Dev-only: never imported by the app build.
//
//   YCAL_HARNESS_DEMO=intents npx vite --config tools/ui-harness/vite.config.mjs
//   → http://localhost:5199/            intents seeded (inbox, tags, pages)
//   → http://localhost:5199/?intents=empty   zero intents (0.8.57 look + "+ Intent")
//
// "Now" is pinned to Fri 2026-12-18 17:05 local, like the F-fused prototype.
// The intents were "created" four days earlier, so older meetings only show
// up after "Backfill 14 days".

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isoLocal = (d) => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
const day0 = (d) => `${ymd(d)}T00:00:00`;

// One demo note has its full text too (summary.md); the others show the
// fallback, a note with lists only.
const PINWHEEL_MD = `## TL;DR
The rollout goes to **two more teams** next sprint. The rollback plan still needs an owner; see [the rollout plan](https://example.com/rollout) for the *draft* dates.

## Decisions
- **Next teams**: Payments and Ops, in sprint 52
  - Payments first, because its on-call covers the holidays
  - Ops one week later
- **Rollback**: one runbook for both teams

## Speaker mapping
- [SPK1] — Person 1 (named in the invite)
- [SPK2] — unmapped

## Action items
| Owner | What | Due |
|---|---|---|
| Person 1 | Book the two onboarding slots | 12/22 |
| Me | Write the rollback runbook | 12/23 |
| [SPK2] | Tell Payments and Ops | — |
| Person 1 | Check the [quota page](https://example.com/quota) | — |
| Me | Share the rollout plan | today |

## Open questions
- Who signs off the rollback?

| Team | Size |
|---|---|
| Payments | 8 |
| Ops | 5 |

## Follow-ups for me
- Ask for a rollback owner before Monday.
`;

export function loadIntentsDemo() {
  const NOW = new Date(2026, 11, 18, 17, 5);
  const accounts = [{ id: 'acct', email: 'demo@example.com', name: 'Demo User', picture: null }];
  const CALS = [
    ['work', 'Work', '#4a6fa5'], ['oneone', '1:1s', '#7b5ea7'], ['personal', 'Personal', '#5f8a55'],
    ['family', 'Family', '#b0605a'], ['holidays', 'Holidays', '#a08a4a'],
  ];
  const calendars = CALS.map(([id, name, color], i) => ({
    id, accountId: 'acct', name, description: null, primary: i === 0, selected: true,
    color, foregroundColor: '#fff', accessRole: i === 4 ? 'reader' : 'owner',
  }));
  const calVisible = Object.fromEntries(CALS.map(([id]) => [`acct|${id}`, true]));
  const calRoles = { 'acct|holidays': 'holiday' };
  const color = Object.fromEntries(CALS.map(([id, , c]) => [id, c]));
  const people = (n, tag = 'p') => Array.from({ length: n }, (_, k) => ({
    email: `${tag}${k}@example.com`, name: `Person ${k}`, organizer: k === 0, self: false,
    rsvp: 'accepted', optional: false, resource: false, additionalGuests: 0,
  }));
  const at = (day, h, m = 0) => new Date(2026, 11, day, h, m);
  const events = [];
  let n = 0;
  const E = (day, sh, sm, eh, em, title, cal, extra = {}) => {
    const id = extra.recurringEventId ?? `e${n + 1}`;
    const ev = {
      id: extra.id ?? `ev${++n}`, title, calendarId: cal, accountId: 'acct', color: color[cal],
      start: isoLocal(at(day, sh, sm)), end: isoLocal(at(day, eh, em)), allDay: false,
      location: null, description: null, colorId: null, htmlLink: 'https://calendar.google.com/',
      status: 'confirmed', eventType: 'default', rsvp: 'accepted', attendees: people(extra.ppl ?? 3, extra.tag ?? id),
      ...extra,
    };
    delete ev.ppl; delete ev.tag;
    events.push(ev);
    return ev;
  };
  // Daily standup series (recurringEventId shared by every instance).
  for (const d of [7, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22]) {
    E(d, 9, 30, 9, 45, 'Standup', 'work', { id: `standup_${d}`, recurringEventId: 'standup', ppl: 6 });
  }
  E(9, 13, 0, 14, 0, 'AI adoption metrics', 'work', { id: 'metrics' });
  E(11, 10, 0, 11, 0, 'Weekly update to Chair', 'work', { id: 'chair_11', recurringEventId: 'chair', ppl: 2 });
  E(14, 10, 0, 11, 0, 'Compass × Juniper sync', 'work', { id: 'compass_sync' });
  E(14, 14, 0, 14, 30, 'Quick check: release blocker', 'work', { id: 'blocker' });
  E(14, 15, 0, 16, 0, 'Agent eval harness', 'work', { id: 'evalh' });
  E(15, 11, 0, 12, 0, 'Hiring loop: backend', 'work', { id: 'hiring', ppl: 4 });
  E(15, 18, 30, 19, 30, 'Gym', 'personal', { id: 'gym', ppl: 0, attendees: [] });
  E(16, 10, 0, 11, 0, 'Team adoption office hours', 'work', { id: 'office_hours', ppl: 8 });
  E(16, 14, 0, 15, 0, '1:1 with Nia', 'oneone', { id: 'oneone_nia', ppl: 1 });
  E(17, 15, 0, 16, 0, 'Compass demo prep', 'work', { id: 'compass_demo' });
  E(17, 8, 0, 9, 0, 'Focus block', 'work', { id: 'focus', eventType: 'focusTime', ppl: 0, attendees: [] }); // not an inbox row
  E(17, 13, 0, 13, 30, 'Declined vendor pitch', 'work', { id: 'declined', rsvp: 'declined' });
  E(18, 11, 0, 12, 0, 'Weekly update to Chair', 'work', { id: 'chair_18', recurringEventId: 'chair', ppl: 2 });
  E(18, 16, 0, 16, 45, 'Pinwheel rollout review', 'work', { id: 'pinwheel' });       // just ended → red dot
  E(18, 19, 0, 20, 30, 'Family dinner', 'family', { id: 'dinner', ppl: 0, attendees: [] });
  E(22, 14, 0, 15, 0, 'Agent pipeline design review', 'work', { id: 'future_agents' });
  E(25, 11, 0, 12, 0, 'Weekly update to Chair', 'work', { id: 'chair_25', recurringEventId: 'chair', ppl: 2 });
  // Excluded from the inbox: all-day, holiday, OOO, working location.
  events.push({ id: 'solstice', title: 'Winter solstice', calendarId: 'holidays', accountId: 'acct', color: color.holidays,
    start: day0(at(21, 0)), end: day0(at(22, 0)), allDay: true, location: null, description: null, colorId: null,
    htmlLink: null, status: 'confirmed', eventType: 'default', rsvp: null });
  events.push({ id: 'wl_16', title: 'Home', calendarId: 'work', accountId: 'acct', color: color.work,
    start: day0(at(16, 0)), end: day0(at(17, 0)), allDay: true, location: null, description: null, colorId: null,
    htmlLink: null, status: 'confirmed', eventType: 'workingLocation', rsvp: null,
    workingLocation: { kind: 'home', label: 'Home' } });

  // Recorded notes. `intentGuesses` mirror note.json "intents" from the
  // summary step; ids refer to the seeded intents below.
  const NOTES = {
    pinwheel: { sum: 'Rollout to two more teams next sprint; rollback plan needs an owner.', dec: ['Roll out to Payments and Ops in sprint 52'], act: [['Write the rollback runbook', 'Me'], ['Book the two onboarding slots', 'Person 1'], ['Tell Payments and Ops', '[SPK2]'], ['Share the rollout plan', 'Me']], g: ['studio-agents', 'studio'], md: PINWHEEL_MD },
    compass_demo: { sum: 'Demo flow agreed; the data seeding step is still manual.', dec: ['Demo uses the staging tenant'], act: [['Automate data seeding', 'Person 1']], g: ['compass'] },
    oneone_nia: { sum: 'Career plan check-in; wants to lead the next migration.', dec: [], act: [['Share migration brief with Nia', 'Me']], g: ['juniper'] },
    office_hours: { sum: 'Three teams asked for review-bot onboarding.', dec: ['Weekly office hours continue through January'], act: [['Publish onboarding checklist', 'Person 2']], g: ['studio-adopt', 'studio'] },
    hiring: { sum: 'Two candidates move to final round.', dec: ['Final round on Monday'], act: [], g: ['juniper'] },
    evalh: { sum: 'Eval harness covers 40% of agent tasks; flaky judge prompts.', dec: ['Pin the judge model'], act: [['Add regression set for tool calls', 'Person 0']], g: ['studio-agents'] },
    compass_sync: { sum: 'Integration milestones aligned across both teams.', dec: ['Shared backlog in one board'], act: [['Send milestone doc', 'Me']], g: ['compass', 'juniper'] },
    chair_11: { sum: 'Reported adoption metrics and hiring status.', dec: [], act: [['Prepare Q1 budget draft', 'Me']], g: ['chair'] },
    metrics: { sum: 'Defined the four adoption metrics.', dec: ['Track weekly in the tools review'], act: [], g: ['studio-adopt'] },
  };
  const notes = [];
  const noteBodies = {};
  for (const [id, x] of Object.entries(NOTES)) {
    const ev = events.find((e) => e.id === id);
    const startedAt = new Date(ev.start).getTime();
    const sum = {
      id, eventId: id, accountId: 'acct', title: ev.title, date: ev.start.slice(0, 10), startedAt,
      durationSec: (new Date(ev.end) - new Date(ev.start)) / 1000, status: 'review',
      speakerInitials: ['D', 'P'], pendingTermCount: 0, stale: false, hasAudio: false,
      hasTranscript: true, hasSummary: true, hue: 160, updatedAt: startedAt,
      intentGuesses: x.g, summaryHead: x.sum,
    };
    // A few rows exist only as Drive archives (recorded on another Mac):
    // demo mode leaves them out of the fast local list, like the real one.
    if (id === 'compass_demo' || id === 'hiring' || id === 'metrics') sum.driveOnly = true;
    notes.push(sum);
    noteBodies[id] = {
      ...sum, audioFile: null, summary: [x.sum], decisions: x.dec,
      actions: x.act.map(([text, owner], k) => ({ id: `a${k}`, text, owner, done: false })),
      openQuestions: [], followups: [], ...(x.md ? { markdown: x.md } : {}),
      speakers: [{ id: 'S0', label: 'Me', name: 'Demo User', initials: 'D', role: null, hue: 160 }],
      segments: [{ id: 'g0', speakerId: 'S0', t: 0, html: x.sum }], terms: [],
      transcribedAt: startedAt, noteAt: startedAt, modelVer: null, correctedBy: null, source: 'note-json', peaks: [],
    };
  }

  // An ad-hoc recording: a Meet started without a calendar event, so its id
  // is the recorder's synthetic `meet-…` and no event carries it.
  {
    const id = 'meet-demo-adhoc';
    const startedAt = NOW.getTime() - 95 * 60 * 1000;
    const sum = {
      id, eventId: id, accountId: 'acct', title: 'Quick sync', date: isoLocal(new Date(startedAt)).slice(0, 10), startedAt,
      durationSec: 15 * 60, status: 'review', speakerInitials: ['D', 'P'], pendingTermCount: 0, stale: false,
      hasAudio: false, hasTranscript: true, hasSummary: true, hue: 40, updatedAt: startedAt,
      summaryHead: 'Agreed to move the vendor review to Thursday.',
      driveOnly: true,
    };
    notes.push(sum);
    noteBodies[id] = {
      ...sum, audioFile: null, summary: [sum.summaryHead], decisions: [], actions: [], openQuestions: [], followups: [],
      speakers: [{ id: 'S0', label: 'Me', name: 'Demo User', initials: 'D', role: null, hue: 40 }],
      segments: [{ id: 'g0', speakerId: 'S0', t: 0, html: sum.summaryHead }], terms: [],
      transcribedAt: startedAt, noteAt: startedAt, modelVer: null, correctedBy: null, source: 'note-json', peaks: [],
    };
  }

  // Intent tree + a few confirmed filings (applied as real commands by
  // harness.ts through @shared/intents, so the merge code runs too).
  const created = NOW.getTime() - 4 * 24 * 60 * 60 * 1000;
  const intentsDemo = {
    createdAt: created,
    intents: [
      { id: 'work', name: 'Work', parent: null, color: '#4a6fa5' },
      { id: 'studio', name: 'AI-first studio', parent: 'work', color: '#3f7f9e' },
      { id: 'studio-agents', name: 'Agent pipeline', parent: 'studio', color: '#3f7f9e' },
      { id: 'studio-adopt', name: 'Team adoption', parent: 'studio', color: '#3f7f9e' },
      { id: 'compass', name: 'Compass', parent: 'work', color: '#c07a2e' },
      { id: 'juniper', name: 'Juniper team', parent: 'work', color: '#6d5fa3' },
      { id: 'chair', name: 'Reporting to Chair', parent: 'work', color: '#9a4f6a' },
      { id: 'personal', name: 'Personal', parent: null, color: '#5f8a55' },
      { id: 'body', name: 'Body & mind', parent: 'personal', color: '#4f9273' },
      { id: 'family', name: 'Family', parent: 'personal', color: '#b0605a' },
    ],
    assign: [
      { eventId: 'compass_sync', ids: ['compass', 'juniper'] },
      { eventId: 'chair_11', seriesId: 'chair', ids: ['chair'] },   // series rule → chair_18 / chair_25 solid
      { eventId: 'standup_15', seriesId: 'standup', none: true },
      { eventId: 'gym', ids: ['body'] },
      { eventId: 'evalh', ids: ['studio-agents'] },
    ],
  };

  return {
    now: isoLocal(NOW),
    accounts, calendars, events,
    ui: { accountsActive: { acct: true }, calVisible, calRoles, showWeather: false, units: 'C', showWeekNums: false },
    rhythm: { defaults: [{ fromDate: '0000-01-01', wakeMin: 7 * 60, sleepMin: 23 * 60 }], overrides: {} },
    weather: [], notes, noteBodies, intentsDemo,
  };
}
