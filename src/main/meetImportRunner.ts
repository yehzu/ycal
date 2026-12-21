// Notes from Google Meet recordings — the Electron wiring. The decisions are
// @shared/meetImport, the orchestration ./meetImport (Electron-free, tested);
// this file only plugs in Google, Drive, ffmpeg, the recorder and a timer.
//
// Runs on every Mac that can transcribe (the recorder's own tools are set
// up) and has the setting on; the claims in Drive appdata make sure only
// one of them takes any given meeting.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Notification, type BrowserWindow } from 'electron';
import { IPC, type CalendarEvent } from '@shared/types';
import { MEET_IMPORT_SCAN_INTERVAL_MS, scopeState, type MeetImportStatus } from '@shared/meetImport';
import { accountGrantedScopes } from './auth';
import { getMeetRecordingEvent, listMeetRecordingEvents, type RecordedMeetingEvent } from './calendar';
import { getDeviceId, getMeetImportSince } from './device';
import { archiveStateAnywhere } from './meetingArchive';
import { createMeetImporter, extractAudioArgs, type MeetImporter, type SeenCandidate } from './meetImport';
import { createDriveClaimStore, downloadDriveFile, probeDriveFile } from './meetImportDrive';
import {
  forgetRecordingStatus, isEventInPipeline, processMeetImport, recorderPipelineReady, recordingsDir,
} from './meetRecorder';
import { rlog } from './recorderLog';
import { getUiSettings } from './settings';
import { getAccount, listAccounts } from './tokenStore';

const FIRST_SCAN_DELAY_MS = 2 * 60_000;
const WORK_DIR = path.join(os.homedir(), '.ycal', 'meet-import');
const EXTRACT_TIMEOUT_MS = 30 * 60_000;
const CAPABLE_TTL_MS = 5 * 60_000;

let importer: MeetImporter | null = null;
let timer: NodeJS.Timeout | null = null;
let firstTimer: NodeJS.Timeout | null = null;
let win: BrowserWindow | null = null;
// The calendar events behind the candidates, for the recording's context
// (attendees, description) when it is processed.
const events = new Map<string, CalendarEvent>();
let capableCache: { at: number; value: ReturnType<typeof recorderPipelineReady> } | null = null;

function capable(): ReturnType<typeof recorderPipelineReady> {
  if (capableCache && Date.now() - capableCache.at < CAPABLE_TTL_MS) return capableCache.value;
  const value = recorderPipelineReady();
  capableCache = { at: Date.now(), value };
  return value;
}

function seenFrom(r: RecordedMeetingEvent, email: string): SeenCandidate {
  events.set(`${r.event.accountId}|${r.event.id}`, r.event);
  return {
    eventId: r.event.id,
    accountId: r.event.accountId,
    accountEmail: email,
    organizer: r.organizer,
    title: r.event.title,
    start: Date.parse(r.event.start),
    end: Date.parse(r.event.end),
    allDay: r.event.allDay,
    recordings: r.recordings,
  };
}

