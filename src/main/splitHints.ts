// The proposal to cut a recording in two, beside the recording
// (`<base>.split-hint.json`): when it is made is @shared/splitHint, what the
// user does with it recordingSplit.ts. Electron-free.
import * as fs from 'node:fs';
import { cutPoint, micEnds } from '@shared/splitHint';
import { readLevels } from './soundCheck';

export interface SplitHintFile {
  version: 1;
  /** The next meeting, that the second part would be of. */
  eventId: string;
  title: string;
  /** When the first was last heard, in seconds, to the minute. */
  quietSec: number;
  /** Where to cut, read from the finished recording. */
  cutSec?: number;
  /** Where the microphone ended, when that was well before the recording did. */
  untilSec?: number;
  /** The user wants to hear no more of it. */
  dismissed?: true;
}

export const splitHintPath = (audioFile: string): string => audioFile.replace(/\.m4a$/, '.split-hint.json');

export function readHint(audioFile: string): SplitHintFile | null {
  try {
    const h = JSON.parse(fs.readFileSync(splitHintPath(audioFile), 'utf8')) as SplitHintFile;
    return h?.version === 1 && typeof h.eventId === 'string' && Number.isFinite(h.quietSec) ? h : null;
  } catch { return null; }
}

export function writeHint(audioFile: string, h: SplitHintFile): void {
  const f = splitHintPath(audioFile);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(h, null, 2));
  fs.renameSync(`${f}.tmp`, f);
}

export function dropHint(audioFile: string): void { fs.rmSync(splitHintPath(audioFile), { force: true }); }

/** Never proposed again for this recording. */
export function dismissHint(audioFile: string): void {
  const h = readHint(audioFile);
  if (h && !h.dismissed) writeHint(audioFile, { ...h, dismissed: true });
}

/** The recording is finished: finds the pause to cut in. Without it the minute has to do. */
export async function refineHint(audioFile: string, env: NodeJS.ProcessEnv): Promise<SplitHintFile | null> {
  const h = readHint(audioFile);
  if (!h || h.cutSec !== undefined) return h;
  const levels = await readLevels(audioFile, env);
  if (!levels) return h;
  const [mic, sys] = levels, cutSec = cutPoint({ mic, sys: sys.length ? sys : mic }, h.quietSec), untilSec = micEnds(mic);
  const now = readHint(audioFile);   // turned down, or gone, meanwhile
  if (!now || cutSec === null) return now;
  const next = { ...now, cutSec, ...(untilSec !== null && untilSec > cutSec + 60 ? { untilSec } : {}) };
  writeHint(audioFile, next);
  return next;
}
