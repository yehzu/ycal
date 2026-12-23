// `ycal recordings fix-times` in the app: fixTimes.ts with the real Drive,
// ffprobe and recorder. In the background: hundreds of transcripts, each a few
// requests to Drive. The report is a file of its own, written while it runs.
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type FixReport, type FixRow, type FixTimesDeps, restoreTimes, runFixTimes } from './fixTimes';
import { downloadArchivedAudio, readArchivedTranscripts, replaceArchivedTranscript, timesMarked } from './meetingArchive';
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
    transcripts: async (only) => (await readArchivedTranscripts(only)).map((a) => ({ ...a, marked: timesMarked(a.meta, a.text) })),
    replace: replaceArchivedTranscript,
    audio: (id, accountId) => downloadArchivedAudio(id, accountId, path.join(os.tmpdir(), 'ycal-fix-times')),
  },
  busy: recordingBusy,
  recordingNow: isAnyRecordingLive,
  willSend: rememberSent,
  now: () => new Date(),
  log: rlog,
});

export function startFixTimes(opts: { ids?: string[]; apply?: boolean; fromDrive?: boolean }): { ok: boolean; error?: string } {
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

export async function undoFixTimes(eventId: string): Promise<FixRow[]> {
  if (running()) throw new Error('a fix-times run is under way — see --status');
  return restoreTimes(deps(), eventId);
}