function extractAudio(ffmpeg: string, inputs: string[], out: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, extractAudioArgs(inputs, out), { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const kill = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
    const t = setTimeout(() => { kill(); reject(new Error('audio extraction timed out')); }, EXTRACT_TIMEOUT_MS);
    const onAbort = () => { kill(); reject(new Error('cancelled')); };
    signal.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => {
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
      if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().split('\n').pop() ?? ''}`));
    });
  });
}

function push(status: MeetImportStatus): void {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send(IPC.MeetImportStatusChanged, status); } catch { /* best-effort */ }
}

function build(): MeetImporter {
  return createMeetImporter({
    now: () => Date.now(),
    deviceId: () => getDeviceId(),
    host: os.hostname(),
    log: (line) => rlog(line),
    enabled: () => getUiSettings().recorderMeetImport?.enabled !== false,
    capable: () => capable(),
    since: () => getMeetImportSince(),
    accounts: () => listAccounts().map((a) => ({ id: a.id, email: a.email })),
    scopes: async (accountId) => {
      const acc = getAccount(accountId);
      return acc ? accountGrantedScopes(acc) : null;
    },
    scopeStateOf: scopeState,
    listCandidates: async (accountId, timeMin, timeMax) => {
      const email = getAccount(accountId)?.email ?? accountId;
      const list = await listMeetRecordingEvents(accountId, new Date(timeMin).toISOString(), new Date(timeMax).toISOString());
      return list.map((r) => seenFrom(r, email));
    },
    getCandidate: async (accountId, eventId) => {
      const r = await getMeetRecordingEvent(accountId, eventId);
      return r ? seenFrom(r, getAccount(accountId)?.email ?? accountId) : null;
    },
    archived: (eventId) => archiveStateAnywhere(eventId),
    inPipeline: (eventId) => isEventInPipeline(eventId),
    claims: createDriveClaimStore(),
    download: (accountId, fileId, dest, opts) => downloadDriveFile(accountId, fileId, dest, opts),
    probe: (accountId, fileId) => probeDriveFile(accountId, fileId),
    extractAudio: (inputs, out, signal) => {
      const ffmpeg = capable().ffmpeg;
      if (!ffmpeg) return Promise.reject(new Error('ffmpeg not found'));
      return extractAudio(ffmpeg, inputs, out, signal);
    },
    process: async ({ candidate, audioFile, extraContext }) => {
      const seen = [...events.entries()].find(([k]) => k.endsWith(`|${candidate.eventId}`))?.[1];
      const event: CalendarEvent = {
        ...(seen ?? {
          id: candidate.eventId, calendarId: 'primary', start: new Date(candidate.start).toISOString(),
          end: new Date(candidate.end).toISOString(), allDay: false, title: candidate.title, location: null,
          description: null, color: '#888888', colorId: null, htmlLink: null, status: 'confirmed',
          eventType: 'default', rsvp: null,
        }),
        accountId: candidate.accountId,
      } as CalendarEvent;
      return processMeetImport(event, audioFile, extraContext);
    },
    workDir: WORK_DIR,
    recordingsDir: recordingsDir(),
    onStatus: push,
    onTakeDeleted: (eventId) => forgetRecordingStatus(eventId),
    notify: (title, body) => { new Notification({ title, body }).show(); },
  });
}

export function startMeetImport(window: BrowserWindow): void {
  win = window;
  if (importer) return;
  importer = build();
  // Leftovers of a run the app quit in the middle of.
  try { fs.rmSync(WORK_DIR, { recursive: true, force: true }); } catch { /* */ }
  firstTimer = setTimeout(() => { void importer?.scan(); }, FIRST_SCAN_DELAY_MS);
  timer = setInterval(() => { void importer?.scan(); }, MEET_IMPORT_SCAN_INTERVAL_MS);
}

export function stopMeetImport(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (timer) clearInterval(timer);
  firstTimer = timer = null;
  importer?.stop();
}

export function meetImportStatus(): MeetImportStatus | null {
  return importer?.status() ?? null;
}

/** For `ycal recordings from-meet` and Settings' "Check now". */
export async function meetImportRequest(eventId: string, opts: { force?: boolean; reprocess?: boolean; extraContext?: string } = {}) {
  // Only the running app imports: an in-process `--cli` would exit mid-download.
  if (!importer) return { ok: false, message: 'The yCal app is not running here — start it and try again.' };
  return importer.request(eventId, opts);
}

/** Start a scan without waiting for it (CLI). false = not running here. */
export function meetImportScanStart(): boolean {
  if (!importer) return false;
  capableCache = null;
  void importer.scan();
  return true;
}

export async function meetImportScanNow(): Promise<MeetImportStatus | null> {
  if (!importer) return null;
  capableCache = null;
  await importer.scan();
  return importer.status();
}
