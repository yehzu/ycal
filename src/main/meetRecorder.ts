// MeetRecorder — auto-records calendar events that have a video link.
//
// Once `UiSettings.autoRecordMeetings` is on, every 30s we look ahead a
// few hours, and for events that:
//   * have a meetUrl,
//   * the user hasn't declined,
//   * live in active accounts × visible "normal"-role calendars
//     (same filter the tray + CLI agenda use),
//   * have crossed their start time but not their end time,
// we spawn `~/.ycal/record-meet.sh start`. When the event's end time
// passes (or the user manually stops), we run `stop` and then kick off
// `post-meet.sh` in the background to transcribe + summarise.
//
// Two safety nets on the recording lifetime:
//   1. record-meet.sh receives a `max_seconds` arg (event duration +
//      10min slack). ffmpeg's `-t` self-terminates at that boundary so a
//      crashed yCal can't run the mic indefinitely.
//   2. The ffmpeg child is started inside the helper script via
//      `nohup … &`; the script then exits. The kernel re-parents ffmpeg
//      to init, so quitting yCal mid-meeting does NOT kill the recording.
//
// The renderer + popover talk to this module via:
//   IPC.RecorderList   — array of RecordingStatus, includes recently-done
//   IPC.RecorderStart  — manual start (for off-calendar meetings)
//   IPC.RecorderStop   — manual stop (before scheduled end)
// and push updates on `IPC.RecorderStatusChanged` whenever a recording
// transitions state.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Notification, powerMonitor, powerSaveBlocker, shell } from 'electron';
import { IPC, DEFAULT_MERGE_CRITERIA } from '@shared/types';
import type { CalendarEvent, RecentRecording, RecorderRoomTab, RecordingStatus, UiSettings } from '@shared/types';
import { dedupEvents } from '@shared/dedup';
import { getUiSettings } from './settings';
import { getCaptureMic, getCaptureVoiceProcessing, getDeviceId, getMicSwitch, peekDeviceId } from './device';
import { claimMerge, markGoingUp, markOfAnother, mergedNoteOfAnother, otherMacsMerge, syncMerges } from './mergeSync';
import { syncDrive } from './mergeSyncDrive';
import { cachedEventSeries, findEventAccount, listAccountSummaries, listAllCalendars, listEvents } from './calendar';
import { setRecordings } from './recorderBus';
import { getUserShellPath } from './userShellPath';
import { getActiveModelPath, getDiarizeVenvPython, getRecorderSetupStatus, isDiarizeVenvReady, noteRecorderFfmpeg } from './recorderSetup';
import { readRecorderFfmpegLine, recorderFfmpegNotice } from '@shared/recorderFfmpeg';
import { type ArchivedFile, type ArchivedNow, type OwnTakes, archivedFiles, archivedNow, archivedTranscriptName, archiveOwner, archiveStateAnywhere, archiveWrittenSince, deleteMeetingArchive, fetchMeetingArtifact, listAllMeetingArchives, listMeetingArchive, NobodysNote, otherMacsMergedNote, otherMacsNote, removeArchived, filesIn, keepCopies, removeMeetingNoteSidecar, removeMeetingSummary, uploadMeetingArtifacts, uploadMeetingNoteSidecar } from './meetingArchive';
import { isMeetImportTake } from './meetImport';
import { MEET_IMPORT_ORIGIN } from '@shared/meetImport';
import { eventIdInName, eventIdSeparator } from '@shared/recordingName';
import { listAccounts } from './tokenStore';
import {
  applyGlossaryToSummaryPrompt, buildRuntimeFiles, getEffectiveEntries,
} from './glossary';
import { lookupPerson, loadPeopleText, parsePeople } from './peopleStore';
import { DEFAULT_SUMMARY_PROMPT } from '@shared/recorderPrompt';
import {
  dropMeetingVoices, hasMeetingVoices, ingestVoicesSidecar, isVoiceprintEnabled, voicesForMeeting, writeLibrarySnapshot,
  writeSummaryVoicesFile,
} from './voiceprintStore';
import { VOICE_MEETING_RETAIN_DAYS } from '@shared/voiceprint';
import type { PlaybackReport } from '@shared/playbackCheck';
import { applyOverlayOps, getNotesOverlayFile, notesOverlayReadable } from './notesOverlayStore';
import { getIntentState, runIntentCommand } from './intentsStore';
import { intentPromptBlockForEvent, seriesIdFromEventId, seriesRule } from '@shared/intents';
import { createResummarizeBatch, type ResummarizeItem } from '@shared/resummarizeBatch';
import {
  type MeetSignal, diagnoseDetection, extractMeetCode, getMeetSignal,
  onMeetChange, probeMeetCodeOpen, probeMeetWindowTitles, probeRoomTabs, startMeetDetector, stopMeetDetector,
} from './meetDetector';
import { rlog, rtrace } from './recorderLog';
import { MIC_USAGE_BIN, probeBrowserMic } from './micUsage';
import {
  ACTIVE_MEET_IDLE_THRESHOLD_SECS, ACTIVE_MEET_RESUME_WINDOW_MS, type PresenceSample,
  isResumingMeet, judgeActiveMeetPresence, resumeKeys,
} from '@shared/activeMeetPresence';
import { isSummaryPending, judgeSummaryRetry, nextSummaryPending } from '@shared/summaryRetry';
import {
  type SummarySweepReport, awaitsOwnSummary, beginAutomaticRetry, readSummaryPending, summaryPendingPath, waitsForUnmerge,
  sweepPendingSummaries,
} from './summaryRetrySweep';
import {
  ROOM_OVERRUN_MAX_MS, type RoomEnded,
  findRoomModeEvent, initialEnds, judgeHandoverCheckpoint, judgeMicReleased,
  findRoomHandOverEvent, judgeRoomHandOver, judgeRoomModeStart, judgeRoomOverrun,
  judgeRoomPrompt, judgeRoomPromotion, judgeRoomTabGone, mayStartFromPrompt, observeTabs, promptOpenFor,
  recoveredOriginalEndsAt, roomAutoStartAllowed, roomPromptBlockedNow, roomsClosedByLeaving,
  stopLeaves, trackTabAbsence, unknownProbeLeftToTick, ROOM_AUTO_START_MAX,
} from '@shared/roomMode';
import {
  blocksNewRecording, createSerialQueue, eventForMeetTitle, eventNamedByTitle, judgeCodeAdoption, judgeMeetSwitch, judgeTitleSwitch, mayResumeQuitTake, meetTitleSubject,
  judgeMicOverrun, mayStartAfterPick, pickEventForRoom, sessionRoomCodes,
  settleWithin, switchWorthProbing, takeStillInPipeline, titleSwitchSince,
  leftRecently,
} from '@shared/backToBack';
import { loadRecorderMemory, saveRecorderMemory } from './recorderMemory';
import { createStartFailureBook, pruneFailedRow } from './startFailureBook';
import { isAdHocId,
  bareMeetCode, isCanonicalMeetCode, blocksFailedRoom, tabOnlyCapBase, graceSessionCodes, startFailureAction, untrackedStartFailure, cutSelectExpr, gateAutoMerge, gateGapCut, judgeGraceReturn, judgeTabOnlyOverrun,
  resolveHandOffCode, callStillOn, signalMeetCode, targetedProbeFor, tabOnlyPastCap, judgeGraceReturnKeys, gateGraceSplit,
  failureKey, failureKeyCapped, graceFactsFor, recordingKeysForMeta, recordingKeysFromMeta, startHeldByFailures, START_FAILURE_MAX, judgePresenceOverrun, judgeScheduledEnd, lostSignalAction, measuresLevels, nextSilence,
  parseChannelLevels, parseSilences, planCuts, resolveContinuous, sessionFacts,
  silenceStopEligible, skipSilenceGates, titleFromSafeName,
} from '@shared/continuousRecording';
import {
  MIC_GAP_MIN_MS, MIC_ONLY_MEAN_DB_THRESHOLD, STOPPED_NOTICE_MS, SYSTEM_AUDIO_GAP_MIN_MS, gapsOfRecording, judgeMicOnlyNotice, micLostToTell, parseSystemAudioLog, startedOnAnotherMic, systemAudioMarks, systemAudioMissingWithin, type AudioGap,
} from '@shared/systemAudioGap';
import { remapCutTranscriptFile } from './gapCutFiles';
import { decodedTranscriptFile, probePacketTimes, realTimesOf } from './transcriptTimesFiles';
import { MIN_SHIFT_SEC, type PacketTimes, secondsTable, timeMap } from '@shared/transcriptTimes';
import { type AudioPort, ORIGINALS, finishSplits, originalsAfterDelete, planUnsplit, relabelled, settleSplitEdits, splitOf, splitRecording, splitRecords, splitLedger, splitsUnfinished, undoingEvents, unsplitRecording, whyNotSplit } from './recordingSplit';
import { textHash } from './textHash';
import { type HintRun, NO_RUN, nextHintRun, nextMeeting } from '@shared/splitHint';
import { dismissHint, dropHint, readHint, refineHint, writeHint } from './splitHints';
import { enoughSound, type NoSound } from '@shared/heardSound';
import { isInvented, isOneLine, type HeardOn } from '@shared/inventedText';
import { inventedTranscriptPath, markNoSound, measureSound, noSoundOf, repeatedIn } from './soundCheck';
import { type ArchiveDrive, addToMerge, besideMerge, busySelectors, carriesEventNote, hashesOf, heldByMerge, outsideTake, outrankedTake, perLineEdits, rebuildMergeAfterReprocess, removeMergedArchive, reprocessBlocked, EXPERIMENTAL_LINE, type IntentsPort, isMergedRecord, keepsOffOthers, loadSegments, localMerges, noteMergeAccount, ownTranscripts, rememberSent, replacesOthers, mergeCandidates, markMergeSummarized, markMergeSummarizedIfMerged, mergedNoteIsUp, mergedSummaryMissing, summaryGaveUpNotice, type MergePlan, mergeForCli, mergeSegmentsFor, noteRemoving, removingFrom, reprocessFollowUp, resolveSelectors, unmergeBusy, unmergeCutShort, unmergeSegments, uploadPendingPath, writeSegmentInfo } from './recordingMerge';
import type { MergeCandidate, OutsideTake } from '@shared/types';
import { type NotesPort, clearMergedSummaryInput, finishMergedSummary, prepareEditedSummary, prepareMergedSummary } from './mergeEditsStore';

// Re-export for index.ts → IPC plumbing. Keeps meetRecorder.ts as the
// single entry point for "everything recorder" without index needing to
// pull from two separate modules.
export { diagnoseDetection, getMeetSignal } from './meetDetector';

const POLL_MS = 30_000;
const LOOK_BEHIND_MS = 5 * 60_000;
const LOOK_AHEAD_MS = 4 * 60 * 60_000;
const STOP_SLACK_MS = 10 * 60_000;   // safety net beyond event.end
const DONE_RETAIN_MS = 30 * 60_000;  // keep finished statuses visible this long
// Minimum bytes a finished .m4a must have to be worth keeping. A 16-kbps
// AAC-LC moov-only header is ~600 bytes, a 1-second valid clip lands
// around 4-6 KB, and below ~30 KB the recording is empty mic + empty
// system audio (about 3 seconds of silence). Delete sub-threshold files
// on stop instead of running them through whisper.
const MIN_AUDIO_BYTES = 30 * 1024;
// Cooldown in activeMeet mode: don't auto-start a new recording within
// this window of a previous stop. Prevents a flickering Meet detection
// (stale browser tab, brief tab switch, sleep/wake bounce) from
// churning out dozens of short empty files.
const ACTIVE_MEET_COOLDOWN_MS = 3 * 60_000;
// Overrun extension in activeMeet mode: when a recording's endsAt is
// reached but the Meet is still there (mic held, tab open, or the detector's
// signal), roll endsAt forward by this much and keep recording — up to
// ACTIVE_MEET_MAX_SECS from the start, also ffmpeg's `-t`. A forgotten tab
// used to be bounded by a 60-minute overrun cap; it is now ended by sustained
// silence on both channels (silence-timeout), and by the total cap.
const OVERRUN_EXTEND_MS = 15 * 60_000;
const ACTIVE_MEET_MAX_SECS = 4 * 60 * 60;
// Stop reasons that END the current Meet stretch: once one of these stops
// an activeMeet recording, the detector does not start another until the
// signal drops (leave + rejoin). A stop for any other reason (suspend,
// ffmpeg died, a tab misread) may be retried. Without this latch the
// 2026-10-21 forgotten tab re-recorded every two hours all evening: hit
// the cap → stop → cooldown → same tab still open → start again.
// `silence-timeout` latches too: nothing here can hear the room once the
// recording has stopped (see the B2 note in recordingMerge.ts's header), so
// the next start needs the Meet signal to drop first, like any latched stop.
const LATCHING_STOP_REASONS = new Set(['tick-endsAt-reached', 'manual-ipc', 'autoRecord-toggled-off', 'silence-timeout']);
// Safety cap for a MANUAL recording. The user starts these by hand (an
// in-room conversation, a Zoom call) so yCal never auto-stops them on a
// schedule or on Meet-presence — only a manual stop or this hard ffmpeg
// `-t` ceiling ends them, so a forgotten recording can't run the mic
// forever. 6h (not 3h): the repo owner records multi-hour "Troika cum Yeh"
// sessions that ran right up against a 3h cap — ffmpeg self-terminated at
// the 3h mark mid-meeting (2026-06-05), the user re-recorded a short tail,
// and that throwaway clip overwrote the full capture's archive. A longer
// ceiling lets a genuinely-long meeting record in one piece; the silence
// health-monitor still flags a forgotten-open mic.
const MANUAL_MAX_SECS = 6 * 60 * 60;

const __dirname_ = path.dirname(fileURLToPath(import.meta.url));

const SCRIPT_DIR = path.join(os.homedir(), '.ycal');
const STATE_DIR = path.join(SCRIPT_DIR, 'recordings');
const RECORD_SH = path.join(SCRIPT_DIR, 'record-meet.sh');
const POST_SH = path.join(SCRIPT_DIR, 'post-meet.sh');
const DIARIZE_PY = path.join(SCRIPT_DIR, 'diarize.py');
const TAP_BIN = path.join(SCRIPT_DIR, 'bin', 'coreaudio-tap');
const VPIO_BIN = path.join(SCRIPT_DIR, 'bin', 'voiceproc-mic');
// The ffmpeg record-meet.sh records with (native/recorder-ffmpeg). Everything
// else here keeps using the one on PATH.
const REC_FFMPEG_BIN = path.join(SCRIPT_DIR, 'bin', 'ycal-ffmpeg');

// Locate a bundled asset across dev + packaged layouts. In dev we sit at
// <repo>/out/main/index.js, so build/<name> is two dirs up. In packaged
// builds electron-builder copies extraResources to <Resources>/<name>.
function resolveBundled(...parts: string[]): string | null {
  const candidates = [
    path.join(process.resourcesPath ?? '', ...parts),
    path.join(__dirname_, '..', '..', 'build', ...parts),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// Resolve a helper-script source path. Production builds ship the
// shell scripts via extraResources at Resources/scripts/<name>. Dev
// runs (`npm run dev`) read them straight from the repo tree at
// tools/recording/<name>. Returns null when neither location has the
// file — that's the only case where ensureHelpersInstalled can't do
// anything for the user.
function scriptSource(name: string): string | null {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'scripts', name),
    path.join(__dirname_, '..', '..', 'tools', 'recording', name),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// Mirror the helper scripts + coreaudio-tap into ~/.ycal/ at app launch
// so the recorder, the standalone CLI smoke test, and a fresh
// auto-update all see consistent files. We only copy when the source
// looks newer than the installed copy (or when the installed copy is
// missing entirely) — keeps user-edited prompts and override scripts
// from being clobbered if they intentionally diverged.
function ensureHelpersInstalled(): void {
  try {
    fs.mkdirSync(path.join(SCRIPT_DIR, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(SCRIPT_DIR, 'recordings'), { recursive: true });
  } catch (e) {
    console.error('[yCal recorder] mkdir failed', e);
  }

  const pairs: Array<[string | null, string, string]> = [
    [resolveBundled('native', 'coreaudio-tap'), TAP_BIN, 'coreaudio-tap'],
    [resolveBundled('native', 'voiceproc-mic'), VPIO_BIN, 'voiceproc-mic'],
    [resolveBundled('native', 'ycal-ffmpeg'), REC_FFMPEG_BIN, 'ycal-ffmpeg'],
    [resolveBundled('native', 'mic-usage'), MIC_USAGE_BIN, 'mic-usage'],
    [scriptSource('record-meet.sh'), RECORD_SH, 'record-meet.sh'],
    [scriptSource('post-meet.sh'), POST_SH, 'post-meet.sh'],
    [scriptSource('diarize.py'), DIARIZE_PY, 'diarize.py'],
    // 記住講者的聲音: imported by diarize.py only when the setting is on.
    // CAM++ network definition vendored from 3D-Speaker (Apache-2.0) with
    // its licence alongside.
    ...['voiceprint.py', 'campplus_dtdnn.py', 'campplus_layers.py', 'LICENSE.3D-Speaker.txt']
      .map((n): [string | null, string, string] => [scriptSource(n), path.join(SCRIPT_DIR, n), n]),
  ];
  for (const [src, dst, label] of pairs) {
    if (!src) {
      // The source disappeared somewhere between build and runtime.
      // Most likely cause is a stale install where the user upgraded
      // from a pre-0.6.48 release; their app bundle never had
      // Resources/scripts/. Logging the miss makes that obvious in
      // ~/Library/Logs/yCal/ instead of just leaving the status row
      // ✗ with a misleading "auto-sync on next launch" hint.
      console.error(`[yCal recorder] no source for ${label}; check Resources/ + dev tree`);
      continue;
    }
    try {
      const srcStat = fs.statSync(src);
      let copy = true;
      if (fs.existsSync(dst)) {
        const dstStat = fs.statSync(dst);
        if (dstStat.mtimeMs >= srcStat.mtimeMs && dstStat.size === srcStat.size) {
          copy = false;
        }
      }
      if (copy) {
        // Rename into place: writing over a binary that is running, or has run,
        // makes macOS kill it for a signature that no longer matches.
        const tmp = `${dst}.new`;
        fs.copyFileSync(src, tmp);
        fs.chmodSync(tmp, 0o755);
        fs.renameSync(tmp, dst);
        console.log(`[yCal recorder] synced ${label}: ${src} → ${dst}`);
      }
    } catch (e) {
      console.error(`[yCal recorder] failed to sync ${label}`, e);
    }
  }
}

// Per-recording scratch lives in STATE_DIR. record-meet.sh deletes the
// live runtime files (.pid/.fifo/.stdin/.meta.json/.file) on stop, but the
// diagnostic logs (.ffmpeg.log/.tap.log/.vpio.log/.system-audio.log/.mic-gap.log) are
// deliberately KEPT — they're the forensic trail when a recording comes
// back silent / cut / garbled, which you only notice AFTER it finishes
// (so deleting on stop would destroy the evidence at the worst moment).
// They're only useful while recent, so prune anything older than this at
// startup. Active recordings' files are freshly written, so an age cutoff
// never touches an in-flight capture. (Recorded .m4a audio lives in
// ~/Recordings/yCal, NOT here, so this never deletes a recording.)
const RECORDER_STATE_RETAIN_DAYS = 14;

function pruneRecorderState(): void {
  let entries: string[];
  try { entries = fs.readdirSync(STATE_DIR); } catch { return; }
  const cutoff = Date.now() - RECORDER_STATE_RETAIN_DAYS * 24 * 60 * 60_000;
  let pruned = 0;
  for (const name of entries) {
    const p = path.join(STATE_DIR, name);
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      fs.unlinkSync(p);
      pruned += 1;
    } catch { /* missing/unreadable — skip */ }
  }
  if (pruned > 0) {
    console.log(`[yCal recorder] pruned ${pruned} stale state files (>${RECORDER_STATE_RETAIN_DAYS}d) from ${STATE_DIR}`);
  }
}

const recordings = new Map<string, RecordingStatus>();
const skipped = new Set<string>();
// Meet room codes whose last start attempt failed. Used to break the
// active-Meet retry loop when record-meet.sh keeps failing on the same
// room (missing helper script, denied mic permission, broken tap, etc.).
// Each detector tick generates a brand-new synthetic eventId
// (`meet-<timestamp>`) so the per-eventId `skipped` set can't block
// retries. Keyed by meet code instead so the same room is rejected
// regardless of how many synthetic events get generated. Cleared on the
// `inMeet=false` transition (user actually left) and on manual start
// (explicit do-over).
const failedMeetCodes = new Set<string>();
// Synthetic events whose meetCode came from a bare-code tab title → when
// minted (pruned after 10 min: a pick that never started leaves no entry).
const titleCodeEvents = new Map<string, number>();
// Start failures per meeting (failureKey): cooldown / give-up for THAT
// meeting only, the key an event's auto start was recorded under (so a
// manual do-over clears it), the Meet app's mic session. Dropped when the
// Meet signal drops (startFailureBook.ts).
const failureBook = createStartFailureBook({ cooldownMs: ACTIVE_MEET_COOLDOWN_MS });
// Events that have crossed event.start while the user has
// "confirmBeforeStart" on. We've shown a notification; the user hasn't
// clicked yet. Keep the event payload so the notification's action
// handler can hand it to startRecording without re-fetching.
const pendingConfirm = new Map<string, { event: CalendarEvent; notifiedAt: number }>();
let pollTimer: NodeJS.Timeout | null = null;
let uploadRetryTimer: NodeJS.Timeout | null = null;
const UPLOAD_RETRY_MS = 30 * 60_000;
// Summaries that failed are swept more often than uploads: the sweep only
// reads marker files, and the per-marker backoff (@shared/summaryRetry)
// decides whether anything actually runs.
let summaryRetryTimer: NodeJS.Timeout | null = null;
let splitTimer: NodeJS.Timeout | null = null;
let quitResumeTimer: NodeJS.Timeout | null = null;
const SUMMARY_RETRY_SWEEP_MS = 10 * 60_000;
let mainWindowRef: BrowserWindow | null = null;
let detectorUnsub: (() => void) | null = null;
// When the activeMeet detector last stopped a recording. Used to skip
// auto-restart inside ACTIVE_MEET_COOLDOWN_MS. Cleared on manual start.
let lastActiveMeetStopAt = 0;
// Set when a LATCHING_STOP_REASONS stop ends a recording while the detector
// still reports a Meet; blocks activeMeet auto-start until inMeet=false.
let activeMeetLatched = false;
// C. Grace on a lost Meet signal (@shared/continuousRecording#judgeSignalLoss).
// eventId → when an auto recording's Meet signal was first seen lost, and
// what the stop would have been. A signal back inside the grace continues the
// same file: no stop, no cooldown, no new segment. `aliveAt` = when the call
// was last found still on without the signal (callIsOn): the grace counts from
// there.
const signalLostSince = new Map<string, { since: number; reason: string; aliveAt?: number; mic?: boolean }>();
function signalFields(signal: MeetSignal, extra = ''): string {
  const tabs = signal.roomTab
    ? `roomTabs=${signal.roomTab.codes.join(',') || 'none'} selected=${signal.roomTab.activeCodes.join(',') || 'none'}`
    : 'roomTabs=none';
  return `inMeet=${signal.inMeet} micInCall=${signal.micInCall ?? 'null'} source=${signal.source ?? 'null'} title="${signal.title ?? ''}" code=${signalRoomCode(signal) ?? 'none'} tabProbe=${signal.tabProbe ?? 'n/a'} ${tabs}${extra}`;
}
/**
 * Called where the inMeet=false handler would stop an auto, mic-following
 * recording. true = hold on (inside the grace); false = stop now.
 */
function holdForGrace(s: RecordingStatus, signal: MeetSignal, reason: string, now: number, probe: string): boolean {
  const id = s.eventId;
  const graceMs = resolveContinuous(getUiSettings().recorderContinuous).graceMinutes * 60_000;
  const lost = signalLostSince.get(id) ?? null;
  const action = lostSignalAction({ facts: sessionFacts(s, null), lostSince: lost?.aliveAt ?? lost?.since ?? null, now, graceMs });
  if (action === 'ignore') return true;
  if (action === 'enter') {
    signalLostSince.set(id, { since: now, reason });
    rlog(`grace(${id}) enter — Meet signal lost, would stop as ${reason}; holding ${graceMs / 1000}s | ${signalFields(signal, ` targetedProbe=${probe}`)}`);
    return true;
  }
  if (action === 'hold') return true;
  if (lost) {
    rlog(`grace(${id}) expired after ${Math.round((now - lost.since) / 1000)}s — stopping as ${reason} | ${signalFields(signal, ` targetedProbe=${probe}`)}`);
  }
  signalLostSince.delete(id);
  return false;
}
/**
 * Asked before holdForGrace, which would stop now: is the call still on, with
 * the Meet tab merely out of sight (@shared/continuousRecording#callStillOn)?
 * true = keep recording and ask again after another grace.
 */
async function callIsOn(s: RecordingStatus, now: number): Promise<boolean> {
  const id = s.eventId;
  const cfg = resolveContinuous(getUiSettings().recorderContinuous);
  const lost = signalLostSince.get(id) ?? null;
  const facts = sessionFacts(s, null);
  if (facts.room !== undefined) return false;
  if (lostSignalAction({ facts, lostSince: lost?.aliveAt ?? lost?.since ?? null, now, graceMs: cfg.graceMinutes * 60_000 }) !== 'stop') return false;
  const micHeld = await probeBrowserMic();
  const { sysDb } = micHeld === null && s.audioFile ? await measureTailLevels(s.audioFile) : { sysDb: null };
  // The signal came back, or the recording ended, while asking.
  if (s.state !== 'recording' || getMeetSignal().inMeet) return true;
  const since = lost?.since ?? now;
  // The level is that of the last minute (measureTailLevels).
  const sysMissing = systemAudioMissingWithin(readSystemAudioLog(id), now, 60_000);
  const why = callStillOn({ micHeld, sysDb, sysMissing, thresholdDb: cfg.silenceDb, lostSince: since, startedAt: s.startedAt, now, maxMs: ACTIVE_MEET_MAX_SECS * 1000 });
  if (!why) {
    rlog(`grace(${id}) the call is not on any more — mic=${micHeld ?? 'unknown'} sysDb=${sysDb ?? 'n/a'}${sysMissing ? ' (system audio missing)' : ''}`);
    return false;
  }
  signalLostSince.set(id, { since, reason: lost?.reason ?? '', aliveAt: now, mic: why === 'mic' });
  rlog(`grace(${id}) extended — no Meet tab in sight for ${Math.round((now - since) / 1000)}s, but ${why === 'mic' ? 'the browser holds the mic' : why === 'unknown' ? 'system audio is missing, so nothing says the call is over (mic unknown)' : `system audio is at ${sysDb} dB (mic unknown)`}`);
  return true;
}
// Reason the presence gate last skipped an activeMeet auto-start, so the
// skip is logged once per stretch rather than on every detector tick.
// Cleared when a start goes through and when the Meet signal drops.
let lastPresenceSkipReason: 'locked' | 'idle' | null = null;
// "A Meet tab was seen and nothing was recorded" is the question every
// missed meeting starts with, and the answer used to be nowhere. Each
// reason is written to recorder.log ONCE per Meet session — the detector
// re-signals every 10-20 s — keyed by room (or title) + reason. Cleared when
// no Meet tab is left and when a recording starts.
const meetSkipLogged = new Set<string>();
function logMeetSkip(meetKey: string, reason: string, detail: string): void {
  const key = `${meetKey}|${reason}`;
  if (meetSkipLogged.has(key)) return;
  meetSkipLogged.add(key);
  const line = `Meet seen, not recording — ${reason}: ${detail}`;
  console.log(`[yCal recorder] ${line}`);
  rlog(line);
}
// Back-to-back meetings (@shared/backToBack).
// A different room detected under a running recording, and since when — the
// split waits out MEET_SWITCH_DEBOUNCE_MS so a glance at the next meeting's
// tab doesn't cut this one. lastSeenAt: the last look that saw it.
let meetSwitchPending: { eventId: string; code: string; since: number; lastSeenAt: number } | null = null;
// Why a title could not confirm a move (something didn't answer): logged when
// the reason changes, and again every SWITCH_BLIND_LOG_MS while it lasts.
const SWITCH_BLIND_LOG_MS = 5 * 60_000;
let switchBlindLogged = { line: '', at: 0 };
// room code → when a recording was split away from it; never split back.
const meetSwitchLeftCodes = new Map<string, number>();
// A start is under way — mic-held or room mode, or a hand-over leading to
// one. ONE flag for all of them: each awaits the calendar or the stop
// script while the detector keeps signalling, and two starts must never
// interleave.
let recordingStartInFlight = false;
// Recordings started from a title-only signal whose own room is not yet
// known: the first room code seen with the mic held throughout is adopted
// as theirs instead of being read as a move (judgeCodeAdoption).
const roomUnconfirmed = new Set<string>();
// The Meet whose start is waiting for an earlier take of the same event to
// leave the pipeline — remembered so the wait costs no calendar call per
// signal.
let pipelineHold: { meetKey: string; eventId: string } | null = null;
// How long a hand-over waits for the old recording's stop script before it
// goes ahead without it.
const HAND_OVER_STOP_TIMEOUT_MS = 30_000;
// whisper + diarization + the summary, one recording at a time. Now that a
// recording no longer waits for the previous one's post-processing, two
// back-to-back meetings would otherwise transcribe side by side.
const postProcessQueue = createSerialQueue();
// Told once a note is finished and uploaded, however it came about (a new
// recording, a Re-summarize, a merge's summary, a retry).
const noteReadyListeners = new Set<(eventId: string) => void>();
export function onNoteReady(fn: (eventId: string) => void): void { noteReadyListeners.add(fn); }
// Room mode (@shared/roomMode). Room code → how its last recording on this
// Mac ended. Room mode will not start a room again while roomEndBlocks()
// says so — until every Meet tab has been confirmed closed for the debounce
// (meetTabsAbsentSince) or the TTL passes — or a tab left open after the
// meeting would record again on every pass. Kept on disk (rememberOnDisk).
const roomModeEndedCodes = new Map<string, RoomEnded>();
// Since when the tab probe has CONFIRMED there is no Meet tab (null: a tab
// is there, or the last probe couldn't look).
let meetTabsAbsentSince: number | null = null;
// Room code → when its tab was last the selected tab of the frontmost
// window of the frontmost app. An automatic room start needs that to have
// happened since the event began.
const roomFrontSeen = new Map<string, number>();
// Per-recording room-mode bookkeeping that is not part of RecordingStatus
// (the IPC contract). Persisted with the recording's sidecar.
interface RoomSessionInfo {
  // The calendar event's real end — never rolled forward like endsAt.
  eventEndsAt?: number;
  // What the session was before it began following the mic (promotion).
  origin?: 'tab' | 'prompt';
  // Since when the browser has held the mic in this session's own room.
  micSince?: number | null;
  // When a mic release moved it (back) into room mode; checked once more
  // ROOM_HANDOVER_CHECK_MS later.
  handoverAt?: number;
  checkpointDone?: boolean;
}
const roomSessions = new Map<string, RoomSessionInfo>();
function roomInfoFor(eventId: string): RoomSessionInfo {
  let info = roomSessions.get(eventId);
  if (!info) { info = {}; roomSessions.set(eventId, info); }
  return info;
}
// Event id → automatic room-mode starts so far (fresh starts and hand-overs
// into it). Capped at ROOM_AUTO_START_MAX: incidental stops leave a room
// open, and without a cap a recording that keeps falling over would keep
// coming back on its own.
const roomAutoStarts = new Map<string, number>();
// Event id → why its last recording stopped. Decides whether the "record?"
// prompt is still open for it (promptOpenFor): a recording that fell over
// does not use up the question, one ended on purpose does.
const eventLastStop = new Map<string, string>();
// A room session seen behind another room's selected tab after its own event
// ended, and since when (judgeRoomHandOver's debounce).
let roomHandOverPending: { eventId: string; code: string; since: number } | null = null;
// Event id → when the owner stopped its recording by hand. On disk too: a
// relaunch must not ask about, or restart, what was stopped on purpose.
const manuallyStopped = new Map<string, number>();
// eventId → when a room session's tab was first missed (the stop debounce).
const roomTabGoneSince = new Map<string, number>();
// Physical-meeting prompts already shown: eventId → the event's end (ms),
// so each event asks once and the map can be pruned. The notification is
// kept so a recording that starts anyway can take the question back.
const roomPrompted = new Map<string, number>();
const roomPromptNotifications = new Map<string, Notification>();
function rememberOnDisk(): void {
  saveRecorderMemory({
    endedRooms: Object.fromEntries(roomModeEndedCodes),
    prompted: Object.fromEntries(roomPrompted),
    manuallyStopped: Object.fromEntries(manuallyStopped),
    leftRooms: Object.fromEntries(meetSwitchLeftCodes),
  }, Date.now());
}
function recallFromDisk(): void {
  const memory = loadRecorderMemory(Date.now());
  for (const [code, e] of Object.entries(memory.endedRooms)) roomModeEndedCodes.set(code, e);
  for (const [id, end] of Object.entries(memory.prompted)) roomPrompted.set(id, end);
  for (const [id, at] of Object.entries(memory.manuallyStopped)) {
    manuallyStopped.set(id, at);
    skipped.add(id);
  }
  // "Just left" survives a relaunch: neither a grace return nor a mid-meeting
  // switch takes the recording back to the previous meeting's open tab.
  for (const [code, at] of Object.entries(memory.leftRooms)) meetSwitchLeftCodes.set(code, at);
}
// fetchCandidates() result shared by the room-mode start and the prompt, so
// the two together cost one calendar read a minute, not one per signal.
const ROOM_CANDIDATES_TTL_MS = 60_000;
let roomCandidatesCache: { at: number; events: CalendarEvent[] } | null = null;
async function roomCandidates(ui: UiSettings): Promise<CalendarEvent[]> {
  const now = Date.now();
  if (roomCandidatesCache && now - roomCandidatesCache.at < ROOM_CANDIDATES_TTL_MS) {
    return roomCandidatesCache.events;
  }
  const events = await fetchCandidates(ui);
  roomCandidatesCache = { at: now, events };
  return events;
}
// Meetings this Mac recorded recently, keyed by resumeKeys() (Meet room
// code and/or detector tab title) → ms of the last start or stop here. An
// activeMeet restart that hits either key bypasses the presence gate — see
// @shared/activeMeetPresence. Entries age out after
// ACTIVE_MEET_RESUME_WINDOW_MS. Deliberately NOT cleared on inMeet=false:
// a tab-closed misread arrives as inMeet=false, and that is exactly the
// stop whose restart this has to let through. In memory only, so a yCal
// relaunch mid-meeting forgets it.
const recentMeetsOnThisMac = new Map<string, number>();
// The resume keys an activeMeet recording was started from (incl. the
// detector title, when its source allows one), so its stop can refresh
// them too (RecordingStatus is the IPC contract; this stays main-side).
// Removed on stop.
const activeMeetKeysByEventId = new Map<string, string[]>();
function rememberMeet(keys: string[]): void {
  if (keys.length === 0) return;
  const now = Date.now();
  for (const [k, at] of recentMeetsOnThisMac) {
    if (now - at >= ACTIVE_MEET_RESUME_WINDOW_MS) recentMeetsOnThisMac.delete(k);
  }
  for (const k of keys) recentMeetsOnThisMac.set(k, now);
}
// Set in startMeetRecorder so we unhook on stopMeetRecorder.
let powerHandlersBound = false;

// macOS aggressively suspends background apps in Low Power Mode and
// during display sleep, which causes coreaudio-tap to feed zero-sample
// callbacks and avfoundation's mic stream to deliver buffers of
// silence — neither path returns an error, so ffmpeg keeps "recording"
// what is in effect a silent stream. powerSaveBlocker tells macOS to
// keep the app schedulable while a recording is in flight; we refcount
// it so concurrent recordings (rare but possible) only release the
// hold once all are stopped. 'prevent-app-suspension' stops App Nap /
// low-power throttling. The display may still sleep, and then there is no
// system audio to capture; recorderKeepDisplayOn (default on) keeps it on. macOS
// drops the hold with the process, so a crash leaves nothing behind.
let powerSaveBlockerId: number | null = null;
let powerSaveRefcount = 0;
function acquirePowerSaveBlocker(): void {
  powerSaveRefcount += 1;
  if (powerSaveBlockerId !== null) return;
  try {
    const keepDisplayOn = getUiSettings().recorderKeepDisplayOn?.enabled !== false;
    powerSaveBlockerId = powerSaveBlocker.start(keepDisplayOn ? 'prevent-display-sleep' : 'prevent-app-suspension');
    rlog(`powerSaveBlocker.start → id=${powerSaveBlockerId} (Low Power Mode mitigation${keepDisplayOn ? ', display kept on' : ''})`);
  } catch (e) {
    console.error('[yCal recorder] powerSaveBlocker.start failed', e);
    powerSaveBlockerId = null;
  }
}
function releasePowerSaveBlocker(): void {
  powerSaveRefcount = Math.max(0, powerSaveRefcount - 1);
  if (powerSaveRefcount > 0) return;
  if (powerSaveBlockerId === null) return;
  try { powerSaveBlocker.stop(powerSaveBlockerId); } catch { /* */ }
  rlog(`powerSaveBlocker.stop → id=${powerSaveBlockerId}`);
  powerSaveBlockerId = null;
}

// Per-recording health monitor state. We poll fs.stat on the in-flight
// m4a every HEALTH_TICK_MS and compute bytes/sec over the rolling
// HEALTH_WINDOW_MS window. AAC at 192 kbps with actual speech lands
// around 24 kB/s; near-pure silence drops to ~700 B/s (verified against
// the 2026-05-26 Builder Leveling case: 1.8MB / 44min ≈ 720 B/s). If
// the rolling rate stays below SILENT_BPS_THRESHOLD across the full
// window, the recording is almost certainly capturing silence —
// surface a warning state to the popover so the user can intervene
// instead of discovering it post-meeting.
const HEALTH_TICK_MS = 15_000;
const HEALTH_WINDOW_MS = 60_000;
const SILENT_BPS_THRESHOLD = 1500;
// dB-level silence gate. The byte-rate gate above misses recordings that
// are large (multi-MB, well over SILENT_BPS_THRESHOLD) yet carry only
// low-level room hiss — whisper then hallucinates a repeated phrase for
// the whole transcript (verified against the 2026-06-02 Mazu Standup:
// mean_volume -48.5 dB, 33 MB, "請確認您的電話號碼…" ×377). Real speech
// averages roughly -20…-30 dB mean. Below this floor the recording is looked
// at more closely (@shared/heardSound) — a quiet meeting in a big room is down
// here too — and marked failed only when nothing stands out from the noise.
const SILENT_MEAN_DB_THRESHOLD = -45;
const healthTimers = new Map<string, NodeJS.Timeout>();
// B. Silence (@shared/continuousRecording#nextSilence): the run of
// consecutive silent minutes per live auto recording, how many minutes the
// monitor heard sound in (skipSilenceGates), and a guard so one slow ffmpeg
// read never overlaps the next. Kept until the recording's finish() reads it.
const silenceRun = new Map<string, number>();
const loudMinutes = new Map<string, number>();
const levelsInFlight = new Set<string>();

// Mean level of the last ~60 s of the growing fragmented m4a, per channel
// (L = mic, R = system), the way silenceGateDb measures (volumedetect on a
// pan'd channel) — one ffmpeg pass that seeks from the end, ~0.1 s on an
// hour-long file. null readings when ffmpeg can't parse the file yet.
function measureTailLevels(file: string): Promise<{ micDb: number | null; sysDb: number | null }> {
  return new Promise((resolve) => {
    let text = '';
    let done = false;
    const end = (): void => { if (!done) { done = true; resolve(parseChannelLevels(text)); } };
    try {
      const proc = spawn('ffmpeg', [
        '-hide_banner', '-nostats', '-sseof', '-60', '-i', file,
        '-filter_complex', '[0:a:0]asplit[x][y];[x]pan=mono|c0=c0,volumedetect[l];[y]pan=mono|c0=c1,volumedetect[r]',
        '-map', '[l]', '-f', 'null', '-', '-map', '[r]', '-f', 'null', '-',
      ], { env: buildScriptEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
      const timer = setTimeout(() => { proc.kill('SIGTERM'); end(); }, 20_000);
      proc.stderr.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      proc.on('error', () => { clearTimeout(timer); end(); });
      proc.on('exit', () => { clearTimeout(timer); end(); });
    } catch {
      end();
    }
  });
}

async function checkSilence(eventId: string, audioFile: string): Promise<void> {
  if (levelsInFlight.has(eventId)) return;
  levelsInFlight.add(eventId);
  try {
    const settings = resolveContinuous(getUiSettings().recorderContinuous);
    const { micDb, sysDb } = await measureTailLevels(audioFile);
    const status = recordings.get(eventId);
    if (!status || status.state !== 'recording') return;
    // Without the microphone nobody can tell a silent meeting from the user
    // talking: this minute counts neither way.
    if (status.micLostSince !== undefined) return;
    // While system audio is missing the microphone is all there is: a quiet
    // one is not a silent meeting (the floor the finished file gets, too).
    const cfg = status.systemAudioLostSince === undefined ? settings
      : { ...settings, silenceDb: Math.min(settings.silenceDb, MIC_ONLY_MEAN_DB_THRESHOLD) };
    // Not waited for: it may ask the calendar, and a silent recording is stopped on time.
    void lookForTwoMeetings(status, sysDb).catch((e) => rlog(`split hint(${eventId}) failed: ${e instanceof Error ? e.message : String(e)}`));
    const facts = sessionFacts(status, roomSessions.get(eventId)?.eventEndsAt);
    const verdict = nextSilence({ facts, micDb, sysDb, silentMin: silenceRun.get(eventId) ?? 0, settings: cfg, now: Date.now() });
    if (!verdict.measure) return;
    silenceRun.set(eventId, verdict.silentMin);
    if (verdict.silent === false) loudMinutes.set(eventId, (loudMinutes.get(eventId) ?? 0) + 1);
    const fmt = (d: number | null): string => (d === null ? 'null' : d.toFixed(1));
    rlog(`levels(${eventId}) micDb=${fmt(micDb)} sysDb=${fmt(sysDb)} silentMin=${verdict.silentMin}/${cfg.silenceMinutes} thresholdDb=${cfg.silenceDb} stopEligible=${silenceStopEligible(facts, Date.now())}`);
    if (verdict.stop) {
      rlog(`levels(${eventId}) both channels under ${cfg.silenceDb} dB for ${verdict.silentMin} min — stopping (silence-timeout)`);
      void stopRecording(eventId, 'silence-timeout');
    }
  } finally {
    levelsInFlight.delete(eventId);
  }
}

// Does this recording go on into the next meeting (@shared/splitHint)? Only
// noted beside it, for its note to say so: nothing is stopped or cut.
const hintRuns = new Map<string, HintRun>();
/** When the calendar was last asked for the next meeting: not every minute again. */
const hintAsked = new Map<string, number>();
const HINT_ASK_MS = 5 * 60_000;
async function lookForTwoMeetings(s: RecordingStatus, sysDb: number | null): Promise<void> {
  if (!s.audioFile || s.room !== undefined) return;
  const now = Date.now(), lost = signalLostSince.get(s.eventId);
  const { run, quietAt, back } = nextHintRun(hintRuns.get(s.eventId) ?? NO_RUN, {
    now, sysDb, lostSince: lost?.since ?? null, micHeld: lost?.mic === true,
    sysMissing: s.systemAudioLostSince !== undefined || systemAudioMissingWithin(readSystemAudioLog(s.eventId), now, 60_000),
  });
  hintRuns.set(s.eventId, run);
  if (back && readHint(s.audioFile)) {
    dropHint(s.audioFile);
    rlog(`split hint(${s.eventId}) taken back — the meeting is on again`);
  }
  if (quietAt === null || readHint(s.audioFile) || now - (hintAsked.get(s.eventId) ?? 0) < HINT_ASK_MS) return;
  hintAsked.set(s.eventId, now);
  const { events, complete } = await readCandidates(getUiSettings(), false, quietAt);
  // A calendar that did not answer may hold another meeting of that time.
  const next = complete ? nextMeeting(events, { currentId: s.eventId, recordingSince: s.startedAt, quietAt, now }) : null;
  // It may have been heard again, or stopped, meanwhile.
  if (!next || s.state !== 'recording' || hintRuns.get(s.eventId)?.zeroSince !== run.zeroSince) return;
  const quietSec = Math.round((quietAt - s.startedAt) / 1000);
  writeHint(s.audioFile, { version: 1, eventId: next.id, title: next.title, quietSec });
  rlog(`split hint(${s.eventId}) may go on into ${next.id} since ${quietSec} s — no Meet in sight, the browser holds the mic, the meeting is not heard`);
}

// B'. Silent stretches ≥ gapCutMinutes are cut from the copy fed to
// transcription — never from the recording itself. The copy lives in
// STATE_DIR (outside the recordings dir, so it is never listed as a
// recording) and is deleted after post-meet.sh; the transcript is then put
// back on the original timeline with `[gap …]` lines (remapCutTranscript).
// All async: nothing here blocks the main process.
function runFfmpeg(bin: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    try {
      const proc = spawn(bin, args, { env: buildScriptEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => proc.kill('SIGTERM'), timeoutMs);
      proc.stdout.on('data', (c: Buffer) => { stdout += c.toString(); });
      proc.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
      proc.on('error', () => { clearTimeout(timer); resolve({ code: null, stdout, stderr }); });
      proc.on('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    } catch {
      resolve({ code: null, stdout, stderr });
    }
  });
}

async function prepareTranscribeCopy(
  eventId: string,
  audioFile: string,
): Promise<{ file: string; cuts: Array<{ start: number; end: number }> } | null> {
  const cfg = resolveContinuous(getUiSettings().recorderContinuous);
  if (cfg.gapCutMinutes <= 0) return null;
  const probe = await runFfmpeg('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', audioFile], 60_000);
  const duration = parseFloat(probe.stdout.trim());
  if (!Number.isFinite(duration) || duration < cfg.gapCutMinutes * 60) return null;
  const det = await runFfmpeg('ffmpeg', ['-hide_banner', '-nostats', '-i', audioFile, '-map', '0:a:0',
    '-af', `silencedetect=n=${cfg.silenceDb}dB:d=${cfg.gapCutMinutes * 60}`, '-f', 'null', '-'], 30 * 60_000);
  const cuts = planCuts(parseSilences(det.stderr, duration), cfg.gapCutMinutes * 60);
  if (cuts.length === 0) return null;
  const file = path.join(STATE_DIR, `${eventId.replace(/[^A-Za-z0-9._-]+/g, '-')}.transcribe-copy.m4a`);
  const cut = await runFfmpeg('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', audioFile, '-map', '0:a:0',
    '-af', `aselect='${cutSelectExpr(cuts)}',asetpts=N/SR/TB`, '-c:a', 'aac', '-b:a', '192k', file], 60 * 60_000);
  if (cut.code !== 0 || !fs.existsSync(file)) {
    try { fs.unlinkSync(file); } catch { /* */ }
    rlog(`gapCut(${eventId}) ffmpeg failed (${cut.stderr.trim().slice(0, 200)}) — transcribing the full recording`);
    return null;
  }
  rlog(`gapCut(${eventId}) cut ${cuts.length} silent stretch(es) ≥${cfg.gapCutMinutes}min from the transcription copy: ${cuts.map((c) => `${Math.round(c.start)}–${Math.round(c.end)}s`).join(', ')} (recording untouched)`);
  return { file, cuts };
}
const healthSamples = new Map<string, Array<{ atMs: number; size: number }>>();

/** Ask record-meet.sh which ffmpeg records, and keep the answer for the setup status. */
export async function checkRecorderFfmpeg(): Promise<string> {
  let line: string;
  try { line = (await execScript([RECORD_SH, 'which-ffmpeg'], { timeoutMs: 20_000 })).trim(); }
  catch (e) { line = `which-ffmpeg failed: ${e instanceof Error ? e.message : String(e)}`; }
  noteRecorderFfmpeg(readRecorderFfmpegLine(line));
  return line;
}

/** The same for the recording that just started, from what its start printed; tell the user when it is not our own. */
function noteStartedFfmpeg(stderr: string): void {
  const line = /^\[record-meet\] ((?:WARNING )?recording with .+)$/m.exec(stderr)?.[1];
  if (!line) return;
  const state = readRecorderFfmpegLine(line);
  noteRecorderFfmpeg(state);
  const notice = recorderFfmpegNotice(state);
  if (!notice || (notice.once && toldInstalledFfmpeg)) return;
  if (notice.once) toldInstalledFfmpeg = true;
  notify(notice.title, notice.body);
}
let toldInstalledFfmpeg = false;           // this launch

export function startMeetRecorder(mainWindow: BrowserWindow): void {
  // The whole pipeline assumes macOS — ScreenCaptureKit, avfoundation,
  // and the bundled coreaudio-tap binary are all darwin-only.
  if (process.platform !== 'darwin') return;
  if (pollTimer) return;
  mainWindowRef = mainWindow;
  ensureHelpersInstalled();
  void refreshAudioInputDevices(true);   // warm the menubar Capture list
  void checkRecorderFfmpeg().then((line) => rlog(`launch: ${line}`));
  recallFromDisk();
  recoverInFlightRecordings();
  // A minute in, so launch isn't spent transcribing.
  // Before anything looks for work: a split cut short is finished first, or its
  // parts are half there. Again in a minute, should the note edits not be readable yet.
  goOnWithSplits(false);
  setTimeout(() => { goOnWithSplits(false); resumePendingPostProcess(); }, 60_000);
  scheduleQuitResume();                  // recordings the last quit cut off
  pruneRecorderState();                  // clear stale per-recording logs (>14d)
  pollTimer = setInterval(() => { void tick(); }, POLL_MS);
  // Re-try uploads that failed earlier (marker files next to the audio).
  // First pass after 2 min so launch-time Google auth isn't contended.
  setTimeout(() => { void retryPendingUploads(); }, 2 * 60_000);
  uploadRetryTimer = setInterval(() => { void retryPendingUploads(); }, UPLOAD_RETRY_MS);
  // Same for summaries that failed (claude timeout, login, rate limit).
  setTimeout(() => { void retryPendingSummaries(); }, 3 * 60_000);
  summaryRetryTimer = setInterval(() => { void retryPendingSummaries(); }, SUMMARY_RETRY_SWEEP_MS);
  splitTimer = setInterval(() => goOnWithSplits(), SUMMARY_RETRY_SWEEP_MS);
  // What other Macs show of the merges made here.
  setTimeout(() => { if (peekDeviceId() || localMerges(recordingsDir()).length > 0) void syncMergeMarks(); }, 4 * 60_000);
  mergeSyncTimer = setInterval(() => { if (mergeSyncOwed || localMerges(recordingsDir()).length > 0) void syncMergeMarks(); }, MERGE_SYNC_MS);
  // First tick after 2s — gives the window time to paint and the user
  // time to grant mic permission if this is the very first launch.
  setTimeout(() => { void tick(); }, 2_000);

  // Start the window-title detector regardless of the user's current
  // trigger mode. It's cheap when no Meet is open (one osascript call
  // every 20s) and starting it eagerly means switching modes in
  // Settings doesn't require a yCal restart. Recorder reactions to
  // its signal are gated on getUiSettings().recordingTrigger in the
  // handler.
  startMeetDetector();
  detectorUnsub = onMeetChange((s) => {
    void handleMeetSignal(s);
    // Push the latest probe to the renderer so Settings → Recording's
    // "Live detection" widget reflects reality without polling.
    const win = mainWindowRef;
    if (win && !win.isDestroyed()) {
      try { win.webContents.send(IPC.RecorderMeetSignalChanged, s); } catch { /* */ }
    }
  });

  bindPowerHandlers();
}

export function stopMeetRecorder(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (uploadRetryTimer) { clearInterval(uploadRetryTimer); uploadRetryTimer = null; }
  if (mergeSyncTimer) { clearInterval(mergeSyncTimer); mergeSyncTimer = null; }
  if (summaryRetryTimer) { clearInterval(summaryRetryTimer); summaryRetryTimer = null; }
  if (splitTimer) { clearInterval(splitTimer); splitTimer = null; }
  if (quitResumeTimer) { clearTimeout(quitResumeTimer); quitResumeTimer = null; }
  // Synchronously stop any in-flight recordings before we exit. We used
  // to leave ffmpeg + coreaudio-tap running ("the user may be mid-meeting,
  // they'll self-terminate at their -t boundary") — but that orphans a
  // ScreenCaptureKit tap with no UI left to control it: the macOS purple
  // "screen recording" indicator stays lit in the menubar long after yCal
  // is gone, and the orphaned tap holds the system-audio stream, which can
  // starve the NEXT launch's recording down to near-silence. quit means
  // quit: SIGINT ffmpeg (writes a clean closing fragment; the .m4a is
  // already valid + reprocessable thanks to the fragmented-mp4 container)
  // and SIGTERM the tap (releases ScreenCaptureKit).
  // execFileSync because will-quit doesn't await async work.
  stopActiveRecordingsSync();
  mainWindowRef = null;
  if (detectorUnsub) { detectorUnsub(); detectorUnsub = null; }
  stopMeetDetector();
  if (powerHandlersBound) {
    powerMonitor.removeListener('suspend', onSystemSuspend);
    powerMonitor.removeListener('resume', onSystemResume);
    powerHandlersBound = false;
  }
}

// ── Sleep handling ─────────────────────────────────────────────────────
// When the Mac suspends, our setInterval stops firing but the
// activeMeet detector's lastSeen state and any browser-side stale Meet
// tabs persist. On wake, the detector wakes too and may instantly fire
// inMeet=true against a tab the user isn't actually using — leading
// to "ghost" recordings of empty desktops. Stop everything in flight
// on suspend; the detector's own setInterval pauses with the kernel
// freeze, so we just have to re-arm after resume.

function onSystemSuspend(): void {
  console.log('[yCal recorder] system suspending — stopping in-flight recordings');
  rlog('onSystemSuspend — stopping in-flight recordings');
  for (const [id, s] of recordings) {
    if (s.state === 'recording') void stopRecording(id, 'system-suspend');
  }
  // Cancel any pending "start" confirmations the user wasn't around to
  // answer; we'd just re-notify them on wake otherwise.
  pendingConfirm.clear();
}

function onSystemResume(): void {
  console.log('[yCal recorder] system resumed — recorder back online');
  // Give the OS + browser a few seconds to settle before the next
  // probe so we don't read a half-restored window list. The existing
  // poll interval will handle the rest.
  lastActiveMeetStopAt = Date.now();
  setTimeout(() => { void tick(); }, 5_000);
}

function bindPowerHandlers(): void {
  if (powerHandlersBound) return;
  powerMonitor.on('suspend', onSystemSuspend);
  powerMonitor.on('resume', onSystemResume);
  powerHandlersBound = true;
}

export function listRecordings(): RecordingStatus[] {
  return [...recordings.values()];
}

// ── Audio input devices (for the menubar Capture menu) ──────────────────
// Cheap-ish to enumerate (ffmpeg avfoundation list ~200-500ms), so we
// cache the names and refresh on a TTL. The tray reads the cache
// synchronously when building its menu and kicks an async refresh when
// stale; warmed once at recorder startup so the first menu open is populated.
const AUDIO_DEV_TTL_MS = 60_000;
let audioDevCache: string[] = [];
let audioDevCacheAt = 0;

export function getAudioInputDevices(): string[] {
  return audioDevCache;
}

export async function refreshAudioInputDevices(force = false): Promise<string[]> {
  if (!force && audioDevCache.length > 0 && Date.now() - audioDevCacheAt < AUDIO_DEV_TTL_MS) {
    return audioDevCache;
  }
  if (!scriptsInstalled()) return audioDevCache;
  try {
    const out = await execScript([RECORD_SH, 'list-devices']);
    // Lines look like: `[AVFoundation indev @ 0x..] [0] Yeti Nano`.
    // Pull the name after the trailing `[N] ` token; dedupe (devices like
    // the Yeti register twice) while preserving enumeration order.
    const seen = new Set<string>();
    const names: string[] = [];
    for (const line of out.split('\n')) {
      const m = line.match(/\[\d+\]\s+(.+?)\s*$/);
      if (!m) continue;
      const name = m[1].trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    audioDevCache = names;
    audioDevCacheAt = Date.now();
  } catch (e) {
    console.error('[yCal recorder] list-devices failed', e);
  }
  return audioDevCache;
}

// Scan ~/Recordings/yCal for finished m4a files + their companion
// transcript + summary siblings. We don't open the m4a (avoid metadata
// reads on potentially-many files); stat is enough to surface size +
// modified-at for the UI list.
export function listRecentRecordings(limit = 50): RecentRecording[] {
  const dir = process.env.YCAL_RECORDING_DIR
    || path.join(os.homedir(), 'Recordings', 'yCal');
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const results: RecentRecording[] = [];
  for (const name of entries) {
    if (!name.endsWith('.m4a')) continue;
    const audioFile = path.join(dir, name);
    try {
      const st = fs.statSync(audioFile);
      const base = audioFile.replace(/\.m4a$/, '');
      const baseName = path.basename(audioFile, '.m4a');
      // Filename shape: <stamp>__<safe-title>__<event_id>. Eventid is
      // everything after the FINAL `__` — and crucially we can't use a
      // [^_]+ regex because recurring-event ids include the instance
      // timestamp suffix (e.g. `abc123_20260520T023000Z`), which has
      // its own underscore, and some ids start with one (recordingName.ts).
      const eventId = eventIdInName(baseName);
      const transcriptFile = `${base}.transcript.txt`;
      const summaryFile = `${base}.summary.md`;
      results.push({
        audioFile,
        baseName,
        eventId,
        hasTranscript: fs.existsSync(transcriptFile),
        hasSummary: fs.existsSync(summaryFile),
        summaryFile: fs.existsSync(summaryFile) ? summaryFile : null,
        transcriptFile: fs.existsSync(transcriptFile) ? transcriptFile : null,
        modifiedAt: st.mtimeMs,
        sizeBytes: st.size,
        noSound: noSoundOf(audioFile),
      });
    } catch { /* missing/unreadable — skip */ }
  }
  results.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return results.slice(0, limit);
}

export function recordingsDir(): string {
  return process.env.YCAL_RECORDING_DIR
    || path.join(os.homedir(), 'Recordings', 'yCal');
}

/** Why a recording of the event can't be deleted yet, or null. */
export function stillGoing(eventId: string): string | null {
  const state = recordings.get(eventId)?.state;
  return state === 'recording' || state === 'processing' || state === 'uploading' ? 'This recording is still being processed — wait for it to finish, then delete.' : null;
}

// Permanently delete a finished recording's local files — the .m4a plus
// every sibling (.transcript.txt, .summary.md, .note.json, .context.json,
// .extra-context.txt, .summary.prompt.txt, .summary.log, the .diarized /
// .broken-noindex leftovers, …) — and drop its in-memory status row so it
// vanishes from the popover/list immediately. Refuses while the recording
// is still live so we never yank a file out from under ffmpeg. Files are
// matched by the eventId encoded after the final `__` in the filename
// (the same slice listRecentRecordings uses), so multiple takes of the
// same event are all removed.
export function deleteLocalRecording(
  eventId: string,
): { ok: boolean; removed: number; error?: string } {
  const going = stillGoing(eventId);
  if (going) return { ok: false, removed: 0, error: going };
  const dir = recordingsDir();
  if (splitUnderWay(dir, eventId)) return { ok: false, removed: 0, error: 'yCal is still splitting this recording, or undoing that — try again in a few minutes.' };
  let removed = 0;
  const sounds: string[] = [];
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir); } catch { /* dir missing — nothing local */ }
  for (const name of entries) {
    const sep = eventIdSeparator(name);
    if (sep < 0) continue;
    // Everything after the final `__`, up to the first `.`, is the eventId
    // (recurring-instance suffixes use `_`, not `.`, so this is exact).
    const fileEventId = name.slice(sep + 2).split('.')[0];
    if (fileEventId !== eventId) continue;
    try { fs.unlinkSync(path.join(dir, name)); removed += 1; if (name.endsWith('.m4a')) sounds.push(name.slice(0, -4)); } catch { /* skip unreadable */ }
  }
  if (recordings.delete(eventId)) pushStatus();
  skipped.delete(eventId);
  try {
    const { kept, gone } = originalsAfterDelete(dir, eventId, sounds);
    for (const k of kept) rlog(`deleted(${eventId}): the recording it was split from stays in ${ORIGINALS}/${k}`);
    for (const k of gone) rlog(`deleted(${eventId}): it was the last part, so the recording it was split from is deleted: ${k}`);
  } catch (e) { rlog(`deleted(${eventId}): the recording it was split from is not deleted yet, tried again later: ${e instanceof Error ? e.message : String(e)}`); }
  return { ok: true, removed };
}

// Guard for IPC.RecorderOpenFile: only allow paths that resolve inside
// ~/Recordings/yCal so a compromised renderer can't trick main into
// opening /etc/passwd or similar. Returns the absolute path on success
// or null when the requested path is unsafe.
export function safeRecordingPath(input: string): string | null {
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) return null;
  // Local recordings live in ~/Recordings/yCal. Drive-fetched
  // artifacts live in <userData>/meeting-cache. Allow both so the
  // popover can `recorderOpenFile` either one through the same IPC.
  const allowed = [
    path.resolve(recordingsDir()),
    path.resolve(app.getPath('userData'), 'meeting-cache'),
  ];
  for (const dir of allowed) {
    if (abs === dir) return abs;
    if (abs.startsWith(dir + path.sep)) return abs;
  }
  return null;
}

