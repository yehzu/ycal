// `ycal recordings fix-times` in the app: fixTimes.ts with the real Drive,
// ffprobe and recorder. In the background: hundreds of transcripts, each a few
// requests to Drive. The report is a file of its own, written while it runs.
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type FixReport, type FixRow, type FixTimesDeps, restoreTimes, runFixTimes } from './fixTimes';
import { downloadArchivedAudio, readArchivedTranscripts, replaceArchivedTranscript, settleArchivedTranscript } from './meetingArchive';
import { buildScriptEnv, isAnyRecordingLive, recordingBusy, recordingsDir } from './meetRecorder';
import { rememberSent } from './recordingMerge';
import { rlog } from './recorderLog';
import { probePacketTimes } from './transcriptTimesFiles';

let current: FixReport | null = null;
const reportFile = (): string => path.join(app.getPath('userData'), 'fix-times-report.json');
const running = (): boolean => current !== null && !current.finished && !current.stopped;

const deps = (): FixTimesDeps => ({
  recordingsDir: recordingsDir(),
  backupDir: path.join(app.getPath('userData'), 'transcript-times-backup'),
  probe: (f) => probePacketTimes(f, buildScriptEnv()),
  drive: {
    transcripts: readArchivedTranscripts,
    settle: settleArchivedTranscript,
    replace: replaceArchivedTranscript,
    audio: (id, accountId) => downloadArchivedAudio(id, accountId, path.join(os.tmpdir(), 'ycal-fix-times')),
  },
  busy: recordingBusy,
  recordingNow: isAnyRecordingLive,
  willSend: rememberSent,
  now: () => new Date(),
  log: rlog,
});

export function startFixTimes(opts: { ids?: string[]; all?: boolean; apply?: boolean; fromDrive?: boolean }): { ok: boolean; error?: string } {
  // An empty shell variable must not turn "this one" into every meeting there is.
  if (opts.ids?.some((x) => !x.trim())) return { ok: false, error: 'an empty id — name the recordings, or say --all' };
  if (opts.all && opts.ids?.length) return { ok: false, error: 'either ids or --all' };
  if (opts.apply && !opts.all && !opts.ids?.length) return { ok: false, error: '--apply needs to know which: name the recordings, or say --all' };
  if (running()) return { ok: false, error: 'already running — see --status' };
  const report: FixReport = { apply: opts.apply === true, at: new Date().toISOString(), finished: false, rows: [] };
  current = report;
  const save = (): void => { try { fs.writeFileSync(reportFile(), JSON.stringify(report, null, 2)); } catch { /* --status shows it all the same */ } };
  const timer = setInterval(save, 5_000);
  void runFixTimes(deps(), opts, report)
    .catch((e: unknown) => { report.stopped = e instanceof Error ? e.message : String(e); })
    .finally(() => { clearInterval(timer); save(); rlog(`fix-times ${report.stopped ? `stopped: ${report.stopped}` : 'finished'} (apply=${report.apply})`); });
  return { ok: true };
}

export function fixTimesStatus(): { report: FixReport | null; file: string } {
  const file = reportFile();
  if (current) return { report: current, file };
  try { return { report: JSON.parse(fs.readFileSync(file, 'utf8')) as FixReport, file }; } catch { return { report: null, file }; }
}

export async function undoFixTimes(eventId: string, only?: string): Promise<FixRow[]> {
  if (!eventId.trim()) throw new Error('--restore needs an event id');
  if (only !== undefined && !only.trim()) throw new Error('--only needs a recording\'s file stem, or drive');
  if (running()) throw new Error('a fix-times run is under way — see --status');
  return restoreTimes(deps(), eventId, only);
}
