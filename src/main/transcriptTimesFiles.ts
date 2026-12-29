// Transcript times on disk (@shared/transcriptTimes has the why). Electron-free.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { type PacketTimes, type TimesRecord, isRealTime, onDecodedClock, parsePacketTimes, parseTimesRecord } from '@shared/transcriptTimes';
import { textHash } from './textHash';

export const timesPath = (base: string): string => `${base}.times.json`;

export function readTimesRecord(base: string): TimesRecord | null {
  try { return parseTimesRecord(fs.readFileSync(timesPath(base), 'utf8')); } catch { return null; }
}

/** The hash of this recording's transcript when its times were moved to the recording's, for the archive's metadata. */
export function realTimesOf(audioFile: string): string | undefined {
  const base = audioFile.replace(/\.m4a$/, '');
  try {
    const text = fs.readFileSync(`${base}.transcript.txt`, 'utf8');
    return isRealTime(text, readTimesRecord(base)) ? textHash(text) : undefined;
  } catch { return undefined; }
}

/** The transcript as the decoded sound has it: the file itself, or a copy at `copyTo` with whisper's own times. */
export function decodedTranscriptFile(base: string, copyTo: string): string {
  const file = `${base}.transcript.txt`, text = fs.readFileSync(file, 'utf8'), decoded = onDecodedClock(text, readTimesRecord(base));
  if (decoded === text) return file;
  fs.writeFileSync(copyTo, decoded);
  return copyTo;
}

/** The times of a recording's packets; null when ffprobe can't say (about a second per hour of recording). */
export function probePacketTimes(audioFile: string, env: NodeJS.ProcessEnv, timeoutMs = 120_000): Promise<PacketTimes | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    try {
      const proc = spawn('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate:packet=pts_time', '-of', 'csv', audioFile],
        { env, stdio: ['ignore', 'pipe', 'ignore'] });
      const timer = setTimeout(() => proc.kill('SIGTERM'), timeoutMs);
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.on('error', () => { clearTimeout(timer); resolve(null); });
      proc.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? parsePacketTimes(Buffer.concat(chunks).toString()) : null); });
    } catch { resolve(null); }
  });
}