// Best-effort recovery of a recording's original wall-clock start. Used
// by reprocess + resummarize so re-running the pipeline doesn't rewrite
// the cached meta.json's startedAt to "now" (which loses the real
// meeting timestamp for any list/sort/UI that reads it later). Fallback
// chain: in-memory status → cache meta.json (most reliable post-upload)
// → audio filename prefix `2026-05-26_1705_…` → audio mtime → now.
function resolveOriginalStartedAt(eventId: string, audioFile: string): number {
  const existing = recordings.get(eventId);
  if (existing?.startedAt && Number.isFinite(existing.startedAt)) return existing.startedAt;
  try {
    const cacheRoot = path.join(app.getPath('userData'), 'meeting-cache');
    const safe = eventId.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
    const metaPath = path.join(cacheRoot, safe, 'meta.json');
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { startedAt?: number };
      if (typeof meta.startedAt === 'number' && Number.isFinite(meta.startedAt)) {
        return meta.startedAt;
      }
    }
  } catch { /* fall through */ }
  // Filename shape from record-meet.sh: `<YYYY-MM-DD>_<HHMM>__<title>__<eventId>.m4a`.
  // Local time (whatever zone the user was in when the recording was made).
  const base = path.basename(audioFile);
  const m = base.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})__/);
  if (m) {
    const [, y, mo, d, hh, mm] = m;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm));
    if (!Number.isNaN(dt.getTime())) return dt.getTime();
  }
  try { return fs.statSync(audioFile).mtimeMs; } catch { /* */ }
  return Date.now();
}

export async function startRecordingManual(event: CalendarEvent): Promise<void> {
  // Allow a manual start to replace a previously-failed entry. Without
  // this, a botched first attempt would block the popover's "Try again"
  // button (and every subsequent manual start) for the next 30 minutes
  // because `recordings.has(event.id)` already returns true for the
  // failed status. The other in-flight states ('recording', 'processing',
  // 'done') are still respected so concurrent starts don't stomp on a
  // healthy recording in progress.
  const existing = recordings.get(event.id);
  if (existing && existing.state !== 'failed') return;
  if (existing && existing.state === 'failed') {
    // Drop the stale failed status BEFORE startRecording inserts a new
    // one — otherwise the renderer would see one tick of "failed" status
    // racing against the new 'recording' status.
    recordings.delete(event.id);
    skipped.delete(event.id);
    pushStatus();
  }
  // Manual start is an explicit do-over — clear the per-room block so
  // the active-Meet detector can retry this room before the user leaves.
  // An ad-hoc Meet's failures are held per meeting (failureBook), so the
  // do-over clears that record as well.
  const manualCode = extractMeetCode(event.meetUrl);
  if (manualCode) failedMeetCodes.delete(manualCode);
  failureBook.manualDoOver(event.id, failureKey(manualCode, event.title));
  await startRecording(event, { manual: true });
}

export async function stopRecordingManual(eventId: string): Promise<void> {
  const state = recordings.get(eventId);
  if (!state || state.state !== 'recording') return;
  await stopRecording(eventId, 'manual-ipc');
}

// Re-run post-meet.sh on an existing .m4a — used by the popover's
// "Re-process" button when the user has changed the whisper model or
// summary prompt and wants to regenerate the transcript + note
// without re-recording. We insert a synthetic 'processing' status
// into the recordings map so the popover row reflects progress, then
// let postProcess do its normal work. The eventId comes from the
// filename (popover supplies it) so the popover-side correlation
// still works after the new note lands.
export async function reprocessRecording(
  eventId: string,
  audioFile: string,
  title: string,
  accountId?: string,
  extraContext?: string,
): Promise<void> {
  if (!fs.existsSync(audioFile)) {
    throw new Error(`audio file missing: ${audioFile}`);
  }
  const safe = safeRecordingPath(audioFile);
  if (!safe) {
    throw new Error('audio file is not under the recordings dir');
  }
  // One post-meet.sh per recording at a time. A run already in flight — a
  // background summary retry, an earlier click, the resume after a restart
  // — writes the same <base>.summary.raw and transcript; a second one
  // beside it would interleave with it.
  if ([...recordings.values()].some((r) => (r.eventId === eventId || r.audioFile === safe)
    && (r.state === 'processing' || r.state === 'uploading'))) {
    throw new Error('this recording is still being processed — wait for it to finish, then try again');
  }
  // A merge that carried hand edits is not rebuilt around a new transcript.
  const blocked = reprocessBlocked(safe) ?? (beingUndone(eventId) ? UNDOING : null);
  if (blocked) throw new Error(blocked);
  // Drop any stale status for this event so postProcess's final
  // status.set isn't fighting an older 'done'/'failed' entry. Also
  // clear `skipped` so a later auto-record on the same eventId can
  // still fire — re-processing is an explicit do-over, not a skip.
  skipped.delete(eventId);
  const status: RecordingStatus = {
    eventId,
    title,
    state: 'processing',
    // Preserve original recording time across re-process — otherwise the
    // re-uploaded meta.json would carry Date.now() and the popover /
    // listings would show "started at 18:23" for a meeting that actually
    // ran 17:05-17:49. Falls back through cache meta → filename → mtime.
    startedAt: resolveOriginalStartedAt(eventId, safe),
    audioFile: safe,
    accountId,
  };
  recordings.set(eventId, status);
  pushStatus();
  await postProcess(eventId, safe, title, accountId, false, extraContext, true);
}

// Notes from a Meet recording (src/main/meetImport.ts): the importer has
// put the recording's audio in the recordings folder as an ordinary take
// (`<base>.meet-import.json` beside it). Give it the context a capture would
// have written and run the normal post-processing on it — transcript,
// summary, voiceprints, intents, upload — behind the same queue. Resolves
// when post-processing is over, with how it ended.
export async function processMeetImport(
  event: CalendarEvent,
  audioFile: string,
  extraContext?: string,
): Promise<{ ok: boolean; error?: string; transcript: boolean }> {
  const startedAt = Date.parse(event.start) || Date.now();
  const endsAt = Date.parse(event.end) || startedAt;
  try {
    writeRecordingContext(audioFile, event, startedAt, endsAt);
  } catch (e) {
    rlog(`meet-import(${event.id}) context not written: ${e instanceof Error ? e.message : String(e)}`);
  }
  const status: RecordingStatus = {
    eventId: event.id,
    title: event.title,
    state: 'processing',
    startedAt,
    endsAt,
    audioFile,
    accountId: event.accountId,
  };
  recordings.set(event.id, status);
  pushStatus();
  await postProcess(event.id, audioFile, event.title, event.accountId, false, extraContext);
  const final = recordings.get(event.id);
  return {
    ok: final?.state === 'done',
    error: final?.state === 'done' ? undefined : (final?.error ?? 'post-processing did not finish'),
    transcript: fs.existsSync(audioFile.replace(/\.m4a$/, '.transcript.txt')),
  };
}

/** The recorder is capturing or post-processing this event right now. */
export function isEventInPipeline(eventId: string): boolean {
  const r = recordings.get(eventId);
  return !!r && (r.state === 'recording' || r.state === 'processing' || r.state === 'uploading');
}

/** Drop a finished status row whose files are gone (an import's take). */
export function forgetRecordingStatus(eventId: string): void {
  const r = recordings.get(eventId);
  if (r && (r.state === 'done' || r.state === 'failed') && recordings.delete(eventId)) pushStatus();
}

/** The pipeline's own tools are installed on this Mac. */
export function recorderPipelineReady(): { ok: boolean; reason?: string; ffmpeg: string | null } {
  const st = getRecorderSetupStatus();
  const missing = [
    !st.ffmpeg.installed && 'ffmpeg',
    !st.whisperCli.installed && 'whisper-cli',
    !st.whisperModel.installed && 'the whisper model',
    !st.claude.installed && 'claude',
    !st.scripts.installed && 'the recording scripts',
  ].filter(Boolean);
  return missing.length === 0
    ? { ok: true, ffmpeg: st.ffmpeg.path }
    : { ok: false, reason: `missing ${missing.join(', ')} (Settings → Recording)`, ffmpeg: st.ffmpeg.path };
}

// Re-run ONLY the claude summarization step against the existing
// transcript.txt next to the audio. Skips whisper entirely — useful when
// the transcript is fine but the user wants a fresh note against a
// different prompt or an updated glossary. Fails if the transcript is
// missing (the user should re-process instead in that case).
export async function resummarizeRecording(
  eventId: string,
  audioFile: string,
  title: string,
  accountId?: string,
  extraContext?: string,
  mergeRun = false,
): Promise<void> {
  if (!fs.existsSync(audioFile)) {
    throw new Error(`audio file missing: ${audioFile}`);
  }
  const safe = safeRecordingPath(audioFile);
  if (!safe) {
    throw new Error('audio file is not under the recordings dir');
  }
  const transcript = safe.replace(/\.m4a$/, '.transcript.txt');
  if (!fs.existsSync(transcript)) {
    throw new Error('no transcript on disk — use Re-process instead');
  }
  const cutShort = unmergeCutShort(safe);
  if (cutShort) throw new Error(cutShort);
  if (beingUndone(eventId)) throw new Error(UNDOING);
  // One post-meet.sh per recording at a time. A run already in flight — a
  // background summary retry, an earlier click, the resume after a restart
  // — writes the same <base>.summary.raw and transcript; a second one
  // beside it would interleave with it.
  if ([...recordings.values()].some((r) => (r.eventId === eventId || r.audioFile === safe)
    && (r.state === 'processing' || r.state === 'uploading'))) {
    throw new Error('this recording is still being processed — wait for it to finish, then try again');
  }
  skipped.delete(eventId);
  const status: RecordingStatus = {
    eventId,
    title,
    state: 'processing',
    // Same rationale as reprocessRecording — preserve original timing.
    startedAt: resolveOriginalStartedAt(eventId, safe),
    audioFile: safe,
    accountId,
  };
  recordings.set(eventId, status);
  pushStatus();
  await postProcess(eventId, safe, title, accountId, true, extraContext, true, false, mergeRun);
}

// Intent page "Re-summarize notes" (@shared/resummarizeBatch): summary-only,
// one at a time, each item started only once the post-process queue is idle
// so a meeting that just ended goes first; cancellable; deduped here.
const isEventProcessing = (eventId: string): boolean => [...recordings.values()]
  .some((r) => r.eventId === eventId && (r.state === 'processing' || r.state === 'uploading'));
const resummarizeBatch = createResummarizeBatch({
  resummarize: (it) => resummarizeRecording(it.eventId, it.audioFile, it.title, it.accountId, it.extraContext),
  waitForegroundIdle: async () => {
    while (postProcessQueue.pending > 0) await new Promise((r) => setTimeout(r, 1000));
  },
  isProcessing: isEventProcessing,
  onStatus: (s) => {
    const win = mainWindowRef;
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send(IPC.RecorderResummarizeBatchChanged, s); } catch { /* best-effort */ }
  },
});
export function enqueueResummarizeBatch(items: ResummarizeItem[]): { queued: number; already: number } {
  const safe: ResummarizeItem[] = [];
  for (const it of items) {
    const audio = it && typeof it.audioFile === 'string' ? safeRecordingPath(it.audioFile) : null;
    if (audio && typeof it.eventId === 'string') safe.push({ ...it, audioFile: audio });
  }
  return resummarizeBatch.enqueue(safe);
}
export const cancelResummarizeBatch = (): number => resummarizeBatch.cancel();
export const resummarizeBatchStatus = () => resummarizeBatch.status();

// ── Recovery ────────────────────────────────────────────────────────────
// On startup, scan ~/.ycal/recordings for live ffmpeg processes the
// previous yCal instance launched. The helper script uses nohup so
// ffmpeg gets re-parented to init when yCal quits; the audio file
// keeps growing. We adopt those back so the user can stop them from
// the tray / popover and so postProcess runs when the user explicitly
// stops or the script's -t boundary fires (which we miss because we
// don't have a pid handle anymore — but the file lands on disk and
// the next "Re-process" picks it up).

function recoverInFlightRecordings(): void {
  let entries: string[];
  try { entries = fs.readdirSync(STATE_DIR); } catch { return; }
  for (const name of entries) {
    const m = /^(.+)\.pid$/.exec(name);
    if (!m) continue;
    const eventId = m[1];
    const pidPath = path.join(STATE_DIR, name);
    let pid: number;
    try {
      const raw = fs.readFileSync(pidPath, 'utf8').trim();
      pid = parseInt(raw, 10);
    } catch { continue; }
    if (!Number.isFinite(pid) || pid <= 0) continue;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* dead */ }
    if (!alive) {
      // Stale pid file. Clean up so the next start for the same id
      // isn't confused by it.
      for (const ext of ['pid', 'tap.pid', 'keep.pid', 'vpio.pid', 'file', 'fifo', 'stdin', 'mic.fifo', 'meta.json',
        // record-meet.sh's watcher, and its opt-in feeder layout.
        'watch.pid', 'mic.pid', 'mic.pump.pid', 'mic.state', 'tap.began', 'micsrc.fifo', 'starting']) {
        try { fs.unlinkSync(path.join(STATE_DIR, `${eventId}.${ext}`)); } catch { /* */ }
      }
      continue;
    }
    let audioFile: string | undefined;
    try {
      audioFile = fs.readFileSync(path.join(STATE_DIR, `${eventId}.file`), 'utf8').trim();
    } catch { /* */ }
    let title = 'Recovered recording';
    let startedAt = Date.now();
    let endsAt: number | undefined;
    let accountId: string | undefined;
    let manual = false;
    let room: RecordingStatus['room'];
    let meetCode: string | undefined;
    let meetCodeFromTitle = false;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(STATE_DIR, `${eventId}.meta.json`), 'utf8'));
      if (typeof meta.title === 'string' && meta.title.trim()) title = meta.title;
      if (typeof meta.startedAt === 'number') startedAt = meta.startedAt;
      if (typeof meta.endsAt === 'number') endsAt = meta.endsAt;
      if (typeof meta.accountId === 'string' && meta.accountId.trim()) {
        accountId = meta.accountId;
      }
      if (meta.manual === true) manual = true;
      // A room session adopted without this would be stopped by the first
      // mic-closed signal — the very stop room mode exists to prevent.
      if (meta.room === 'tab' || meta.room === 'prompt') room = meta.room;
      if (typeof meta.meetCode === 'string' && meta.meetCode) meetCode = meta.meetCode;
      if (meta.meetCodeFromTitle === true) meetCodeFromTitle = true;
      // The grace split must not treat a guessed event code as known after a relaunch.
      if (meta.roomUnconfirmed === true) roomUnconfirmed.add(eventId);
      // …nor forget a room it adopted (judgeCodeAdoption) or started from.
      const meetKeys = recordingKeysFromMeta(meta.meetKeys);
      if (meetKeys.length > 0) activeMeetKeysByEventId.set(eventId, meetKeys);
      const info: RoomSessionInfo = {};
      if (typeof meta.eventEndsAt === 'number') info.eventEndsAt = meta.eventEndsAt;
      if (meta.origin === 'tab' || meta.origin === 'prompt') info.origin = meta.origin;
      if (typeof meta.handoverAt === 'number') info.handoverAt = meta.handoverAt;
      if (meta.checkpointDone === true) info.checkpointDone = true;
      roomSessions.set(eventId, info);
    } catch { /* meta missing on pre-recovery builds — keep defaults */ }
    if (!endsAt && audioFile) {
      try {
        const st = fs.statSync(audioFile);
        // No event end recorded → assume a 2h ceiling from the file's
        // mtime so the watcher still has a stop boundary.
        startedAt = st.birthtimeMs || st.mtimeMs || startedAt;
      } catch { /* */ }
    }
    const status: RecordingStatus = {
      eventId,
      title,
      state: 'recording',
      startedAt,
      endsAt,
      audioFile,
      accountId,
      manual: manual || undefined,
      room,
      meetCode,
      meetCodeFromTitle: meetCodeFromTitle || undefined,
      // The overrun cap still counts from the event's real end.
      originalEndsAt: recoveredOriginalEndsAt({ room, eventEndsAt: roomSessions.get(eventId)?.eventEndsAt }),
    };
    recordings.set(eventId, status);
    // Watched like any other: system audio going missing, ffmpeg dying. The
    // display hold ends with the recording, so it must not outlive ffmpeg.
    if (audioFile) {
      acquirePowerSaveBlocker();
      startHealthMonitor(eventId);
    }
    console.log(`[yCal recorder] adopted in-flight recording ${eventId} (pid ${pid})`);
  }
  if (recordings.size > 0) pushStatus();
}

