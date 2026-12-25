// Measuring a finished recording for @shared/heardSound, and the marker of one
// that was set aside as silent. Electron-free.
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { LEVEL_WINDOW_MS, heardIn, type HeardSound, type NoSound } from '@shared/heardSound';

const RATE = 8000;
const SILENCE_DB = -120;

/** Reads the whole file once (seconds for an hour of it), in a process of its
 *  own. Null when ffmpeg is missing, fails or finds no audio. */
export function measureSound(file: string, env: NodeJS.ProcessEnv, timeoutMs = 180_000): Promise<HeardSound | null> {
  return new Promise((resolve) => {
    const channels: number[][] = [[], []];
    let rest = '';
    let done = false;
    const end = (r: HeardSound | null): void => { if (!done) { done = true; resolve(r); } };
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
      proc.on('close', (code) => { clearTimeout(timer); end(code === 0 && channels[0].length > 0 ? heardIn(channels) : null); });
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
    return { at: Number(m.at) || 0, ranSec: m.ranSec, heardSec: typeof m.heardSec === 'number' ? m.heardSec : null };
  } catch { return undefined; }
}
