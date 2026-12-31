// Companion mode in Zen, and the question at its second look — framework-free.
//
//   npm run test:companion
//
// 2026-12-29/30, three meetings in a meeting room joined from Zen: the mic let
// go two minutes in, no room code could be read, and each recording stopped as
// if the call had been left. The other ways to be wrong: a recording that stops
// because its owner is taking notes in front of the meeting's tab, one that goes
// on after the tab is closed or for long after the call was left, and anything
// but a room code leaving the browser's session file.
// The "record?" question itself: test:ask-panel, which has the same harness.
//
// The REAL detector and the REAL recorder, one child process and throwaway HOME
// per scenario. Stubs: `electron` (its windows can be clicked), osascript and
// pgrep (one Zen window, described by the scenario), ./micUsage, ./calendar, a
// fake record-meet.sh. The session file is a real .jsonlz4. The clock is moved
// by hand. Nothing here touches the real userData, ~/.ycal or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const SEC = 1000, MIN = 60 * SEC;
const ROOM = 'abc-defg-hij', NEXT = 'xyz-abcd-efg', OTHER = 'uvw-abcd-efg';
const PRIVATE = 'https://private.example/secret-page';
const LEFT = 'inMeet-false-mic-released', GONE = 'room-tab-gone', UNANSWERED = 'room-handover-unanswered', DECLINED = 'room-handover-declined';