// ── Polling loop ────────────────────────────────────────────────────────

async function tick(): Promise<void> {
  pruneFinished();

  const ui = getUiSettings();
  if (!ui.autoRecordMeetings) {
    // Setting may have been toggled off mid-meeting — stop anything the
    // AUTO recorder started so we honor the user's intent immediately.
    // Manual recordings are independent of this toggle (the user can
    // record by hand with auto-record off), so leave those running.
    for (const [id, s] of recordings) {
      if (s.state === 'recording' && !s.manual) void stopRecording(id, 'autoRecord-toggled-off');
    }
    // Also drop any pending-confirm entries: the user disabled the
    // feature, so we shouldn't keep "deferred-recording" state for
    // events the recorder no longer cares about.
    pendingConfirm.clear();
    return;
  }
  if (!scriptsInstalled()) return;

  const now = Date.now();

  // Stop recordings whose scheduled end has passed. Calendar mode stops
  // immediately — that's the contract: the calendar event ended, the
  // recording ends with it. ActiveMeet mode follows the Meet instead: while
  // it is still there, roll endsAt forward by OVERRUN_EXTEND_MS, up to
  // ACTIVE_MEET_MAX_SECS from the start (overrunPath has the cases).
  for (const [id, s] of recordings) {
    if (s.state !== 'recording') continue;
    // Manual recordings are user-driven — never auto-stop them at the
    // event's scheduled end. The long ffmpeg `-t` cap (MANUAL_MAX_SECS) is
    // the only automatic ceiling; otherwise the user stops them by hand.
    if (s.manual) continue;
    if (s.endsAt == null || now < s.endsAt) continue;

    // Which rule decides (@shared/continuousRecording#overrunPath). A Meet
    // the detector follows is never stopped by its scheduled end alone —
    // an off-calendar Meet's "end" is just start + 1 h.
    // (@shared/continuousRecording#judgeScheduledEnd has every case.)
    const decision = judgeScheduledEnd({
      trigger: ui.recordingTrigger, room: s.room, meetCode: s.meetCode, micInCall: getMeetSignal().micInCall,
      detectorInMeet: getMeetSignal().inMeet, graceActive: signalLostSince.has(id),
      startedAt: s.startedAt, endsAt: s.endsAt, extendMs: OVERRUN_EXTEND_MS, maxMs: ACTIVE_MEET_MAX_SECS * 1000,
    });
    // The Meet signal is lost under a detector-followed recording: the
    // signal handler owns that stop (after the grace), not the schedule.
    if (decision === 'defer') continue;
    if (decision === 'room' && s.room === 'tab' && s.meetCode) {
      // Room session: no mic to follow, so the tab is the only sign the
      // meeting is running over — and a forgotten tab looks the same. Extend
      // while it is confirmed open, up to ROOM_OVERRUN_MAX_MS and no further.
      const original = s.originalEndsAt ?? s.endsAt;
      const extendedMs = s.endsAt - original;
      const tabOpen = extendedMs + OVERRUN_EXTEND_MS <= ROOM_OVERRUN_MAX_MS
        ? await probeMeetCodeOpen(s.meetCode)
        : null;
      // Stopped, or no longer a room session (the browser took the mic),
      // while the probe ran: the next tick judges it as what it is now.
      if (s.state !== 'recording' || s.room !== 'tab') continue;
      const roomOverrun = judgeRoomOverrun(extendedMs, OVERRUN_EXTEND_MS, tabOpen, now - s.endsAt);
      // The probe timed out: unknown, not closed. Ask again next tick.
      if (roomOverrun === 'retry') {
        rlog(`overrun(${id}) room session — tab probe inconclusive, asking again next tick`);
        continue;
      }
      if (roomOverrun === 'stop' && tabOpen === null && extendedMs + OVERRUN_EXTEND_MS <= ROOM_OVERRUN_MAX_MS) {
        // Still unknown after every retry: the recording ends, but nobody
        // decided the meeting was over — this must not close the room.
        rlog(`overrun(${id}) room session — tab probe inconclusive for too long, stopping`);
        void stopRecording(id, 'room-probe-unknown-at-end');
        continue;
      }
      if (roomOverrun === 'extend') {
        if (s.originalEndsAt == null) s.originalEndsAt = original;
        s.endsAt = s.endsAt + OVERRUN_EXTEND_MS;
        rlog(`overrun(${id}) room session, tab still open — extending to ${new Date(s.endsAt).toISOString()} (cap +${ROOM_OVERRUN_MAX_MS / 60_000}min)`);
        pushStatus();
        continue;
      }
      rlog(`overrun(${id}) room session stopping — tabOpen=${tabOpen} extendedMin=${Math.round(extendedMs / 60_000)} capMin=${ROOM_OVERRUN_MAX_MS / 60_000}`);
    } else if (decision === 'mic' || decision === 'probe' || decision === 'extend') {
      const original = s.originalEndsAt ?? s.endsAt;
      const sig = getMeetSignal();
      if (decision === 'mic' && sig.micInCall != null) {
        // Mic probe answering: the call is still on exactly while a browser
        // here holds the mic, so extend on that alone, up to the ceiling.
        const ceiling = s.startedAt + ACTIVE_MEET_MAX_SECS * 1000;
        // "The mic is still open" only means THIS meeting is running over
        // while nothing says the call moved. Whether it moved is the same
        // question, with the same guards, as a split mid-meeting
        // (evaluateMeetSwitch) — reaching the scheduled end is no licence
        // to cut on a room code alone, or opening the next meeting's link
        // early would end this one.
        const sigCode = signalRoomCode(sig);
        const { verdict: switchVerdict, toCode } = sig.inMeet && sig.micInCall
          ? await evaluateMeetSwitch(s, sig, sigCode, resumeKeys(sigCode, sig.title, sig.source))
          : { verdict: 'keep' as const, toCode: undefined };
        if (s.state !== 'recording') continue;   // stopped while the probe ran
        const overrun = judgeMicOverrun({
          inMeet: sig.inMeet,
          micInCall: sig.micInCall === true,
          underCeiling: s.endsAt + OVERRUN_EXTEND_MS <= ceiling,
          switchVerdict: switchVerdict === 'same' ? 'keep' : switchVerdict,
        });
        if (overrun === 'handover' && toCode) {
          await handOverRecording(s, toCode);
          // Decided on a title: start on the signal that decided it. Back at
          // this meeting's window by now, the one on screen would be this
          // event again, held off until its transcription is done, and
          // nothing would be recorded meanwhile.
          void handleMeetSignal(sigCode ? getMeetSignal() : sig, { handOffCode: toCode });
          continue;
        }
        if (overrun === 'extend') {
          if (s.originalEndsAt == null) s.originalEndsAt = original;
          s.endsAt = s.endsAt + OVERRUN_EXTEND_MS;
          rlog(`overrun(${id}) mic still open — extending to ${new Date(s.endsAt).toISOString()}`);
          pushStatus();
          continue;
        }
        rlog(`overrun(${id}) stopping — inMeet=${sig.inMeet} micInCall=${sig.micInCall} ceilingReached=${s.endsAt + OVERRUN_EXTEND_MS > ceiling}`);
      } else {
        // No mic probe: the room's tab (code known) or the detector's own
        // signal (an off-calendar Meet has no code) says whether the Meet is
        // still there. Up to the total cap; silence ends a forgotten tab.
        // An unanswered probe (null) is unknown, not gone: while the detector
        // still reports the Meet it extends (judgePresenceOverrun).
        const present = decision === 'probe' && s.meetCode
          ? targetedProbeFor(await probeMeetCodeOpen(s.meetCode), s.meetCodeFromTitle === true)
          : sig.inMeet;
        if (s.state !== 'recording') continue;   // stopped while the probe ran
        const verdict = judgePresenceOverrun({
          present, detectorInMeet: getMeetSignal().inMeet, startedAt: s.startedAt, endsAt: s.endsAt, extendMs: OVERRUN_EXTEND_MS, maxMs: ACTIVE_MEET_MAX_SECS * 1000,
        });
        if (verdict === 'extend') {
          if (s.originalEndsAt == null) s.originalEndsAt = original;
          s.endsAt = s.endsAt + OVERRUN_EXTEND_MS;
          rlog(`overrun(${id}) ${decision === 'probe' ? `tab probe=${present}, detector inMeet=${getMeetSignal().inMeet}` : 'Meet signal present'} — extending to ${new Date(s.endsAt).toISOString()} (cap ${ACTIVE_MEET_MAX_SECS / 3600}h from start)`);
          pushStatus();
          continue;
        }
        rlog(`overrun(${id}) stopping — decision=${decision} present=${present} capReached=${s.endsAt + OVERRUN_EXTEND_MS > s.startedAt + ACTIVE_MEET_MAX_SECS * 1000}`);
      }
    }
    void stopRecording(id, 'tick-endsAt-reached');
  }

  // 'activeMeet' mode: the meetDetector callback owns START decisions.
  // The remaining calendar-time logic below schedules new recordings
  // from upcoming events, which would race with the detector (e.g.
  // start recording at event.start even though the user isn't in Meet
  // yet) — short-circuit and rely on handleMeetSignal exclusively for
  // start. End-time auto-stop already ran above.
  //
  // One thing the detector cannot see is a meeting with no Meet tab at all
  // (a physical room): for that, and only that, the calendar still gets a
  // say here — as a question, never a silent start.
  if (ui.recordingTrigger === 'activeMeet') {
    await promptForRoomMeetings(ui);
    return;
  }

  const candidates = await fetchCandidates(ui).catch((e) => {
    console.error('[yCal recorder] candidates fetch failed', e);
    return [] as CalendarEvent[];
  });

  // Clean up pending entries whose event has ended (user ignored the
  // notification, the meeting passed). We treat ignored as "skip".
  for (const [id, p] of pendingConfirm) {
    const end = Date.parse(p.event.end);
    if (Number.isFinite(end) && now >= end) {
      pendingConfirm.delete(id);
      skipped.add(id);
    }
  }

  for (const ev of candidates) {
    if (recordings.has(ev.id)) continue;
    if (skipped.has(ev.id)) continue;
    if (pendingConfirm.has(ev.id)) continue;
    if (!ev.meetUrl) continue;
    if (ev.rsvp === 'declined') continue;
    if (ev.allDay) continue;
    const start = Date.parse(ev.start);
    const end = Date.parse(ev.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (now < start) continue;       // not yet
    if (now >= end) { skipped.add(ev.id); continue; }   // already over
    // Skip events with bizarre durations (>4h) to avoid burning disk on
    // an all-day office-hours block that happens to have a meetUrl.
    if (end - start > 4 * 60 * 60_000) continue;
    if (ui.recordingConfirmBeforeStart) {
      askToStart(ev);
    } else {
      void startRecording(ev);
    }
  }
}

// ── Active Meet trigger ────────────────────────────────────────────────
// Subscribed to meetDetector.onMeetChange. Each transition either starts
// a recording (matching the closest calendar event, or a synthetic one
// when no calendar match exists) or stops the active recording.
//
// Why find a calendar match: lets the recording inherit the meeting
// title for the filename + the eventId for the popover's "Recording"
// row to surface. When the user joins a Meet that isn't on the
// calendar (e.g. someone DMs them a link), we still record but under
// a synthetic event so they aren't surprised by yCal silently doing
// nothing.

async function handleMeetSignal(
  signal: MeetSignal,
  // Set by tick() when it ended a recording because the detector had moved
  // to this room: the start below is that room's, attributed by its code.
  opts: { handOffCode?: string } = {},
): Promise<void> {
  // Release the latch on ANY drop of the signal, before the trigger and
  // toggle checks below can return — a latch set in calendar mode must not
  // outlive the Meet it was set for.
  if (!signal.inMeet && activeMeetLatched) {
    activeMeetLatched = false;
    rlog('activeMeet latch released — Meet signal dropped');
  }
  // Every Meet tab closed — CONFIRMED closed, for the whole debounce: the
  // Meet session the once-per-session skip lines and the ended-rooms table
  // are scoped to is over. A single miss, or a probe that couldn't look,
  // clears nothing (trackTabAbsence).
  const absence = trackTabAbsence(meetTabsAbsentSince, observeTabs(signal), Date.now());
  meetTabsAbsentSince = absence.absentSince;
  if (absence.gone && (meetSkipLogged.size > 0 || roomModeEndedCodes.size > 0)) {
    rlog(`no Meet tab for ${Math.round((Date.now() - (absence.absentSince ?? Date.now())) / 1000)}s — forgetting ${roomModeEndedCodes.size} ended room(s)`);
    meetSkipLogged.clear();
    roomModeEndedCodes.clear();
    rememberOnDisk();
  }
  for (const code of signal.roomTab?.frontCodes ?? []) roomFrontSeen.set(code, Date.now());
  const ui = getUiSettings();
  if (!ui.autoRecordMeetings) return;
  if (ui.recordingTrigger !== 'activeMeet') return;
  if (!scriptsInstalled()) return;

  if (signal.inMeet) {
    const backCode = signalMeetCode(signalRoomCode(signal), signal.title);
    // A Meet app's failure key follows its mic session, which outlives a
    // short mic gap (appMicSession).
    failureBook.observe(signal, Date.now());
    // Set when a grace split below ends a segment: the new meeting's start is
    // attributed by THIS code (resolveHandOffCode), never "nearest event".
    let graceSplitCode: string | null = null;
    for (const [id, lost] of signalLostSince) {
      const s = recordings.get(id);
      // An unconfirmed room's event code is only a guess (graceSessionCodes).
      const codes = s ? graceSessionCodes(s.meetCode, activeMeetKeysByEventId.get(id) ?? [], roomUnconfirmed.has(id), s.meetCodeFromTitle === true) : [];
      // Same meeting by its resume keys (room / title, as at its start) →
      // resume, even if a meeting NAME reads like a code (judgeGraceReturnKeys).
      const sameKeys = resumeKeys(signalRoomCode(signal), signal.title, signal.source);
      // Opt-in (recorderContinuous.graceSplit, default off): off, the segment
      // always continues, as in 0.8.63 (gateGraceSplit).
      const graceFacts = graceFactsFor({
        urlCode: signalRoomCode(signal), title: signal.title, backCode,
        session: s ? { roomUnconfirmed: roomUnconfirmed.has(id), meetCodeFromTitle: s.meetCodeFromTitle === true } : null,
        micInCall: signal.micInCall,
        backLeftRecently: leftRecently(meetSwitchLeftCodes, backCode, Date.now()),
      });
      if (s && s.state === 'recording' && gateGraceSplit(ui.recorderContinuous, () => judgeGraceReturnKeys(codes, backCode, activeMeetKeysByEventId.get(id) ?? [], sameKeys, graceFacts)) === 'split') {
        // A clearly different meeting (both room codes known, and they
        // differ): end this segment; the start below records the new one.
        rlog(`grace(${id}) ended — the Meet signal came back as another meeting (${backCode}, was ${codes.join(',')}) | ${signalFields(signal)}`);
        signalLostSince.delete(id);
        // As handOverRecording does: remember the room left, so selecting its
        // still-open tab does not hand straight back (switchWorthProbing).
        for (const c of codes) meetSwitchLeftCodes.set(c, Date.now());
        rememberOnDisk();
        await stopRecording(id, 'grace-meet-changed', { handOver: true });
        lastActiveMeetStopAt = 0;
        graceSplitCode = backCode;
        continue;
      }
      rlog(`grace(${id}) recovered after ${Math.round((Date.now() - lost.since) / 1000)}s — Meet signal back, same file continues | ${signalFields(signal)}`);
    }
    signalLostSince.clear();
    const signalCode = signalRoomCode(signal);
    const meetKey = signalCode ?? signal.title ?? 'meet';
    // The keys this Meet is remembered by: the room code every start
    // stores, and the tab title too — a title-only signal ("Meet - …", no
    // URL) has nothing else to match a restart by. resumeKeys keeps the
    // title only for the 'title' source — a PWA's "title" is the same for
    // every meeting.
    const startKeys = resumeKeys(signalCode, signal.title, signal.source);
    // A room session (or a prompt-started one) whose browser now holds the
    // mic IN ITS OWN ROOM, and has for the debounce, follows the mic like
    // any call: extended while it is held. A refresh through the green
    // room, or another page using the mic under a title-only signal, does
    // not qualify (judgeRoomPromotion). What it was is remembered: when the
    // mic is released it goes back to those rules instead of stopping.
    for (const s of recordings.values()) {
      if (s.state !== 'recording' || (s.room !== 'tab' && s.room !== 'prompt')) continue;
      const info = roomInfoFor(s.eventId);
      const promotion = judgeRoomPromotion({
        sessionCode: s.meetCode, signalCode, micInCall: signal.micInCall,
        since: info.micSince ?? null, now: Date.now(),
      });
      info.micSince = promotion.since;
      if (!promotion.promote) continue;
      info.origin = s.room;
      info.micSince = null;
      info.handoverAt = undefined;
      s.room = undefined;
      roomTabGoneSince.delete(s.eventId);
      persistRecordingMeta(s);
      rlog(`${info.origin} session ${s.eventId} — browser has held the mic in room ${s.meetCode} for the debounce, now following the mic`);
      pushStatus();
    }
    // An earlier signal is already picking its event or handing over.
    if (recordingStartInFlight) return;
    // Don't start if anything is already actively recording — the
    // detector might fire spuriously when the user toggles tabs. ONLY a
    // live capture blocks: the previous meeting's whisper + summary run
    // beside this one (they used to hold the next meeting up for 10-17 min).
    //
    // Unless the Meet now on screen is a different room: the user walked
    // from one meeting straight into the next and the browser never let go
    // of the mic. Then that recording ends here, so each meeting gets its
    // own file and notes, and this one starts (evaluateMeetSwitch).
    // (A hand-over from tick() counts only if the signal is still that room.)
    // (A grace split's code is taken as is, even when it came from the title
    // and the URL gave no code.) The segment it stopped is 'processing' now,
    // so blocksNewRecording skips it in the loop below.
    let handOffCode = resolveHandOffCode({ graceSplitCode, optsCode: opts.handOffCode, signalCode });
    for (const s of recordings.values()) {
      if (!blocksNewRecording(s.state)) continue;
      const { verdict, toCode } = await evaluateMeetSwitch(s, signal, signalCode, startKeys);
      if (recordingStartInFlight) return;   // another start got going while the probe ran
      if (verdict === 'same') return;
      if (verdict !== 'split' || !toCode) {
        // A line when this Meet is going unrecorded behind another recording.
        logMeetSkip(meetKey, 'another recording is running',
          `blockedBy=${s.eventId} "${s.title}" room=${signalCode ?? 'n/a'} source=${signal.source ?? 'n/a'}`);
        return;
      }
      await handOverRecording(s, toCode);
      handOffCode = toCode;
      break;
    }
    // Per-room block. If the previous attempt at THIS exact room failed
    // (script broken, mic permission denied, etc.), don't keep spamming
    // start attempts every 10s — wait until the user leaves and rejoins
    // (the inMeet=false transition clears failedMeetCodes).
    // This stretch already ended by cap / manual stop — wait for the signal
    // to drop before recording this Meet again (see LATCHING_STOP_REASONS).
    if (activeMeetLatched) {
      logMeetSkip(meetKey, 'latched', `the last recording of this Meet ended by cap / manual stop; leave + rejoin to record again. room=${signalCode ?? 'n/a'}`);
      return;
    }
    // This meeting's own failure record (startFailureGate): other Meets are
    // not held back by it.
    const fGate = meetFailureGate(signal, signalCode);
    if (fGate !== 'allow') {
      logMeetSkip(meetKey, fGate === 'blocked' ? 'start failed 3 times' : 'start failed — cooling down',
        fGate === 'blocked' ? 'leave + rejoin to retry' : `retry after ${failureBook.retryAfterMs(meetFailureKey(signal, signalCode)) / 1000}s`);
      return;
    }
    if (signalCode && failedMeetCodes.has(signalCode)) {
      logMeetSkip(meetKey, 'previous start failed', `${signalCode} failed to start; leave + rejoin to retry`);
      return;
    }
    // Cooldown after a stop. A stale Meet tab (or a sleep/wake bounce)
    // can re-trigger the detector seconds after a previous recording
    // ends. Without this gate, we churn out short empty files in a
    // loop. The user can still kick off a recording manually from the
    // popover during the cooldown.
    const sinceStop = Date.now() - lastActiveMeetStopAt;
    if (lastActiveMeetStopAt > 0 && sinceStop < ACTIVE_MEET_COOLDOWN_MS) {
      logMeetSkip(meetKey, 'cooldown', `${Math.round(sinceStop / 1000)}s of ${ACTIVE_MEET_COOLDOWN_MS / 1000}s since the last stop. room=${signalCode ?? 'n/a'}`);
      return;
    }
    // Presence gate: only the Mac somebody is using records. A Meet tab
    // synced over from another Mac (Arc) looks identical to a real join,
    // so check that this Mac is unlocked and recently touched — unless
    // this Mac already recorded this meeting (same room code or same tab
    // title), in which case it's a restart. Pure in-memory lookup: this
    // runs on every detector tick on the Mac that should stay quiet.
    // See @shared/activeMeetPresence for the 'unknown' and resume rules.
    const resuming = isResumingMeet(
      { roomCode: signalCode, title: signal.title, source: signal.source },
      recentMeetsOnThisMac, Date.now(),
    );
    const presence = sampleUserPresence();
    const verdict = judgeActiveMeetPresence(presence, { resuming, micInCall: signal.micInCall });
    const presenceDetail = `room=${signalCode ?? 'n/a'} source=${signal.source ?? 'n/a'} mic=${signal.micInCall ?? 'n/a'} title=${JSON.stringify(signal.title ?? '')} idleState=${presence.idleState} idleSecs=${Number.isFinite(presence.idleSecs) ? Math.round(presence.idleSecs) : 'n/a'} thresholdSecs=${ACTIVE_MEET_IDLE_THRESHOLD_SECS}`;
    if (!verdict.start) {
      // The detector re-signals every 10s while the tab stays open; log
      // the skip once per reason, not once per tick.
      if (lastPresenceSkipReason !== verdict.reason) {
        lastPresenceSkipReason = verdict.reason;
        const line = `activeMeet auto-start skipped — nobody at this Mac (${verdict.reason}): ${presenceDetail}`;
        console.log(`[yCal recorder] ${line}`);
        rlog(line);
      }
      return;
    }
    lastPresenceSkipReason = null;
    if (verdict.reason === 'unknown') {
      rlog(`activeMeet presence unknown — starting anyway: ${presenceDetail}`);
    } else if (verdict.reason === 'resume') {
      rlog(`activeMeet restart for a meeting this Mac recorded — presence gate bypassed: ${presenceDetail}`);
    }
    // Still waiting for an earlier take of this event to leave the
    // pipeline: known from the last signal, so no calendar call for it.
    if (pipelineHold && pipelineHold.meetKey === meetKey
      && takeStillInPipeline(recordings.get(pipelineHold.eventId)?.state)) return;
    pipelineHold = null;
    let event: CalendarEvent;
    recordingStartInFlight = true;
    try {
      event = await pickEventForActiveMeet(ui, signal, handOffCode);
    } finally {
      recordingStartInFlight = false;
    }
    // The lookup was awaited and signals kept coming: look again before
    // taking the event's status row. Nothing may be capturing, and this
    // event may not have a take that is capturing or still in the pipeline
    // (that pipeline's 'done' would land on the new take's row).
    const may = mayStartAfterPick([...recordings.values()], event.id);
    if (may !== 'ok') {
      if (takeStillInPipeline(recordings.get(event.id)?.state)) {
        pipelineHold = { meetKey, eventId: event.id };
        logMeetSkip(meetKey, 'an earlier take of this event is still processing',
          `event=${event.id} "${event.title}" state=${recordings.get(event.id)?.state} room=${signalCode ?? 'n/a'}`);
      }
      return;
    }
    if (!signalCode) roomUnconfirmed.add(event.id);
    else roomUnconfirmed.delete(event.id);
    activeMeetKeysByEventId.set(event.id, startKeys);
    rememberMeet(startKeys);
    meetSkipLogged.clear();
    void startRecording(event, { activeMeet: true, failureKey: meetFailureKey(signal, signalCode) });
  } else {
    lastPresenceSkipReason = null;
    // A Meet tab is open but no browser holds the mic (null: no tab).
    const roomTab = signal.roomTab ?? null;
    // Tab-closed signal. The global probe lost the Meet — but that could
    // be a brief glitch (osascript timeout in a busy multi-tab browser,
    // hidden window state, etc.) rather than the user actually leaving.
    //
    // Two-tier check before stopping:
    //   1. If we know the recording's meet room code (extracted from the
    //      calendar event's meetUrl), do a *targeted* probe for that
    //      specific URL in any browser tab. If found → keep recording
    //      (user is still in this meeting, the global probe just missed
    //      it). If confidently gone → stop (user really left). If the
    //      targeted probe is inconclusive (timeout / browser not
    //      reachable) → fall through to step 2.
    //   2. If the calendar event is still in its scheduled window
    //      (real event with accountId + endsAt > now), keep recording
    //      and let tick() land the stop at the real end. Otherwise stop.
    //
    // Synthetic active-Meet events have no meetCode and no accountId,
    // so they stop on the tab-closed signal — same as before.
    const now = Date.now();
    let stoppedAny = false;
    // Rooms of mic-held recordings this signal ends because the call was left.
    const endedCallCodes: string[] = [];
    for (const [id, s] of recordings) {
      if (s.state !== 'recording') continue;
      // A manual recording (in-room talk, Zoom call) has no Google Meet
      // room for the detector to see — losing the global Meet signal does
      // NOT mean the user's recording should end. Leave it to the user.
      if (s.manual) {
        rlog(`inMeet=false ignored for ${id} — manual recording, user-controlled`);
        continue;
      }

      // Started from the physical-meeting prompt: there is no Meet for the
      // detector to follow. It ends at the event's end (tick) or by hand.
      const info = roomInfoFor(id);
      info.micSince = null;   // the run of mic-held signals is broken
      if (s.room === 'prompt') continue;

      // The mic probe saw the browser release the mic: the call is over,
      // even if the tab (a "You left the meeting" page) is still open.
      // Authoritative, so neither the tab probe nor the calendar window
      // below may keep this recording alive.
      //
      // Except in a meeting room. A room session never had the mic; and a
      // recording that lost it minutes after starting, tab still open and
      // event still running, went from the green room into Companion mode —
      // it carries on as a room session (judgeMicReleased has the rule).
      if (signal.micInCall === false && s.room !== 'tab') {
        const presence = sampleUserPresence();
        const verdict = judgeMicReleased({
          origin: info.origin,
          meetCode: s.meetCode,
          tab: roomTab,
          presence,
          hasCalendarEvent: Boolean(s.accountId),
          startedAt: s.startedAt,
          eventEndsAt: info.eventEndsAt,
          now,
        });
        if (verdict === 'revert' || verdict === 'handover') {
          const back = verdict === 'revert' ? info.origin! : 'tab';
          info.origin = undefined;
          s.room = back;
          if (back === 'tab') {
            // Either way the mic's release is ambiguous; look again later.
            info.handoverAt = now;
            info.checkpointDone = false;
            // The 30 min overrun cap counts from the event's real end.
            if (info.eventEndsAt !== undefined && Number.isFinite(info.eventEndsAt)) s.originalEndsAt = info.eventEndsAt;
          }
          persistRecordingMeta(s);
          rlog(verdict === 'revert'
            ? `mic released under ${id}, which began as a ${back} session — back to those rules`
            : `mic released ${Math.round((now - s.startedAt) / 1000)}s into ${id}; room ${s.meetCode} is the selected tab, this Mac is in use and its event is running — Companion mode, continuing as a room session`);
          pushStatus();
          if (back === 'tab') notifyRoomMode(s);
          continue;
        }
        if (verdict === 'stop-early') {
          // Minutes in, tab still open, event running — only "selected" or
          // "in use" was missing. Stop, but as a recording that fell over:
          // the room and the prompt stay open.
          rlog(`mic released ${Math.round((now - s.startedAt) / 1000)}s into ${id} with its tab open but not confirmed in use (selected=${roomTab?.activeCodes.join(',') || 'none'} idleState=${presence.idleState}); stopping without closing the room`);
          void stopRecording(id, 'mic-released-early');
          stoppedAny = true;
          continue;
        }
        rlog(`mic released under ${id} — not a Companion-mode switch (selected=${roomTab?.activeCodes.join(',') || 'none'} idleState=${presence.idleState} ageSec=${Math.round((now - s.startedAt) / 1000)}); stopping`);
        // Every room this recording stood for — its event's, and those seen
        // or adopted for it — and nothing the detector merely found.
        endedCallCodes.push(...sessionRoomCodes(s.meetCode, activeMeetKeysByEventId.get(id)));
        void stopRecording(id, 'inMeet-false-mic-released');
        stoppedAny = true;
        continue;
      }
      // The second look at a session a mic release moved into room mode.
      if (s.room === 'tab' && info.handoverAt !== undefined && !info.checkpointDone) {
        const checkpoint = judgeHandoverCheckpoint({
          since: info.handoverAt,
          now,
          selected: roomTab && s.meetCode ? roomTab.activeCodes.includes(s.meetCode) : null,
          presence: sampleUserPresence(),
        });
        if (checkpoint === 'stop') {
          rlog(`room session ${id} — ${Math.round((now - info.handoverAt) / 60_000)}min after the mic was released its tab is not selected or this Mac is locked; stopping`);
          void stopRecording(id, 'room-handover-unconfirmed');
          stoppedAny = true;
          continue;
        }
        if (checkpoint === 'confirmed') {
          info.checkpointDone = true;
          persistRecordingMeta(s);
          rlog(`room session ${id} — confirmed: tab still selected, Mac not locked`);
        }
      }

      // A room session's own tab, seen by this very probe: nothing to do.
      if (s.room === 'tab' && s.meetCode && roomTab?.codes.includes(s.meetCode)) {
        roomTabGoneSince.delete(id);
        continue;
      }

      if (s.meetCode) {
        // A code from a tab title: "not found" is unknown (another browser).
        const stillOpen = targetedProbeFor(await probeMeetCodeOpen(s.meetCode), s.meetCodeFromTitle === true);
        if (s.state !== 'recording') continue;   // stopped while the probe ran
        if (s.room === 'tab' && stillOpen !== null) {
          // No detector debounce covers a room session (the signal was
          // inMeet=false all along), so the tab has to stay gone for
          // ROOM_TAB_GONE_DEBOUNCE_MS before the recording ends.
          if (stillOpen) { roomTabGoneSince.delete(id); continue; }
          const goneSince = roomTabGoneSince.get(id) ?? null;
          if (judgeRoomTabGone(goneSince, now) === 'wait') {
            if (goneSince === null) {
              roomTabGoneSince.set(id, now);
              rlog(`room session ${id} — tab for ${s.meetCode} not found, waiting to confirm`);
            }
            continue;
          }
          rlog(`room session ${id} — tab for ${s.meetCode} gone for ${Math.round((now - (goneSince ?? now)) / 1000)}s, stopping`);
          void stopRecording(id, 'room-tab-gone');
          stoppedAny = true;
          continue;
        }
        if (stillOpen === true) {
          // The tab is confirmed open: whatever grace was running is over —
          // a later lost signal starts a fresh one.
          // Before the cap (original end + 60 min, 0.8.62's ceiling) the
          // open tab is enough.
          // Counted from the calendar event's real end, not a rolled-forward one (tabOnlyCapBase).
          if (judgeTabOnlyOverrun({ now, originalEnd: tabOnlyCapBase(roomSessions.get(id)?.eventEndsAt, s.originalEndsAt, s.endsAt), micInCall: signal.micInCall }) === 'stop') {
            // Past it: this signal can't tell whether the browser holds the
            // mic (the detector only asks when it finds a Meet tab), so ask;
            // not held / unknown → the usual grace first (tabOnlyPastCap).
            const micHeld = await probeBrowserMic();
            if (s.state !== 'recording') continue;
            const graceMs = resolveContinuous(getUiSettings().recorderContinuous).graceMinutes * 60_000;
            const action = tabOnlyPastCap({ micHeld, lostSince: signalLostSince.get(id)?.since ?? null, now, graceMs });
            if (action === 'keep') {
              if (signalLostSince.delete(id)) rlog(`grace(${id}) cleared — browser holds the mic`);
              console.log(`[yCal recorder] inMeet=false ignored for ${id} — past the tab-only cap but the browser holds the mic`);
              continue;
            }
            if (holdForGrace(s, signal, 'tick-endsAt-reached', now, `open, mic=${micHeld ?? 'unknown'}`)) continue;
            rlog(`overrun(${id}) only the tab is open (no Meet signal, mic ${micHeld === false ? 'not held' : 'unknown'}) past the scheduled end + 60 min and the grace — stopping`);
            void stopRecording(id, 'tick-endsAt-reached');
            stoppedAny = true;
            continue;
          }
          if (signalLostSince.delete(id)) rlog(`grace(${id}) cleared — tab for ${s.meetCode} confirmed open`);
          console.log(`[yCal recorder] inMeet=false ignored for ${id} — meet code ${s.meetCode} still open in browser`);
          continue;
        }
        if (stillOpen === false) {
          if (await callIsOn(s, now)) continue;
          if (holdForGrace(s, signal, 'inMeet-false-targetedProbe-confirmed-gone', now, 'gone')) continue;
          console.log(`[yCal recorder] meet code ${s.meetCode} confirmed gone — stopping ${id}`);
          void stopRecording(id, 'inMeet-false-targetedProbe-confirmed-gone');
          stoppedAny = true;
          continue;
        }
        // null: probe inconclusive (timeout / browser unreachable).
        // Fall through to the calendar-window fallback.
      }

      // A room session at its event's end with an unanswered probe: tick()
      // is retrying that probe and owns the decision.
      if (unknownProbeLeftToTick({ room: s.room, endsAt: s.endsAt, now })) continue;

      const calendarStillInWindow =
        s.accountId && s.endsAt != null && now < s.endsAt;
      if (calendarStillInWindow) {
        console.log(`[yCal recorder] inMeet=false ignored for ${id} — calendar event still active (ends in ${Math.round((s.endsAt! - now) / 1000)}s)`);
        continue;
      }
      if (await callIsOn(s, now)) continue;
      if (holdForGrace(s, signal, 'inMeet-false-no-calendar-window', now, s.meetCode ? 'inconclusive' : 'no-code')) continue;
      void stopRecording(id, 'inMeet-false-no-calendar-window');
      stoppedAny = true;
    }
    if (stoppedAny) lastActiveMeetStopAt = Date.now();
    // User actually left (the detector's 90s off-debounce already
    // confirmed it). Forget any room-codes we'd blocked from earlier
    // failed starts so the next rejoin gets a fresh try.
    if (failedMeetCodes.size > 0) failedMeetCodes.clear();
    failureBook.clearOnLeave();
    // A call just ended with its tab left open, and no room session took it
    // over above: those rooms are closed to room mode like any other ended
    // recording. This is the entry stopRecording() cannot cover — the
    // recording died earlier (ffmpeg), so nothing was running to stop.
    if (signal.leftCall && signal.micInCall === false && roomTab) {
      const liveRoomCodes: string[] = [];
      for (const s of recordings.values()) {
        if (s.state === 'recording' && s.room === 'tab' && s.meetCode) liveRoomCodes.push(s.meetCode);
      }
      const closed = roomsClosedByLeaving({
        callCodes: endedCallCodes, tabCodes: roomTab.codes, liveRoomCodes, ended: roomModeEndedCodes, now,
      });
      for (const code of closed) roomModeEndedCodes.set(code, { at: now, reason: 'call-left' });
      if (closed.length > 0) {
        rlog(`call left with its tab open — room(s) ${closed.join(',')} closed to room mode`);
        rememberOnDisk();
      }
    }
    if (roomTab && await considerRoomHandOver(ui, roomTab)) return;
    if (roomTab) await considerRoomModeStart(ui, roomTab);
  }
}

// The room a signal is about: from its URL, or — for a window-title signal —
// the room the detector resolved for it.
// This Meet's own start-failure gate. One key for every reader (the
// auto-start gate and the back-to-back hand-over), so they cannot disagree.
function meetFailureGate(signal: MeetSignal, signalCode: string | undefined): 'allow' | 'cooldown' | 'blocked' {
  return failureBook.gate(meetFailureKey(signal, signalCode), Date.now());
}
// The key a start of this Meet records its failures under (signalFailureKey);
// the auto start hands it to startRecording, so gate and record agree.
function meetFailureKey(signal: MeetSignal, signalCode: string | undefined): string {
  return failureBook.keyFor({ urlCode: signalCode, title: signal.title, source: signal.source });
}

function signalRoomCode(signal: MeetSignal): string | undefined {
  return extractMeetCode(signal.title) ?? signal.roomCode ?? undefined;
}

// A recording is running and the detector names a Meet. Is it the same
// meeting, or has the call moved to the next one? Used by BOTH places that
// ask — a signal arriving mid-recording, and tick() at the scheduled end —
// so neither can cut a recording the other would have kept.
//   'same'  — this recording's meeting.
//   'keep'  — not known to be another (or not safe to act on).
//   'wait'  — looks like the next meeting, not for long enough yet.
//   'split' — hand over, to the room `toCode`.
async function evaluateMeetSwitch(
  s: RecordingStatus,
  signal: MeetSignal,
  signalCode: string | undefined,
  signalKeys: string[],
): Promise<{ verdict: 'same' | 'keep' | 'wait' | 'split'; toCode?: string }> {
  const sessionKeys = activeMeetKeysByEventId.get(s.eventId) ?? [];
  // Started from a title-only signal: the first room code seen with the mic
  // held throughout is this recording's own room, not a move.
  if (signalCode && judgeCodeAdoption({
    unconfirmed: roomUnconfirmed.has(s.eventId), signalCode,
    micHeldSince: signal.micHeldSince, startedAt: s.startedAt,
  }) === 'adopt') {
    const key = `room:${signalCode}`;
    sessionKeys.push(key);
    activeMeetKeysByEventId.set(s.eventId, sessionKeys);
    rememberMeet([key]);
    roomUnconfirmed.delete(s.eventId);
    // Kept across a relaunch: recoverInFlightRecordings reads it from meta.
    persistRecordingMeta(s);
    rlog(`${s.eventId} started from a window title; room ${signalCode} is now known to be its room`);
  }
  const sessionCodes = sessionRoomCodes(s.meetCode, sessionKeys);
  const sessionTitles = sessionKeys.filter((k) => k.startsWith('title:')).map((k) => k.slice('title:'.length));
  const clearPending = (): void => {
    if (meetSwitchPending?.eventId === s.eventId) meetSwitchPending = null;
  };
  if ((signalCode !== undefined && sessionCodes.includes(signalCode))
    || sessionKeys.some((k) => signalKeys.includes(k))) {
    clearPending();
    return { verdict: 'same' };
  }
  // No room code, only a window title (Zen, Firefox): the calendar says which
  // room that title is. Asked only here, so a call that stays in its own
  // meeting costs no calendar read; roomCandidates keeps one for a minute.
  // Not for a recording whose room a browser's URL confirmed: Chrome and Arc
  // are judged by room code, and a signal without one decides nothing.
  let target = signalCode;
  let sessionRooms = sessionCodes;
  if (!signalCode && signal.source === 'title' && s.manual !== true && roomUnconfirmed.has(s.eventId)) {
    try { target = eventForMeetTitle(await roomCandidates(getUiSettings()), signal.title, Date.now(), s)?.code; }
    catch (e) { console.error('[yCal recorder] calendar lookup for a window title failed', e); }
    if (s.state !== 'recording') return { verdict: 'keep' };
    // "Meet - abc-defg-hij" before the meeting's name appears is this room too.
    sessionRooms = [...sessionCodes, ...sessionTitles.map((t) => bareMeetCode(meetTitleSubject(t))).filter((c): c is string => c !== null)];
  }
  const base = {
    signalCode: target,
    micInCall: signal.micInCall,
    latched: activeMeetLatched,
    // An ad-hoc Meet's failed starts live in failureBook, not
    // failedMeetCodes: both hold a hand-over back (startHeldByFailures).
    startFailed: startHeldByFailures(target !== undefined && failedMeetCodes.has(target), meetFailureGate(signal, signalCode)),
    sessionCodes: sessionRooms,
    manual: s.manual === true,
    leftCodes: meetSwitchLeftCodes,
  };
  if (!target || !switchWorthProbing({ ...base, now: Date.now() })) {
    clearPending();
    return { verdict: 'keep' };
  }
  const tabs = await probeRoomTabs();
  const windows = signalCode ? null : await probeMeetWindowTitles();
  const windowTitles = windows?.titles ?? null;
  if (s.state !== 'recording') return { verdict: 'keep' };   // stopped while the probe ran
  const pending = meetSwitchPending?.eventId === s.eventId && meetSwitchPending.code === target
    ? meetSwitchPending : null;
  const now = Date.now();
  const since = signalCode ? pending?.since ?? null : titleSwitchSince(pending, now);
  const input = { ...base, now, tabs, differsSince: since };
  const verdict = signalCode
    ? judgeMeetSwitch(input)
    // Its event's title too: it may have started as "Meet - abc-defg-hij".
    : judgeTitleSwitch({ ...input, signalTitle: signal.title, sessionTitles: [...sessionTitles, `Meet - ${s.title}`], windowTitles });
  if (verdict === 'unseen') {
    clearPending();
    if (windowTitles === null || tabs?.unanswered) {
      const line = `Meet room ${target} (by its window title) may be on screen while ${s.eventId} records — not splitting: ${windowTitles === null ? windows?.failed ?? 'the windows could not be listed' : 'Chrome or Arc did not answer'}`;
      if (line !== switchBlindLogged.line || now - switchBlindLogged.at >= SWITCH_BLIND_LOG_MS) {
        switchBlindLogged = { line, at: now };
        rlog(line);
      }
    }
    return { verdict: 'keep' };
  }
  if (verdict === 'wait' && pending && since !== null) {
    pending.lastSeenAt = now;
  } else if (verdict === 'wait') {
    meetSwitchPending = { eventId: s.eventId, code: target, since: now, lastSeenAt: now };
    rlog(`Meet room ${target}${signalCode ? '' : ' (by its window title)'} on screen while ${s.eventId} records ${sessionRooms.join(',')} — confirming before splitting`);
  } else if (verdict === 'keep') {
    clearPending();
  }
  return { verdict, toCode: target };
}

// End a recording because the call moved to another room. Its audio tap
// must be gone before the next one opens, so the stop script is awaited —
// but only that, and not for ever (stopRecording's handOver mode); and the
// cooldown, which is for a Meet that ended, is skipped.
async function handOverRecording(s: RecordingStatus, toCode: string): Promise<void> {
  const fromCodes = sessionRoomCodes(s.meetCode, activeMeetKeysByEventId.get(s.eventId));
  recordingStartInFlight = true;
  try {
    rlog(`Meet room changed under ${s.eventId} "${s.title}": ${fromCodes.join(',') || 'n/a'} → ${toCode} — ending it and starting the next meeting`);
    for (const c of fromCodes) meetSwitchLeftCodes.set(c, Date.now());
    rememberOnDisk();
    meetSwitchPending = null;
    await stopRecording(s.eventId, 'meet-room-changed', { handOver: true });
    lastActiveMeetStopAt = 0;
  } finally {
    // Whatever happened in there, the flag must not outlive it.
    recordingStartInFlight = false;
  }
}

// Count one more automatic room-mode start for an event, or refuse it (and
// say so, once) when the event has used its ROOM_AUTO_START_MAX.
function takeRoomAutoStart(eventId: string, meetKey: string): boolean {
  const soFar = roomAutoStarts.get(eventId) ?? 0;
  if (!roomAutoStartAllowed(soFar)) {
    logMeetSkip(meetKey, 'browser mic closed, automatic room-mode starts used up for this event',
      `event=${eventId} starts=${soFar} max=${ROOM_AUTO_START_MAX} — the prompt or a manual start still works`);
    return false;
  }
  roomAutoStarts.set(eventId, soFar + 1);
  return true;
}

// Companion mode straight into the next meeting: a room session whose own
// event is over, behind another room's selected tab. judgeRoomHandOver has
// the tab side and the debounce, findRoomHandOverEvent the calendar side.
// Returns true when it handed over (the caller then has nothing to start).
async function considerRoomHandOver(ui: UiSettings, tab: RecorderRoomTab): Promise<boolean> {
  if (recordingStartInFlight) return false;
  const now = Date.now();
  for (const s of recordings.values()) {
    if (s.state !== 'recording' || s.room !== 'tab') continue;
    const pending = roomHandOverPending?.eventId === s.eventId ? roomHandOverPending : null;
    const verdict = judgeRoomHandOver({
      sessionCode: s.meetCode,
      eventEndsAt: roomSessions.get(s.eventId)?.eventEndsAt,
      tab,
      presence: sampleUserPresence(),
      ended: roomModeEndedCodes,
      frontSeen: roomFrontSeen,
      pending,
      now,
    });
    if (verdict.verdict === 'keep') {
      if (pending) roomHandOverPending = null;
      continue;
    }
    if (!pending || pending.code !== verdict.code) {
      roomHandOverPending = { eventId: s.eventId, code: verdict.code, since: now };
      rlog(`room session ${s.eventId} is past its event's end and room ${verdict.code} is the selected tab — confirming before handing over`);
    }
    if (verdict.verdict !== 'ask-calendar') continue;
    recordingStartInFlight = true;
    try {
      let next: CalendarEvent | null;
      try { next = findRoomHandOverEvent(await roomCandidates(ui), verdict.code, roomFrontSeen, Date.now()); }
      catch (e) { console.error('[yCal recorder] candidates fetch for the room hand-over failed', e); continue; }
      if (!next) {
        logMeetSkip(verdict.code, 'browser mic closed, no calendar event running or about to start for the selected room',
          `recording=${s.eventId} room=${s.meetCode ?? 'n/a'} selected=${tab.activeCodes.join(',')}`);
        continue;
      }
      if (s.state !== 'recording' || s.room !== 'tab' || next.id === s.eventId) continue;
      // The next event must be free to take: no take of it capturing or
      // still in the pipeline (the recording being handed over aside).
      if (mayStartAfterPick([...recordings.values()].filter((r) => r.eventId !== s.eventId), next.id) !== 'ok') continue;
      rlog(`room hand-over — ${s.eventId} "${s.title}" (room ${s.meetCode}) is over; ${next.id} "${next.title}" (room ${verdict.code}) is the selected tab and on the calendar. Ending the one, starting the other`);
      roomHandOverPending = null;
      // Its tap must be gone before the next one opens. Deliberate for the
      // room that is over; the next room is untouched by it.
      if (!takeRoomAutoStart(next.id, verdict.code)) continue;
      // Only the stop script is waited for, and not for ever (handOver).
      await stopRecording(s.eventId, 'room-handed-over', { handOver: true });
      // A hand-over, not an ending: no cooldown.
      lastActiveMeetStopAt = 0;
      meetSkipLogged.clear();
      await startRecording(next, { activeMeet: true, room: 'tab' });
      if (recordings.get(next.id)?.state === 'failed') {
        roomModeEndedCodes.set(verdict.code, { at: Date.now(), reason: 'start-failed' });
        rememberOnDisk();
      }
      return true;
    } finally {
      recordingStartInFlight = false;
    }
  }
  return false;
}

// A Meet tab is open and no browser holds the mic. Companion mode in a
// meeting room — or a forgotten tab, a "You left" page, a tab synced from
// another Mac. @shared/roomMode decides; this samples what it needs, cheap
// gates first so the Mac that should stay quiet never reaches the calendar,
// and writes down why whenever the answer is no.
async function considerRoomModeStart(ui: UiSettings, tab: RecorderRoomTab): Promise<void> {
  if (recordingStartInFlight) return;
  const meetKey = tab.codes[0] ?? tab.title ?? 'meet';
  const tabDetail = `rooms=${tab.codes.join(',') || 'n/a'} selected=${tab.activeCodes.join(',') || 'n/a'} front=${tab.frontCodes === null ? 'unknown' : tab.frontCodes.join(',') || 'none'} source=${tab.source ?? 'n/a'}`;
  const busy = (): RecordingStatus | null => {
    for (const s of recordings.values()) {
      if (blocksNewRecording(s.state)) return s;
    }
    return null;
  };
  // This tab's own recording is running: the normal case, nothing to say.
  for (const s of recordings.values()) {
    if (s.state === 'recording' && s.meetCode && tab.codes.includes(s.meetCode)) return;
  }
  const blocker = busy();
  if (blocker) {
    logMeetSkip(meetKey, 'another recording is running',
      `mic closed; blockedBy=${blocker.eventId} "${blocker.title}" ${tabDetail}`);
    return;
  }
  const now = Date.now();
  const presence = sampleUserPresence();
  const gate = judgeRoomModeStart({
    tab,
    presence,
    ended: roomModeEndedCodes,
    frontSeen: roomFrontSeen,
    cooldown: lastActiveMeetStopAt > 0 && now - lastActiveMeetStopAt < ACTIVE_MEET_COOLDOWN_MS,
    now,
  });
  const presenceDetail = `idleState=${presence.idleState} idleSecs=${Number.isFinite(presence.idleSecs) ? Math.round(presence.idleSecs) : 'n/a'} thresholdSecs=${ACTIVE_MEET_IDLE_THRESHOLD_SECS}`;
  if (!gate.start) {
    logMeetSkip(meetKey, `browser mic closed, ${gate.reason}`, `${tabDetail} ${presenceDetail}`);
    return;
  }
  recordingStartInFlight = true;
  try {
    let found: ReturnType<typeof findRoomModeEvent>;
    try {
      found = findRoomModeEvent(await roomCandidates(ui), gate.codes, roomFrontSeen, Date.now());
    } catch (e) {
      logMeetSkip(meetKey, 'browser mic closed, calendar lookup failed', `${tabDetail} error=${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if ('skip' in found) {
      logMeetSkip(meetKey, `browser mic closed, ${found.skip}`, `${tabDetail} ${presenceDetail}`);
      return;
    }
    // Same re-check as the mic-held start, after the same kind of await.
    const may = mayStartAfterPick([...recordings.values()], found.event.id);
    if (may !== 'ok') {
      if (takeStillInPipeline(recordings.get(found.event.id)?.state)) {
        logMeetSkip(meetKey, 'browser mic closed, an earlier take of this event is still processing',
          `event=${found.event.id} "${found.event.title}" ${tabDetail}`);
      }
      return;
    }
    if (!takeRoomAutoStart(found.event.id, meetKey)) return;
    rlog(`room mode start — ${found.event.id} "${found.event.title}" room=${found.code} tab selected and seen in front during the event, Mac in use${roomModeEndedCodes.has(found.code) ? ' (again, after its last recording fell over)' : ''}: ${tabDetail} ${presenceDetail}`);
    meetSkipLogged.clear();
    await startRecording(found.event, { activeMeet: true, room: 'tab' });
    // A start that failed must not be retried on every signal.
    if (recordings.get(found.event.id)?.state === 'failed') {
      roomModeEndedCodes.set(found.code, { at: Date.now(), reason: 'start-failed' });
      rememberOnDisk();
    }
  } finally {
    recordingStartInFlight = false;
  }
}

// A meeting with no Meet tab — a physical room — is invisible to the
// detector. In activeMeet mode the calendar is consulted for exactly this:
// an accepted event with other people in it that started a few minutes ago
// with nothing recording gets ONE "record?" notification. Never a silent
// start. judgeRoomPrompt has the rule; presence is checked first so the Mac
// nobody is at makes no calendar call and shows nothing.
async function promptForRoomMeetings(ui: UiSettings): Promise<void> {
  const now = Date.now();
  for (const [id, end] of roomPrompted) {
    if (now < end) continue;
    roomPrompted.delete(id);
    rememberOnDisk();
    // Unanswered and over: same as the calendar trigger's "ignored = skip".
    if (pendingConfirm.delete(id)) skipped.add(id);
    roomPromptNotifications.delete(id);
  }
  let recording = false;
  for (const s of recordings.values()) {
    if (s.state === 'recording') { recording = true; break; }
  }
  if (recording) return;
  const presence = sampleUserPresence();
  const sig = getMeetSignal();
  const ctx = { now, recording, presence, inMeet: sig.inMeet };
  // An idle Mac stops here, before the calendar.
  if (roomPromptBlockedNow(ctx) !== null) return;
  let events: CalendarEvent[];
  try { events = await roomCandidates(ui); }
  catch (e) { console.error('[yCal recorder] candidates fetch for the room prompt failed', e); return; }
  for (const ev of events) {
    if (pendingConfirm.has(ev.id) || manuallyStopped.has(ev.id)) continue;
    const row = recordings.get(ev.id)?.state;
    if (!promptOpenFor({
      prompted: roomPrompted.has(ev.id),
      capturing: row === 'recording',
      lastStopReason: eventLastStop.get(ev.id),
    })) continue;
    if (!judgeRoomPrompt(ev, ctx).prompt) continue;
    const end = Date.parse(ev.end);
    roomPrompted.set(ev.id, end);
    rememberOnDisk();
    rlog(`room prompt(${ev.id}) "${ev.title}" — started ${Math.round((now - Date.parse(ev.start)) / 60_000)}min ago, nothing recording; asking`);
    const shown = askToStart(ev, {
      neverAutoStart: true,
      onStart: () => {
        roomPromptNotifications.delete(ev.id);
        // The notification can sit in Notification Center for hours.
        if (Date.now() >= end) { rlog(`room prompt(${ev.id}) Start ignored — the event is over`); return; }
        // Not while something is capturing, and not onto the status row of
        // an earlier take of this event that is still in the pipeline.
        const may = mayStartFromPrompt([...recordings.values()], ev.id);
        if (may !== 'ok') {
          rlog(`room prompt(${ev.id}) Start ignored — ${may === 'recording' ? 'something is already recording' : 'an earlier take of this event is still processing'}`);
          if (may === 'same-event-busy') notify('yCal · not started', `${ev.title || 'Meeting'} — its earlier recording is still being processed`);
          return;
        }
        void startRecording(ev, { room: 'prompt' });
      },
    });
    if (shown) roomPromptNotifications.set(ev.id, shown);
    return;   // one question at a time; the next tick takes the next event
  }
}

// Rewrite the per-recording sidecar recoverInFlightRecordings() reads, after
// a field it carries changed mid-recording.
function persistRecordingMeta(s: RecordingStatus): void {
  try {
    const metaPath = path.join(STATE_DIR, `${s.eventId}.meta.json`);
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(metaPath, JSON.stringify({
      title: s.title,
      startedAt: s.startedAt,
      endsAt: s.endsAt,
      accountId: s.accountId ?? null,
      manual: s.manual === true,
      room: s.room ?? null,
      meetCode: s.meetCode ?? null,
      meetCodeFromTitle: s.meetCodeFromTitle === true,
      roomUnconfirmed: roomUnconfirmed.has(s.eventId),
      meetKeys: recordingKeysForMeta(activeMeetKeysByEventId.get(s.eventId)),
      ...roomSessions.get(s.eventId),
    }));
  } catch (e) {
    console.error('[yCal recorder] failed to write meta sidecar', e);
  }
}

// Read keyboard/mouse idle time and lock state from Electron. Electron has
// no "is the display on" query, so idle + 'locked' stand in for it:
// automatic display sleep only happens after the display-sleep timer runs
// out (so idle time is at least that long), and a Mac set to require a
// password after display sleep locks, which reads as 'locked'. A throw
// becomes 'unknown', which judgeActiveMeetPresence treats as "start".
function sampleUserPresence(): PresenceSample {
  try {
    return {
      idleState: powerMonitor.getSystemIdleState(ACTIVE_MEET_IDLE_THRESHOLD_SECS),
      idleSecs: powerMonitor.getSystemIdleTime(),
    };
  } catch (e) {
    console.error('[yCal recorder] powerMonitor idle probe failed', e);
    return { idleState: 'unknown', idleSecs: NaN };
  }
}

async function pickEventForActiveMeet(
  ui: UiSettings,
  signal: MeetSignal,
  // A recording was just ended because the detector moved to this room.
  // Then the event is the one that carries the room — or none: "closest
  // start" would hand back the meeting that was just left.
  roomCode?: string,
): Promise<CalendarEvent> {
  const now = await matchActiveMeet(ui, signal, roomCode, false);
  if (now) return now;
  // Nothing the calendar says now fits. An event from before a calendar could
  // not be read any more may have been cancelled since, so it comes second,
  // and only for its own room when the room is known.
  const inTitle = (signal.title ?? '').replace(/^.*Meet\s*-\s*/, '');
  const known = roomCode ?? signalRoomCode(signal) ?? (isCanonicalMeetCode(inTitle) ? inTitle.trim() : undefined);
  return await matchActiveMeet(ui, signal, known, true) ?? synthesizeMeetEvent(signal);
}

async function matchActiveMeet(ui: UiSettings, signal: MeetSignal, roomCode: string | undefined, lastKnown: boolean): Promise<CalendarEvent | null> {
  if (roomCode) {
    try {
      return pickEventForRoom(await fetchCandidates(ui, lastKnown), roomCode, Date.now());
    } catch (e) {
      console.error('[yCal recorder] candidate fetch for the next Meet failed', e);
    }
    return null;
  }
  // Find a calendar event we can attribute this Meet to. We only count
  // events with meetUrl, RSVP-not-declined, and a [start-15min,
  // end+60min] window containing now. Picks the event with the
  // closest absolute distance from now to ev.start — typically the
  // one the user is "in", even if it's delayed by 10 min or running
  // 20 min over. Unless the window title is exactly one event's name: then
  // it is that one, however much nearer the next meeting's start is.
  try {
    const candidates = await fetchCandidates(ui, lastKnown);
    const now = Date.now();
    const named = eventNamedByTitle(candidates, signal.title, now);
    if (named) return named;
    let best: CalendarEvent | null = null;
    let bestDist = Infinity;
    for (const ev of candidates) {
      if (!ev.meetUrl) continue;
      if (ev.rsvp === 'declined') continue;
      if (ev.allDay) continue;
      const start = Date.parse(ev.start);
      const end = Date.parse(ev.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (now < start - 15 * 60_000) continue;
      if (now > end + 60 * 60_000) continue;
      const dist = Math.abs(start - now);
      if (dist < bestDist) { best = ev; bestDist = dist; }
    }
    if (best) return best;
  } catch (e) {
    console.error('[yCal recorder] candidate fetch for active Meet failed', e);
  }
  return null;
}

function synthesizeMeetEvent(signal: MeetSignal): CalendarEvent {
  // Title heuristic: Google Meet uses "Meet - <code>" or "Meet -
  // <topic>" in the tab title. Strip the prefix when present. When the
  // signal carries a raw URL (the detector's `chrome:`/`arc:` path
  // captures the URL string itself), fall back to the meet code so the
  // tray/popover row shows "abc-defg-hij" instead of a 60-char URL.
  const rawTitle = (signal.title ?? '').trim();
  const code = extractMeetCode(rawTitle);
  let title = rawTitle.replace(/^.*Meet\s*-\s*/, '').trim();
  if (!title || /meet\.google\.com/i.test(title)) {
    title = code ?? 'Untitled meeting';
  }
  // A title-only signal ("Meet - abc-defg-hij") leaves the code as the
  // title: keep it as the room code too, so the overrun / merge rules and the
  // log know which room this is.
  // A code the tab probe confirmed (signal.roomCode) is not title-derived.
  const confirmed = code ?? signal.roomCode ?? null;
  const roomCode = confirmed ?? bareMeetCode(title);
  const fromTitle = !confirmed && !!roomCode;
  const meetUrl = roomCode ? `https://meet.google.com/${roomCode}` : '';
  const now = new Date();
  const end = new Date(now.getTime() + 60 * 60_000);  // 1h cap; overrun extension rolls this forward when the room is still open
  return {
    id: (() => {
      const id = `meet-${now.toISOString().replace(/[:.]/g, '-')}`;
      for (const [k, at] of titleCodeEvents) if (now.getTime() - at > 10 * 60_000) titleCodeEvents.delete(k);
      if (fromTitle) titleCodeEvents.set(id, now.getTime());
      return id;
    })(),
    accountId: '',
    calendarId: '',
    start: now.toISOString(),
    end: end.toISOString(),
    allDay: false,
    title,
    location: null,
    description: null,
    color: '#888888',
    colorId: null,
    htmlLink: null,
    status: 'confirmed',
    eventType: 'default',
    rsvp: 'accepted',
    meetUrl,
  };
}

// "Ask before starting" path: fire an actionable notification at
// event.start. The user clicks Start (or Skip) to decide. Body click
// brings yCal forward so the user can use the popover instead. We
// register the event in pendingConfirm so subsequent polls don't
// re-fire the notification — one shot per event.
//
// `onStart` replaces what the Start button does (default: record the
// event). `neverAutoStart` is for a caller that must not record without an
// answer: where the calendar trigger falls back to recording when it cannot
// ask, such a caller gets nothing. Returns the notification when one was
// shown.
function askToStart(
  event: CalendarEvent,
  opts: { onStart?: () => void; neverAutoStart?: boolean } = {},
): Notification | null {
  const start = opts.onStart ?? ((): void => { void startRecording(event); });
  pendingConfirm.set(event.id, { event, notifiedAt: Date.now() });
  if (!Notification.isSupported()) {
    pendingConfirm.delete(event.id);
    if (opts.neverAutoStart) {
      rlog(`askToStart(${event.id}) notifications unsupported — not recording without an answer`);
      return null;
    }
    // No native notifications — fall back to recording anyway, since
    // the user explicitly enabled auto-record but we can't ask them.
    start();
    return null;
  }
  try {
    const startTime = new Date(event.start).toLocaleTimeString(undefined, {
      hour: 'numeric', minute: '2-digit',
    });
    const n = new Notification({
      title: 'yCal · meeting starting',
      body: `${event.title || 'Meeting'} (started ${startTime}) — record?`,
      // macOS surfaces these as buttons when the user expands the
      // notification (Alert style) or hovers (Banner). Banner-only
      // users still see the body and can click it to focus yCal.
      actions: [
        { type: 'button', text: 'Start' },
        { type: 'button', text: 'Skip' },
      ],
      // Keep silent so it doesn't interrupt the user mid-meeting with
      // a sound. They're already in the meeting; visual is enough.
      silent: true,
    });
    n.on('action', (_e, idx) => {
      if (idx === 0) {
        pendingConfirm.delete(event.id);
        start();
      } else if (idx === 1) {
        pendingConfirm.delete(event.id);
        skipped.add(event.id);
      }
    });
    // Default click (notification body, not an action button) → focus
    // yCal so the user can use the popover's Start button. We don't
    // start recording on body click because that's ambiguous intent.
    n.on('click', () => {
      const w = mainWindowRef;
      if (w && !w.isDestroyed()) { w.show(); w.focus(); }
    });
    n.show();
    return n;
  } catch (e) {
    console.error('[yCal recorder] notification failed', e);
    pendingConfirm.delete(event.id);
    if (opts.neverAutoStart) {
      rlog(`askToStart(${event.id}) notification failed — not recording without an answer`);
      return null;
    }
    // Fall back to recording — better than silently doing nothing.
    start();
    return null;
  }
}

// `lastKnown`: the events as they were last read, without asking Google; also
// of a calendar that can't be read any more. Only for naming a Meet that is
// already under way (title, event id) on a bad network — never for deciding to
// start or ask, since such an event may have been cancelled since.
async function fetchCandidates(ui: UiSettings, lastKnown = false): Promise<CalendarEvent[]> {
  return (await readCandidates(ui, lastKnown)).events;
}
/** `complete` = every calendar that counts did answer. `since` = also what was over before the usual few minutes back. */
async function readCandidates(ui: UiSettings, lastKnown = false, since = Infinity): Promise<{ events: CalendarEvent[]; complete: boolean }> {
  const keep = lastKnown ? { keep: 'events' as const } : {};
  const accounts = listAccountSummaries();
  if (accounts.length === 0) return { events: [], complete: true };
  const allCals = await listAllCalendars(keep);
  const targets = allCals.filter((c) => {
    if (ui.accountsActive[c.accountId] === false) return false;
    const k = `${c.accountId}|${c.id}`;
    const visible = ui.calVisible[k] ?? c.selected;
    if (!visible) return false;
    const role = ui.calRoles[k] ?? 'normal';
    return role === 'normal';
  });
  if (targets.length === 0) return { events: [], complete: true };
  const calendarIds = Array.from(new Set(targets.map((c) => c.id)));
  const pairKeys = new Set(targets.map((c) => `${c.accountId}|${c.id}`));

  const now = Date.now();
  const { events, failures } = await listEvents({
    timeMin: new Date(Math.min(since, now - LOOK_BEHIND_MS)).toISOString(),
    timeMax: new Date(now + LOOK_AHEAD_MS).toISOString(),
    calendarIds,
    cachedOnly: lastKnown,
  }, keep);
  let filtered = events.filter((ev) => pairKeys.has(`${ev.accountId}|${ev.calendarId}`));
  filtered = dedupEvents(filtered, allCals, ui.mergeCriteria ?? DEFAULT_MERGE_CRITERIA);
  // An account that must be signed in to again has no calendars here, and is no failure to `listEvents` either.
  const silent = accounts.some((a) => ui.accountsActive[a.id] !== false && !allCals.some((c) => c.accountId === a.id));
  return { events: filtered, complete: failures.length === 0 && !silent };
}

// ── Start / stop / post-process ─────────────────────────────────────────

// Drop a <audio>.context.json sidecar next to the m4a so post-meet.sh can
// inject attendee + organizer info into the summary prompt. "Me" comes
// from the recording account's profile — that lets Claude attribute the
// stereo transcript's [Me] segments to a real name rather than a generic
// "the user". Resources and declined attendees are filtered out; the
// description is included so Claude has any pre-meeting agenda the
// invite carried.
function writeRecordingContext(
  audioFile: string,
  ev: CalendarEvent,
  startedAt: number,
  endsAt: number,
): void {
  const contextPath = audioFile.replace(/\.m4a$/, '.context.json');
  const me = ev.accountId
    ? listAccountSummaries().find((a) => a.id === ev.accountId)
    : null;
  // Enrich each attendee with the title from the people directory
  // (people.md, cloudStore-routed). The directory may also override
  // the display name when Google's invite carries only an email.
  const directory = parsePeople(loadPeopleText());
  const attendees = (ev.attendees ?? [])
    .filter((a) => !a.resource && a.rsvp !== 'declined')
    .map((a) => {
      const known = lookupPerson(a.email);
      return {
        name: known?.name ?? a.name,
        email: a.email,
        title: known?.title ?? null,
        organizer: a.organizer,
        optional: a.optional,
        rsvp: a.rsvp,
      };
    });
  // Send the rest of the people directory too — names of folks who aren't
  // at this meeting but who the user knows. Used by the summary prompt
  // to distinguish "legitimate delegation to absent person" from
  // "Whisper hallucinated a name that doesn't exist" when LLM picks
  // owners for action items.
  const attendeeEmails = new Set(
    attendees.map((a) => (a.email ?? '').toLowerCase()).filter(Boolean),
  );
  const knownPeople = Array.from(directory.values())
    .filter((p) => p.name && !attendeeEmails.has(p.email))
    .map((p) => ({ name: p.name, email: p.email, title: p.title }));
  const isoOrNull = (ms: number): string | null => {
    if (!Number.isFinite(ms)) return null;
    try { return new Date(ms).toISOString(); } catch { return null; }
  };
  const body = {
    title: ev.title,
    startedAt: isoOrNull(startedAt),
    endsAt: isoOrNull(endsAt),
    me: me ? { email: me.email, name: me.name } : null,
    attendees,
    knownPeople,
    location: ev.location,
    description: ev.description,
  };
  fs.writeFileSync(contextPath, JSON.stringify(body, null, 2));
}

async function startRecording(
  ev: CalendarEvent,
  opts: { manual?: boolean; activeMeet?: boolean; room?: 'tab' | 'prompt'; failureKey?: string } = {},
): Promise<void> {
  const manual = opts.manual === true;
  // Whatever starts, an unanswered "record?" for a physical meeting is moot
  // now: one recording at a time, and this is it.
  for (const [id, n] of roomPromptNotifications) {
    try { n.close(); } catch { /* already gone */ }
    pendingConfirm.delete(id);
  }
  roomPromptNotifications.clear();
  // An activeMeet start is ended by the detector, so a calendar event whose
  // scheduled end has already passed (a meeting running late) gets a first
  // window from now instead — otherwise tick() stops it on the next pass
  // and the detector re-starts it, the 2026-10-21 restart storm.
  // A room session keeps the event's real end as its overrun baseline
  // (initialEnds has the rule).
  const eventEnd = Date.parse(ev.end);
  const { endsAt, originalEndsAt } = initialEnds({
    eventEnd, now: Date.now(), activeMeet: opts.activeMeet === true,
    room: opts.room === 'tab', extendMs: OVERRUN_EXTEND_MS,
  });
  // Active-Meet detection can hand us an event that's already 30+ min past
  // its scheduled end (the user left the Meet tab open). Without clamping,
  // the script's `-t <negative>` lands in ffmpeg's atrim filter and
  // silently produces a 0-byte file — which stopRecording then auto-
  // deletes, leaving no trace for the user. Clamp to 30 min runway so the
  // recording can still run for someone who's actively in the call past
  // the scheduled end.
  const remainingMs = Number.isFinite(endsAt) ? endsAt - Date.now() : 0;
  const MIN_RUNWAY_SECS = 30 * 60;
  // Manual recordings aren't tied to the schedule (the user runs them by
  // hand), so give them the long safety cap rather than event-duration +
  // slack — otherwise an in-room chat that overruns its calendar block, or
  // a manual start on an already-ended event, would self-terminate early.
  // An activeMeet start is stopped by the detector or the overrun ceiling,
  // so ffmpeg gets that ceiling: event-duration + slack would cut the audio
  // the moment an overrun extension ran past the slack.
  const maxSecs = manual
    ? MANUAL_MAX_SECS
    : opts.activeMeet
    ? ACTIVE_MEET_MAX_SECS
    : Math.max(
        Math.ceil((remainingMs + STOP_SLACK_MS) / 1000),
        MIN_RUNWAY_SECS,
      );

  const meetCode = extractMeetCode(ev.meetUrl) ?? undefined;
  // This start's failure record: the detector signal's key when the auto
  // start came from one (the gate read it), else the event's own.
  const fKey = opts.failureKey ?? failureKey(meetCode, ev.title);
  const status: RecordingStatus = {
    eventId: ev.id,
    title: ev.title,
    state: 'recording',
    startedAt: Date.now(),
    endsAt,
    originalEndsAt,
    accountId: ev.accountId || undefined,
    meetCode,
    meetCodeFromTitle: (meetCode && titleCodeEvents.has(ev.id)) || undefined,
    manual: manual || undefined,
    room: opts.room,
  };
  titleCodeEvents.delete(ev.id);
  recordings.set(ev.id, status);
  roomSessions.set(ev.id, Number.isFinite(eventEnd) ? { eventEndsAt: eventEnd } : {});
  rememberMeet(resumeKeys(meetCode, null, null));
  rlog(`startRecording(${ev.id}) title="${ev.title}" manual=${manual} room=${opts.room ?? 'no'} endsAt=${Number.isFinite(endsAt) ? new Date(endsAt).toISOString() : 'null'} maxSecs=${maxSecs} meetCode=${meetCode ?? 'none'} accountId=${ev.accountId || 'none'}`);
  // Clear cooldown — explicit start (manual or automatic) means this
  // is the recording we want, not a stale-tab echo.
  lastActiveMeetStopAt = 0;
  pushStatus();

  // Persist enough metadata next to the pid files so recoverInFlightRecordings()
  // can rebuild a useful status row after a yCal crash / update / restart.
  persistRecordingMeta(status);

  // Engage the power-save blocker BEFORE spawning ffmpeg so the child
  // inherits a non-suspended scheduler context. We pair with a release
  // in stopRecording (and in the catch below if start fails).
  acquirePowerSaveBlocker();
  // Another microphone takes over when this one disappears (Settings, off
  // by default): off, record-meet.sh records exactly as it always has.
  const micSwitch = getMicSwitch();
  try {
    // Per-device capture config (set from the menubar Capture menu).
    //   * Voice-Processing (Apple AEC): per-device toggle, falling back to
    //     the global default seed when this Mac has no explicit choice yet.
    //     When on, record-meet.sh routes the mic through voiceproc-mic so
    //     speaker bleed is echo-cancelled (no headphones); it falls back to
    //     raw capture if the binary is missing.
    //   * Mic device: a name substring pins the input device (both the raw
    //     and VPIO paths read YCAL_MIC_NAME); null = system default input.
    // Read at start and locked for this recording — changing the menubar
    // mid-meeting applies to the next recording, not this one.
    const startEnv: NodeJS.ProcessEnv = {};
    const vpDevice = getCaptureVoiceProcessing();
    const useVoiceProc = vpDevice === undefined
      ? (getUiSettings().recordingVoiceProcessing ?? false)
      : vpDevice;
    if (useVoiceProc) startEnv.YCAL_MIC_VPIO = '1';
    const captureMic = getCaptureMic();
    if (captureMic) startEnv.YCAL_MIC_NAME = captureMic;
    if (micSwitch) startEnv.YCAL_MIC_FEEDER = '1';
    rlog(`startRecording capture: mic=${captureMic ?? 'system-default'} voiceProc=${useVoiceProc}${micSwitch ? ' micSwitch=true' : ''}`);
    let startStderr = '';
    const stdout = await execScript(
      [RECORD_SH, 'start', ev.id, ev.title, String(maxSecs)],
      { ...(Object.keys(startEnv).length > 0 ? { envExtras: startEnv } : {}), onStderr: (text) => { startStderr = text; } },
    );
    status.audioFile = stdout.trim() || undefined;
    pushStatus();
    // Started: earlier failures of this meeting no longer count toward
    // START_FAILURE_MAX.
    if (failureBook.noteStarted(ev.id, fKey)) rlog(`startRecording(${ev.id}) started — failure count for ${fKey} cleared`);
    // Drop a context.json next to the audio so post-meet.sh can feed
    // the attendee list (with the recorder's own identity surfaced as
    // "Me") into Claude's summary prompt. Failures here are non-fatal —
    // the summary still works, it just won't have attribution context.
    if (status.audioFile) {
      try { writeRecordingContext(status.audioFile, ev, status.startedAt, endsAt); }
      catch (e) { console.error('[yCal recorder] failed to write context sidecar', e); }
      // Kick off the file-growth-rate health monitor now that we have
      // an audio path. Stopped + cleared on stopRecording.
      startHealthMonitor(ev.id);
    }
    // An automatic room-mode recording is never silent, and can be stopped
    // from where it announces itself.
    if (opts.room === 'tab') notifyRoomMode(status);
    else notify('yCal · recording', ev.title || 'Meeting');
    noteStartedFfmpeg(startStderr);
    const other = startedOnAnotherMic(startStderr);
    if (other) notify('yCal · recording with another microphone', `No sound from ${other.silent}, so yCal is recording ${other.used}.`, undefined, true);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // Stopped while the script was still trying microphones: stopRecording
    // ended it, has released the blocker and deals with what there is.
    if (micSwitch && status.state !== 'recording') {
      rlog(`startRecording(${ev.id}) ended by a stop`);
      return;
    }
    console.error('[yCal recorder] start failed', message);
    status.state = 'failed';
    status.error = message;
    // We acquired the blocker just above; release it since the recording
    // never actually started.
    releasePowerSaveBlocker();
    // Only a detector-driven start is gated by the book, so only it is
    // recorded and notified once per meeting. A start from the schedule or a
    // room prompt is one attempt per event (skipped below stops a retry): it
    // is notified every time and leaves no record — in calendar mode nothing
    // would ever clear one, and every later failure of that room would go
    // unannounced until a start worked (untrackedStartFailure).
    const untracked = untrackedStartFailure({ manual, activeMeet: opts.activeMeet === true });
    const failed = failureBook.noteFailure({ eventId: ev.id, key: fKey, now: Date.now(), manual: untracked });
    // One failed row per meeting: an earlier failed auto start under the
    // same key gives way to this one (a call retried for its whole length
    // would otherwise pile them up).
    if (pruneFailedRow(recordings, failed.dropRow)) rlog(`startRecording(${ev.id}) failed — earlier failed row ${failed.dropRow} for ${fKey} dropped`);
    pushStatus();
    // Notified once per meeting, not on every retry.
    if (untracked || failed.notify) notify('yCal · recording failed to start', message.slice(0, 140));
    skipped.add(ev.id);
    // Block re-entry for this exact meet room until the user leaves +
    // rejoins. Without this, active-Meet mode would mint a new
    // synthetic eventId every 10s and stack up another Failed row each
    // time. The set is cleared on inMeet=false (real exit) and on
    // manual start.
    // A code read off a tab title doesn't block the room: normal cooldown
    // and retry apply (blocksFailedRoom).
    // An ad-hoc (synthetic) event's code never blocks the room, whatever its
    // source: it retries under the per-meeting cooldown (blocksFailedRoom).
    const adHocEvent = ev.id.startsWith('meet-') && !ev.accountId;
    if (meetCode && blocksFailedRoom(status.meetCodeFromTitle === true, adHocEvent)) failedMeetCodes.add(meetCode);
    // Not blocked → arm the cooldown, or the next poll (a fresh synthetic id
    // every ~10s) would fail and notify again (startFailureAction).
    if (!manual && startFailureAction(status.meetCodeFromTitle === true, adHocEvent) === 'cooldown') {
      rlog(`startRecording(${ev.id}) failed (${failed.count}/${START_FAILURE_MAX}) for ${fKey} — ${failed.count >= START_FAILURE_MAX && failureKeyCapped(fKey) ? 'no more retries until this Meet is left' : `no retry of this meeting for ${failureBook.retryAfterMs(fKey) / 1000}s`}`);
    }
  }
}

interface QuitTake { eventId?: string; title?: string; accountId?: string | null; quit?: boolean; startedAt?: number; endsAt?: number | null; stoppedAt?: number; manual?: boolean }

// The post-pending marker of a recording yCal quits in the middle of. `quit`
// tells it from a run that was queued: this one has not been through the
// checks of a normal stop, and its meeting may still be going on.
function noteQuitMidRecording(s: RecordingStatus): void {
  try {
    let audioFile = s.audioFile;
    if (!audioFile) {
      try { audioFile = fs.readFileSync(path.join(STATE_DIR, `${s.eventId}.file`), 'utf8').trim(); } catch { /* not started yet */ }
    }
    if (!audioFile) return;
    const stoppedAt = Date.now();
    const marker: QuitTake & { summaryOnly: boolean; explicit: boolean } = {
      eventId: s.eventId, title: s.title, accountId: s.accountId ?? null, summaryOnly: false, explicit: false,
      quit: true, startedAt: s.startedAt, endsAt: s.endsAt ?? null, stoppedAt, manual: s.manual === true,
    };
    fs.writeFileSync(postPendingPath(audioFile), JSON.stringify(marker));
    writeSegmentInfo(audioFile, {
      eventId: s.eventId, title: s.title, meetCode: s.meetCode ?? null, startedAt: s.startedAt, endedAt: stoppedAt,
      manual: s.manual === true, reason: 'app-quit',
    });
    keepSystemAudioGaps(s.eventId, audioFile, s.startedAt, stoppedAt);
  } catch (e) {
    rlog(`stopActiveRecordingsSync(${s.eventId}) could not note that it is still to be processed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// Synchronous tap-killer for app shutdown. Runs `record-meet.sh stop`
// for every in-flight recording and BLOCKS until each finishes, so the
// coreaudio-tap (and its ScreenCaptureKit session) is gone before the
// process exits. No post-processing here: what is left on disk says it is
// still to come, and resumeQuitTakes() does it after the next launch.
function stopActiveRecordingsSync(): void {
  const active = [...recordings.values()].filter((s) => s.state === 'recording');
  if (active.length === 0) return;
  const env = buildScriptEnv();
  for (const s of active) {
    rlog(`stopActiveRecordingsSync(${s.eventId}) — app quitting, killing tap`);
    noteQuitMidRecording(s);   // first: macOS may not let the rest finish
    try {
      // 8s is generous: stop() gives ffmpeg a 5s SIGINT→SIGTERM budget to
      // flush, then SIGTERMs the tap. We don't want to hang quit forever
      // if a child wedges, so cap it and move on.
      spawnSync(RECORD_SH, ['stop', s.eventId], {
        stdio: 'ignore', env, timeout: 8_000,
      });
    } catch (e) {
      console.error('[yCal recorder] sync stop on quit failed', s.eventId, e);
    }
  }
}

// ── System audio lost while recording (@shared/systemAudioGap) ──────────
// record-meet.sh's watcher writes down when it went missing and came back.
// The recording goes on with the microphone; what is known about it when it
// ends is kept next to the audio, so a Reprocess can mark it again.
function readSystemAudioLog(eventId: string): string {
  try { return fs.readFileSync(path.join(STATE_DIR, `${eventId}.system-audio.log`), 'utf8'); } catch { return ''; }
}
// The microphone's own (@shared/systemAudioGap): only written when yCal may
// switch microphones. Kept in the same file next to the audio.
const micGapLogPath = (eventId: string): string => path.join(STATE_DIR, `${eventId}.mic-gap.log`);
function readMicGapLog(eventId: string): string {
  try { return fs.readFileSync(micGapLogPath(eventId), 'utf8'); } catch { return ''; }
}
const systemAudioGapsPath = (audioFile: string): string => audioFile.replace(/\.m4a$/, '.system-audio.json');

function keepSystemAudioGaps(eventId: string, audioFile: string, startedAt: number, stoppedAt: number): void {
  const gaps = gapsOfRecording(readSystemAudioLog(eventId), startedAt, stoppedAt);
  const micGaps = gapsOfRecording(readMicGapLog(eventId), startedAt, stoppedAt, MIC_GAP_MIN_MS);
  if (gaps.length === 0 && micGaps.length === 0) return;
  const secs = (gs: AudioGap[]): string => gs.map((g) => `${Math.round((g.to - g.from) / 1000)}s`).join(', ');
  if (gaps.length > 0) rlog(`systemAudio(${eventId}) missing for ${secs(gaps)} — only the microphone was recorded then`);
  if (micGaps.length > 0) rlog(`microphone(${eventId}) missing for ${secs(micGaps)} — only system audio was recorded then`);
  try { fs.writeFileSync(systemAudioGapsPath(audioFile), JSON.stringify({ version: 1, startedAt, gaps, ...(micGaps.length > 0 ? { micGaps } : {}) }, null, 2)); }
  catch (e) { rlog(`systemAudio(${eventId}) could not be noted: ${e instanceof Error ? e.message : String(e)}`); }
}

function audioGapsOf(audioFile: string): { startedAt: number; gaps: AudioGap[]; micGaps: AudioGap[] } | null {
  try {
    const d = JSON.parse(fs.readFileSync(systemAudioGapsPath(audioFile), 'utf8')) as { startedAt: number; gaps?: AudioGap[]; micGaps?: AudioGap[] };
    const list = (x: AudioGap[] | undefined): AudioGap[] => (Array.isArray(x) ? x : []);
    const [gaps, micGaps] = [list(d.gaps), list(d.micGaps)];
    return gaps.length + micGaps.length > 0 ? { startedAt: d.startedAt, gaps, micGaps } : null;
  } catch { return null; }
}
const systemAudioWasMissing = (audioFile: string): boolean => (audioGapsOf(audioFile)?.gaps.length ?? 0) > 0;

const screenLocked = (): boolean => {
  try { return powerMonitor.getSystemIdleState(ACTIVE_MEET_IDLE_THRESHOLD_SECS) === 'locked'; } catch { return false; }
};

// A notification with sound. macOS holds one back while the screen is locked
// and then shows it silently, so it is sent — with what is true by then —
// when the screen is unlocked.
function notifyAloud(title: string, body: () => string): void {
  const send = (): void => notify(title, body(), undefined, true);
  if (screenLocked()) powerMonitor.once('unlock-screen', send);
  else send();
}

const clockTime = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// Recordings the averages called silent and the closer look let through, by
// file, until their transcript was read (postProcess): it can still turn out
// to be made of noise. Also in the post-pending marker, for a quit in between.
interface LetThrough { on: HeardOn; ranSec: number; heardSec: number }
const letThrough = new Map<string, LetThrough>();

// Keep a recording without a note, and say so for good (`<base>.no-sound.json`).
function setAside(status: RecordingStatus | undefined, audioFile: string, mark: Omit<NoSound, 'at'>, error: string, title: string, body: string): void {
  try { markNoSound(audioFile, { at: Date.now(), ...mark }); }
  catch (e) { rlog(`no-sound.json for ${path.basename(audioFile)} failed: ${e instanceof Error ? e.message : String(e)}`); }
  if (status) {
    status.state = 'failed';
    status.noSound = true;
    status.error = error;
    pushStatus();
  }
  notify(title, `${body} If somebody did speak, open it in Notes and press Transcribe anyway.`);
}

// Nothing worth transcribing in a finished recording: an empty file is
// deleted, a silent one kept, and the row says why — in Notes too, for good
// (`<base>.no-sound.json`). `elapsedMs` = how long it ran (0 skips the silence
// gates). What the two averages call silent is dropped only when a closer look
// (@shared/heardSound) finds nobody speaking either.
async function nothingRecorded(status: RecordingStatus, audioFile: string, elapsedMs: number, offThread: boolean): Promise<boolean> {
  const { eventId } = status;
  let heardSec: number | null = null;
  const somebodySpoke = async (): Promise<boolean> => {
    const s = await measureSound(audioFile, buildScriptEnv());
    heardSec = s?.heardSec ?? null;
    const enough = s !== null && enoughSound(s);
    if (enough) letThrough.set(audioFile, { on: s.on, ranSec: Math.round(elapsedMs / 1000), heardSec: s.heardSec });
    rlog(`heardSound(${eventId}) ${s ? `${Math.round(s.heardSec)}s of ${Math.round(s.durationSec)}s stand out from the noise` : 'could not be measured'} → ${enough ? 'transcribing' : 'silent'}`);
    return enough;
  };
  const silent = (error: string, title: string, body: string): true => {
    setAside(status, audioFile, { ranSec: Math.round(elapsedMs / 1000), heardSec }, error, title, `${status.title || 'meeting'} — ${body}`);
    return true;
  };
  // Reject obviously-empty recordings before running them through
  // whisper. This protects against the "stale Meet tab kicked the
  // detector while I was at lunch" pattern: the file is ~10KB of
  // silence, transcription would produce empty text and a hallucinated
  // summary. Delete instead of keeping noise around.
  try {
    const st = fs.statSync(audioFile);
    if (st.size < MIN_AUDIO_BYTES) {
      console.log(`[yCal recorder] discarding empty recording (${st.size}B) ${audioFile}`);
      try { fs.unlinkSync(audioFile); } catch { /* */ }
      // Its segment.json goes with it — no orphan sidecar for a file that is gone.
      try { fs.unlinkSync(audioFile.replace(/\.m4a$/, '.segment.json')); } catch { /* */ }
      try { fs.unlinkSync(systemAudioGapsPath(audioFile)); } catch { /* */ }
      // Surface this as a visible failure instead of silently dropping
      // the row. Empty recordings used to vanish from the popover with
      // no explanation — the user just saw "yCal was recording" with no
      // file to show for it. Keep the entry around so the auto-prune
      // (30 min) sweeps it eventually but the user can see what happened.
      status.state = 'failed';
      status.error = `Recording produced no audio (${st.size}B). Check Screen Recording / Microphone permissions, or the event may already be over.`;
      status.audioFile = undefined;
      pushStatus();
      return true;
    }
    // Silence gate: catch the case where MIN_AUDIO_BYTES passed (file is
    // multi-MB) but the recording is mostly silent — both inputs delivered
    // zeros across the meeting. AAC at 192 kbps with real speech averages
    // ~24 kB/s; pure silence drops to ~700 B/s (verified against the
    // 2026-05-26 Builder Leveling case: 1.8 MB / 44 min ≈ 720 B/s). Don't
    // burn 5 min of whisper + a Claude call on what we already know is
    // hallucination-bait. We KEEP the file on disk so the user can
    // manually salvage if needed — just don't auto-process or upload.
    if (elapsedMs > 60_000) {
      const avgBps = st.size / (elapsedMs / 1000);
      if (avgBps < SILENT_BPS_THRESHOLD) {
        if (await somebodySpoke()) return false;
        // Distinguish "system audio was missing" from a generic silent
        // recording: a concrete cause instead of just "your file is silent".
        const micOnly = systemAudioWasMissing(audioFile);
        rlog(`silenceGate(${eventId}) avgBytesPerSec=${Math.round(avgBps)} sizeBytes=${st.size} elapsedSec=${Math.round(elapsedMs / 1000)} systemAudioMissing=${micOnly} → marking failed`);
        return silent(micOnly
          ? `System audio was missing and the microphone picked up almost nothing. File kept at ${audioFile}; check Screen Recording permission, and that the display stays on.`
          : `Recording produced only silence (${Math.round(avgBps)} B/s over ${Math.round(elapsedMs / 60_000)} min). Mac was likely in Low Power Mode or App Nap. Audio file kept at ${audioFile}.`,
          micOnly ? 'yCal · system audio was missing' : 'yCal · recording was silent',
          `file kept locally, not transcribed or uploaded.${micOnly ? '' : ' Disable Low Power Mode for in-room recordings.'}`);
      }
    }
    // dB-level silence gate. Byte-rate passed (file is large) but the
    // audio may still be only low-level hiss — whisper would hallucinate
    // a repeated phrase across the whole transcript. Measure mean
    // loudness and bail before burning whisper + Claude on noise. Skip
    // for very short clips where volumedetect is unreliable; fail-open
    // when ffmpeg can't give us a reading.
    if (elapsedMs > 60_000) {
      // Two full-file ffmpeg passes: off the main thread when the next
      // recording is starting beside this.
      const meanDb = offThread ? await meanVolumeDbAsync(audioFile) : meanVolumeDb(audioFile);
      // With system audio missing the microphone may be all there is, and
      // -53 dB of it was a readable meeting (2026-12-23).
      const floorDb = systemAudioWasMissing(audioFile) ? MIC_ONLY_MEAN_DB_THRESHOLD : SILENT_MEAN_DB_THRESHOLD;
      if (meanDb !== null && meanDb < floorDb) {
        if (await somebodySpoke()) return false;
        rlog(`silenceGateDb(${eventId}) meanVolumeDb=${meanDb} threshold=${floorDb} → marking failed`);
        return silent(`Recording captured only low-level noise (mean ${meanDb} dB, floor ${floorDb} dB) — yCal received almost no audio even though the room sounded fine. Likely the system-audio tap or the selected mic input didn't engage. Audio file kept at ${audioFile}.`,
          'yCal · recording was silent',
          `yCal captured no usable audio (mean ${meanDb} dB). File kept locally, not transcribed or uploaded.`);
      }
      rlog(`silenceGateDb(${eventId}) meanVolumeDb=${meanDb === null ? 'unknown' : meanDb} → passing through`);
    }
  } catch { /* stat failed — fall through and let postProcess decide */ }
  return false;
}

async function stopRecording(
  eventId: string,
  reason = 'unspecified',
  // handOver: the next meeting is waiting to start. Wait for the stop script
  // only (bounded — its tap must be gone before the next one opens), and
  // leave the silence gates and post-processing to run on their own.
  opts: { handOver?: boolean } = {},
): Promise<void> {
  const status = recordings.get(eventId);
  if (!status) {
    rlog(`stopRecording(${eventId}, ${reason}) — no status, ignoring`);
    return;
  }
  // Persist the full call-site stack so we can identify which path
  // triggered an auto-stop after the fact. Cheap (one fs.write) and
  // only fires on stop transitions.
  rtrace(`stopRecording(${eventId}, reason=${reason}) state=${status.state} endsAt=${status.endsAt ? new Date(status.endsAt).toISOString() : 'null'}`);
  // Refresh the start's keys too, title included: without this a meeting
  // that runs past 4 h from its start loses the title key just when a
  // late restart needs it.
  rememberMeet([...resumeKeys(status.meetCode, null, null), ...(activeMeetKeysByEventId.get(eventId) ?? [])]);
  activeMeetKeysByEventId.delete(eventId);
  signalLostSince.delete(eventId);
  roomTabGoneSince.delete(eventId);
  roomUnconfirmed.delete(eventId);
  if (meetSwitchPending?.eventId === eventId) meetSwitchPending = null;
  // Room mode must not pick this room up again off a tab that outlives the
  // meeting: how the recording ended is written down, and roomEndBlocks()
  // lets only a dead ffmpeg through. A stop by hand is remembered per event
  // too. Both go to disk — a relaunch must not undo either.
  const left = stopLeaves({
    meetCode: status.meetCode, reason, now: Date.now(),
    micHeld: status.room === undefined && !status.manual,
  });
  if (left.endedRoom) roomModeEndedCodes.set(left.endedRoom.code, left.endedRoom.ended);
  if (left.manuallyStopped) manuallyStopped.set(eventId, Date.now());
  eventLastStop.set(eventId, reason);
  if (roomHandOverPending?.eventId === eventId) roomHandOverPending = null;
  roomSessions.delete(eventId);
  rememberOnDisk();
  // Every stop starts the activeMeet cooldown — not just the inMeet=false
  // path, or a cap stop is followed by a restart seconds later.
  lastActiveMeetStopAt = Date.now();
  if (LATCHING_STOP_REASONS.has(reason) && getMeetSignal().inMeet) {
    activeMeetLatched = true;
    rlog(`activeMeet latched after ${reason} — no auto-start until the Meet signal drops`);
  }
  // Move out of 'recording' immediately so concurrent ticks don't try
  // to start/stop again.
  status.state = 'processing';
  status.silentSeconds = undefined;
  status.systemAudioLostSince = undefined;
  status.micLostSince = undefined;
  if (reason === 'ffmpeg-exited') {
    const at = Date.now();
    status.stoppedItselfAt = at;
    notifyAloud('yCal · recording stopped', () => `${status.title || 'Meeting'} — it stopped by itself at ${clockTime(at)}. ${
      [...recordings.values()].some((r) => r.state === 'recording') ? 'yCal is recording again.' : 'Check whether it should be started again.'}`);
  }
  pushStatus();
  skipped.add(eventId);
  stopHealthMonitor(eventId);
  // Release the App-Nap blocker we acquired in startRecording. Paired
  // refcount so concurrent recordings don't drop the hold prematurely.
  releasePowerSaveBlocker();

  let audioFile = status.audioFile;
  const stopScript = execScript([RECORD_SH, 'stop', eventId]);
  // Set when a hand-over stopped waiting for the script: what follows the
  // stop must still wait for it, just not the next recording.
  let lateStop: Promise<unknown> | null = null;
  try {
    let stdout = '';
    if (opts.handOver) {
      const settled = await settleWithin(stopScript, HAND_OVER_STOP_TIMEOUT_MS);
      if (settled.timedOut) {
        rlog(`stopRecording(${eventId}) stop script still running after ${HAND_OVER_STOP_TIMEOUT_MS / 1000}s — handing over without it`);
        lateStop = stopScript.catch(() => undefined);
      } else {
        stdout = settled.value;
      }
    } else {
      stdout = await stopScript;
    }
    if (!audioFile && stdout.trim()) audioFile = stdout.trim();
    status.audioFile = audioFile;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error('[yCal recorder] stop failed', message);
    // The ffmpeg trailer might still be on disk even if `stop` returned
    // an error (it logs to stderr while the file is fine). Try to
    // continue with post-processing if we have a file path.
  }

  const stoppedAt = Date.now();
  const finish = async (): Promise<void> => {
    // Clear meta sidecar — recovery doesn't need it once the script's
    // stop has unwound the pid files.
    try { fs.unlinkSync(path.join(STATE_DIR, `${eventId}.meta.json`)); } catch { /* */ }
    // What a later merge (recordingMerge.ts) needs to know about this take.
    const heard = loudMinutes.get(eventId) ?? 0;
    loudMinutes.delete(eventId);
    hintRuns.delete(eventId); hintAsked.delete(eventId);
    if (audioFile && fs.existsSync(audioFile)) {
      try {
        writeSegmentInfo(audioFile, {
          eventId, title: status.title, meetCode: status.meetCode ?? null, startedAt: status.startedAt,
          endedAt: stoppedAt,
          manual: status.manual === true, reason,
        });
      } catch (e) { rlog(`segment.json for ${eventId} failed: ${e instanceof Error ? e.message : String(e)}`); }
      keepSystemAudioGaps(eventId, audioFile, status.startedAt, stoppedAt);
    }

    if (!audioFile || !fs.existsSync(audioFile)) {
      status.state = 'failed';
      status.error = 'recording file missing';
      pushStatus();
      notify('yCal · recording missing', status.title);
      return;
    }

    // A recording stopped by silence ends with ≥ silenceMinutes of nothing:
    // its whole-file average says nothing about whether audio was captured,
    // and the level monitor already heard it (skipSilenceGates).
    const skipGates = reason === 'silence-timeout' && skipSilenceGates(heard);
    if (skipGates) rlog(`silenceGate(${eventId}) skipped — silence-timeout after ${heard} minute(s) with sound`);
    const elapsedMs = skipGates ? 0 : Math.max(0, Date.now() - status.startedAt);
    if (await nothingRecorded(status, audioFile, elapsedMs, opts.handOver === true)) return;

    void postProcess(eventId, audioFile, status.title, status.accountId);
  };
  if (!opts.handOver) {
    await finish();
    return;
  }
  void (lateStop ?? Promise.resolve()).then(finish).catch((e) => {
    console.error('[yCal recorder] finishing a handed-over recording failed', e);
  });
}

// post-meet.sh runs whisper TWICE (stereo: a mic pass + a system pass),
// then optional speaker diarization, then a claude summary — every stage
// scales with the recording's length. A fixed 30-min ceiling is fine for a
// 30-min meeting but far too short for a multi-hour one: a 3-hour stereo
// recording's two whisper passes alone run well past 30 min, so post-meet.sh
// got SIGTERM'd mid-transcribe and the recording was marked "failed"
// (2026-06-05 "Troika cum Yeh" — a ~3h, 222 MB capture). Scale the budget to
// the audio duration, estimated from file size at our 192 kbps AAC bitrate so
// it also works when reprocessing an arbitrary file. 30-min floor for short
// meetings; 5-hour cap so a genuinely-hung job still gets reaped.
const POST_AAC_BYTES_PER_SEC = 24_000;          // 192 kbps stereo AAC ≈ 24 kB/s
const POST_TIMEOUT_FLOOR_MS = 30 * 60_000;
const POST_TIMEOUT_CAP_MS = 5 * 60 * 60_000;
function postProcessTimeoutMs(audioFile: string): number {
  let durSec = 0;
  try { durSec = fs.statSync(audioFile).size / POST_AAC_BYTES_PER_SEC; }
  catch { /* stat failed → fall back to the floor */ }
  // ~2× realtime covers two whisper passes + diarization + claude with margin.
  const scaled = durSec * 2 * 1000;
  return Math.min(POST_TIMEOUT_CAP_MS, Math.max(POST_TIMEOUT_FLOOR_MS, scaled));
}

// post-process = the script (whisper twice, diarization, the summary) and
// then the Drive upload. Only the SCRIPT is serialised: every caller — a
// recording that just stopped, Reprocess, Re-summarize, the backfill —
// queues that part on postProcessQueue, so two whispers never run side by
// side however the recordings overlap. The upload happens outside the
// queue: a hung upload must not hold up every later recording's
// transcription (it has retryPendingUploads to fall back on). The status
// row stays 'processing' while a recording waits its turn.
//
// A recording that is queued, or mid-script, when yCal quits would never be
// transcribed: nothing on disk says it was waiting. So entering here leaves
// a `<base>.post-pending.json` marker, removed when the script section
// settles, and resumePendingPostProcess() picks up what is left at launch.
function postPendingPath(audioFile: string): string {
  return `${audioFile.replace(/\.m4a$/, '')}.post-pending.json`;
}

export function resumePendingPostProcess(): void {
  let names: string[];
  try { names = fs.readdirSync(recordingsDir()); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.post-pending.json')) continue;
    const marker = path.join(recordingsDir(), name);
    const audioFile = marker.replace(/\.post-pending\.json$/, '.m4a');
    try {
      if (!fs.existsSync(audioFile)) { fs.unlinkSync(marker); continue; }
      const m = JSON.parse(fs.readFileSync(marker, 'utf8')) as { eventId?: string; title?: string; accountId?: string | null; summaryOnly?: boolean; explicit?: boolean; quit?: boolean; mergeRun?: boolean; letThrough?: LetThrough };
      if (!m.eventId || recordings.has(m.eventId)) continue;
      if (m.quit === true) continue;   // resumeQuitTakes
      rlog(`postProcess(${m.eventId}) was queued or running when yCal last quit — resuming`);
      recordings.set(m.eventId, {
        eventId: m.eventId, title: m.title ?? titleFromAudioFile(audioFile), state: 'processing',
        startedAt: resolveOriginalStartedAt(m.eventId, audioFile), audioFile, accountId: m.accountId ?? undefined,
      });
      if (m.letThrough) letThrough.set(audioFile, m.letThrough);
      // postProcess clears the saved extra context when handed none.
      let extraContext: string | undefined;
      try { extraContext = fs.readFileSync(`${audioFile.replace(/\.m4a$/, '')}.extra-context.txt`, 'utf8'); } catch { /* none */ }
      void postProcess(m.eventId, audioFile, m.title ?? titleFromAudioFile(audioFile), m.accountId ?? undefined,
        m.summaryOnly === true, extraContext, m.explicit === true, false,
        // A marker from before it said so: a missing merged summary is the merge's.
        m.mergeRun ?? (m.summaryOnly === true && mergedSummaryMissing(audioFile)));
    } catch (e) {
      console.error('[yCal recorder] could not resume post-processing for', name, e);
    }
  }
  pushStatus();
}

// The recordings yCal quit in the middle of (noteQuitMidRecording), each once
// its meeting can't be recorded again meanwhile (mayResumeQuitTake) and with
// the checks of a normal stop first. Asked every minute until none is left:
// after an update mid-meeting the same event is being recorded again by the
// time this first looks. Resolves with how many still wait.
export async function resumeQuitTakes(now = Date.now()): Promise<number> {
  let names: string[];
  try { names = fs.readdirSync(recordingsDir()); } catch { return 0; }
  let waiting = 0;
  for (const name of names) {
    if (!name.endsWith('.post-pending.json')) continue;
    const marker = path.join(recordingsDir(), name);
    const audioFile = marker.replace(/\.post-pending\.json$/, '.m4a');
    try {
      const m = JSON.parse(fs.readFileSync(marker, 'utf8')) as QuitTake;
      if (m.quit !== true || !m.eventId) continue;
      if (!fs.existsSync(audioFile)) { fs.unlinkSync(marker); continue; }
      if (!mayResumeQuitTake({ recordings: [...recordings.values()], eventId: m.eventId, manual: m.manual === true, endsAt: m.endsAt ?? null, now, inMeet: getMeetSignal().inMeet })) { waiting++; continue; }
      rlog(`postProcess(${m.eventId}) yCal quit in the middle of ${path.basename(audioFile)} — processing it now`);
      const startedAt = m.startedAt ?? resolveOriginalStartedAt(m.eventId, audioFile);
      const status: RecordingStatus = {
        eventId: m.eventId, title: m.title ?? titleFromAudioFile(audioFile), state: 'processing',
        startedAt, endsAt: m.endsAt ?? undefined, audioFile, accountId: m.accountId ?? undefined, manual: m.manual || undefined,
      };
      recordings.set(m.eventId, status);
      pushStatus();
      if (await nothingRecorded(status, audioFile, Math.max(0, (m.stoppedAt ?? startedAt) - startedAt), true)) {
        fs.rmSync(marker, { force: true });
        continue;
      }
      void postProcess(m.eventId, audioFile, status.title, status.accountId);
    } catch (e) {
      rlog(`could not process ${name} after yCal quit in the middle of it: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return waiting;
}

function scheduleQuitResume(): void {
  quitResumeTimer = setTimeout(() => {
    quitResumeTimer = null;
    void resumeQuitTakes().then((waiting) => { if (waiting > 0 && pollTimer) scheduleQuitResume(); });
  }, 60_000);
}

// D. Merge the segments of one Meet (recordingMerge.ts). Auto mode plans the
// run around `eventId` (same room code, else same title; same local day;
// gaps ≤ recorderContinuous.mergeGapMinutes); a hand-edited note anywhere in
// it refuses the merge with one log line.
function autoMergeAfter(eventId: string, audioFile: string): void {
  // A take made from a Meet recording is the whole meeting already; never
  // merged with anything (src/main/meetImport.ts).
  if (isMeetImportTake(audioFile)) return;
  // The user said where this meeting begins and ends.
  if (splitOf(recordingsDir(), path.basename(audioFile, '.m4a'))) return;
  const cfg = resolveContinuous(getUiSettings().recorderContinuous);
  if (cfg.mergeGapMinutes <= 0) return;
  try {
    const plan = mergeSegmentsFor({
      dir: recordingsDir(), targetId: path.basename(audioFile, '.m4a'), gapMinutes: cfg.mergeGapMinutes,
      overlayNotes: getNotesOverlayFile().notes as unknown as Record<string, Record<string, unknown>>,
    });
    if (plan.segments.length < 2 || plan.upToDate) return;
    if (!plan.ok) {
      rlog(`merge(${eventId}) not merged — ${plan.refused} [segments=${plan.segments.map((s) => s.eventId).join(',')}]`);
      return;
    }
    if (plan.written && plan.primary) {
      rlog(`merge(${eventId}) merged ${plan.segments.length} segments into ${plan.primary.eventId} — gaps ${plan.gaps.map((g) => `${Math.round(g.ms / 60_000)}min`).join(',')}; re-summarizing the merged transcript (one summary-only run)`);
      void summarizeMerge(plan.primary)
        .catch((e) => rlog(`merge(${eventId}) summary of ${plan.primary!.eventId} failed — not marked merged, the next merge retries it: ${e instanceof Error ? e.message : String(e)}`));
    }
  } catch (e) {
    rlog(`merge(${eventId}) failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// The merged summary: waits (bounded) while the primary is still being
// processed — a second merge right after the first used to fail here and
// still count as merged — and only a finished summary marks the merge done.
// While it runs (waiting included) its primary is in mergeSummariesInFlight:
// an unmerge then would be overwritten by it (recordingMerge.ts#unmergeBusy).
const mergeSummariesInFlight = new Set<string>();
async function summarizeMerge(primary: { eventId: string; audioFile: string; title: string; base: string }, accountId?: string, asked = false): Promise<void> {
  const key = path.basename(primary.base);
  mergeSummariesInFlight.add(key);
  try {
    const deadline = Date.now() + 60 * 60_000;
    while (isEventProcessing(primary.eventId)) {
      if (Date.now() > deadline) throw new Error(`${primary.eventId} still processing after 60 min`);
      await new Promise((r) => setTimeout(r, 5_000));
    }
    // accountId: the account a re-process of this primary already knew
    // (reprocessFollowUp) — its upload, and a retry's, go there.
    // The note's own reprocess context goes along, as it does from Notes.
    await resummarizeRecording(primary.eventId, primary.audioFile, primary.title, accountId, notesPort.overlay(primary.eventId)?.reprocessContext, !asked);
    const st = recordings.get(primary.eventId);
    if (st?.state === 'failed') throw new Error(st.error ?? 'summary failed');
    markMergeSummarized(primary.base);
  } finally {
    mergeSummariesInFlight.delete(key);
  }
}

// The real Drive behind `--into`'s pre-check (recordingMerge.ts#checkIntoRemote):
// every signed-in account is asked, and an account that could not be asked
// is reported as such — never read as "no note there".
const intoDrive: ArchiveDrive = {
  accountIds: () => listAccounts().map((a) => a.id),
  archive: async (eventId, accountId) => {
    const arch = await listMeetingArchive(eventId, accountId);
    return arch ? { has: arch.has, meta: arch.meta ? { hostname: arch.meta.hostname, deviceId: arch.meta.deviceId, uploadedAt: arch.meta.uploadedAt } : null, modifiedAt: arch.modifiedAt } : null;
  },
  transcript: async (eventId, accountId) => fs.readFileSync(await fetchMeetingArtifact(eventId, accountId, 'transcript'), 'utf8'),
  writtenSince: archiveWrittenSince,
  remove: async (eventId, accountId) => {
    const { error, failed } = await deleteMeetingArchive(eventId, accountId);
    return error ? { error } : failed ? { error: `${failed} of its files could not be deleted` } : {};
  },
};

// --into carries an ad-hoc Meet's intent (`e|meet-…`) to the calendar event
// through the intents store's own commands (recordingMerge.ts#carryIntentInto).
const intentsPort: IntentsPort = {
  entry: (eventId) => {
    const v = getIntentState().assign.entries[`e|${eventId}`]?.v as { ids?: unknown; none?: unknown } | undefined;
    if (!v || typeof v !== 'object') return null;
    if (v.none === true) return { none: true };
    return Array.isArray(v.ids) ? { ids: v.ids.filter((x): x is string => typeof x === 'string') } : null;
  },
  // The same resolution the store uses for effective intents (intentPromptBlockForEvent):
  // the instance id's series (seriesIdFromEventId), else the cached event's
  // recurringEventId; the rule itself through seriesRule.
  series: (eventId) => {
    const seriesId = seriesIdFromEventId(eventId) ?? cachedEventSeries(eventId);
    if (seriesId === undefined) return { known: false, why: 'event not in this Mac\'s calendar cache — open it in the calendar view, then retry' };
    if (seriesId === null) return { known: true, seriesId: null, ids: null };
    const state = getIntentState();
    const raw = state.assign.entries[`s|${seriesId}`]?.v as { none?: unknown; ids?: unknown } | undefined;
    const none = !!raw && typeof raw === 'object' && (raw.none === true || (Array.isArray(raw.ids) && raw.ids.length === 0));
    return { known: true, seriesId, ids: seriesRule(state.assign, seriesId, state.alias), none };
  },
  assign: (eventId, ids) => { const r = runIntentCommand({ type: 'assign', eventId, ids }); return r.ok ? { ok: true } : { ok: false, error: r.error }; },
  clear: (eventId) => { const r = runIntentCommand({ type: 'clear', eventId }); return r.ok ? { ok: true } : { ok: false, error: r.error }; },
};

// The Notes overlay a merge carries hand edits through (mergeEditsStore.ts).
// Main writes it here, not the renderer, so every window is told.
const notesPort: NotesPort = {
  readable: notesOverlayReadable,
  overlay: (eventId) => getNotesOverlayFile().notes[eventId],
  apply: (eventId, ops) => {
    const file = applyOverlayOps(eventId, ops);
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.NotesOverlayChanged, file);
  },
  glossary: (eventId) => getEffectiveEntries(eventId),
};

/** The app's Merge dialog: what can be joined with this recording. */
export function mergeCandidatesFor(eventId: string): MergeCandidate[] {
  return mergeCandidates(recordingsDir(), eventId, getNotesOverlayFile().notes as unknown as Record<string, Record<string, unknown>>);
}

// Another Mac's note on Drive that a merge into this recording would replace.
// Not known (offline, no account found) = null: the upload asks again, and
// waits until it has an answer.
async function othersNoteFor(primary: { eventId: string; audioFile: string }, accountId?: string): Promise<{ hostname: string | null; uploadedAt: string | null } | null> {
  if (isAdHocId(primary.eventId)) return null;   // an id only this Mac made
  try {
    const owner = accountId ?? readUploadPending(primary.audioFile)?.accountId ?? await findEventAccount(primary.eventId);
    return owner ? await otherMacsNote(primary.eventId, owner, { audioBytes: fs.statSync(primary.audioFile).size, transcripts: ownTranscripts(primary.audioFile) }) : null;
  } catch (e) {
    rlog(`merge: could not check Drive for another Mac's note of ${primary.eventId} — its upload will: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * `ycal recordings merge <id...> [--dry-run] [--force]` (cli.ts), and the
 * app's Merge dialog: `background` returns once the files are merged and
 * leaves the summary running (the note shows its progress).
 */
export async function mergeRecordingsCli(
  eventIds: string[],
  opts: { dryRun: boolean; force: boolean; into?: string; title?: string; accountId?: string; hideSegments?: boolean; background?: boolean },
): Promise<{ text: string; ok: boolean; refused?: string; eventId?: string; plan?: MergePlan | null }> {
  // Selectors may be file stems; statuses are keyed by event id (busySelectors).
  const busy = busySelectors(eventIds, recordingsDir(), [...recordings.values()]);
  if (busy.length > 0 && !opts.dryRun) {
    return { ok: false, refused: 'still recording or processing — try again when it is done', text: `${EXPERIMENTAL_LINE}\nstill recording / processing: ${busy.join(', ')} — try again when it is done\n` };
  }
  // Whose event it is, before anything is written: the merged note goes to
  // that account's Drive, and without one it would stay on this Mac.
  let accountId = opts.accountId;
  let accountLine = '';
  if (opts.into && !isAdHocId(opts.into)) {
    accountId ??= await findEventAccount(opts.into) ?? undefined;
    if (!accountId && !opts.force) {
      const refused = `could not tell which signed-in account ${opts.into} belongs to, so the merged note could not go to Drive — check the id, or name the account with --account <email>`;
      return { ok: false, refused, text: `${EXPERIMENTAL_LINE}\nREFUSED: ${refused}\n` };
    }
    accountLine = `account  ${accountId ? listAccounts().find((a) => a.id === accountId)?.email ?? accountId : 'unknown — the merged note stays on this Mac until it is found'}\n`;
  }
  // Another Mac may be merging its own recordings into the same event.
  const claim = opts.into && !isAdHocId(opts.into) && accountId && !opts.dryRun ? await claimMerge(opts.into, accountId, {
    drive: syncDrive, transcriptName: archivedTranscriptName, deviceId: getDeviceId(), hostname: os.hostname().replace(/\.local$/, ''), now: Date.now, wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  }) : null;
  if (claim && !claim.ok && !opts.force) {
    rlog(`merge --into ${opts.into} refused — ${claim.refused}`);
    return { ok: false, refused: claim.refused, text: `${EXPERIMENTAL_LINE}\nREFUSED: ${claim.refused}\n` };
  }
  let res: Awaited<ReturnType<typeof mergeForCli>> | null = null;
  try { res = await mergeForCli({
    dir: recordingsDir(), eventIds, dryRun: opts.dryRun, force: opts.force,
    into: opts.into ? { eventId: opts.into, title: opts.title } : undefined,
    overlayNotes: getNotesOverlayFile().notes as unknown as Record<string, Record<string, unknown>>,
    notes: notesPort, hideSegments: opts.hideSegments,
  }, { drive: intoDrive, othersNote: (primary) => othersNoteFor(primary, opts.accountId), localHostname: os.hostname(), log: (line) => rlog(line), intents: intentsPort }); }
  finally { if (!res?.plan?.written) await claim?.release(); }   // thrown half-way too: the others need not wait
  let text = accountLine + res.text;
  const plan = res.plan;
  if (plan?.written && plan.primary && accountId) noteMergeAccount(plan.primary.base, accountId);
  if (plan?.written) void syncMergeMarks();
  if (opts.background && plan?.written && plan.primary) {
    const p = plan.primary;
    void summarizeMerge(p, accountId).catch((e) => rlog(`merge(app) summary of ${p.eventId} failed — retried later: ${e instanceof Error ? e.message : String(e)}`));
    return { ok: true, text, plan, eventId: p.eventId };
  }
  if (plan?.written && plan.primary) {
    text += `\nmerged transcript written to ${plan.primary.base}.transcript.txt; summarizing (one summary-only run)…\n`;
    try {
      await summarizeMerge(plan.primary, accountId);
      text += 'summary done\n';
    } catch (e) {
      text += `summary failed: ${e instanceof Error ? e.message : String(e)}\n`;
      return { ok: false, text };
    }
  }
  const refused = plan?.refused ?? (res.ok ? undefined : /REFUSED: (.*)/.exec(text)?.[1]);
  return { ok: res.ok, text, plan, ...(refused ? { refused } : {}), ...(plan?.primary ? { eventId: plan.primary.eventId } : {}) };
}

/**
 * Put a later recording of a merged note's event into the note (the app's
 * "Add to this note", `ycal recordings add`). Returns once the files are
 * written; the merged summary runs on, unless `wait`.
 */
export async function addToMergedNote(noteId: string, takeKey: string, opts: { dryRun: boolean; wait?: boolean }): Promise<{ ok: boolean; refused: string | null; frozen: string[] }> {
  const statuses = [...recordings.values()];
  const busy = [...unmergeBusy(recordingsDir(), noteId, statuses, mergeSummariesInFlight), ...busySelectors([takeKey], recordingsDir(), statuses)];
  if (busy.length > 0) return { ok: false, refused: 'still recording or processing — try again when it is done', frozen: [] };
  const add = (dryRun: boolean): ReturnType<typeof addToMerge> => addToMerge(recordingsDir(), noteId, takeKey, { notes: notesPort, dryRun });
  let r = add(true);
  // An upload of the note under way read it as it was, and could end after the
  // one with this recording in it.
  if (r.primary && (uploadsRunning.has(r.primary.eventId) || unmerging.has(r.primary.eventId))) {
    return { ok: false, refused: 'its note is being uploaded to Drive or unmerged — try again when it is done', frozen: [] };
  }
  if (r.ok && !opts.dryRun) r = add(false);
  if (r.ok && !opts.dryRun && r.primary) {
    const p = r.primary;
    rlog(`merge(add) ${takeKey} added to ${p.eventId}`);
    const summary = summarizeMerge(p).catch((e) => rlog(`merge(add) summary of ${p.eventId} failed — retried later: ${e instanceof Error ? e.message : String(e)}`));
    if (opts.wait) await summary;
  } else if (!r.ok) rlog(`merge(add) ${takeKey} not added to ${noteId} — ${r.refused}`);
  return { ok: r.ok, refused: r.refused, frozen: r.frozen };
}

// ── Splitting a recording that holds two meetings (recordingSplit.ts) ─────
const splitBusy = (seg: { key: string; eventId: string; audioFile: string }): boolean => uploadsRunning.has(seg.eventId)
  || [...recordings.values()].some((r) => (r.eventId === seg.eventId || r.audioFile === seg.audioFile)
    && (r.state === 'recording' || r.state === 'processing' || r.state === 'uploading'));

const runTool = (cmd: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
  const proc = spawn(cmd, args, { env: buildScriptEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  proc.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  proc.stderr.on('data', (d: Buffer) => { err += d.toString(); });
  const timer = setTimeout(() => proc.kill('SIGTERM'), 300_000);
  proc.on('error', (e) => { clearTimeout(timer); reject(e); });
  proc.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(err.trim().split('\n').pop() || `${cmd} ended with ${code}`)); });
});

const splitAudio: AudioPort = {
  // The packets as they are: nothing is encoded again, and the cut is right to 1/50 s.
  cut: async (input, from, to, output) => { await runTool('ffmpeg', ['-v', 'error', '-n', '-ss', String(from), '-i', input, '-t', String(to - from), '-map', '0:a:0', '-c', 'copy', '-map_metadata', '-1', output]); },
  probe: async (file) => {
    try {
      const durationSec = parseFloat(await runTool('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]));
      const packets = await probePacketTimes(file, buildScriptEnv());
      const map = packets && timeMap(packets);
      return Number.isFinite(durationSec) && map ? { durationSec, whole: !map.implausible && map.maxShiftSec < MIN_SHIFT_SEC } : null;
    } catch { return null; }
  },
};

const md5OfFile = (file: string): Promise<string> => new Promise((resolve, reject) => {
  const h = createHash('md5');
  fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});
/** What of an event's files on Drive is not of this one recording, or can't be shown to be. */
async function notOfThis(files: readonly ArchivedFile[], audioMd5: string, hashes: ReadonlySet<string>): Promise<string | null> {
  if (!files.length) return null;
  // Two Macs made one at the same moment: only one of the two would be looked at.
  if (new Set(files.map((f) => f.name)).size !== files.length) return 'two files of one name';
  const transcript = files.find((f) => f.what === 'transcript.txt'), audio = files.find((f) => f.what === 'audio.m4a'), meta = files.find((f) => f.what === 'meta.json');
  if (audio && audio.md5 !== audioMd5) return 'other sound';
  if (transcript && !hashes.has(textHash((await transcript.read()).toString('utf8')))) return 'another transcript';
  if (!transcript && !audio) return 'neither sound nor transcript to tell by';
  if (meta) {
    let from: unknown;
    try { from = (JSON.parse((await meta.read()).toString('utf8')) as { deviceId?: unknown }).deviceId; } catch { return 'metadata that can\'t be read'; }
    if (from !== undefined && from !== peekDeviceId()) return 'uploaded by another Mac';
  }
  return null;
}

const takesOf = (seg: { base: string; audioFile: string }): OwnTakes => {
  let summary: string | null = null;
  try { summary = fs.readFileSync(`${seg.base}.summary.md`, 'utf8'); } catch { /* none */ }
  return { audioBytes: [fs.statSync(seg.audioFile).size], transcripts: hashesOf(seg.base), summaries: summary === null ? [] : [textHash(summary)] };
};
/** The summary of both meetings, off Drive, as long as all there is this split's. Throws → pending, tried again. */
async function removeSplitSummary(eventId: string, accountId: string, ledger: { has: (md5: string) => boolean }): Promise<void> {
  const now = await archivedNow(eventId, accountId), files = await filesIn(eventId, now);
  if (!now) return;
  if (files.some((f) => !ledger.has(f.md5))) throw new Error(OTHER_WRITER);
  const r = await removeArchived(eventId, now, new Set(files.filter((f) => f.what === 'summary.md' || f.what === 'note.json').map((f) => f.id)));
  if (r.changed) throw new Error(OTHER_WRITER);
  if (r.error) throw new Error(r.error);
}

let splitting = false;
const splitUnderWay = (dir: string, eventId: string): boolean => unmerging.has(eventId)
  || splitRecords(dir).some((r) => r.state !== 'done' && r.state !== 'making' && (r.eventId === eventId || r.second.eventId === eventId));
function forgetVoices(ids: string[]): void {
  for (const id of ids) { try { dropMeetingVoices(id); } catch (e) { rlog(`unsplit(${id}): its voices were not cleared: ${e instanceof Error ? e.message : String(e)}`); } }
}
let splitAgain: ReturnType<typeof setTimeout> | null = null;
/** What a quit, or a write that failed, left of a split or its undo. `resume` = also begin the work of the parts it put in place (at launch that has its own time). */
export function goOnWithSplits(resume = true): void {
  if (splitting) return;
  try {
    const r = finishSplits(recordingsDir(), notesPort);
    for (const line of r.said) rlog(`split: ${line}`);
    for (const line of r.tell) notify('yCal · some corrections are not in the note', line);
    forgetVoices(r.voices);
    if (r.placed && resume) { resumePendingPostProcess(); void retryPendingSummaries(); }
  } catch (e) { rlog(`split: could not finish: ${e instanceof Error ? e.message : String(e)}`); }
}
function goOnWithSplitsSoon(): void {
  if (splitAgain || !splitsUnfinished(recordingsDir())) return;
  splitAgain = setTimeout(() => { splitAgain = null; goOnWithSplits(); goOnWithSplitsSoon(); }, 60_000);
  splitAgain.unref();
}

/**
 * `ycal recordings split` (cli.ts), and the app's button. Answers once the two
 * recordings are in place; their notes follow, as after a meeting.
 */
export async function splitRecordingCli(take: string, opts: { cutSec: number; untilSec?: number; into: string; dryRun: boolean }): Promise<{ ok: boolean; text: string; second?: string; notes?: string[] }> {
  const no = (why: string): { ok: false; text: string } => ({ ok: false, text: `REFUSED: ${why}\n` });
  if (splitting) return no('another recording is being split — try again when it is done');
  splitting = true;
  try {
    const dir = recordingsDir();
    const found = resolveSelectors([take], loadSegments(dir));
    if ('refused' in found) return no(found.refused);
    const seg = found.segments[0];
    // An upload of it that ends from here on may have put something there after Drive was looked at.
    const ups = uploadsEnded.get(seg.eventId), busy: typeof splitBusy = (s) => splitBusy(s) || (s.eventId === seg.eventId && uploadsEnded.get(s.eventId) !== ups);
    const day = 24 * 60 * 60_000;
    const { events } = await listEvents({ timeMin: new Date(seg.startedAt - day).toISOString(), timeMax: new Date(seg.endedAt + day).toISOString() });
    // Several accounts can see one meeting; the note goes to the one whose it is.
    const intoAccount = await findEventAccount(opts.into);
    const of = (id: string, account: string | null): (typeof events)[number] | undefined => events.find((e) => e.id === id && e.accountId === account) ?? events.find((e) => e.id === id);
    const ev = of(opts.into, intoAccount);
    if (!ev || ev.allDay) return no(`no meeting ${opts.into} in the calendar around that recording`);
    if (!intoAccount) return no(`can't tell which signed-in account "${ev.title}" belongs to, so its note could not go to Drive — try again when online`);
    const ownAccount = await findEventAccount(seg.eventId), own = of(seg.eventId, ownAccount);
    // Anything at all of that meeting, anywhere this Mac can see, and nothing is
    // cut: whose it is would have to be guessed later. Not knowing counts as yes.
    const onDrive: Array<{ name: string; md5: string; body?: Buffer }> = [];
    const audioMd5 = await md5OfFile(seg.audioFile), hashes = new Set(hashesOf(seg.base));
    try {
      for (const id of intoDrive.accountIds()) {
        const there = await archivedFiles(ev.id, id);
        if (there.length) return no(`"${ev.title}" has something on Drive already (${there.map((f) => f.what).join(', ')})`);
        const now = await archivedNow(seg.eventId, id), own = await filesIn(seg.eventId, now);
        const why = await notOfThis(own, audioMd5, hashes)
          ?? (now && await archiveOwner(seg.eventId, now, takesOf(seg)) ? 'some of it is another Mac\'s, or can\'t be told' : null);
        if (why) return no(`what Drive holds for "${seg.title}" is not all of this recording (${why}), and the first part would replace it`);
        for (const f of own) onDrive.push({ name: `${id}.${f.id.replace(/[^A-Za-z0-9_-]/g, '-')}.${f.name}`, md5: f.md5, ...(f.md5 === audioMd5 ? {} : { body: await f.read() }) });
      }
      for (const account of syncDrive.accountIds()) for (const [id, title] of [[ev.id, ev.title], [seg.eventId, seg.title]]) {
        const mark = await markOfAnother(id, account, { drive: syncDrive, deviceId: peekDeviceId(), now: Date.now, transcriptName: archivedTranscriptName });
        if (mark) return no(`"${title}" is in a merged note of another Mac (${mark.hostname || 'which one is not said'}), or about to be`);
      }
    } catch (e) { return no(`Drive can't be asked whether that meeting has a note already (${e instanceof Error ? e.message : String(e)}) — try again when online`); }
    // Kept by event, and written over by the second part's: nothing could bring them back.
    if (hasMeetingVoices(ev.id)) return no(`there are voices stored for "${ev.title}" already, from a recording of it, and the second part's would replace them`);
    // Not known: its upload asks again, and waits until it is.
    const accountId = ownAccount;
    const contextFile = path.join(os.tmpdir(), `ycal-split-${process.pid}-${Date.now()}.m4a`);
    const endsAt = Date.parse(ev.end);
    writeRecordingContext(contextFile, ev, seg.startedAt, endsAt);
    const context = contextFile.replace(/\.m4a$/, '.context.json');
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(fs.readFileSync(context, 'utf8')) as Record<string, unknown>; } finally { fs.rmSync(context, { force: true }); }
    const r = await splitRecording(dir, {
      take: seg.key, onDrive,
      cutSec: opts.cutSec, untilSec: opts.untilSec, accountId, endsAt: own ? Date.parse(own.end) : null,
      into: { eventId: ev.id, title: ev.title, accountId: intoAccount, endsAt: Number.isFinite(endsAt) ? endsAt : null, context: body },
    }, { audio: splitAudio, notes: notesPort, busy }, { dryRun: opts.dryRun });
    if (!r.ok) return no(r.refused);
    const notes = r.later ? [`not finished yet (${r.later}); yCal goes on with it by itself`] : [];
    const text = `${opts.dryRun ? 'DRY RUN — nothing changed\n' : ''}${[...r.lines, ...notes].join('\n')}\n`;
    if (opts.dryRun) return { ok: true, text, second: ev.id };
    rlog(`split(${seg.eventId}) at ${Math.round(opts.cutSec)} s into ${ev.id}${r.later ? ` — not finished yet: ${r.later}` : ''}`);
    // The parts are not all in place: their work begins when they are.
    if (r.record.state === 'moving') return { ok: true, text, second: ev.id, notes };
    // Neither row is of what is there now.
    recordings.delete(seg.eventId);
    const second = path.join(dir, `${r.record.second.key}.m4a`);
    recordings.set(ev.id, { eventId: ev.id, title: ev.title, state: 'processing', startedAt: r.record.second.startedAt, endsAt: Number.isFinite(endsAt) ? endsAt : undefined, audioFile: second, accountId: intoAccount });
    pushStatus();
    void retryPendingSummaries();
    // Not `explicit`: another Mac's longer note of that meeting, uploaded meanwhile, is not replaced.
    void postProcess(ev.id, second, ev.title, intoAccount);
    return { ok: true, text, second: ev.id, notes };
  } catch (e) {
    return no(e instanceof Error ? e.message : String(e));
  } finally { splitting = false; goOnWithSplitsSoon(); }
}

/** The note page's proposal to cut this recording, while it could still be done. */
export function splitHintOf(audioFile: string): { eventId: string; title: string; cutSec: number; untilSec?: number } | null {
  const h = readHint(audioFile);
  if (!h || h.dismissed) return null;
  const dir = path.dirname(audioFile), seg = loadSegments(dir).find((s) => s.audioFile === audioFile);
  if (!seg || whyNotSplit(dir, seg, h, splitBusy)) return null;
  return { eventId: h.eventId, title: h.title, cutSec: h.cutSec ?? h.quietSec, ...(h.untilSec !== undefined ? { untilSec: h.untilSec } : {}) };
}
export function dismissSplitHint(eventId: string): void {
  for (const s of loadSegments(recordingsDir())) if (s.eventId === eventId) dismissHint(s.audioFile);
}

/** `ycal recordings unsplit`: the one recording again, as it was. The second meeting's note goes from Drive first. */
export async function unsplitRecordingCli(id: string, opts: { dryRun: boolean; force?: boolean }): Promise<{ ok: boolean; text: string; edited?: string[]; notes?: string[] }> {
  const dir = recordingsDir();
  const ask = (): ReturnType<typeof planUnsplit> => planUnsplit(dir, id, { notes: notesPort, busy: splitBusy }, opts.force);
  const p = ask();
  if (!p.ok) return { ok: false, text: `REFUSED: ${p.refused}\n`, ...(p.edited ? { edited: p.edited } : {}) };
  if (opts.dryRun) return { ok: true, text: `DRY RUN — nothing changed\n${p.lines.join('\n')}\n` };
  if (splitting) return { ok: false, text: 'REFUSED: a recording is being split — try again when it is done\n' };
  splitting = true;
  const { record: r } = p, second = path.join(dir, `${r.second.key}.m4a`);
  unmerging.add(r.eventId); unmerging.add(r.second.eventId);   // the retry of pending uploads leaves both alone meanwhile
  try {
    // Every file there of either meeting must be one this split put there.
    const ledger = splitLedger(dir, r.key), ours: Array<{ now: ArchivedNow; files: ArchivedFile[] }> = [], foreign: string[] = [];
    for (const account of intoDrive.accountIds()) {
      for (const [ev, title] of [[r.eventId, r.title], [r.second.eventId, r.second.title]]) {
        const now = await archivedNow(ev, account), there = await filesIn(ev, now);
        foreign.push(...there.filter((f) => !ledger?.has(f.md5)).map((f) => `${f.what} of "${title}" (${listAccounts().find((a) => a.id === account)?.email ?? account})`));
        if (ev === r.second.eventId && now && there.length) ours.push({ now, files: there });
      }
    }
    if (foreign.length) return { ok: false, text: `REFUSED: Drive holds files this split did not put there, and an undo could take them: ${foreign.join(', ')}. Nothing was touched, here or there; the recording as it was before is in ${path.join(dir, ORIGINALS, r.key)}\n` };
    const here = new Set(fs.existsSync(second) ? [await md5OfFile(second)] : []);
    for (const { now, files } of ours) {
      // Owed again before it goes: should the undo not come about, it goes back up. A finished undo takes the mark along.
      if (fs.existsSync(second)) markUploadPending(artifactsInputFor(second, { eventId: r.second.eventId, title: r.second.title, accountId: now.accountId }), 'undoing a split began removing its Drive note');
      await keepCopies(files, path.join(dir, ORIGINALS, r.key, `from-drive-${Date.now()}`), here);
      const gone = await removeArchived(r.second.eventId, now, new Set(files.map((f) => f.id)));
      if (gone.changed || gone.error) throw new Error(gone.changed ? `the note of "${r.second.title}" on Drive changed meanwhile` : `Drive stopped answering (${gone.error})`);
    }
    const again = ask();
    if (!again.ok) return { ok: false, text: `REFUSED: ${again.refused}\n`, ...(again.edited ? { edited: again.edited } : {}) };
    const extra: string[] = [];
    // Voices are kept by event and label: the second's are of no transcript now, the first's only if its labels are the original's.
    const voices = [r.second.eventId, ...(relabelled(dir, again.record) ? [r.eventId] : [])];
    try { unsplitRecording(dir, again.record, notesPort, Date.now(), voices); } catch (e) {
      if (!splitRecords(dir).some((x) => x.key === r.key && x.state === 'undoing')) throw e;
      extra.push(`not finished yet (${e instanceof Error ? e.message : String(e)}); yCal goes on with it by itself`);
    }
    forgetVoices(voices);
    recordings.delete(r.eventId); recordings.delete(r.second.eventId);
    pushStatus();
    rlog(`unsplit(${r.eventId}): one recording again`);
    return { ok: true, text: `${[...p.lines, ...extra].join('\n')}\n`, notes: extra };
  } catch (e) {
    return { ok: false, text: `REFUSED: ${e instanceof Error ? e.message : String(e)} — nothing was undone on this Mac\n` };
  } finally {
    unmerging.delete(r.eventId); unmerging.delete(r.second.eventId); splitting = false;
    goOnWithSplitsSoon();
    void retryPendingUploads();
  }
}

/**
 * `ycal recordings unmerge <primary-id> [--dry-run] [--force]` (cli.ts), and
 * the app's Unmerge. `edited` = refused because the merged note was edited
 * since the merge; `force` goes ahead and keeps a copy of those edits.
 */
export async function unmergeRecordingCli(primaryId: string, opts: { dryRun: boolean; force?: boolean }): Promise<{ text: string; ok: boolean; edited?: string[]; unmerged?: boolean; notes?: string[] }> {
  // Not while a take of it is in the pipeline or its merged summary runs, nor (onItsWay) while its note is on its way up.
  const isBusy = (): string[] => unmergeBusy(recordingsDir(), primaryId, [...recordings.values()], mergeSummariesInFlight);
  const refuse = (busy: string[]): { ok: false; text: string } => ({ ok: false, text: `still recording / processing: ${busy.join(', ')} — try again when it is done\n` });
  if (!opts.dryRun && isBusy().length > 0) return refuse(isBusy());
  const undo = (dryRun: boolean): ReturnType<typeof unmergeSegments> => unmergeSegments(recordingsDir(), primaryId, { dryRun, force: opts.force, intents: intentsPort, notes: notesPort });
  // What it would do, first: a refusal comes before anything is touched, and
  // the note on Drive goes before the files here — a Drive that can't be
  // asked leaves everything as it was.
  let plan = undo(true);
  let text = opts.dryRun ? 'DRY RUN — nothing changed\n' : '';
  // What is left for the user to know once it is unmerged.
  const notes: string[] = [];
  if (!plan.ok) return { ok: false, text: `${text}REFUSED: ${plan.refused}\n`, ...(plan.edited ? { edited: plan.edited } : {}) };
  if (opts.dryRun) return { ok: true, text: text + plan.lines.join('\n') + '\n' };
  const { dropArchive, into } = plan;
  const primary = plan.primary!;
  const onItsWay = (): boolean => (uploadsRunning.get(primary.eventId) ?? 0) > 0;
  const uploading = { ok: false, text: 'its note is being uploaded to Drive — try again when it is done\n' };
  if (onItsWay()) return uploading;
  if (unmerging.has(primary.eventId)) return { ok: false, text: 'it is being unmerged already\n' };
  unmerging.add(primary.eventId);   // the retry of pending uploads leaves this event alone meanwhile
  try {
    if (dropArchive) {
      // Still merged here until the files below change: a note taken off Drive
      // (all of it, or part) is owed again until then, and goes back up by
      // itself if this stops. Not when Drive holds another recording's.
      const drive = await removeMergedArchive(dropArchive, intoDrive, { hostname: os.hostname(), deviceId: peekDeviceId() }, plan.mergedTranscript ?? null, (accountId, modifiedAt) => {
        noteRemoving(primary.base, accountId, modifiedAt);
        markUploadPending(artifactsInputFor(primary.audioFile, { eventId: primary.eventId, title: primary.title, accountId }), 'an unmerge began removing its Drive note');
      }, removingFrom(primary.base));
      rlog(`unmerge(cli) ${primaryId}: ${drive.line}`);
      if (!drive.ok) {
        // Part of the note may be gone: the other Macs show the recordings until
        // it is back.
        void syncMergeMarks();
        return { ok: false, text: `REFUSED: ${drive.line}\n` };
      }
      text += `${drive.line}\n`;
      if (drive.kept) notes.push('Drive holds another note for this event (not the merged one). It was left as it is.');
      if (isBusy().length > 0) return refuse(isBusy());
      if (onItsWay()) return uploading;
    }
    plan = undo(false);
    if (!plan.ok) return { ok: false, text: `${text}REFUSED: ${plan.refused}\n`, ...(plan.edited ? { edited: plan.edited } : {}) };
    text += plan.lines.join('\n') + '\n';
    rlog(`unmerge(cli) ${primaryId}: ${plan.lines.length} step(s)`);
    void syncMergeMarks();   // the other Macs show the recordings again
    // An --into merge, and the event was recorded here too: that recording's
    // note takes the merged one's place on Drive (kept pending when it can't
    // go up now; not forced, so a longer one there stays).
    const took = plan.own ? await uploadPending(plan.own.audioFile) : [];
    if (into && !dropArchive && !took.length) {
      notes.push('The merged note stays on Drive, so it is still listed. Delete it there if you no longer want it.');
    }
  } finally { unmerging.delete(primary.eventId); }
  if (plan.resummarize) {
    try {
      await resummarizeRecording(plan.resummarize.eventId, plan.resummarize.audioFile, plan.resummarize.title, readUploadPending(plan.resummarize.audioFile)?.accountId ?? undefined, notesPort.overlay(plan.resummarize.eventId)?.reprocessContext, true);
      const st = recordings.get(plan.resummarize.eventId);
      if (st?.state === 'failed') throw new Error(st.error ?? 'summary failed');
      text += 'summary of the restored recording done\n';
    } catch (e) {
      text += `re-summarize failed: ${e instanceof Error ? e.message : String(e)}\n`;
      notes.push('One recording has no summary of its own yet: making it failed and is tried again later.');
      return { ok: false, text, unmerged: true, notes };
    }
  }
  if (plan.reupload) {
    // The recording this event's note is about again (no claude run): it
    // replaces the merged one on Drive, as the re-summarize upload did.
    const kinds = await uploadPending(plan.reupload.audioFile);
    text += kinds.length > 0 ? `restored note uploaded (${kinds.join(', ')})\n` : 'restored note not uploaded yet — kept pending, retried later (see recorder.log)\n';
    if (kinds.length === 0) notes.push('The recording\'s own note could not be uploaded yet. Until it is, other Macs still see the merged one.');
  }
  return { ok: true, text, unmerged: true, notes };
}

// One run at a time; asked for during a run, it runs once more. A Mac with
// no merge asks Drive nothing, unless a mark of its own is still to be taken
// away (`mergeSyncOwed`: the last run could not reach every account).
const MERGE_SYNC_MS = 10 * 60_000;
let mergeSyncTimer: ReturnType<typeof setInterval> | null = null;
let mergeSyncOwed = false;
let mergeSyncRun: Promise<void> | null = null;
let mergeSyncAgain = false;
export function syncMergeMarks(): Promise<void> {
  if (mergeSyncRun) { mergeSyncAgain = true; return mergeSyncRun; }
  mergeSyncRun = (async () => {
    do {
      mergeSyncAgain = false;
      mergeSyncOwed = true;
      const r = await syncMerges({
        drive: syncDrive, deviceId: getDeviceId(), hostname: os.hostname().replace(/\.local$/, ''), log: rlog, now: Date.now,
        merges: () => localMerges(recordingsDir()), transcriptName: archivedTranscriptName,
      });
      mergeSyncOwed = r.unreachable > 0;
    } while (mergeSyncAgain);
  })().catch((e) => { rlog('merge sync failed — tried again later:', e); }).finally(() => { mergeSyncRun = null; });
  return mergeSyncRun;
}

// A merged note is about to go up (markGoingUp). A run of syncMerges that read
// this Mac's merges before the upload was marked pending could still write
// `ready` after it: that one ends first.
async function sayGoingUp(eventId: string, audioFile: string, accountId: string): Promise<void> {
  if (isAdHocId(eventId)) return;   // an id only this Mac made: nobody else uploads to it
  const m = localMerges(recordingsDir()).find((x) => x.eventId === eventId && x.mergeId.startsWith(`${path.basename(audioFile, '.m4a')}@`));
  if (!m) return;
  while (mergeSyncRun) await mergeSyncRun;
  await markGoingUp(m, accountId, { drive: syncDrive, deviceId: getDeviceId(), hostname: os.hostname().replace(/\.local$/, ''), now: Date.now });
}

/** The Mac whose merged note that account holds for the event, when another one made it, told by the note itself. Throws when it can't be asked. */
export async function mergedNoteThere(eventId: string, accountId: string, audioFile: string): Promise<string | null> {
  let audioBytes: number | undefined;
  try { audioBytes = fs.statSync(audioFile).size; } catch { /* its transcripts tell */ }
  const other = await otherMacsMergedNote(eventId, accountId, { audioBytes, transcripts: ownTranscripts(audioFile) });
  return other && (other.hostname?.replace(/\.local$/, '') || 'another Mac');
}

/** The Mac whose merged note Drive has for this event, when that is another one: only there can it be unmerged. */
export async function mergedOnAnotherMac(eventId: string): Promise<string | null> {
  for (const accountId of syncDrive.accountIds()) {
    const mark = await mergedNoteOfAnother(eventId, accountId, { drive: syncDrive, deviceId: peekDeviceId(), now: Date.now, transcriptName: archivedTranscriptName }).catch(() => null);
    if (mark) return mark.hostname || 'another Mac';
  }
  return null;
}

async function postProcess(
  eventId: string,
  audioFile: string,
  title: string,
  accountId: string | undefined,
  summaryOnly = false,
  extraContext?: string,
  // The user picked this file (Reprocess / Re-summarize): its upload may
  // replace a bigger archived take.
  explicit = false,
  // An automatic summary retry (retryPendingSummaries). Nobody asked for
  // it, so it says nothing: no "re-summarizing", no "notes ready", no
  // "transcription failed" five times over for one expired login. It logs,
  // and noteSummaryFailure notifies once if the last attempt fails.
  background = false,
  // The summary a merge (summarizeMerge) or an unmerge needs, not one the user
  // pressed for: `explicit` too, but nobody asked to replace another Mac's note.
  mergeRun = false,
): Promise<void> {
  // Its transcript is read before anything is made of it. Not when the user
  // asked for one all the same.
  const check = summaryOnly || explicit ? undefined : letThrough.get(audioFile);
  // Here, not where a recording is stopped: one that a quit cut off comes by here, too.
  if (!summaryOnly) void refineHint(audioFile, buildScriptEnv()).catch((e) => rlog(`split hint(${eventId}) not refined: ${e instanceof Error ? e.message : String(e)}`));
  letThrough.delete(audioFile);
  // A background summary retry leaves no post-pending marker: its
  // summary-pending marker already guarantees another try, and a resume at
  // the next launch would run it as a foreground job, notifications and all.
  if (!background) {
    try {
      fs.writeFileSync(postPendingPath(audioFile), JSON.stringify({ eventId, title, accountId: accountId ?? null, summaryOnly, explicit, mergeRun, ...(check ? { letThrough: check } : {}) }));
    } catch (e) {
      console.error('[yCal recorder] failed to write post-pending marker', e);
    }
  }
  if (postProcessQueue.pending > 0) {
    rlog(`postProcess(${eventId}) queued behind ${postProcessQueue.pending} running/waiting`);
  }
  // Glossary runtime files (whisper prompt + transcript substitutions)
  // and the dynamic claude-prompt file all need cleanup AFTER the
  // script returns, regardless of success or failure. Stash here so
  // the finally block can hit them all.
  let glossaryRuntime: ReturnType<typeof buildRuntimeFiles> | null = null;
  let promptFile: string | undefined;
  // Re-process of a merge record: the rebuilt merge (rebuildMergeAfterReprocess).
  let reprocessedMerge: MergePlan | null = null;
  // User-supplied context (Notes view → "Reprocess with context"). Written
  // next to the audio so post-meet.sh can fold it into the summary prompt's
  // __CONTEXT__ block. Persisted (not temp) so a later re-run reuses it
  // even if the user didn't re-type it; overwritten/cleared each run to
  // match the latest overlay value.
  const extraContextFile = `${audioFile.replace(/\.m4a$/, '')}.extra-context.txt`;
  try {
    const trimmed = (extraContext ?? '').trim();
    if (trimmed) fs.writeFileSync(extraContextFile, trimmed);
    else if (fs.existsSync(extraContextFile)) fs.unlinkSync(extraContextFile);
  } catch (e) {
    console.error('[yCal recorder] failed to write extra-context file', e);
  }
  try {
    const scripted = await postProcessQueue.run(async () => {
      // 記住講者的聲音: the library snapshot handed to post-meet.sh (temp),
      // and the sidecar it leaves next to the audio. Both only exist when the
      // setting is on; with it off neither path below runs.
      let voiceLibraryFile: string | null = null;
      let intentsBlockFile: string | null = null;
      let systemAudioFile: string | null = null;
      let transcribeCopy: { file: string; cuts: Array<{ start: number; end: number }> } | null = null;
      let realTimesFile: string | null = null;
      let packets: PacketTimes | null = null;
      let scriptStartedAt = 0;
      let scriptOk = false;
      let invented = false;
      const voicesSidecar = `${audioFile.replace(/\.m4a$/, '')}.voices.json`;
      let voiceprintOn = false;
      try {
        if (!background) notify(summaryOnly ? 'yCal · re-summarizing' : 'yCal · transcribing', title);
        // Resolve the effective glossary (global ∪ per-event) for this
        // recording and materialise the three sidecar files post-meet.sh
        // can consume. Empty glossary → buildRuntimeFiles returns nulls
        // and the script's env-gated paths short-circuit.
        const glossaryEntries = getEffectiveEntries(eventId);
        glossaryRuntime = buildRuntimeFiles(glossaryEntries);

        // Build the Claude summary prompt: user's custom template (or the
        // default), with a glossary block appended when entries exist.
        // Always write a prompt file when glossary entries exist, so the
        // post-meet.sh script picks up the augmented version — otherwise
        // its built-in heredoc would not include the glossary block.
        const customRaw = (getUiSettings().recordingSummaryPrompt ?? '').trim();
        const baseTemplate = customRaw || DEFAULT_SUMMARY_PROMPT;
        const finalPrompt = applyGlossaryToSummaryPrompt(baseTemplate, glossaryEntries);
        if (customRaw || glossaryEntries.length > 0) {
          promptFile = `${audioFile.replace(/\.m4a$/, '')}.summary.prompt.txt`;
          try {
            fs.writeFileSync(promptFile, finalPrompt);
          } catch (e) {
            console.error('[yCal recorder] failed to write prompt file', e);
            promptFile = undefined;
          }
        }
        // Resolve the user's currently-selected whisper model (defaults to
        // large-v3-turbo) and hand it to post-meet.sh via env. The script's
        // YCAL_WHISPER_MODEL fallback to the legacy hard-coded path still
        // works for users mid-upgrade who haven't downloaded the new model
        // yet — they just keep transcribing with whatever's at the old
        // path.
        const modelPath = getActiveModelPath();
        const envExtras: NodeJS.ProcessEnv = {};
        if (promptFile) envExtras.YCAL_SUMMARY_PROMPT = promptFile;
        if (fs.existsSync(modelPath)) envExtras.YCAL_WHISPER_MODEL = modelPath;
        if (glossaryRuntime.whisperPromptFile) {
          envExtras.YCAL_WHISPER_PROMPT = glossaryRuntime.whisperPromptFile;
        }
        if (glossaryRuntime.filterFile) {
          envExtras.YCAL_TRANSCRIPT_FILTER = glossaryRuntime.filterFile;
        }
        if (summaryOnly) envExtras.YCAL_SUMMARY_ONLY = '1';
        // A take made from the event's Meet recording (src/main/meetImport.ts)
        // holds the whole call mixed on the left channel and digital silence
        // on the right: nobody in it is "Me", so it is read as a room —
        // everyone diarized as SPKn, the owner's voiceprint naming the user.
        // Forced, not guessed: the guess would land on room anyway, but a
        // forced mode is never "corrected" back to remote.
        if (isMeetImportTake(audioFile)) envExtras.YCAL_SPEAKER_MODE = 'room';
        // When its packets were really recorded. A time that can't be right
        // moves nothing, not one line: the transcript keeps whisper's own, and
        // no silence is looked for by the file's times either.
        packets = summaryOnly ? null : await probePacketTimes(audioFile, buildScriptEnv());
        const times = packets && timeMap(packets);
        if (times?.implausible) rlog(`postProcess(${eventId}) some of its packet times can't be right — the transcript's times stay as whisper gave them, no line is moved, no silence cut`);
        // Long silent stretches are cut from what whisper hears (B').
        // Opt-in (recorderContinuous.gapCut, default off): off, nothing below
        // runs and post-meet.sh decodes the recording as in 0.8.62.
        if (!times?.implausible) transcribeCopy = (await gateGapCut(getUiSettings().recorderContinuous, summaryOnly,
          () => prepareTranscribeCopy(eventId, audioFile))) ?? null;
        if (transcribeCopy) envExtras.YCAL_TRANSCRIBE_AUDIO = transcribeCopy.file;
        // A recording with holes in it (up to 0.8.80): whisper's times are of
        // the sound with the holes closed up. Its transcript gets the
        // recording's times before anything reads it. No holes → no file,
        // nothing changes. A gap-cut copy has a clock of its own: gapCutFiles.ts.
        if (!summaryOnly) {
          const table = times && !transcribeCopy ? secondsTable(times) : null;
          if (table) {
            realTimesFile = `${audioFile.replace(/\.m4a$/, '')}.real-times.txt`;
            fs.writeFileSync(realTimesFile, table);
            envExtras.YCAL_REAL_TIMES = realTimesFile;
            rlog(`postProcess(${eventId}) the recording has holes in it — transcript times moved to the recording's`);
          }
        }
        // Stretches where only the microphone, or only system audio, was
        // recorded: marked in the transcript and above the note. None → no
        // file, nothing changes.
        const missing = summaryOnly ? null : audioGapsOf(audioFile);
        if (missing) {
          systemAudioFile = `${audioFile.replace(/\.m4a$/, '')}.system-audio.txt`;
          fs.writeFileSync(systemAudioFile, systemAudioMarks(missing.gaps, missing.startedAt, -new Date().getTimezoneOffset(), transcribeCopy?.cuts, missing.micGaps));
          envExtras.YCAL_SYSTEM_AUDIO_GAPS = systemAudioFile;
        }
        // Intents: the user's intent list for the summary to guess from
        // (same claude call, no extra one). Only when intents exist — with
        // none, no file and the prompt is unchanged.
        try {
          // Already filed before summarizing (event entry, or the series rule
          // via the Google instance id) → the prompt says so. Only used when
          // an intent carries a goal / description; otherwise the block is
          // the 0.8.60 one byte for byte.
          const block = intentPromptBlockForEvent(getIntentState(), eventId);
          if (block) {
            intentsBlockFile = `${audioFile.replace(/\.m4a$/, '')}.intents.txt`;
            fs.writeFileSync(intentsBlockFile, block);
            envExtras.YCAL_INTENTS_BLOCK = intentsBlockFile;
          }
        } catch (e) {
          console.error('[yCal recorder] intents block skipped', e);
          intentsBlockFile = null;
        }
        // Hand the user's extra context to post-meet.sh; it's appended to the
        // __CONTEXT__ block fed to claude. Only set when there's content on disk.
        if (fs.existsSync(extraContextFile) && fs.statSync(extraContextFile).size > 0) {
          envExtras.YCAL_EXTRA_CONTEXT = extraContextFile;
        }
        // Speaker diarization toggle. When the user has enabled it in
        // Settings → Recording AND the venv is ready, hand post-meet.sh
        // everything it needs to splice [SPK1]/[SPK2]/… labels into the
        // [Other] segments of the merged transcript. No HF token: the
        // Nemotron model is not gated (a stored pyannote-era token is simply
        // not passed on). Enabled but venv not ready — never set up, or a
        // stale pre-Nemotron venv — skips diarization with a warning below
        // instead of running the old stack or keeping [Me]/[Other] silently.
        const diarizeCfg = getUiSettings().recorderDiarize;
        let diarizeWarning: string | undefined;
        if (diarizeCfg?.enabled) {
          // Tells post-meet.sh the toggle is on even when the venv is not ready,
          // so it records "skipped:venv-not-ready" rather than "disabled".
          envExtras.YCAL_DIARIZE_REQUESTED = '1';
          if (isDiarizeVenvReady()) {
            envExtras.YCAL_DIARIZE_ENABLED = '1';
            envExtras.YCAL_DIARIZE_PY = DIARIZE_PY;
            envExtras.YCAL_DIARIZE_VENV_PY = getDiarizeVenvPython();
          } else if (!summaryOnly) {
            diarizeWarning = 'Speaker separation skipped — the diarization environment is missing or outdated. Run “Setup / Upgrade diarize venv” in Settings → Recording, then Reprocess.';
          }
        }
        // A merged recording's labels are per segment (S2·SPK1): the
        // primary's own voice / manual names (keyed by its plain SPKn) must
        // not reach the summary prompt, where they could be read onto other
        // segments' labels.
        const mergedRecord = summaryOnly && isMergedRecord(audioFile);
        // A merge that kept hand edits: the summary reads the corrected
        // transcript, the confirmed names and the parts' edited notes.
        // Any other note: only when the user added a speaker to it.
        const stem = audioFile.replace(/\.m4a$/, '');
        const mergeInput = (mergedRecord ? prepareMergedSummary(stem, notesPort) : null) ?? (summaryOnly ? prepareEditedSummary(stem, eventId, notesPort, rlog) : null);
        if (mergeInput) {
          envExtras.YCAL_SUMMARY_TRANSCRIPT = mergeInput.transcript;
          envExtras.YCAL_SUMMARY_HAND_LINES = mergeInput.handLines;
          envExtras.YCAL_MERGE_CONTEXT = mergeInput.context;
        }
        if (mergedRecord) rlog(`postProcess(${eventId}) merged transcript — voiceprint names left out of the summary prompt`);
        if (envExtras.YCAL_DIARIZE_ENABLED === '1' && isVoiceprintEnabled()) {
          if (mergedRecord) {
            // nothing: no fixed names for a merged transcript
          } else if (summaryOnly) {
            // No diarization in a summary-only run: rebuild the fixed names
            // (manual first, then voice) for the prompt from the synced store.
            const manual = getNotesOverlayFile().notes[eventId]?.speakerNames ?? {};
            if (writeSummaryVoicesFile(eventId, voicesSidecar, manual)) {
              envExtras.YCAL_VOICEPRINT = '1';
              voiceprintOn = true;
            }
          } else {
            voiceLibraryFile = writeLibrarySnapshot();
            if (voiceLibraryFile) {
              envExtras.YCAL_VOICEPRINT = '1';
              envExtras.YCAL_VOICE_LIBRARY = voiceLibraryFile;
              if (getUiSettings().recorderRoomSpeakers?.enabled !== false) envExtras.YCAL_ROOM_SPEAKERS = '1';
              if (getUiSettings().recorderRelabelPlayback?.enabled === true) envExtras.YCAL_RELABEL_PLAYBACK = '1';
              voiceprintOn = true;
            }
          }
        }
        const postTimeoutMs = postProcessTimeoutMs(audioFile);
        rlog(`postProcess(${eventId}) timeoutMin=${Math.round(postTimeoutMs / 60_000)} summaryOnly=${summaryOnly} audioBytes=${(() => { try { return fs.statSync(audioFile).size; } catch { return 0; } })()}`);
        scriptStartedAt = Date.now();
        const run = (extras: NodeJS.ProcessEnv): Promise<string> => execScript([POST_SH, audioFile, title], {
          timeoutMs: postTimeoutMs,
          envExtras: Object.keys(extras).length > 0 ? extras : undefined,
          cwd: path.dirname(audioFile),
        });
        if (check) {
          // Transcribed first, read, and only then summarized. A run that
          // failed may have left a transcript too, which would be uploaded.
          let failure: unknown = null;
          try { await run({ ...envExtras, YCAL_TRANSCRIPT_ONLY: '1' }); } catch (e) { failure = e ?? new Error('post-meet.sh failed'); }
          const r = repeatedIn(audioFile, check.on);
          const share = `${r.times} of ${r.lines} lines (${r.lines ? Math.round((100 * r.times) / r.lines) : 0}%) on the ${check.on} channel are the same`;
          const beside = isOneLine(r) ? ` (beside them ${r.beside.once} of ${r.beside.lines} lines are words said once)` : '';
          if (isInvented(r)) {
            rlog(`inventedText(${eventId}) ${share} → no summary, no upload${beside}`);
            invented = true;
            // All of it before the post-pending marker goes: a quit in here
            // has it transcribed and read again, never forgotten.
            fs.renameSync(audioFile.replace(/\.m4a$/, '.transcript.txt'), inventedTranscriptPath(audioFile));
            setAside(recordings.get(eventId), audioFile, { ranSec: check.ranSec, heardSec: check.heardSec, repeated: { times: r.times, lines: r.lines } },
              `The transcript was the same line over and over (${r.times} of ${r.lines}), as noise gives. Audio file kept at ${audioFile}.`,
              'yCal · nothing usable in the recording', `${title || 'meeting'} — the transcript was the same line over and over, so there is no note. File kept locally, not uploaded.`);
            return null;
          }
          rlog(`inventedText(${eventId}) ${share} → ${failure ? 'the run failed' : 'summarizing'}${beside}`);
          if (failure) throw failure;
        }
        // The word list was applied to that transcript; twice could change it again.
        const { YCAL_TRANSCRIPT_FILTER: _applied, ...rest } = envExtras;
        const stdout = await run(check ? { ...rest, YCAL_SUMMARY_ONLY: '1' } : envExtras);
        scriptOk = true;
        return { stdout, envExtras, diarizeWarning };
      } finally {
        if (summaryOnly) clearMergedSummaryInput(audioFile.replace(/\.m4a$/, ''));
        // Gap cut: back onto the recording's own timeline, with a [gap …]
        // per cut — also when the summary step failed after transcribing,
        // before the failure path uploads the transcript (gapCutFiles.ts).
        if (transcribeCopy && scriptStartedAt > 0) {
          try {
            remapCutTranscriptFile(audioFile, transcribeCopy.cuts, { since: scriptStartedAt,
              startedAtMs: resolveOriginalStartedAt(eventId, audioFile), tzOffsetMin: -new Date().getTimezoneOffset(), packets });
          } catch (e) { rlog(`gapCut(${eventId}) remap failed: ${e instanceof Error ? e.message : String(e)}`); }
        }
        // Re-process of a merge record (D): the fresh transcription is the
        // primary's own again; the merge is rebuilt around it — also when
        // the summary step failed (recordingMerge.ts#rebuildMergeAfterReprocess).
        if (!summaryOnly && scriptStartedAt > 0) {
          try {
            const overlayNotes = getNotesOverlayFile().notes as unknown as Record<string, Record<string, unknown>>;
            reprocessedMerge = rebuildMergeAfterReprocess(audioFile, { since: scriptStartedAt, summaryOk: scriptOk, overlayNotes });
            if (reprocessedMerge) {
              rlog(`postProcess(${eventId}) re-processed a merge record — ${reprocessedMerge.written ? `merged transcript of ${reprocessedMerge.segments.length} segments rebuilt` : `not rebuilt: ${reprocessedMerge.refused}`}`);
              // The primary itself re-processed: rebuilt anyway (as any
              // re-processed note, its transcript changed) — say that its
              // per-line edits may now sit on other lines.
              const lineEdits = reprocessedMerge.written && reprocessedMerge.primary?.base === audioFile.replace(/\.m4a$/, '')
                ? perLineEdits(overlayNotes[reprocessedMerge.primary.eventId]) : [];
              if (lineEdits.length > 0) rlog(`postProcess(${eventId}) merged note ${reprocessedMerge.primary!.eventId} has per-line edits (${lineEdits.join(', ')}) — after this re-process they may sit on other lines`);
            }
          } catch (e) { rlog(`postProcess(${eventId}) merge rebuild after re-process failed: ${e instanceof Error ? e.message : String(e)}`); }
        }
        if (!background) { try { fs.unlinkSync(postPendingPath(audioFile)); } catch { /* */ } }
        if (transcribeCopy) { try { fs.unlinkSync(transcribeCopy.file); } catch { /* */ } }
        if (voiceLibraryFile) { try { fs.unlinkSync(voiceLibraryFile); } catch { /* */ } }
        if (intentsBlockFile) { try { fs.unlinkSync(intentsBlockFile); } catch { /* */ } }
        if (systemAudioFile) { try { fs.unlinkSync(systemAudioFile); } catch { /* */ } }
        if (realTimesFile) { try { fs.unlinkSync(realTimesFile); } catch { /* */ } }
        if (voiceprintOn) {
          try {
            // Vectors from diarization are moved into meeting-voices.json
            // (the sidecar is then deleted) even if the summary step failed
            // afterwards; a summary-only run's matches-only copy is dropped.
            // Nobody's voice is learned from noise.
            if (summaryOnly || invented) fs.rmSync(voicesSidecar, { force: true });
            else ingestVoicesSidecar(eventId, voicesSidecar, resolveOriginalStartedAt(eventId, audioFile) ?? Date.now());
          } catch (e) {
            rlog(`postProcess(${eventId}) voiceprint ingest failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
    });
    if (!scripted) return;   // set aside
    const { stdout, envExtras } = scripted;
    let diarizeWarning = scripted.diarizeWarning;
    const summary = stdout.trim() || audioFile.replace(/\.m4a$/, '.summary.md');
    const transcript = audioFile.replace(/\.m4a$/, '.transcript.txt');
    // The summary step succeeded: nothing left for retryPendingSummaries.
    clearSummaryPending(audioFile);
    if (summaryOnly && markMergeSummarizedIfMerged(audioFile.replace(/\.m4a$/, ''))) finishMergedSummary(audioFile.replace(/\.m4a$/, ''), notesPort);
    try {
      const settled = settleSplitEdits(recordingsDir(), audioFile, notesPort);
      if (settled) rlog(settled.line);
      if (settled?.tell) notify('yCal · some corrections are not in the note', settled.tell);
    } catch (e) { rlog(`split: note edits of ${path.basename(audioFile)} not carried: ${e instanceof Error ? e.message : String(e)}`); }
    // Transcribed all the same: that transcript is the one now.
    if (fs.existsSync(transcript)) fs.rmSync(inventedTranscriptPath(audioFile), { force: true });
    const status = recordings.get(eventId);
    if (status) {
      status.state = 'uploading';
      status.summaryFile = summary;
      if (fs.existsSync(transcript)) status.transcriptFile = transcript;
      pushStatus();
    }

    // A re-processed merge record: the merged summary run (below, in
    // finally) uploads the merged transcript with the merged summary — not
    // now, beside a summary of this segment alone.
    // A member held for the merged note's per-line edits: not uploaded at
    // all — Drive and the other Macs keep the merged note (heldForEdits).
    const nowFollow = reprocessFollowUp(reprocessedMerge as MergePlan | null, audioFile);
    if (nowFollow.heldForEdits) {
      rlog(`postProcess(${eventId}) re-processed segment not uploaded — merged note ${(reprocessedMerge as MergePlan | null)?.primary?.eventId} keeps its per-line edits on Drive`);
      notify('yCal · merged note kept',
        `${title || 'Meeting'} — this part was transcribed again, but the merged note has edits on its transcript lines, so it was left as it is. To take in the new transcription, run \`ycal recordings unmerge\` and merge again.`);
    }
    const uploadedKinds = nowFollow.uploadNow ? await uploadArtifacts({
      eventId,
      title,
      accountId,
      audioFile,
      transcriptFile: fs.existsSync(transcript) ? transcript : null,
      summaryFile: fs.existsSync(summary) ? summary : null,
      startedAt: status?.startedAt ?? Date.now(),
      endsAt: status?.endsAt,
      force: explicit,
      mergeRun,
    }) : [];

    // Quiet-failure guard: if speaker separation was requested but the
    // transcript came back with no [SPKn] labels, diarization fell over
    // (model download failed, OOM, …) and post-meet.sh silently
    // kept [Me]/[Other]. The recording is still fine, so surface a warning
    // rather than a failure — otherwise the user just wonders why everyone
    // is "Other".
    if (envExtras.YCAL_DIARIZE_ENABLED === '1' && fs.existsSync(transcript)) {
      try {
        if (!/\]\s*SPK\d/i.test(fs.readFileSync(transcript, 'utf-8'))) {
          diarizeWarning = 'Speaker separation produced no labels — diarization may have failed. Re-run “Setup Diarization” in Settings → Recording.';
        }
      } catch { /* ignore */ }
    }

    const finalStatus = recordings.get(eventId);
    if (finalStatus) {
      finalStatus.state = 'done';
      finalStatus.uploadedKinds = uploadedKinds;
      if (diarizeWarning) finalStatus.warning = diarizeWarning;
      pushStatus();
    }
    if (!nowFollow.heldForEdits) {
      for (const fn of noteReadyListeners) { try { fn(eventId); } catch (e) { console.error('[yCal recorder] note-ready listener failed', e); } }
    }
    // D. A freshly transcribed take of a Meet that was split: join it with
    // its neighbours (one merged transcript + one summary-only run). Not
    // after a Re-summarize / Reprocess / background retry — a merge's own
    // summary run must not trigger another merge.
    // Opt-in (recorderContinuous.autoMerge, default off).
    if (!summaryOnly && !explicit && !background) gateAutoMerge(getUiSettings().recorderContinuous, () => autoMergeAfter(eventId, audioFile));
    const beside = !background && !summaryOnly ? takeBesideMerge(audioFile) : null;
    if (!background) {
      const n = new Notification(beside ? {
        title: beside.blocked ? 'yCal · recorded, kept beside the merged note' : 'yCal · recorded, not in the merged note yet',
        body: beside.blocked ? `${title || 'Meeting'} — it can’t be added to the note (${beside.blocked}). It stays on this Mac.`
          : `${title || 'Meeting'} — open its note and choose “Add to this note”.`,
      } : {
        title: 'yCal · meeting notes ready',
        body: title,
      });
      n.on('click', () => {
        void shell.openPath(fs.existsSync(summary) ? summary : audioFile);
      });
      n.show();
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error('[yCal recorder] post-process failed', message);
    // The message is post-meet.sh's whole stderr; the cause is at the END
    // (its head is just the progress banner), so log the tail.
    rlog(`postProcess(${eventId}) failed: …${message.slice(-800)}`);
    const status = recordings.get(eventId);
    if (status) {
      status.state = 'failed';
      status.error = message;
      pushStatus();
    }
    if (!background) notify('yCal · transcription failed', message.slice(0, 140));
    // A transcript without a summary is retried later — see
    // retryPendingSummaries. Before the upload below, so the marker exists
    // even if the app quits while Drive is slow.
    noteSummaryFailure(eventId, audioFile, title, accountId, message, background);
    // A failed automatic retry produced nothing new: the audio and the
    // transcript were uploaded when the first run failed, and sending
    // them again would only re-push megabytes that did not change.
    if (background) return;
    // Whatever the pipeline did produce still goes to Drive. A summary
    // that failed (claude timeout, auth) used to skip the upload outright,
    // stranding a finished transcript on this Mac — 13 recordings by
    // 2026-10-22, the other Mac never saw them.
    const transcript = audioFile.replace(/\.m4a$/, '.transcript.txt');
    const summary = audioFile.replace(/\.m4a$/, '.summary.md');
    const uploaded = await uploadArtifacts({
      eventId,
      title,
      accountId,
      audioFile,
      transcriptFile: fs.existsSync(transcript) ? transcript : null,
      summaryFile: fs.existsSync(summary) ? summary : null,
      startedAt: status?.startedAt ?? resolveOriginalStartedAt(eventId, audioFile),
      endsAt: status?.endsAt,
      force: explicit,
      mergeRun,
    });
    if (status) { status.uploadedKinds = uploaded; pushStatus(); }
  } finally {
    // A re-process rebuilt a merge (rebuildMergeAfterReprocess): it holds the
    // rebuilt merged transcript and a summary of one segment (or, the summary
    // step failed, an older one) — the merged summary runs again either way.
    // Its failure leaves the primary's summary-pending marker (bounded
    // retries); a summary-only run never rebuilds, so nothing loops.
    // (Assigned inside the queued section, which the compiler can't see.)
    const follow = reprocessFollowUp(reprocessedMerge as MergePlan | null, audioFile, accountId);
    if (follow.mergedSummary) {
      const primary = follow.mergedSummary;
      void summarizeMerge(primary, follow.mergedAccountId, explicit && primary.audioFile === audioFile)
        .catch((e) => rlog(`postProcess(${eventId}) merged summary of ${primary.eventId} after re-process failed — not marked merged: ${e instanceof Error ? e.message : String(e)}`));
    }
    const runtime = glossaryRuntime as ReturnType<typeof buildRuntimeFiles> | null;
    if (runtime) {
      try { runtime.cleanup(); } catch { /* best-effort */ }
    }
    // Leave the summary.prompt.txt on disk so the user can inspect what
    // was sent to Claude when a summary looks wrong. Matches prior
    // behavior of the custom-prompt path.
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────

function scriptsInstalled(): boolean {
  return fs.existsSync(RECORD_SH) && fs.existsSync(POST_SH);
}

function pruneFinished(): void {
  const cutoff = Date.now() - DONE_RETAIN_MS;
  let changed = false;
  for (const [id, s] of recordings) {
    if (s.state !== 'done' && s.state !== 'failed') continue;
    // The menu bar says for a while that it stopped by itself.
    if (s.stoppedItselfAt !== undefined && Date.now() - s.stoppedItselfAt < STOPPED_NOTICE_MS) continue;
    if (s.startedAt < cutoff) {
      recordings.delete(id);
      changed = true;
    }
  }
  if (changed) pushStatus();
}

function pushStatus(): void {
  const list = listRecordings();
  // In-process bus: lets the tray flip its title without waiting for
  // its own 60s poll. The bus has no listeners during unit tests, so
  // calling it from any code path is safe.
  setRecordings(list);
  const win = mainWindowRef;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(IPC.RecorderStatusChanged, list);
  } catch { /* best-effort */ }
}

// Notifications that carry a button are held here until they close, so the
// handler isn't collected with the object while the banner is still up.
const liveNotifications = new Set<Notification>();
function notify(title: string, body: string, action?: { text: string; run: () => void }, sound = false): void {
  if (!Notification.isSupported()) return;
  try {
    const n = new Notification({
      title, body, silent: !sound,
      ...(action ? { actions: [{ type: 'button' as const, text: action.text }] } : {}),
    });
    if (action) {
      liveNotifications.add(n);
      n.on('action', () => { liveNotifications.delete(n); action.run(); });
      n.on('close', () => { liveNotifications.delete(n); });
    }
    n.show();
  } catch { /* best-effort */ }
}

// Every automatic move into room mode — a start off a tab, a mic release
// taken as Companion mode — says so, with a way out.
function notifyRoomMode(s: RecordingStatus): void {
  notify('yCal · room mode', `Recording continues in room mode — ${s.title || 'Meeting'}`, {
    text: 'Stop',
    run: () => { void stopRecordingManual(s.eventId); },
  });
}

// ── Recording health monitor ────────────────────────────────────────────
// Poll the in-flight m4a's size; compute byte-rate over a 60s rolling
// window; bubble silentSeconds onto the status row so the popover can
// show ⚠ while the recording is still salvageable (user can re-launch
// the meeting from a powered Mac, switch mic device, etc.). The
// notification fires once when we cross the 60s silent threshold —
// repeated firings would just be spam.
// Is the pid recorded in <eventId><suffix> still alive? Used by the health
// monitor's forensic snapshot to tell "a helper process died" apart from "a
// process is alive but wedged" (e.g. the tap blocked on a full FIFO because
// ffmpeg's join deadlocked). signal 0 probes liveness without delivering.
function pidAliveFor(eventId: string, suffix: string): boolean | null {
  try {
    const raw = fs.readFileSync(path.join(STATE_DIR, `${eventId}${suffix}`), 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    try { process.kill(pid, 0); return true; } catch { return false; }
  } catch { return null; }
}

// Last few lines of the tap's own log — the tap now emits a `stats:` heartbeat
// + `WARNING …` lines from an independent thread (see coreaudio-tap), so this
// captures WHY the audio stopped at the moment yCal notices the output froze.
function tapLogTail(eventId: string, lines = 4): string {
  try {
    const body = fs.readFileSync(path.join(STATE_DIR, `${eventId}.tap.log`), 'utf8').trimEnd();
    return body.split('\n').slice(-lines).join(' ⏎ ') || '(empty)';
  } catch { return '(no tap.log)'; }
}

function startHealthMonitor(eventId: string): void {
  // Defensive: if a prior monitor wasn't cleared, drop it before
  // installing the new one so we don't leak timers across re-starts.
  stopHealthMonitor(eventId);
  healthSamples.set(eventId, []);
  let warnedOnce = false;
  let ticks = 0;            // HEALTH_TICK_MS ticks since start (for cadence)
  let lastFreezeSnapAt = 0; // throttle the forensic snapshot while frozen
  let ffmpegDeadBeats = 0;  // consecutive heartbeats that found ffmpeg gone
  let micOnlySeenOn = false;
  const timer = setInterval(() => {
    ticks++;
    const status = recordings.get(eventId);
    if (!status || status.state !== 'recording' || !status.audioFile) return;
    const systemAudio = readSystemAudioLog(eventId);
    const { lostSince } = parseSystemAudioLog(systemAudio);
    const missingSince = lostSince !== null && Date.now() - lostSince >= SYSTEM_AUDIO_GAP_MIN_MS ? lostSince : undefined;
    if (status.systemAudioLostSince !== missingSince) {
      status.systemAudioLostSince = missingSince;
      pushStatus();
    }
    const notice = judgeMicOnlyNotice({
      lostSince, now: Date.now(), sent: /^told$/m.test(systemAudio), seenOnBefore: micOnlySeenOn,
      screenOff: lostSince !== null && (screenLocked() || tapLogTail(eventId, 6).includes('no display available')),
    });
    micOnlySeenOn = notice.seenOn;
    if (notice.notify && lostSince !== null) {
      // Once per recording, a relaunch included: noted where the loss is.
      try { fs.appendFileSync(path.join(STATE_DIR, `${eventId}.system-audio.log`), 'told\n'); } catch { /* told again at worst */ }
      rlog(`systemAudio(${eventId}) missing since ${clockTime(lostSince)} — telling the user`);
      notify('yCal · recording the microphone only', `${status.title || 'Meeting'} — no system audio since ${clockTime(lostSince)}. Your microphone is still being recorded.`, undefined, true);
    }
    const micLog = readMicGapLog(eventId);
    const { lostSince: micLost } = parseSystemAudioLog(micLog);
    const micMissingSince = micLost !== null && Date.now() - micLost >= MIC_GAP_MIN_MS ? micLost : undefined;
    if (status.micLostSince !== micMissingSince) {
      status.micLostSince = micMissingSince;
      pushStatus();
    }
    const micToTell = micLostToTell(micLog, Date.now(), screenLocked());
    if (micToTell !== null) {
      try { fs.appendFileSync(micGapLogPath(eventId), 'told\n'); } catch { /* told again at worst */ }
      rlog(`microphone(${eventId}) missing since ${clockTime(micToTell)} — telling the user`);
      notify('yCal · your microphone is not being recorded', `${status.title || 'Meeting'} — no microphone since ${clockTime(micToTell)}. The others are still being recorded. Check your microphone or connect another one.`, undefined, true);
    }
    let size: number;
    try { size = fs.statSync(status.audioFile).size; }
    catch { return; }
    const now = Date.now();
    const samples = healthSamples.get(eventId) ?? [];
    samples.push({ atMs: now, size });
    // Drop samples older than the rolling window. Keep at least the
    // two latest so we always have a baseline + current for rate calc.
    while (samples.length > 2 && samples[0].atMs < now - HEALTH_WINDOW_MS) {
      samples.shift();
    }
    healthSamples.set(eventId, samples);
    if (samples.length < 2) return;
    const oldest = samples[0];
    const newest = samples[samples.length - 1];
    const elapsedMs = newest.atMs - oldest.atMs;
    if (elapsedMs < HEALTH_WINDOW_MS - HEALTH_TICK_MS) return; // not enough history yet
    const deltaBytes = Math.max(0, newest.size - oldest.size);
    const bytesPerSec = deltaBytes / (elapsedMs / 1000);

    // Heartbeat (~every 60s): a wall-clock timeline of output growth +
    // per-process liveness, so a frozen recording leaves a readable trail in
    // recorder.log instead of going dark. Cheap; bounded (one line/min).
    if (ticks % 4 === 0) {
      const ffmpegAlive = pidAliveFor(eventId, '.pid');
      rlog(`health(${eventId}) sizeMB=${(newest.size / 1e6).toFixed(1)} bytesPerSec=${Math.round(bytesPerSec)} ffmpegAlive=${ffmpegAlive} tapAlive=${pidAliveFor(eventId, '.tap.pid')}`);
      // ffmpeg gone means nothing is being recorded, whatever the status
      // row says. On 2026-10-21 ffmpeg died ~20 min into a recording that
      // then stayed "recording" for another 100 min. Two beats (~2 min) so
      // a pid-file race at start can't trip it; finalize what was captured.
      // Not a latching stop: if the call is still on, activeMeet restarts.
      ffmpegDeadBeats = ffmpegAlive === false ? ffmpegDeadBeats + 1 : 0;
      if (ffmpegDeadBeats >= 2) {
        rlog(`health(${eventId}) ffmpeg exited — finalizing the recording`);
        void stopRecording(eventId, 'ffmpeg-exited');
        return;
      }
      // Once a minute: both channels' level over the last minute; sustained
      // silence on both ends an auto recording. Manual ones are left alone.
      if (measuresLevels(sessionFacts(status, null))) void checkSilence(eventId, status.audioFile);
    }

    if (bytesPerSec < SILENT_BPS_THRESHOLD) {
      status.silentSeconds = Math.round(elapsedMs / 1000);
      pushStatus();
      if (!warnedOnce) {
        warnedOnce = true;
        notify('yCal · recording may be silent',
          `${status.title || 'meeting'} — only ${Math.round(bytesPerSec)} B/s in last ${Math.round(elapsedMs / 1000)}s. Check mic / wake the Mac.`);
        rlog(`silentWarning(${eventId}) bytesPerSec=${Math.round(bytesPerSec)} windowSec=${Math.round(elapsedMs / 1000)}`);
      }
      // Forensic snapshot while the output is frozen (throttled to ~60s).
      // This is the evidence that was MISSING for the 2026-06-02 freeze:
      // which process is still alive, and what the tap's own thread last
      // said (it now logs `WARNING writer BLOCKED …` when ffmpeg stops
      // draining the FIFO, and `WARNING no real system samples …` on a
      // silent SCK stall). Together these name the layer that failed.
      if (Date.now() - lastFreezeSnapAt > 55_000) {
        lastFreezeSnapAt = Date.now();
        rlog(`freezeSnapshot(${eventId}) bytesPerSec=${Math.round(bytesPerSec)} sizeMB=${(newest.size / 1e6).toFixed(1)} ffmpegAlive=${pidAliveFor(eventId, '.pid')} tapAlive=${pidAliveFor(eventId, '.tap.pid')} | tap.log: ${tapLogTail(eventId)}`);
      }
    } else if (status.silentSeconds) {
      // Audio resumed — clear the warning so the UI snaps back to ●.
      status.silentSeconds = undefined;
      pushStatus();
      rlog(`health(${eventId}) output resumed — bytesPerSec=${Math.round(bytesPerSec)}`);
    }
  }, HEALTH_TICK_MS);
  // Allow the process to exit if this is the only timer left (unit
  // tests, CLI mode). Production yCal has many other timers so this
  // is a no-op in practice.
  if (typeof timer.unref === 'function') timer.unref();
  healthTimers.set(eventId, timer);
}

function stopHealthMonitor(eventId: string): void {
  const t = healthTimers.get(eventId);
  if (t) { clearInterval(t); healthTimers.delete(eventId); }
  healthSamples.delete(eventId);
  silenceRun.delete(eventId);   // loudMinutes lives until finish() reads it
}

// Homebrew prefixes. launchd hands Electron a stripped PATH when yCal is
// launched from /Applications, so a `spawn('record-meet.sh')` would not
// find `ffmpeg`/`whisper-cli`/`claude` even though they're "on PATH" in
// the user's interactive shell. We layer these on top of whatever
// process.env.PATH has so the scripts resolve their dependencies the
// same way `which` does in Terminal.
const HOMEBREW_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
];

// Build the env every record-meet.sh / post-meet.sh invocation runs with.
// Pin YCAL_COREAUDIO_TAP to the bundled binary so the script always uses
// the version that ships with this yCal release, even if the user has an
// older copy floating around in ~/.ycal/bin. Callers can tack on more env
// via envExtras (e.g. a per-call YCAL_SUMMARY_PROMPT pointing at the
// user's customised prompt).
export function buildScriptEnv(envExtras?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bundledTap = resolveBundled('native', 'coreaudio-tap');
  const bundledVpio = resolveBundled('native', 'voiceproc-mic');
  const bundledFfmpeg = resolveBundled('native', 'ycal-ffmpeg');
  return {
    ...process.env,
    ...(bundledTap ? { YCAL_COREAUDIO_TAP: bundledTap } : {}),
    ...(bundledVpio ? { YCAL_VPIO_BIN: bundledVpio } : {}),
    ...(bundledFfmpeg ? { YCAL_RECORDER_FFMPEG: bundledFfmpeg } : {}),
    ...(envExtras ?? {}),
    PATH: [
      ...HOMEBREW_BIN_DIRS,
      process.env.PATH ?? '',
      // User's actual shell PATH (discovered via `zsh -ilc echo $PATH`
      // at startup). Lets the script find `claude` and friends when
      // they're installed somewhere weird like
      // /Applications/cmux.app/Contents/Resources/bin.
      getUserShellPath() ?? '',
    ].filter(Boolean).join(':'),
  };
}

// Measure a recording's loudness via ffmpeg's volumedetect filter, per
// channel, and return the LOUDER channel's mean. The m4a is stereo (mic +
// system audio); measured mixed, a channel that captured nothing (-91 dB
// digital silence: an in-room meeting, or a tap that never engaged) drags
// the mean down ~3 dB — enough to sink a real meeting under the floor
// (2026-10-21 Tzu-Hui/Ellier: mixed -45.7, mic channel -42.7 dB with
// -4.1 dB peaks). Synchronous + bounded: decode-only passes, well under
// realtime. null if ffmpeg is missing / no channel parses (caller then
// falls through and lets postProcess run, i.e. fail-open — we'd rather
// transcribe a borderline file than wrongly drop a real meeting).
function meanVolumeDb(file: string): number | null {
  const channels = [0, 1].map((c) => channelMeanDb(file, `pan=mono|c0=c${c},volumedetect`));
  const readings = channels.filter((db): db is number => db !== null);
  if (readings.length === 0) return channelMeanDb(file, 'volumedetect');
  return Math.max(...readings);
}

// The same reading as meanVolumeDb, without blocking the main process: a
// hand-over starts the next recording while this one is being measured.
async function meanVolumeDbAsync(file: string): Promise<number | null> {
  const one = (filter: string): Promise<number | null> => new Promise((resolve) => {
    let text = '';
    let done = false;
    const end = (db: number | null): void => { if (!done) { done = true; resolve(db); } };
    try {
      const proc = spawn('ffmpeg',
        ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', filter, '-f', 'null', '-'],
        { env: buildScriptEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
      const timer = setTimeout(() => { proc.kill('SIGTERM'); end(null); }, 120_000);
      proc.stderr.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      proc.on('error', () => { clearTimeout(timer); end(null); });
      proc.on('exit', () => {
        clearTimeout(timer);
        const m = text.match(/mean_volume:\s*(-?\d+(?:\.\d+)?) dB/);
        const db = m ? parseFloat(m[1]) : NaN;
        end(Number.isFinite(db) ? db : null);
      });
    } catch {
      end(null);
    }
  });
  const readings = (await Promise.all([0, 1].map((c) => one(`pan=mono|c0=c${c},volumedetect`))))
    .filter((db): db is number => db !== null);
  if (readings.length === 0) return one('volumedetect');
  return Math.max(...readings);
}

function channelMeanDb(file: string, filter: string): number | null {
  try {
    const res = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0',
        '-af', filter, '-f', 'null', '-'],
      { env: buildScriptEnv(), encoding: 'utf8', timeout: 120_000 },
    );
    const text = `${res.stderr ?? ''}`;
    const m = text.match(/mean_volume:\s*(-?\d+(?:\.\d+)?) dB/);
    if (!m) return null;
    const db = parseFloat(m[1]);
    return Number.isFinite(db) ? db : null;
  } catch {
    return null;
  }
}

function execScript(
  argv: string[],
  // onStderr: what a script that succeeded wrote there; otherwise it is dropped.
  opts: { timeoutMs?: number; envExtras?: NodeJS.ProcessEnv; cwd?: string; onStderr?: (text: string) => void } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    const env = buildScriptEnv(opts.envExtras);
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => { timedOut = true; proc.kill('SIGTERM'); }, opts.timeoutMs)
      : null;
    proc.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    proc.on('exit', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) return reject(new Error('script timed out'));
      if (code === 0) { opts.onStderr?.(stderr); return resolve(stdout); }
      reject(new Error(stderr.trim() || `exit ${code}`));
    });
  });
}

// Best-effort push of the {audio, transcript, summary} trio to the
// event-owning account's Drive appdata. Errors are logged but never
// rethrown — a finished recording with local files is still useful to
// the user even if Drive is down. Returns which kinds landed
// successfully so the status row in the popover can flag "✓ on Drive".
type UploadArtifactsInput = {
  eventId: string;
  title: string;
  accountId: string | undefined;
  audioFile: string;
  transcriptFile: string | null;
  summaryFile: string | null;
  startedAt: number;
  endsAt: number | undefined;
  force?: boolean;
  /// What an unmerge owes Drive (its marker says `force`): still so if it fails
  /// again, but it only replaces what is there while Notes shows this recording.
  owed?: boolean;
  /// When the user asked for this recording (Reprocess / Re-summarize): if the
  /// upload fails, the retry still replaces what was on Drive then.
  asked?: string;
  /// ...or it was a merge or an unmerge that did: not over another Mac's.
  mergeRun?: boolean;
};

// `<base>.upload-pending.json` beside the audio marks a recording whose
// Drive upload hasn't succeeded yet. It carries what a retry needs (the
// in-memory status is gone by then). Written on any failure, removed on
// success or on a deliberate guard skip; retryPendingUploads() sweeps them.
// An unmerge writes one too (recordingMerge.ts#settleUnmerge): `force` = it
// replaces the merged note whatever its size (unless the event was recorded
// again since, longer: carriesEventNote), `after` = not before that
// merge's record is gone (the unmerge was cut short: run again, it finishes).
// `asked` = the user's own Reprocess / Re-summarize, and when: any later
// failure keeps it, only an upload that ends the marker drops it. `mergeRun`
// goes with it: a merge's or an unmerge's summary run asked, not the user.
// `unclearSince` = when Drive first held files nobody could tell the owner of.
const pendingMarkerPath = uploadPendingPath;
interface UploadPendingMarker { eventId?: string; title?: string; accountId?: string | null; startedAt?: number; endsAt?: number | null; force?: boolean; after?: string; asked?: string; mergeRun?: boolean; unclearSince?: number }
function readUploadPending(audioFile: string): UploadPendingMarker | null {
  try { return JSON.parse(fs.readFileSync(pendingMarkerPath(audioFile), 'utf-8')) as UploadPendingMarker; } catch { return null; }
}

/// Events whose merge is being undone, and uploads under way per event: an
/// unmerge and an upload of the same note never cross.
const unmerging = new Set<string>();
const UNDOING = 'its split is being undone — try again in a few minutes';
const beingUndone = (eventId: string): boolean => unmerging.has(eventId) || undoingEvents(recordingsDir()).has(eventId);
const uploadsRunning = new Map<string, number>();
const uploadsEnded = new Map<string, number>();   // how many since launch, by event
export const uploadRunning = (eventId: string): boolean => uploadsRunning.has(eventId);

function markUploadPending(input: UploadArtifactsInput, error: string, unclearSince?: number): void {
  const left = readUploadPending(input.audioFile);
  const { asked, mergeRun } = input.asked ? input : left ?? {};
  const unclear = unclearSince ?? left?.unclearSince;   // a day offline in between counts too
  try {
    fs.writeFileSync(pendingMarkerPath(input.audioFile), JSON.stringify({
      eventId: input.eventId,
      title: input.title,
      accountId: input.accountId ?? null,
      startedAt: input.startedAt,
      endsAt: input.endsAt ?? null,
      ...(input.owed ? { force: true } : {}),
      ...(asked ? { asked } : {}),
      ...(asked && mergeRun ? { mergeRun } : {}),
      ...(unclear ? { unclearSince: unclear } : {}),
      error,
      failedAt: new Date().toISOString(),
    }, null, 2));
  } catch (e) {
    rlog(`upload(${input.eventId}) could not write the pending marker:`, e);
  }
}

function clearUploadPending(audioFile: string): void {
  try { fs.unlinkSync(pendingMarkerPath(audioFile)); } catch { /* none */ }
}

function takeBesideMerge(audioFile: string): OutsideTake | null {
  try { return outsideTake(audioFile); } catch { return null; }
}

// In doubt the ordinary size guard decides.
function stillCarriesNote(audioFile: string): boolean {
  try { return carriesEventNote(audioFile); } catch { return false; }
}

// In doubt the guard keeps its allowance.
function outranked(audioFile: string): boolean {
  try { return outrankedTake(audioFile); } catch { return false; }
}

// In doubt it is uploaded, as every recording always was.
function waitsBesideMerge(audioFile: string): boolean {
  try { return besideMerge(audioFile); }
  catch (e) {
    rlog(`upload: could not tell whether ${path.basename(audioFile)} belongs beside a merged note — uploading it:`, e);
    return false;
  }
}

// Every outcome goes to recorder.log: until 2026-10-22 these were
// console-only, and 49 recordings missing from Drive left no trace at all.
async function uploadArtifacts(input: UploadArtifactsInput): Promise<Array<'audio' | 'transcript' | 'summary'>> {
  uploadsRunning.set(input.eventId, (uploadsRunning.get(input.eventId) ?? 0) + 1);
  // Before the first request, not when it fails: a note another Mac uploads meanwhile is newer.
  // An unmerge that had to make the summary first still only pays what it owes.
  // The user's own Re-summarize meanwhile is theirs, and replaces that debt.
  // Nobody asked (a summary made later goes up): what the failed upload owed
  // still holds, or the size guard would skip this one and drop the marker.
  const left = readUploadPending(input.audioFile);
  const owed = input.owed || (left?.force === true && (!input.force || input.mergeRun === true));
  const asked = input.force ? { asked: new Date().toISOString() } : input.asked || !left?.asked ? {} : { asked: left.asked, mergeRun: left.mergeRun === true };
  try { return await sendArtifacts({ ...input, owed, ...asked }); }
  finally {
    const others = (uploadsRunning.get(input.eventId) ?? 1) - 1;
    if (others > 0) uploadsRunning.set(input.eventId, others); else uploadsRunning.delete(input.eventId);
    uploadsEnded.set(input.eventId, (uploadsEnded.get(input.eventId) ?? 0) + 1);
    // Up, stopped half-way, or not going there at all: the others are told what is there now.
    if (isMergedRecord(input.audioFile)) void syncMergeMarks();
  }
}

const NOT_THE_SPLITS = 'held: not over what others put on Drive';
const OTHER_WRITER = 'another Mac is uploading this note';
const UNCLEAR_GIVE_UP_MS = 24 * 60 * 60_000;
function notifyKeptHere(title: string, hostname: string | null): void {
  notify('yCal · merged note kept on this Mac',
    `${title || 'Meeting'} — Drive already has a note for this event ${hostname ? `from another Mac (${hostname})` : 'that does not say which Mac it is from'}, so the merged one was not uploaded. To replace it, open the merged note and choose Re-summarize.`);
}

async function sendArtifacts(input: UploadArtifactsInput): Promise<Array<'audio' | 'transcript' | 'summary'>> {
  // Drive keeps one note per event, and this event's is the merged one.
  if (heldByMerge(input.audioFile)) {
    rlog(`upload(${input.eventId}) skipped — part of this event's merged note, which stays on Drive`);
    clearUploadPending(input.audioFile);
    return [];
  }
  // Recorded beside that merged note: it would replace it. Kept pending, so
  // it goes up by itself once the note is unmerged or gone.
  if (waitsBesideMerge(input.audioFile)) {
    if (!fs.existsSync(pendingMarkerPath(input.audioFile))) rlog(`upload(${input.eventId}) held — this event has a merged note on Drive that this recording is not part of`);
    markUploadPending(input, 'held: not part of this event\'s merged note');
    return [];
  }
  const merged = isMergedRecord(input.audioFile);
  // Resolve which account's appdata to push to: the event's own account.
  // When the caller lost it (retry, backfill), look the event up — never
  // guess: "first signed-in account" put work meetings into a personal
  // Drive. Only an ad-hoc Meet (synthetic `meet-…` id, no calendar event
  // to own it) still goes to the first account, as it always has.
  let accountId = input.accountId;
  if (!accountId) {
    const accounts = listAccounts();
    if (accounts.length === 0) {
      rlog(`upload(${input.eventId}) no accounts signed in — kept pending`);
      markUploadPending(input, 'no Google account signed in');
      return [];
    }
    if (input.eventId.startsWith('meet-')) {
      accountId = accounts[0].id;
      rlog(`upload(${input.eventId}) ad-hoc Meet, no owning event — uploading to first account ${accounts[0].email}`);
    } else {
      const owner = await findEventAccount(input.eventId);
      if (!owner) {
        rlog(`upload(${input.eventId}) no signed-in account can see this event — kept pending`);
        markUploadPending(input, 'owning account not found');
        return [];
      }
      accountId = owner;
      rlog(`upload(${input.eventId}) owning account resolved → ${accounts.find((a) => a.id === owner)?.email ?? owner}`);
    }
  }

  // Another Mac's merge has this event's place there: this one waits. (An
  // ad-hoc Meet's id is this Mac's alone; `--into … --force` was told to replace it.)
  if (merged) noteMergeAccount(input.audioFile.replace(/\.m4a$/, ''), accountId);
  if (!isAdHocId(input.eventId) && !(merged && replacesOthers(input.audioFile))) {
    let theirs: Awaited<ReturnType<typeof otherMacsMerge>> = null;
    const account = accountId;
    try {
      theirs = await otherMacsMerge(input.eventId, account, merged, { drive: syncDrive, deviceId: peekDeviceId(), now: Date.now, transcriptName: archivedTranscriptName },
        async () => (await mergedNoteThere(input.eventId, account, input.audioFile)) !== null);
    }
    catch (e) {
      rlog(`upload(${input.eventId}) could not check for a merge on another Mac — kept pending: ${e instanceof Error ? e.message : String(e)}`);
      markUploadPending({ ...input, accountId }, 'could not check for a merge on another Mac');
      return [];
    }
    if (theirs) {
      const first = !fs.existsSync(pendingMarkerPath(input.audioFile));
      rlog(`upload(${input.eventId}) held — ${theirs.hostname || theirs.deviceId} merged its recordings into this event`);
      markUploadPending({ ...input, accountId }, `held: merged on ${theirs.hostname || 'another Mac'}`);
      if (first || input.force) {
        notify('yCal · recording kept on this Mac', `${input.title || 'Meeting'}: ${theirs.hostname || 'another Mac'} has a merged note for this event on Drive. This one goes to Drive once that note is unmerged.`);
      }
      return [];
    }
  }

  const ui = getUiSettings();
  // An import (made from the event's Meet recording) keeps no audio anywhere:
  // the recording is still in the organizer's Drive, and "delete it when
  // done" was the ask. Nor may it land on a real recording another Mac
  // archived while this one was downloading — asked again right here, so a
  // retried upload asks too. Can't ask → stays pending, retried later.
  const imported = isMeetImportTake(input.audioFile);
  if (imported && !input.transcriptFile && !input.summaryFile) {
    // Nothing made (whisper failed): an import uploads no audio, so this
    // would be an empty note — and its meta alone would read as "archived",
    // stopping every retry. The importer retries instead.
    rlog(`upload(${input.eventId}) meet import produced nothing — not uploaded`);
    clearUploadPending(input.audioFile);
    return [];
  }
  if (imported) {
    // Marked BEFORE the first request: the importer deletes a finished take
    // once nothing is pending, and a quit during the check or the upload
    // would otherwise leave no marker — the only copy gone, never uploaded.
    // Success and a deliberate skip clear it; a failure keeps it for the retry.
    markUploadPending(input, 'upload in progress');
    const archive = await archiveStateAnywhere(input.eventId);
    if (archive.exists === null) {
      rlog(`upload(${input.eventId}) meet import — could not check the archive, kept pending`);
      markUploadPending(input, 'could not check the archive for an existing note');
      return [];
    }
    if (archive.exists && archive.origin !== MEET_IMPORT_ORIGIN) {
      rlog(`upload(${input.eventId}) meet import not uploaded — the archive already holds a recorded note`);
      clearUploadPending(input.audioFile);
      return [];
    }
  }
  const uploadAudio = imported ? false : (ui.recordingUploadAudio ?? true);
  // Before the first file: a quit between two of them left the merged
  // transcript there with one recording's summary, and nothing to finish it.
  if (merged && !fs.existsSync(pendingMarkerPath(input.audioFile))) markUploadPending({ ...input, accountId }, 'upload in progress');

  const account = accountId, ledger = splitLedger(recordingsDir(), path.basename(input.audioFile, '.m4a'));
  try {
    if (input.transcriptFile && fs.existsSync(input.transcriptFile)) rememberSent(input.audioFile, fs.readFileSync(input.transcriptFile, 'utf8'));
    const res = await uploadMeetingArtifacts({
      eventId: input.eventId,
      title: input.title,
      accountId,
      startedAt: input.startedAt,
      endsAt: input.endsAt,
      audioFile: input.audioFile,
      transcriptFile: input.transcriptFile,
      summaryFile: input.summaryFile,
      uploadAudio,
      force: input.force || (input.owed && stillCarriesNote(input.audioFile)),
      outranked: outranked(input.audioFile),
      asked: input.asked,
      merged: keepsOffOthers(input.audioFile),
      mergeRun: input.mergeRun,
      owed: input.owed,
      ownTranscripts: ownTranscripts(input.audioFile),
      realTimes: realTimesOf(input.audioFile),
      ledger,
      ...(merged ? { beforeFirst: () => sayGoingUp(input.eventId, input.audioFile, account) } : {}),
      ...(imported ? { origin: MEET_IMPORT_ORIGIN } : {}),
    });
    if (res.foreign) {
      let first = true;
      try { first = !fs.readFileSync(pendingMarkerPath(input.audioFile), 'utf8').includes(NOT_THE_SPLITS); } catch { /* not said yet */ }
      rlog(`upload(${input.eventId}) held — Drive has files this split did not put there: ${res.foreign.join(', ')}`);
      markUploadPending({ ...input, accountId }, `${NOT_THE_SPLITS} (${res.foreign.join(', ')})`);
      if (first) notify('yCal · recording kept on this Mac', `${input.title || 'Meeting'}: Drive has something else for this meeting already (${res.foreign.join(', ')}). It was left alone, and this one was not uploaded.`);
      return [];
    }
    if (res.skipped) {
      // A deliberate refusal, not a failure: don't retry it forever.
      clearUploadPending(input.audioFile);
      if (res.otherMac) {
        notifyKeptHere(input.title, res.otherMac.hostname);
      }
      return [];
    }
    if (res.otherWriter) throw new Error(OTHER_WRITER);   // what is there now is not ours to complete
    // Push the structured note.json sidecar (the Notes view's source of
    // truth) alongside the trio when post-meet.sh emitted one. Best-effort
    // — a missing or unreadable note.json just means the Notes view falls
    // back to parsing summary.md on this + other Macs.
    const noteFile = input.audioFile.replace(/\.m4a$/, '.note.json');
    const sidecar = fs.existsSync(noteFile) || !!res.uploaded.summary || (!input.summaryFile && awaitsOwnSummary(input.audioFile));
    if (sidecar && res.unchanged && !(await res.unchanged())) throw new Error(OTHER_WRITER);
    if (fs.existsSync(noteFile)) {
      await uploadMeetingNoteSidecar(input.eventId, accountId, fs.readFileSync(noteFile, 'utf-8'), ledger);
    } else if (res.uploaded.summary) {
      await removeMeetingNoteSidecar(input.eventId, accountId);   // throws → pending, tried again
    } else if (!input.summaryFile && awaitsOwnSummary(input.audioFile)) {
      // Unmerged, no summary of its own yet: the one there is the whole meeting's.
      if (ledger) await removeSplitSummary(input.eventId, accountId, ledger); else await removeMeetingSummary(input.eventId, accountId);       // likewise
    }
    const uploaded = Object.keys(res.uploaded) as Array<'audio' | 'transcript' | 'summary'>;
    if (Object.keys(res.errors).length > 0) {
      const detail = JSON.stringify(res.errors).slice(0, 400);
      rlog(`upload(${input.eventId}) partial failure → ${accountId}: ${detail}`);
      markUploadPending(input, detail);
    } else {
      rlog(`upload(${input.eventId}) ok (${uploaded.join(', ') || 'nothing'}) → ${accountId}`);
      clearUploadPending(input.audioFile);
      ledger?.settle();
      if (merged) { mergedNoteIsUp(input.audioFile.replace(/\.m4a$/, '')); }
    }
    return uploaded;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    rlog(`upload(${input.eventId}) failed → ${accountId}: ${message.slice(0, 300)}`);
    if (e instanceof NobodysNote) {
      // Another Mac may be half-way: its metadata comes last. Not after a day.
      const since = readUploadPending(input.audioFile)?.unclearSince ?? Date.now();
      if (Date.now() - since > UNCLEAR_GIVE_UP_MS) {
        rlog(`upload(${input.eventId}) given up — for a day nothing on Drive said whose the note there is`);
        clearUploadPending(input.audioFile);
        notifyKeptHere(input.title, null);
        return [];
      }
      markUploadPending(input, message, since);
      return [];
    }
    markUploadPending(input, message);
    return [];
  }
}

// Upload what a pending marker asks for, with whatever artifacts are on disk now.
async function uploadPending(audioFile: string): Promise<Array<'audio' | 'transcript' | 'summary'>> {
  const m = readUploadPending(audioFile) ?? {};
  const eventId = m.eventId ?? eventIdFromAudioFile(audioFile);
  if (!eventId) return [];
  return uploadArtifacts({
    ...artifactsInputFor(audioFile, {
      eventId,
      title: m.title ?? titleFromAudioFile(audioFile),
      accountId: m.accountId ?? undefined,
      startedAt: m.startedAt,
      endsAt: m.endsAt ?? undefined,
    }),
    ...(m.force === true ? { owed: true } : {}),
    ...(m.asked ? { asked: m.asked, mergeRun: m.mergeRun === true } : {}),
  });
}

// Sweep the pending markers and upload each recording again with whatever
// artifacts are on disk now. Serial: one recording's upload at a time.
export async function retryPendingUploads(): Promise<{ retried: number; stillPending: number }> {
  let names: string[];
  try { names = fs.readdirSync(recordingsDir()); } catch { return { retried: 0, stillPending: 0 }; }
  let retried = 0;
  let stillPending = 0;
  for (const name of names) {
    if (!name.endsWith('.upload-pending.json')) continue;
    const marker = path.join(recordingsDir(), name);
    const audioFile = marker.replace(/\.upload-pending\.json$/, '.m4a');
    if (!fs.existsSync(audioFile)) { try { fs.unlinkSync(marker); } catch { /* */ } continue; }
    // Skip a recording that is still in the pipeline here.
    const busy = [...recordings.values()].some((r) => r.audioFile === audioFile
      && (r.state === 'recording' || r.state === 'processing' || r.state === 'uploading'));
    if (busy) continue;
    if (!fs.existsSync(marker)) continue;   // called off while another one was going up
    const m = readUploadPending(audioFile);
    const eventId = m?.eventId ?? eventIdFromAudioFile(audioFile);
    if (!eventId) continue;
    if (beingUndone(eventId) || waitsForUnmerge(recordingsDir(), m?.after)) { stillPending++; continue; }
    retried++;
    await uploadPending(audioFile);
    if (fs.existsSync(marker)) stillPending++;
  }
  if (retried > 0) rlog(`retryPendingUploads retried=${retried} stillPending=${stillPending}`);
  return { retried, stillPending };
}

// ── Summary retry ───────────────────────────────────────────────────────
// `<base>.summary-pending.json` beside the audio marks a recording whose
// transcript exists but whose summary step failed. Until this existed a
// failed `claude -p` was final: the note showed a transcript and no
// summary until somebody noticed and pressed Re-summarize. Written by
// postProcess's failure path, removed when a summary step succeeds (the
// automatic retry, or an explicit Re-summarize / Reprocess), swept by
// retryPendingSummaries(). When and how often is @shared/summaryRetry; what
// a sweep does with each marker is ./summaryRetrySweep (Electron-free, so
// it is tested for real).
function clearSummaryPending(audioFile: string): void {
  try { fs.unlinkSync(summaryPendingPath(audioFile)); } catch { /* none */ }
}

// Is there a transcript here that the summary on disk does not cover?
function summaryIsPendingFor(audioFile: string): boolean {
  const stat = (f: string): { bytes: number; mtimeMs: number } => {
    try { const st = fs.statSync(f); return { bytes: st.size, mtimeMs: st.mtimeMs }; }
    catch { return { bytes: 0, mtimeMs: 0 }; }
  };
  const t = stat(audioFile.replace(/\.m4a$/, '.transcript.txt'));
  const m = stat(audioFile.replace(/\.m4a$/, '.summary.md'));
  return isSummaryPending({
    transcriptBytes: t.bytes, transcriptMtimeMs: t.mtimeMs,
    summaryBytes: m.bytes, summaryMtimeMs: m.mtimeMs,
  });
}

// Called from postProcess's failure path with post-meet.sh's stderr. Marks
// the summary pending when that is what is missing — a run that died before
// producing a transcript is not this function's business (a summary-only
// retry could not help it) and leaves no marker.
//
// `background` is an automatic retry. Those are silent; the one exception
// is here: when the LAST automatic attempt fails, say so once, and say it
// is the summary — the transcript is fine.
function noteSummaryFailure(
  eventId: string,
  audioFile: string,
  title: string,
  accountId: string | undefined,
  message: string,
  background: boolean,
): void {
  if (!summaryIsPendingFor(audioFile)) return;
  const marker = summaryPendingPath(audioFile);
  const now = Date.now();
  // The marker and recorder.log get one short line, never the script's
  // whole stderr (see shortFailureReason).
  const reason = shortFailureReason(message);
  const next = nextSummaryPending(
    readSummaryPending(marker),
    { eventId, title, accountId: accountId ?? null, error: reason },
    now,
  );
  const verdict = judgeSummaryRetry(next, now);
  if (verdict.action === 'give-up') next.gaveUp = true;
  try {
    fs.writeFileSync(marker, JSON.stringify(next, null, 2));
  } catch (e) {
    rlog(`summary(${eventId}) could not write the pending marker:`, e);
    return;
  }
  // post-meet.sh's summary.log holds what claude itself printed. A timeout
  // (we killed the script) or a failure before claude ran leaves it empty or
  // absent, so put our side of the story there too — that file stays next
  // to the recording.
  try {
    fs.appendFileSync(
      audioFile.replace(/\.m4a$/, '.summary.log'),
      `[yCal] ${new Date(now).toISOString()} summary attempt ${next.attempts} failed: ${reason}\n`,
    );
  } catch { /* the marker carries the reason too */ }
  rlog(`summary(${eventId}) failed (attempt ${next.attempts}): ${reason} — ${
    verdict.action === 'wait' ? `retry due ${new Date(verdict.dueAt).toISOString()}`
      : verdict.action === 'give-up' ? 'no automatic retries left' : 'retry due now'
  }`);
  if (background && verdict.action === 'give-up') {
    // A merged record names what is missing: the merged summary (mergedSummaryMissing).
    const merged = mergedSummaryMissing(audioFile);
    if (merged) rlog(`summary(${eventId}) merged summary gave up — merge.json stays summarized:false; Re-summarize the note to finish it`);
    const notice = summaryGaveUpNotice(title, next.attempts, merged);
    notify(notice.title, notice.body);
  }
}

// Sweep the pending markers and re-run the summary step for each one that
// is due. Never two sweeps at once.
let summaryRetryRunning = false;
export async function retryPendingSummaries(): Promise<SummarySweepReport> {
  if (summaryRetryRunning) return { retried: 0, stillPending: 0, gaveUp: 0 };
  summaryRetryRunning = true;
  try {
    return await sweepPendingSummaries({
      dir: recordingsDir(),
      now: Date.now,
      isPending: summaryIsPendingFor,
      // Busy = anything else has, or is about to have, this recording:
      //   * a status row that is recording / processing / uploading. A job
      //     waiting its turn on postProcessQueue is 'processing' already —
      //     every caller sets the row before it queues;
      //   * a post-pending marker. That recording was queued or mid-script
      //     when yCal last quit and belongs to resumePendingPostProcess,
      //     which runs it in full; a summary-only retry beside it would be
      //     a second post-meet.sh on the same files.
      isBusy: (eventId, audioFile) => fs.existsSync(postPendingPath(audioFile))
        || [...recordings.values()].some((r) =>
          (r.audioFile === audioFile || r.eventId === eventId)
          && (r.state === 'recording' || r.state === 'processing' || r.state === 'uploading'))
        || beingUndone(eventId),   // its files are about to move, and nothing of it may go to Drive
      run: async (job) => {
        // Shows the row as processing — and touches nothing else. Not the
        // skip list: see beginAutomaticRetry.
        beginAutomaticRetry({ recordings, skipped }, job, resolveOriginalStartedAt(job.eventId, job.audioFile));
        pushStatus();
        // Never throws: a failure lands in its own catch, which bumps the
        // marker through noteSummaryFailure; a success removes the marker.
        // summaryOnly, not explicit, background (silent, no re-upload of
        // unchanged artifacts when it fails).
        await postProcess(job.eventId, job.audioFile, job.title, job.accountId, true, job.extraContext, false, true);
      },
      log: (message) => rlog(message),
    });
  } finally {
    summaryRetryRunning = false;
  }
}

// What of a failed post-process run may leave the recording's own folder:
// one line, at most 200 characters. The message is post-meet.sh's whole
// stderr; its last non-empty line names the step that failed.
function shortFailureReason(message: string): string {
  const lines = message.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? 'unknown failure';
  return last.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').slice(0, 200);
}

function eventIdFromAudioFile(audioFile: string): string | null {
  return eventIdInName(path.basename(audioFile, '.m4a'));
}

// `<stamp>__<safe-title>__<eventId>` — the safe title had spaces turned
// into dashes, which is the best a recording with no other record can do.
function titleFromAudioFile(audioFile: string): string {
  const parts = path.basename(audioFile, '.m4a').split('__');
  // Its context.json (written at start) has the real title; the filename is
  // the fallback, and a room-code title keeps its hyphens (titleFromSafeName).
  try {
    const ctx = JSON.parse(fs.readFileSync(audioFile.replace(/\.m4a$/, '.context.json'), 'utf8')) as { title?: unknown };
    if (typeof ctx.title === 'string' && ctx.title.trim()) return ctx.title;
  } catch { /* no context — use the filename */ }
  return parts.length >= 3 ? titleFromSafeName(parts.slice(1, -1).join('__')) : 'Recovered recording';
}

function artifactsInputFor(
  audioFile: string,
  m: { eventId: string; title: string; accountId?: string; startedAt?: number; endsAt?: number },
): UploadArtifactsInput {
  const transcript = audioFile.replace(/\.m4a$/, '.transcript.txt');
  const summary = audioFile.replace(/\.m4a$/, '.summary.md');
  return {
    eventId: m.eventId,
    title: m.title,
    accountId: m.accountId,
    audioFile,
    transcriptFile: fs.existsSync(transcript) ? transcript : null,
    summaryFile: fs.existsSync(summary) ? summary : null,
    startedAt: m.startedAt ?? resolveOriginalStartedAt(m.eventId, audioFile),
    endsAt: m.endsAt,
  };
}

// Recordings below this are restart fragments and empty takes, not meetings.
const BACKFILL_MIN_AUDIO_BYTES = 1024 * 1024;

export interface BackfillReport {
  // Local recordings whose event has no Drive archive in any account.
  missing: number;
  // …of which had a transcript and were queued (or, dry run, would be).
  uploaded: string[];
  // …of which have no transcript or summary yet (pipeline failed or the silence gate
  // refused them); `--reprocess` queues these through the full pipeline.
  needsReprocess: string[];
  // …under BACKFILL_MIN_AUDIO_BYTES, left alone.
  ignoredTiny: number;
  reprocessQueued: number;
}

let backfillQueue: Promise<void> = Promise.resolve();

export interface RehomePlan {
  eventId: string;
  owner: string | null;        // owning account email, null if unresolved
  misplacedIn: string[];       // account emails holding a copy that shouldn't
  // 'merged-elsewhere': a copy that would go is another Mac's merged note (`mergedOn`), so only that Mac can move it.
  action: 'move' | 'already-home' | 'owner-unknown' | 'no-local-copy' | 'merged-elsewhere' | 'could-not-check';
  mergedOn?: string;
}

// Move an event's archive to the account that owns the event: upload the
// local recording there (force: it's the same take), and only once that
// succeeded with no errors, delete the copies other accounts hold. Exists
// to undo 0.8.47's backfill, which archived work meetings in the first
// (personal) account. Queued like backfill; recorder.log has the outcome.
export async function rehomeArchives(eventIds: string[], opts: { dryRun?: boolean } = {}): Promise<RehomePlan[]> {
  const accounts = listAccounts();
  const emailOf = (id: string) => accounts.find((a) => a.id === id)?.email ?? id;
  const archives = await listAllMeetingArchives();
  const local = listRecentRecordings(Number.MAX_SAFE_INTEGER);
  const plans: RehomePlan[] = [];
  for (const eventId of eventIds) {
    const owner = await findEventAccount(eventId);
    const holders = archives.filter((a) => a.eventId === eventId).map((a) => a.accountId);
    const misplaced = holders.filter((h) => h !== owner);
    const take = local.filter((r) => r.eventId === eventId).sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
    const plan: RehomePlan = {
      eventId,
      owner: owner ? emailOf(owner) : null,
      misplacedIn: misplaced.map(emailOf),
      action: !owner ? 'owner-unknown' : misplaced.length === 0 ? 'already-home' : !take ? 'no-local-copy' : 'move',
    };
    if (plan.action === 'move' && take) {
      try {
        for (const acct of misplaced) plan.mergedOn ??= await mergedNoteThere(eventId, acct, take.audioFile) ?? undefined;
        if (plan.mergedOn) plan.action = 'merged-elsewhere';
      } catch (e) {
        rlog(`rehome(${eventId}) could not check the copies to remove: ${e instanceof Error ? e.message : String(e)}`);
        plan.action = 'could-not-check';
      }
    }
    plans.push(plan);
    if (opts.dryRun || plan.action !== 'move' || !owner || !take) continue;
    const input = { ...artifactsInputFor(take.audioFile, { eventId, title: titleFromAudioFile(take.audioFile), accountId: owner }), force: true };
    // `force` counts as the user's own request on a retry too (`asked`): they named this event.
    backfillQueue = backfillQueue.then(async () => {
      const uploaded = await uploadArtifacts(input);
      if (fs.existsSync(pendingMarkerPath(take.audioFile)) || uploaded.length === 0) {
        rlog(`rehome(${eventId}) upload to ${emailOf(owner)} incomplete — misplaced copies kept`);
        return;
      }
      for (const acct of misplaced) {
        // Asked again: the upload may have taken minutes, or waited its turn for hours.
        const why = await mergedNoteThere(eventId, acct, take.audioFile).then((m) => m && `it is a merged note from ${m}`, () => 'Drive did not answer');
        if (why) { rlog(`rehome(${eventId}) kept the copy in ${emailOf(acct)} — ${why}`); continue; }
        const res = await deleteMeetingArchive(eventId, acct);
        rlog(`rehome(${eventId}) removed ${res.driveDeleted} file(s) from ${emailOf(acct)}${res.error ? ` (error: ${res.error})` : ''}`);
      }
    });
  }
  return plans;
}

// One-shot repair for recordings that never reached Drive: diff the local
// recordings dir against every account's archive, upload what has a
// transcript, and (opt-in) re-run the pipeline on the rest. All of it is
// queued serially in the background — multi-hundred-MB uploads, hours of
// whisper — so the CLI (30 s read budget) returns with the plan at once and
// recorder.log records each outcome.
export async function backfillArchive(opts: { dryRun?: boolean; reprocess?: boolean } = {}): Promise<BackfillReport> {
  if (!opts.dryRun) backfillQueue = backfillQueue.then(() => retryPendingUploads()).then(() => undefined);
  // An archive without a transcript or summary is incomplete — what a failed
  // post-process leaves behind now that it uploads the audio anyway — so
  // it counts as missing and its recording is retried like one never sent.
  const archived = new Set((await listAllMeetingArchives())
    .filter((a) => a.has.transcript && a.has.summary).map((a) => a.eventId));
  const local = listRecentRecordings(Number.MAX_SAFE_INTEGER);
  // Several takes of one event: only the biggest is a backfill candidate,
  // the same take the Notes view and the overwrite guard prefer.
  const biggest = new Map<string, typeof local[number]>();
  for (const r of local) {
    if (!r.eventId) continue;
    const cur = biggest.get(r.eventId);
    if (!cur || r.sizeBytes > cur.sizeBytes) biggest.set(r.eventId, r);
  }
  const report: BackfillReport = {
    missing: 0, uploaded: [], needsReprocess: [], ignoredTiny: 0, reprocessQueued: 0,
  };
  for (const [eventId, r] of biggest) {
    if (archived.has(eventId)) continue;
    report.missing++;
    if (r.sizeBytes < BACKFILL_MIN_AUDIO_BYTES) { report.ignoredTiny++; continue; }
    // Upload only a finished note; a transcript without a summary means
    // the pipeline died part-way, so it goes back through it whole.
    if (!r.hasTranscript || !r.hasSummary) { report.needsReprocess.push(r.baseName); continue; }
    report.uploaded.push(r.baseName);
    if (!opts.dryRun) {
      const input = artifactsInputFor(r.audioFile, { eventId, title: titleFromAudioFile(r.audioFile) });
      backfillQueue = backfillQueue.then(() => uploadArtifacts(input)).then(() => undefined);
    }
  }
  if (opts.reprocess && !opts.dryRun) {
    for (const baseName of report.needsReprocess) {
      const r = local.find((x) => x.baseName === baseName);
      if (!r?.eventId) continue;
      const eventId = r.eventId;
      report.reprocessQueued++;
      backfillQueue = backfillQueue.then(() =>
        reprocessRecording(eventId, r.audioFile, titleFromAudioFile(r.audioFile))
          .catch((e) => { rlog(`backfill reprocess(${eventId}) failed:`, e); }));
    }
  }
  rlog(`backfillArchive dryRun=${!!opts.dryRun} missing=${report.missing} uploaded=${report.uploaded.length} needsReprocess=${report.needsReprocess.length} queued=${report.reprocessQueued}`);
  return report;
}

// ── 記住講者的聲音: manual backfill (`ycal voiceprint backfill`) ─────────
// Existing meetings are never re-summarised. This only computes speaker
// vectors (and library matches) for local recordings of the last
// VOICE_MEETING_RETAIN_DAYS days that were diarized but have no stored
// voices yet: diarization is run again on the same channel (to recover the
// turns, which post-meet.sh never kept) and the transcript it writes is
// thrown away. No owner print comes from a backfill — the [Me] segment
// timing is gone with the run that made it. Runs on the post-process queue,
// one meeting at a time, in the background; manual only.
let voiceBackfillState: { queued: number; done: number; failed: number; running: boolean } = {
  queued: 0, done: 0, failed: 0, running: false,
};

export function voiceBackfillStatus(): typeof voiceBackfillState {
  return { ...voiceBackfillState };
}

export function planVoiceBackfill(now = Date.now()): Array<{ eventId: string; audioFile: string; mode: string }> {
  const cutoff = now - VOICE_MEETING_RETAIN_DAYS * 24 * 60 * 60 * 1000;
  const out: Array<{ eventId: string; audioFile: string; mode: string }> = [];
  for (const r of listRecentRecordings(5000)) {
    if (!r.eventId || !r.transcriptFile || r.modifiedAt < cutoff) continue;
    if (voicesForMeeting(r.eventId)) continue;
    let sp: { mode?: string; diarization?: string } | null = null;
    try { sp = JSON.parse(fs.readFileSync(r.audioFile.replace(/\.m4a$/, '.speakers.json'), 'utf-8')); } catch { /* none */ }
    if (sp?.diarization !== 'ok' || (sp.mode !== 'remote' && sp.mode !== 'room')) continue;
    out.push({ eventId: r.eventId, audioFile: r.audioFile, mode: sp.mode });
  }
  return out;
}

export function startVoiceBackfill(): { ok: boolean; queued: number; error?: string } {
  if (!isVoiceprintEnabled()) return { ok: false, queued: 0, error: '記住講者的聲音 is off — `ycal config set recorderVoiceprint.enabled true` first' };
  if (!isDiarizeVenvReady()) return { ok: false, queued: 0, error: 'the diarize venv is not ready — run `ycal recorder setup`' };
  if (voiceBackfillState.running) return { ok: true, queued: voiceBackfillState.queued };
  const plan = planVoiceBackfill();
  voiceBackfillState = { queued: plan.length, done: 0, failed: 0, running: plan.length > 0 };
  ensureHelpersInstalled();
  void (async () => {
    for (const job of plan) {
      try {
        await postProcessQueue.run(() => backfillOneMeeting(job));
        voiceBackfillState.done++;
      } catch (e) {
        voiceBackfillState.failed++;
        rlog(`voiceprint backfill ${job.eventId} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    voiceBackfillState.running = false;
  })();
  return { ok: true, queued: plan.length };
}

/**
 * `ycal recordings check-playback`: which mic lines of a recording are the
 * loudspeakers (recorderRelabelPlayback), without changing anything. The
 * line lengths this needs are not kept, so a copy of the audio is transcribed
 * again in a temp folder that is removed afterwards.
 */
export async function checkPlayback(target: string): Promise<{ eventId: string | null; title: string; report: PlaybackReport }> {
  const takes = listRecentRecordings(Number.MAX_SAFE_INTEGER).filter((r) => r.baseName === target || r.eventId === target);
  if (takes.length === 0) throw new Error(`no recording "${target}" on this Mac (${recordingsDir()})`);
  if (takes.length > 1) throw new Error(`several recordings of that event — name one:\n${takes.map((t) => `  ${t.baseName}`).join('\n')}`);
  const { audioFile, eventId, baseName } = takes[0];
  const state = eventId ? recordings.get(eventId)?.state : undefined;
  if (state === 'recording') throw new Error('still being recorded');
  if (!isVoiceprintEnabled() || !isDiarizeVenvReady()) throw new Error('needs speaker separation and voiceprints switched on and set up');
  return postProcessQueue.run(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-check-playback-'));
    const library = writeLibrarySnapshot();
    const glossary = buildRuntimeFiles(getEffectiveEntries(eventId));
    try {
      if (!library) throw new Error('voiceprints are switched off');
      const copy = path.join(tmp, `${baseName}.m4a`);
      fs.copyFileSync(audioFile, copy, fs.constants.COPYFILE_FICLONE);
      const out = path.join(tmp, 'playback.json');
      const model = getActiveModelPath();
      await execScript([POST_SH, copy, 'check'], {
        timeoutMs: postProcessTimeoutMs(audioFile), cwd: tmp,
        envExtras: {
          YCAL_TRANSCRIPT_ONLY: '1', YCAL_PLAYBACK_REPORT: out, YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: library,
          YCAL_DIARIZE_REQUESTED: '1', YCAL_DIARIZE_ENABLED: '1', YCAL_DIARIZE_PY: DIARIZE_PY, YCAL_DIARIZE_VENV_PY: getDiarizeVenvPython(),
          ...(getUiSettings().recorderRoomSpeakers?.enabled !== false ? { YCAL_ROOM_SPEAKERS: '1' } : {}),
          ...(fs.existsSync(model) ? { YCAL_WHISPER_MODEL: model } : {}),
          ...(glossary.whisperPromptFile ? { YCAL_WHISPER_PROMPT: glossary.whisperPromptFile } : {}),
        },
      });
      if (!fs.existsSync(out)) throw new Error('the voices on the mic could not be told apart — an in-room or one-channel recording, or speaker separation failed');
      const report = JSON.parse(fs.readFileSync(out, 'utf8')) as PlaybackReport;
      const packets = await probePacketTimes(audioFile, buildScriptEnv()), map = packets && timeMap(packets);
      if (map && !map.implausible) for (const l of report.lines) l.off = Math.round(map.real(l.off / 1000) * 1000);   // as the note has it
      return { eventId, title: titleFromAudioFile(audioFile), report };
    } finally {
      glossary.cleanup();
      if (library) { try { fs.unlinkSync(library); } catch { /* */ } }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

async function backfillOneMeeting(job: { eventId: string; audioFile: string; mode: string }): Promise<void> {
  const base = job.audioFile.replace(/\.m4a$/, '');
  let sp: { merge?: { offsetMs?: number; bleed?: { lagMs?: number | null } } } = {};
  try { sp = JSON.parse(fs.readFileSync(`${base}.speakers.json`, 'utf-8')); } catch { /* defaults */ }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-voice-backfill-'));
  const library = writeLibrarySnapshot();
  try {
    if (!library) throw new Error('voiceprints switched off mid-run');
    const chan = job.mode === 'room' ? '0' : '1';   // L = mic (the room), R = system
    const wav = path.join(tmp, 'channel.wav');
    await execScript(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', job.audioFile,
      '-af', `pan=mono|c0=c${chan}`, '-ar', '16000', wav], { timeoutMs: 10 * 60_000 });
    const voices = path.join(tmp, 'voices.json');
    const offset = job.mode === 'room' ? 0 : Math.max(0, Math.round(Number(sp.merge?.offsetMs) || 0));
    await execScript([getDiarizeVenvPython(), DIARIZE_PY,
      '--audio', wav, '--transcript', decodedTranscriptFile(base, path.join(tmp, 'transcript.txt')), '--out', path.join(tmp, 'discarded.txt'),
      '--sys-offset-ms', String(offset), '--voices-out', voices, '--voice-library', library,
      '--voice-mode', job.mode], { timeoutMs: postProcessTimeoutMs(job.audioFile) });
    if (!fs.existsSync(voices)) throw new Error('no voiceprints computed (see recorder.log)');
    // The sidecar has no [Me] vector here, so no owner print is learned.
    ingestVoicesSidecar(job.eventId, voices, resolveOriginalStartedAt(job.eventId, job.audioFile));
    rlog(`voiceprint backfill ${job.eventId}: stored`);
  } finally {
    if (library) { try { fs.unlinkSync(library); } catch { /* */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Is this recording being captured, processed or uploaded, or due to be? (fixTimesRunner.ts) */
export function recordingBusy(audioFile: string, eventId: string | null): boolean {
  const state = eventId ? recordings.get(eventId)?.state : undefined;
  return state === 'recording' || state === 'processing' || state === 'uploading'
    || fs.existsSync(postPendingPath(audioFile)) || fs.existsSync(pendingMarkerPath(audioFile));
}
export const isAnyRecordingLive = (): boolean => [...recordings.values()].some((r) => r.state === 'recording');
