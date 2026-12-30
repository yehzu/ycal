// Measuring a finished recording for @shared/heardSound, reading its transcript
// for @shared/inventedText, and the marker of one that was set aside as silent.
// Electron-free.
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { LEVEL_WINDOW_MS, heardIn, type HeardSound, type NoSound } from '@shared/heardSound';
import { mostRepeated, type HeardOn, type Read } from '@shared/inventedText';

const RATE = 8000;
const SILENCE_DB = -120;

export async function measureSound(file: string, env: NodeJS.ProcessEnv, timeoutMs = 180_000): Promise<HeardSound | null> {
  const channels = await readLevels(file, env, timeoutMs);
  return channels ? heardIn(channels) : null;
}

/** Each channel's level, one reading per LEVEL_WINDOW_MS. Reads the whole file
 *  once (seconds for an hour of it), in a process of its own. Null when ffmpeg
 *  is missing, fails or finds no audio. */
export function readLevels(file: string, env: NodeJS.ProcessEnv, timeoutMs = 180_000): Promise<number[][] | null> {
  return new Promise((resolve) => {
    const channels: number[][] = [[], []];
    let rest = '';
    let done = false;
    const end = (r: number[][] | null): void => { if (!done) { done = true; resolve(r); } };
    try {
      const proc = spawn('ffmpeg', ['-hide_banner', '-nostats', '-loglevel', 'error', '-i', file, '-map', '0:a:0', '-af',
        `aresample=${RATE},asetnsamples=n=${(RATE * LEVEL_WINDOW_MS) / 1000}:p=0,`
        + 'astats=metadata=1:reset=1:measure_perchannel=RMS_level:measure_overall=none,ametadata=mode=print:file=-',
        '-f', 'null', '-'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      const timer = setTimeout(() => { proc.kill('SIGTERM'); end(null); }, timeoutMs);
      proc.stdout.on('data', (chunk: Buffer) => {
        const lines = (rest + chunk.toString()).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          const m = /^lavfi\.astats\.([12])\.RMS_level=(\S+)/.exec(line);
          if (!m) continue;
          const db = parseFloat(m[2]);   // "-inf" is digital silence
          channels[Number(m[1]) - 1].push(Number.isFinite(db) ? Math.max(SILENCE_DB, db) : SILENCE_DB);
        }
      });
      proc.on('error', () => { clearTimeout(timer); end(null); });
      proc.on('close', (code) => { clearTimeout(timer); end(code === 0 && channels[0].length > 0 ? channels : null); });
    } catch {
      end(null);
    }
  });
}

export const noSoundPath = (audioFile: string): string => audioFile.replace(/\.m4a$/, '.no-sound.json');

export function markNoSound(audioFile: string, mark: NoSound): void {
  fs.writeFileSync(noSoundPath(audioFile), JSON.stringify(mark));
}

export function noSoundOf(audioFile: string): NoSound | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(noSoundPath(audioFile), 'utf8')) as Partial<NoSound>;
    if (typeof m.ranSec !== 'number') return undefined;
    const r = m.repeated;
    return { at: Number(m.at) || 0, ranSec: m.ranSec, heardSec: typeof m.heardSec === 'number' ? m.heardSec : null,
      ...(typeof r?.times === 'number' && typeof r.lines === 'number' ? { repeated: { times: r.times, lines: r.lines } } : {}) };
  } catch { return undefined; }
}

const besides = (audioFile: string, ext: string): string => audioFile.replace(/\.m4a$/, ext);
const read = (file: string): string => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** The most frequent line of a recording's transcript, as post-meet.sh left it. */
export function repeatedIn(audioFile: string, on: HeardOn): Read {
  const transcript = read(besides(audioFile, '.transcript.txt'));
  if (!transcript.trim()) return { times: 0, lines: 0, beside: { once: 0, lines: 0 } };
  let room = false;
  try { room = (JSON.parse(read(besides(audioFile, '.speakers.json'))) as { mode?: string }).mode === 'room'; } catch { /* none */ }
  return mostRepeated(transcript, { on, room, speakersLog: read(besides(audioFile, '.speakers.log')) });
}

/** An invented transcript, kept under a name nothing reads: under its own the
 *  recording would count as transcribed. Gone once there is a real one. */
export const inventedTranscriptPath = (audioFile: string): string => besides(audioFile, '.invented-transcript.txt');