// step: [until minute, what changes at its beginning, recording at its end?, { asks }]
// What changes carries over to the next step:
//   tabs — Zen's tabs ('meet', 'next', 'other' — another room under the meeting's title —, 'docs'); on — the one in front; app — the frontmost app
//   called — the Meet window's title; beside — it has a window of its own, behind
//   mic — a browser holds it; file — the session file: 'ok', 'broken', 'renamed', 'empty', 'huge', 'locked', 'gone'
//   chrome — the room of a Chrome tab in front ('' = none, 'behind' = the meeting's, behind another tab; not running unless given)
//   slowTabs — Chrome names its Meet tab, but times out on which one is in front; idle — the Mac's state
//   slowZen — whether Zen is running takes a while to answer; quit — Zen is gone
//   stop — stopped by hand; relaunch — yCal is gone and starts again
//   click — answer the first question. asks — how many are on screen at the step's end.
const JOINED = [0, { tabs: ['docs', 'meet'], on: 'meet', mic: true }, true];
const SCENARIOS = {
  companion: {
    name: 'green room, then Companion mode, notes in front from the sixth minute: asked at the second look while it goes on recording; answered yes, recorded until the tab is closed',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true, { asks: 0 }], [14, {}, true, { asks: 1 }], [15, { click: 'start' }, true, { asks: 0 }], [26, { app: 'Slack' }, true, { asks: 0 }], [30, { on: 'meet', app: 'zen' }, true],
      [40, {}, true], [43, { tabs: ['docs'], on: 'docs' }, false]],
    starts: ['ev'], stops: [GONE],
  },
  comesBack: {
    name: '…the tab back in front instead: that is an answer, the question gone and not put again',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { on: 'meet' }, true, { asks: 0 }], [40, { on: 'docs' }, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  saysNo: {
    name: '…answered no: stops, and nothing asks again',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { click: 'skip' }, false, { asks: 0 }], [25, { on: 'meet' }, false, { asks: 0 }]], starts: ['ev'], stops: [DECLINED],
  },
  saysNoInNext: {
    name: '…answered no from inside the next call: that one is recorded',
    twin: true, steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [14.3, { tabs: ['meet', 'next'], on: 'next', mic: true }, true, { asks: 1 }], [17, { click: 'skip' }, true, { asks: 0 }]], starts: ['ev', 'nx'], stops: [DECLINED],
  },
  saysNoThenNext: {
    name: '…answered no, and the next call joined a minute later: recorded at once, without the usual pause',
    twin: true, steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { click: 'skip' }, false], [16, {}, false], [17, { tabs: ['meet', 'next'], on: 'next', mic: true }, true, { asks: 0 }]], starts: ['ev', 'nx'], stops: [DECLINED],
  },
  muteWhileAsked: {
    name: '…Zen\'s file unreadable while the question is up: it still runs out',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [16, { file: 'gone' }, true, { asks: 1 }], [20, {}, false]], starts: ['ev'], stops: [UNANSWERED],
  },
  saysNoEarly: {
    name: '…answered no before the meeting begins, joined twenty minutes early: not asked once it runs, nor recorded',
    startsIn: 20, steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { click: 'skip' }, false, { asks: 0 }], [27, {}, false, { asks: 0 }], [30, { on: 'meet' }, false, { asks: 0 }]], starts: ['ev'], stops: [DECLINED],
  },
  unansweredInNext: {
    name: '…unanswered, in another call by then that no event names: its time runs out all the same, and that call is recorded',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { tabs: ['meet', 'next'], on: 'next', mic: true }, true, { asks: 1 }], [19, {}, true, { asks: 0 }]], starts: ['ev', 'meet'], stops: [UNANSWERED],
  },
  byNote: {
    name: '…no window opens: a notification asks, and its yes keeps recording',
    window: 'none', steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { click: 'start' }, true, { asks: 0 }], [30, {}, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  byNoteBack: {
    name: '…withdrawn when the tab is back in front',
    window: 'none', steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [15, { on: 'meet' }, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  lockedThen: {
    name: 'the Mac locked at the second look: stops, as before',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [11, { idle: 'locked' }, true], [14, {}, false, { asks: 0 }]], starts: ['ev'], stops: ['room-handover-unconfirmed'],
  },
  closesIt: {
    name: '…the tab closed instead: stops, the question gone',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [13, {}, true, { asks: 1 }], [16, { tabs: ['docs'] }, false, { asks: 0 }]], starts: ['ev'], stops: [GONE],
  },
  askedAlready: {
    name: '…in an event asked about before it was joined: "still there?" all the same; unanswered, "record?" once more, and Start records',
    steps: [[4, {}, false, { asks: 1 }], [5, { tabs: ['docs', 'meet'], on: 'meet', mic: true }, true, { asks: 0 }], [7, { mic: false }, true], [12, { on: 'docs' }, true, { asks: 0 }], [21, {}, true, { asks: 1 }], [27, {}, false, { asks: 1 }], [28, { click: 'start' }, true, { asks: 0 }], [45, {}, true, { asks: 0 }]],
    starts: ['ev', 'ev'], stops: [UNANSWERED],
  },
  relaunched: {
    name: '…yCal gone and back with the question up: adopted, asked again, and kept on yes',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [6, { on: 'docs' }, true], [14, {}, true, { asks: 1 }], [16, { relaunch: true }, true, { asks: 1 }], [18.7, {}, true, { asks: 1 }], [18.8, { click: 'start' }, true, { asks: 0 }], [35, {}, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  chromeNotes: {
    name: 'Chrome, notes in front at the second look: the same question, still recording; unanswered, stops',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true }, true], [1, { mic: false }, true], [4, {}, true], [6, { chrome: 'behind' }, true, { asks: 0 }], [14, {}, true, { asks: 1 }], [20, {}, false]], starts: ['ev'], stops: [UNANSWERED],
  },
  chromeZenMute: {
    name: '…also while Zen is running and can\'t be read',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true, file: 'gone' }, true], [1, { mic: false }, true], [4, {}, true], [6, { chrome: 'behind' }, true], [14, {}, true, { asks: 1 }], [20, {}, false]], starts: ['ev'], stops: [UNANSWERED],
  },
  chromeSlow: {
    name: '…but Chrome not saying which tab is in front is unknown: goes on, nothing asks',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true }, true], [1, { mic: false }, true], [4, {}, true], [6, { slowTabs: true }, true], [30, {}, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  chromeYes: {
    name: '…answered yes: goes on',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true }, true], [1, { mic: false }, true], [4, {}, true], [6, { chrome: 'behind' }, true], [14, {}, true, { asks: 1 }], [15, { click: 'start' }, true, { asks: 0 }], [35, {}, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  toTheEnd: {
    name: '…and past the event\'s end while the tab is open',
    steps: [JOINED, [1, { mic: false }, true], [58, {}, true], [62, {}, true], [66, { tabs: ['docs'], on: 'docs' }, false]],
    starts: ['ev'], stops: [GONE],
  },
  left: {
    name: 'the call left by closing its tab in the first minutes: stops, and nothing asks',
    steps: [JOINED, [6, { mic: false, tabs: ['docs'], on: 'docs' }, false, { asks: 0 }]], starts: ['ev'], stops: ['inMeet-false-targetedProbe-confirmed-gone'],
  },
  leftLate: {
    name: 'the call left after twenty minutes, its tab still up: stops, and does not start again',
    steps: [JOINED, [20, {}, true], [24, { mic: false }, false], [30, {}, false, { asks: 0 }]], starts: ['ev'], stops: [LEFT],
  },
  // ── Let go within minutes, and nothing can tell: on, and asked at once ──
  notes: {
    name: 'into Companion mode with another tab in front: goes on and asks at once; answered yes, not asked again at the second look',
    steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [20, {}, true, { asks: 0 }], [23, { tabs: ['docs'] }, false]], starts: ['ev'], stops: [GONE],
  },
  notesBack: {
    name: '…the tab back in front: an answer too',
    steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [4, { on: 'meet' }, true, { asks: 0 }], [20, { on: 'docs' }, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  notesUnanswered: {
    name: '…unanswered: stops after five minutes, then "record?"',
    steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [6, {}, true, { asks: 1 }], [9, {}, false, { asks: 1 }]], starts: ['ev'], stops: [UNANSWERED],
  },
  notesNoThenNext: {
    name: '…answered no: stops, nothing asks, and the next call is recorded at once',
    twin: true, steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [3, { click: 'skip' }, false, { asks: 0 }], [5, {}, false, { asks: 0 }], [5.9, { tabs: ['meet', 'next'], on: 'next', mic: true }, true, { asks: 0 }]], starts: ['ev', 'nx'], stops: [DECLINED],
  },
  notesClosed: {
    name: '…the tab closed: stops, and nothing asks',
    steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [5, { tabs: ['docs'] }, false, { asks: 0 }], [12, {}, false, { asks: 0 }]], starts: ['ev'], stops: [GONE],
  },
  notesRelaunch: {
    name: '…yCal gone and back: asked again',
    steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [3, { relaunch: true }, true, { asks: 1 }], [4, { click: 'start' }, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  notesFirst: {
    name: '…the other tab in front before the mic is let go: goes on, and asks after the grace',
    steps: [JOINED, [1, {}, true], [2, { on: 'docs' }, true, { asks: 0 }], [8, { mic: false }, true, { asks: 1 }], [9, { click: 'start' }, true, { asks: 0 }], [25, {}, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  idleThen: {
    name: 'the Mac not in use as the mic is let go: the same question, only an answer counts',
    steps: [JOINED, [2, { mic: false, idle: 'idle' }, true, { asks: 1 }], [4, { idle: 'active' }, true, { asks: 1 }], [5, { click: 'start' }, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  chromeEarly: {
    name: 'Chrome, notes in front as the mic is let go: the same',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true }, true], [2, { mic: false, chrome: 'behind' }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [20, {}, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  otherRoom: {
    name: 'in another room than the calendar\'s: followed by the room it is in',
    steps: [[0, { tabs: ['docs', 'other'], on: 'other', mic: true }, true], [2, { mic: false }, true, { asks: 0 }], [6, {}, true, { asks: 0 }], [9, { tabs: ['docs'], on: 'docs' }, false]], starts: ['ev'], stops: [GONE],
  },
  // ── No calendar event ─────────────────────────────────────────────────
  adHoc: {
    name: 'no calendar event: goes on and asks at once, its tab in front or not; answered yes, on until the tab is closed',
    noEvent: true, steps: [JOINED, [2, { mic: false }, true, { asks: 1 }], [4, {}, true, { asks: 1 }], [5, { click: 'start' }, true, { asks: 0 }], [30, { on: 'docs' }, true, { asks: 0 }], [33, { tabs: ['docs'] }, false, { asks: 0 }]], starts: ['meet'], stops: [GONE],
  },
  adHocUnanswered: {
    name: '…unanswered: stops after five minutes',
    noEvent: true, steps: [JOINED, [2, { mic: false }, true, { asks: 1 }], [6, {}, true, { asks: 1 }], [9, {}, false, { asks: 0 }]], starts: ['meet'], stops: [UNANSWERED],
  },
  adHocLeft: {
    name: '…left by closing the tab: stops, and nothing asks',
    noEvent: true, steps: [JOINED, [6, { mic: false, tabs: ['docs'], on: 'docs' }, false, { asks: 0 }]], starts: ['meet'], stops: ['inMeet-false-no-calendar-window'],
  },
  adHocLong: {
    name: '…asked every hour, its tab in front or not; answered each time, stopped four hours in all the same',
    noEvent: true, steps: [JOINED, [2, { mic: false }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [58, {}, true, { asks: 0 }], [62, {}, true, { asks: 1 }], [63, { click: 'start' }, true, { asks: 0 }],
      [118, {}, true, { asks: 0 }], [122, { on: 'docs' }, true, { asks: 1 }], [123, { click: 'start' }, true, { asks: 0 }], [182, {}, true, { asks: 1 }], [183, { click: 'start' }, true, { asks: 0 }], [236, {}, true, { asks: 0 }], [243, {}, false, { asks: 0 }]],
    starts: ['meet'], stops: ['tick-endsAt-reached'],
  },
  adHocForgotten: {
    name: '…its page still in front an hour in, and nobody there: stops five minutes later',
    noEvent: true, steps: [JOINED, [2, { mic: false }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [63, {}, true, { asks: 1 }], [68, {}, false, { asks: 0 }]], starts: ['meet'], stops: [UNANSWERED],
  },
  adHocChrome: {
    name: '…in Chrome: the same question, and on until the tab is closed',
    noEvent: true, steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true }, true], [2, { mic: false, chrome: 'behind' }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [12, {}, true, { asks: 0 }], [16, { chrome: '' }, false, { asks: 0 }]], starts: ['meet'], stops: [GONE],
  },
  chromeAlone: {
    name: 'Chrome with neither Zen nor Firefox running: not taken for closed; asks, and goes on until the tab is closed; then "record?", as before',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true, quit: true }, true], [2, { mic: false, chrome: 'behind' }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [20, {}, true, { asks: 0 }], [24, { chrome: '' }, false, { asks: 1 }]], starts: ['ev'], stops: [GONE],
  },
  adHocChromeAlone: {
    name: '…and without a calendar event',
    noEvent: true, steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true, quit: true }, true], [2, { mic: false, chrome: 'behind' }, true, { asks: 1 }], [3, { click: 'start' }, true, { asks: 0 }], [12, {}, true, { asks: 0 }], [16, { chrome: '' }, false, { asks: 0 }]], starts: ['meet'], stops: [GONE],
  },
  twoLooks: {
    name: 'two looks at once while the session file is slow to answer: one question',
    grace: 0, steps: [JOINED, [1, {}, true], [2, { on: 'docs' }, true, { asks: 0 }], [6, { mic: false, slowZen: true }, true, { asks: 1 }]], starts: ['ev'], stops: [],
  },
  quits: {
    name: 'Zen quit in the first minutes: left; stops, and nothing asks',
    steps: [JOINED, [1, {}, true], [8, { mic: false, on: 'docs', quit: true }, false, { asks: 0 }]], starts: ['ev'], stops: ['inMeet-false-targetedProbe-confirmed-gone'],
  },
  micUnknownWhileAsked: {
    name: 'the question up, then no word on the mic with the tab in front: it still runs out',
    steps: [JOINED, [2, { mic: false, on: 'docs' }, true, { asks: 1 }], [3, { mic: null, on: 'meet' }, true, { asks: 1 }], [8, {}, false]], starts: ['ev'], stops: [UNANSWERED],
  },
  leftSoon: {
    name: 'the call left within minutes, taken for Companion mode, its tab then out of sight: asked while it goes on, stops unanswered, asks whether to record again, and coming back does not record',
    steps: [JOINED, [5, {}, true], [8, { mic: false }, true], [16, { on: 'docs' }, true, { asks: 0 }], [20, {}, true, { asks: 1 }], [25, {}, false, { asks: 1 }], [29, { on: 'meet' }, false, { asks: 1 }]], starts: ['ev'], stops: [UNANSWERED],
  },
  waited: {
    name: 'the page left waiting for minutes, then a long call: stops when it is left, the tab still up',
    steps: [[1, { tabs: ['meet'], on: 'meet' }, false], [4, {}, true], [24, { mic: true }, true], [27, { mic: false }, false], [32, { on: 'docs' }, false], [35, { on: 'meet' }, false]], starts: ['ev'], stops: [LEFT],
  },
  refreshed: {
    name: 'Companion mode, the page loaded again and a minute or two with the mic: still Companion mode',
    steps: [[1, { tabs: ['meet'], on: 'meet' }, false], [15, {}, true], [17.5, { mic: true }, true], [30, { mic: false }, true]], starts: ['ev'], stops: [],
  },
  changed: {
    name: 'Zen\'s file in another format all at once: unknown, a recording under way goes on, past the second look, and nothing asks',
    steps: [JOINED, [1, { mic: false }, true], [4, {}, true], [8, { on: 'docs', file: 'renamed' }, true], [9, { file: 'empty' }, true], [30, {}, true, { asks: 0 }]], starts: ['ev'], stops: [], said: 1,
  },
  huge: {
    name: 'Zen\'s file absurdly large: never opened, unknown: goes on and asks',
    steps: [[0, { tabs: ['meet'], on: 'meet', mic: true, file: 'huge' }, true], [2, { mic: false }, true, { asks: 1 }], [5, {}, true, { asks: 1 }], [9, {}, false]], starts: ['ev'], stops: [UNANSWERED], said: 1, reads: 0,
  },
  handStop: {
    name: 'stopped by hand, another tab in front for a while, then back: not recorded again',
    steps: [JOINED, [1, { mic: false }, true], [10, {}, true], [11, { stop: true }, false], [15, { on: 'docs' }, false], [18, { on: 'meet' }, false]], starts: ['ev'], stops: ['manual-ipc'],
  },
  leftBack: {
    name: 'the call left with its tab open, another tab in front, then back: not recorded again',
    steps: [JOINED, [20, {}, true], [24, { mic: false }, false], [28, { on: 'docs' }, false], [31, { on: 'meet' }, false]], starts: ['ev'], stops: [LEFT],
  },
  loading: {
    name: 'one look before the page has the mic: an ordinary call, which stops when it is left',
    steps: [[1, { tabs: ['meet'], on: 'meet' }, false], [20, { mic: true }, true], [24, { mic: false }, false]], starts: ['ev'], stops: [LEFT],
  },
  blip: {
    name: 'a call out of sight, the mic gone for a moment: goes on',
    steps: [JOINED, [10, {}, true], [11.4, { on: 'docs' }, true], [11.5, { mic: false }, true], [14, { mic: true }, true]], starts: ['ev'], stops: [],
  },
  chromeAgain: {
    name: 'Chrome: its tab closed and opened again within the grace, another room open in Zen: one recording',
    steps: [[0, { chrome: 'meet', tabs: ['docs', 'next'], on: 'docs', mic: true }, true], [10, {}, true], [12, { chrome: '', mic: false }, true], [14, { chrome: 'meet', mic: true }, true]],
    starts: ['ev'], stops: [],
  },
  chromeClosed: {
    name: 'Chrome: a Companion tab closed while Zen can\'t be read: stops',
    steps: [[1, { chrome: 'meet', app: 'Google Chrome', file: 'gone' }, true], [10, {}, true], [14, { chrome: '', app: 'zen' }, false]], starts: ['ev'], stops: [GONE],
  },
  nextOpen: {
    name: 'the next meeting\'s tab open behind: this one is recorded; a tab left behind another app since before does not start one',
    steps: [[1, { tabs: ['meet', 'next'], on: 'meet', app: 'Slack' }, false], [2, { app: 'zen' }, true], [20, {}, true]], starts: ['ev'], stops: [],
  },
  thenNotes: {
    name: 'Companion mode on screen for half a minute, then another tab in front: goes on, asks, and the tab back is an answer',
    steps: [JOINED, [1, {}, true], [1.5, { mic: false }, true], [5, { on: 'docs' }, true, { asks: 1 }], [7, { on: 'meet' }, true, { asks: 0 }]], starts: ['ev'], stops: [],
  },
  thenMic: {
    name: 'Companion mode, then a call with the mic, still on past the event\'s end and its half hour: goes on',
    steps: [[1, { tabs: ['meet'], on: 'meet' }, false], [3, {}, true], [6, { mic: true }, true], [100, {}, true]], starts: ['ev'], stops: [],
  },
  thenNext: {
    name: 'the same, then straight into the next meeting with the mic held: a recording of its own',
    next: true, steps: [[1, { tabs: ['meet'], on: 'meet' }, false], [3, {}, true], [6, { mic: true }, true], [60, {}, true], [66, { tabs: ['next'], on: 'next' }, true]],
    starts: ['ev', 'nx'], stops: ['meet-room-changed'],
  },
  thenBeside: {
    name: 'the same under another name than the calendar\'s, running over with its window still there beside the next meeting\'s: not cut',
    next: true, steps: [[1, { tabs: ['meet'], on: 'meet', called: 'Meet - Old name' }, false], [3, {}, true], [6, { mic: true }, true], [60, {}, true],
      [66, { tabs: ['meet', 'next'], on: 'next', beside: true }, true]],
    starts: ['ev'], stops: [],
  },
  direct: {
    name: 'Companion mode without the mic ever held: recorded from the start',
    steps: [[1, { tabs: ['meet'], on: 'meet' }, false], [1.5, {}, true], [30, {}, true]], starts: ['ev'], stops: [],
  },
  broken: {
    name: 'the session file unreadable: unknown, not left — goes on and asks; unanswered, stops, and Start on "record?" records',
    steps: [[0, { tabs: ['meet'], on: 'meet', mic: true, file: 'broken' }, true], [2, { mic: false }, true, { asks: 1 }], [9, {}, false, { asks: 1 }], [10, { click: 'start' }, true], [30, {}, true]],
    // Once per version of the file, not on every look.
    starts: ['ev', 'ev'], stops: [UNANSWERED], said: 1, reads: 5,
  },
  missing: {
    name: 'no session file at all: the same',
    steps: [[0, { tabs: ['meet'], on: 'meet', mic: true, file: 'gone' }, true], [2, { mic: false }, true, { asks: 1 }], [5, {}, true, { asks: 1 }], [9, {}, false]], starts: ['ev'], stops: [UNANSWERED],
  },
  locked: {
    name: 'a session file yCal may not open: the same',
    steps: [[0, { tabs: ['meet'], on: 'meet', mic: true, file: 'locked' }, true], [2, { mic: false }, true, { asks: 1 }], [5, {}, true, { asks: 1 }], [9, {}, false]], starts: ['ev'], stops: [UNANSWERED], said: 1,
  },
};

/** One literal run, a match overlapping itself (the padding), the last literals. */
const PAD = ' '.repeat(300);
function mozLz4(text) {
  const src = Buffer.from(text);
  const long = (n) => { const out = []; for (n -= 15; n >= 255; n -= 255) out.push(255); return Buffer.from([...out, n]); };
  const sequence = (literals, match, back) => Buffer.concat([
    Buffer.from([(Math.min(literals.length, 15) << 4) | (match ? Math.min(match - 4, 15) : 0)]),
    literals.length >= 15 ? long(literals.length) : Buffer.alloc(0), literals,
    ...(match ? [Buffer.from([back & 255, back >> 8]), match - 4 >= 15 ? long(match - 4) : Buffer.alloc(0)] : []),
  ]);
  const at = src.indexOf(PAD);
  const head = Buffer.alloc(12);
  head.write('mozLz40\0', 'latin1');
  head.writeUInt32LE(src.length, 8);
  return Buffer.concat([head, sequence(src.subarray(0, at + 1), PAD.length - 1, 1), sequence(src.subarray(at + PAD.length), 0, 0)]);
}
const URLS = { meet: `https://meet.google.com/${ROOM}?authuser=0`, next: `https://meet.google.com/${NEXT}`, other: `https://meet.google.com/${OTHER}`, docs: PRIVATE };
const other = { url: URLS.next };   // where it must never count
const session = ({ tabs, on }) => `{${PAD}` + JSON.stringify({
  windows: [
    { tabs: [{ entries: [{ url: 'about:blank' }], index: 1 }], selected: 1 },
    { tabs: tabs.map((t) => ({ entries: [other, { url: URLS[t] }], index: 2, lastAccessed: t === on ? 2_000 : 1_000 })), selected: 0, _closedTabs: [{ state: { entries: [other], index: 1 } }] },
  ],
  selectedWindow: 1,
}).slice(1);

if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function bundle(entry, { alias = {}, plugins = [] } = {}) {
  const esbuild = await import('esbuild');
  const built = await esbuild.build({
    ...entry, bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    alias: { '@shared': path.join(ROOT, 'src/shared'), ...alias }, plugins,
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(process.argv[1]);" },
  });
  return built.outputFiles[0].text;
}

async function parent() {
  let pass = 0, fail = 0;
  const check = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  ${detail}`); }
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const throws = (f) => { try { f(); return false; } catch { return true; } };

  const { decodeMozLz4, roomsOfSession } = await import('data:text/javascript;base64,' + Buffer.from(
    await bundle({ stdin: { contents: "export * from '@shared/firefoxSession'", resolveDir: ROOT, loader: 'ts' } })).toString('base64'));
  const text = session({ tabs: ['docs', 'meet'], on: 'meet' });
  const good = mozLz4(text);
  check('a session file decodes to what went in', decodeMozLz4(good) === text);
  check('rooms: a tab\'s current page only — not its history, closed tabs or other sites',
    same(roomsOfSession(text), { codes: [ROOM], latest: ROOM }), JSON.stringify(roomsOfSession(text)));
  check('two rooms open: the one looked at last',
    same([['meet', 'next'], ['next', 'meet']].map(([on, behind]) => roomsOfSession(session({ tabs: ['docs', behind, on], on })).latest), [ROOM, NEXT]));
  let accepted = 0;
  for (let n = 0; n < good.length; n++) if (!throws(() => decodeMozLz4(good.subarray(0, n)))) accepted++;
  check('cut short anywhere: refused', accepted === 0, `${accepted} lengths accepted`);
  check('no tabs, or fields under other names: refused, not "no Meet open"', [
    '{"windows":[]}', '{"windows":[{"tabs":[]}]}', '{"windows":[{"panes":[]}]}', '{"windows":[{"tabs":[{"pages":[]}]}]}', '{"windows":[{"tabs":[{"entries":[{"address":"x"}],"index":1}]}]}',
    `{"windows":[{"tabs":[{"entries":[{"url":"${URLS.meet}"}],"index":1,"seen":5}]}]}`].every((t) => throws(() => roomsOfSession(t))));
  check('every window closed, and the file says so: no Meet open', same(roomsOfSession('{"windows":[],"_closedWindows":[{"tabs":[]}]}'), { codes: [], latest: null }));
  const claims = Buffer.from(good); claims.writeUInt32LE(0xffffffff, 8);
  check('a length out of all proportion: refused before any memory is taken', throws(() => decodeMozLz4(claims)));
  check('another format: refused', throws(() => decodeMozLz4(Buffer.from('{"windows":[]}  '))) && throws(() => roomsOfSession('{"tabs":[]}')));

  const run = (sc) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-cm-${sc}-`));
    const p = spawn(process.execPath, [SELF, sc], {
      cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') },
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill(), 240_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      let res = null;
      try { res = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8')); } catch { /* reported below */ }
      for (const f of fs.readdirSync(home).filter((n) => n.endsWith('.capture'))) {
        try { process.kill(parseInt(fs.readFileSync(path.join(home, f), 'utf8'), 10)); } catch { /* ended */ }
      }
      fs.rmSync(home, { recursive: true, force: true });
      resolve([res, code === 0 ? '' : `exit ${code}: ${err.slice(-1500)}`]);
    });
  });
  const todo = Object.keys(SCENARIOS), results = {};
  await Promise.all(Array.from({ length: 11 }, async () => {
    for (let sc = todo.shift(); sc; sc = todo.shift()) results[sc] = await run(sc);
  }));
  for (const [sc, { name, steps, starts, stops, said = 0, reads }] of Object.entries(SCENARIOS)) {
    const [res, err] = results[sc];
    const want = { seen: steps.map(([, , rec, o]) => [rec, ...(o ? [o.asks] : [])]), starts, stops, leaked: false, ...(said ? { said } : {}), ...(reads !== undefined ? { reads } : {}) };
    const got = res && {
      seen: res.seen.map(([rec, asks], i) => [rec, ...(steps[i][3] ? [asks] : [])]),
      starts: res.starts.map((s) => s.replace(/^meet-.*/, 'meet')), stops: res.stops, leaked: res.leaked, ...(said ? { said: res.said } : {}), ...(reads !== undefined ? { reads: res.reads } : {}),
    };
    check(name, !err && same(got, want), `want ${JSON.stringify(want)}\n  got  ${err || JSON.stringify(got)}\n  ${res?.log.join('\n  ')}`);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  // Never run against the real folders.
  if (!path.basename(HOME).startsWith(`ycal-cm-${sc}-`) || os.homedir() !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const USERDATA = path.join(HOME, 'userData'), STATE = path.join(HOME, '.ycal', 'recordings');
  const BIN = path.join(HOME, 'bin'), STUB = path.join(HOME, 'stub'), CALLS = path.join(HOME, 'starts');
  const BACKUPS = path.join(HOME, 'Library/Application Support/zen/Profiles/a.Default/sessionstore-backups');
  for (const d of [USERDATA, REC, STATE, path.join(HOME, '.ycal', 'bin'), BIN, STUB, BACKUPS]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
    autoRecordMeetings: true, recordingTrigger: 'activeMeet', recordingConfirmBeforeStart: true, recordingUploadAudio: false, calVisible: { 'acc-1|cal-1': true },
    recorderContinuous: { graceSplit: true, ...(SCENARIOS[sc].grace !== undefined ? { graceMinutes: SCENARIOS[sc].grace } : {}) },
  } }));
  const script = (file, body) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // The fake capture: a live pid and an audio file, as record-meet.sh leaves.
  script(path.join(HOME, '.ycal', 'record-meet.sh'), `case "$1" in
  start)
    f='${REC}'/"$(date +%Y-%m-%d_%H%M%S)__Meeting__$2.m4a"
    printf 'audio' > "$f"
    echo "$2" >> '${CALLS}'
    nohup sleep 240 >/dev/null 2>&1 &
    echo $! > '${HOME}'/"$2.capture"
    cp '${HOME}'/"$2.capture" '${STATE}'/"$2.pid"
    echo "$f" > '${STATE}'/"$2.file"
    echo "$f" ;;
  stop)
    kill "$(cat '${HOME}'/"$2.capture")" 2>/dev/null
    rm -f '${STATE}'/"$2.pid" ;;
esac
exit 0`);
  script(path.join(HOME, '.ycal', 'post-meet.sh'), 'exit 1');
  script(path.join(BIN, 'ffmpeg'), 'exit 1');
  script(path.join(BIN, 'pgrep'), `[ ! -f '${HOME}/slowZen' ] || sleep 0.6\n[ "$2" = zen ] && [ ! -f '${HOME}/quit' ]`);
  // Zen as macOS shows it: one window title, and which app is in front.
  const TITLE = path.join(HOME, 'title'), FRONT = path.join(HOME, 'front'), CHROME = path.join(HOME, 'chrome');
  script(path.join(BIN, 'osascript'), `case "$2" in
  *'application "Google Chrome"'*)
    [ -f '${CHROME}' ] || { echo "Application isn't running. (-600)" >&2; exit 1; }
    u=$(cat '${CHROME}')
    case "$2" in
      *'front|'*) [ ! -f '${CHROME}.slow' ] || { echo 'AppleEvent timed out. (-1712)' >&2; exit 1; }; [ "$u" != behind ] || { printf 'tab|%s\\n' '${URLS.meet}'; exit 0; }; [ -z "$u" ] || printf 'front|%s\\ntab|%s\\n' "$u" "$u" ;;
      *'yes:chrome:'*) [ "$u" != behind ] || u='${URLS.meet}'; [ -n "$u" ] && echo "yes:chrome:$u" || echo no ;;
      *) [ -n "$u" ] && echo yes || echo no ;;
    esac ;;
  *'application "Arc"'*) echo "Application isn't running. (-600)" >&2; exit 1 ;;
  *'frontmost is true'*) cat '${FRONT}' ;;
  *'whose name is "zen"'*) [ "$(cat '${FRONT}')" = zen ] && echo true || echo false; cat '${TITLE}' ;;
  *'yes:title:'*) t=$(head -1 '${TITLE}'); case "$t" in 'Meet - '*) echo "yes:title:$t" ;; *) echo no ;; esac ;;
  *) cat '${TITLE}' ;;
esac`);

  const now = Date.now(), shift = (SCENARIOS[sc].startsIn ?? 0) * MIN;
  const events = [{
    id: 'ev', calendarId: 'cal-1', accountId: 'acc-1', start: new Date(now + shift).toISOString(), end: new Date(now + shift + 60 * MIN).toISOString(),
    allDay: false, title: 'Alpha weekly', location: null, description: null, color: '#000', colorId: null, htmlLink: null,
    status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: `https://meet.google.com/${ROOM}`,
    attendees: [{ email: 'other@example.test', rsvp: 'accepted' }],
  }];
  if (SCENARIOS[sc].noEvent) events.length = 0;
  if (SCENARIOS[sc].twin) events.push({ ...events[0], id: 'nx', title: 'Beta weekly', start: new Date(now + 14 * MIN).toISOString(), meetUrl: URLS.next });
  if (SCENARIOS[sc].next) {
    events.push({ ...events[0], id: 'nx', title: 'Beta weekly', start: events[0].end, end: new Date(now + 120 * MIN).toISOString(), meetUrl: URLS.next });
  }
  const stub = (name, text) => { const f = path.join(STUB, name); fs.writeFileSync(f, text); return f; };
  const electron = stub('electron.mjs', `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
const shown = globalThis.__asks = new Set();
export class Notification {
  static isSupported() { return true; }
  constructor(o) { this.asks = o.actions?.length === 2; }
  show() { if (this.asks) shown.add(this); }
  on(n, f) { (this.handlers ??= {})[n] = f; }
  click(what) { shown.delete(this); this.handlers.action({}, what === 'start' ? 0 : 1); }
  close() { shown.delete(this); }
}
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: (n, f) => { (globalThis.__power ??= {})[n] = f; }, getSystemIdleState: () => globalThis.__idle ?? 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) };
export class BrowserWindow {
  static getAllWindows() { return []; }
  constructor(o) { if (${JSON.stringify(SCENARIOS[sc].window ?? '')} === 'none') throw new Error('no window'); this.y = o.y; const on = this.handlers = {}; this.webContents = { on: (n, f) => { on[n] = f; }, setWindowOpenHandler: noop }; }
  setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setContentProtection() {} on() {}
  async loadURL(u) { this.page = decodeURIComponent(u); }
  showInactive() { shown.add(this); }
  isDestroyed() { return !!this.gone; }
  destroy() { this.gone = true; shown.delete(this); }
  click(what) {
    const href = [...this.page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).find((h) => h.endsWith(what));
    this.handlers['will-navigate']({ preventDefault: noop }, href);
  }
}
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
  const stubs = {
    './micUsage': stub('micUsage.mjs', `
export const MIC_USAGE_BIN = '/nonexistent';
export async function listAudioProcesses() { return null; }
export async function probeBrowserMic() { return globalThis.__mic; }
`),
    './calendar': stub('calendar.mjs', `
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
export async function listEvents() { return { events: ${JSON.stringify(events)}, errors: [] }; }
export function cachedEventSeries() { return null; }
export function findEventAccount() { return 'acc-1'; }
`),
  };
  const code = await bundle({ stdin: { contents: "export * from './src/main/meetRecorder'; export { setUiSettings } from './src/main/settings';", resolveDir: ROOT, loader: 'ts' } }, {
    alias: { electron },
    plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(micUsage|calendar)$/ }, (a) => ({ path: stubs[a.path] })); } }],
  });
  const file = path.join(STUB, 'meetRecorder.bundle.mjs');
  fs.writeFileSync(file, code.replaceAll('/opt/homebrew/bin', BIN).replaceAll('/usr/local/bin', BIN)
    .replaceAll('/usr/bin/osascript', path.join(BIN, 'osascript')).replaceAll('/usr/bin/pgrep', path.join(BIN, 'pgrep')));

  // macOS checks a new script for seconds the first time it runs.
  for (const f of ['osascript', 'pgrep', 'ffmpeg']) spawnSync(path.join(BIN, f), ['-e', '']);
  spawnSync(path.join(HOME, '.ycal', 'record-meet.sh'), ['warm-up']);
  const clock = Date.now;
  let ahead = 0;
  Date.now = () => clock() + ahead;
  // Every repeating look is run by hand, on each step of the clock.
  let timers = [];
  globalThis.setInterval = (fn, ms) => { const t = { fn, ms, unref() {}, ref() {} }; timers.push(t); return t; };
  globalThis.clearInterval = (t) => { timers = timers.filter((x) => x !== t); };
  let reads = 0;
  const { readFile } = fs.promises;
  fs.promises.readFile = (f, ...a) => { if (String(f).endsWith('recovery.jsonlz4')) reads++; return readFile(f, ...a); };
  const later = globalThis.setTimeout;
  let MR, launches = 0, resume = null, launchedAt = 0;
  const launch = async () => {
    // The windows and the timers go; what is on disk, and the capture, stay.
    timers = [];
    resume = null;
    globalThis.__asks?.clear();
    MR = await import(`${file}?${++launches}`);
    if (MR.recordingsDir() !== REC) { console.error('STOP: recordings folder not switched'); process.exit(2); }
    // Their first looks, seconds after the start, are left out, but for the
    // one a minute in that picks up what a quit left unprocessed.
    launchedAt = ahead;
    globalThis.setTimeout = (fn, ms) => { if (ms === MIN) resume ??= fn; return { unref() {}, ref() {} }; };
    MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });
    globalThis.setTimeout = later;
  };
  await launch();

  const LOG = path.join(HOME, 'Library', 'Logs', 'yCal', 'recorder.log');
  const log = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n'); } catch { return []; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const zen = { tabs: ['docs'], on: 'docs', mic: false, app: 'zen', file: 'ok', called: 'Meet - Alpha weekly' };
  let writes = 0;
  const apply = () => {
    globalThis.__mic = zen.mic;
    fs.writeFileSync(TITLE, ({ meet: zen.called, other: zen.called, next: 'Meet - Beta weekly' }[zen.on] ?? 'Secret page') + (zen.beside ? `\n${zen.called}` : ''));
    fs.writeFileSync(FRONT, zen.app);
    if (zen.chrome !== undefined) fs.writeFileSync(CHROME, zen.chrome && (URLS[zen.chrome] ?? zen.chrome));
    const f = path.join(BACKUPS, 'recovery.jsonlz4');
    if (zen.file === 'gone') { fs.rmSync(f, { force: true }); return; }
    if (fs.existsSync(f)) fs.chmodSync(f, 0o600);
    const renamed = () => session(zen).replaceAll('"entries"', '"pages"');
    if (zen.file === 'huge') { fs.writeFileSync(f, ''); fs.truncateSync(f, 40 * 1024 * 1024); }
    else fs.writeFileSync(f, mozLz4({ broken: `{${PAD}"${PRIVATE}`, renamed: renamed(), empty: `{${PAD}"windows":[]}` }[zen.file] ?? session(zen)));
    if (zen.file === 'locked') fs.chmodSync(f, 0);
    const at = new Date(now + ++writes * SEC);
    fs.utimesSync(f, at, at);
  };
  const live = () => MR.listRecordings().some((x) => x.state === 'recording' && x.audioFile);
  const seen = [];
  let at = null;
  for (const [min, { click, stop, relaunch, slowTabs, idle, slowZen, quit, ...change }, want] of SCENARIOS[sc].steps) {
    Object.assign(zen, change);
    apply();
    if (slowTabs) fs.writeFileSync(`${CHROME}.slow`, '');
    if (slowZen) fs.writeFileSync(path.join(HOME, 'slowZen'), '');
    if (quit) fs.writeFileSync(path.join(HOME, 'quit'), '');
    if (idle) globalThis.__idle = idle;
    if (relaunch) { ahead = at ?? 0; await launch(); }
    if (stop) await MR.stopRecordingManual('ev');
    if (click) [...globalThis.__asks][0]?.click(click);
    // Every 10 s for the first four minutes, as in a call; then by the minute.
    const to = min * MIN;
    for (let t = at ?? to, n = 0; ; n++) {
      ahead = t;
      if (resume && t - launchedAt >= MIN) { resume(); resume = null; }
      const asked = Date.now();
      for (const { fn, ms } of [...timers]) if (ms <= 20_000 || n % 3 === 0) fn();
      // A look skipped because the last one is still going would be a lost one.
      for (let i = 0; i < 1500 && MR.getMeetSignal().lastProbedAt < asked; i++) await sleep(15);
      await sleep(120);   // the recorder's own questions about it
      if (t >= to) break;
      t = Math.min(to, t + (n < 24 ? 10 * SEC : MIN));
    }
    for (let n = 0; n < 60 && live() !== want; n++) await sleep(30);
    await sleep(150);   // …and it stays so
    const places = [...globalThis.__asks].map((w) => w.y).filter((y) => y !== undefined);
    // On top of each other counts as one: only that many can be answered.
    seen.push([live(), globalThis.__asks.size - (places.length - new Set(places).size)]);
    at = to;
  }
  const lines = log();
  const files = (dir) => fs.readdirSync(dir).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
  let starts = [];
  try { starts = fs.readFileSync(CALLS, 'utf8').trim().split('\n'); } catch { /* none */ }
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({
    seen, starts, reads,
    stops: lines.map((l) => /stopRecording\([\w-]+, reason=([\w-]+)\)/.exec(l)?.[1]).filter(Boolean),
    said: lines.filter((l) => l.includes('open tabs of zen could not be read')).length,
    leaked: [LOG, ...files(USERDATA), ...files(STATE)].filter((f) => fs.existsSync(f)).some((f) => fs.readFileSync(f, 'utf8').includes('private.example')),
    log: lines.filter((l) => !/health|levels|freeze/.test(l)).map((l) => l.slice(11, 260)).slice(-40),
  }));
  process.exit(0);
}
