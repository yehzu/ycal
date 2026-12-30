// Which Meet rooms are open in Zen / Firefox on this Mac: finds the running
// browser's session file and hands it to @shared/firefoxSession. Read only,
// and nothing but room codes is kept.
//
// On the main process on purpose: 600 tabs (3 MB of JSON) take about 10 ms at
// worst, only when the file has changed, and a worker would need a bundle of
// its own. A file too large is not opened, and one that made no sense is not
// tried again until the browser has rewritten it.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { rlog } from './recorderLog';
import { MAX_FILE_BYTES, decodeMozLz4, roomsOfSession, type SessionRooms } from '@shared/firefoxSession';

// `app` is the process name, also what System Events calls it (any case).
const BROWSERS = [
  { app: 'zen', dir: 'zen' },
  { app: 'firefox', dir: 'Firefox' },
] as const;

// A quit removes the file, a crash leaves it: only a running browser's counts.
function running(app: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/pgrep', ['-ix', app], { timeout: 3_000 }, (err) => {
      if (!err) resolve(true);
      else if (err.code === 1) resolve(false);
      else reject(err);
    });
  });
}

// The profile in use is the one whose file was written last.
function newestSession(dir: string): { file: string; mtimeMs: number; size: number } | null {
  const profiles = path.join(os.homedir(), 'Library', 'Application Support', dir, 'Profiles');
  let newest: { file: string; mtimeMs: number; size: number } | null = null;
  let names: string[];
  try { names = fs.readdirSync(profiles); } catch { return null; }
  for (const name of names) {
    const file = path.join(profiles, name, 'sessionstore-backups', 'recovery.jsonlz4');
    try {
      const { mtimeMs, size } = fs.statSync(file);
      if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs, size };
    } catch { /* a profile never opened, or closed */ }
  }
  return newest;
}

// Said once until it works again, not on every probe.
const failedSaid = new Set<string>();
const cache = new Map<string, { file: string; mtimeMs: number; rooms: SessionRooms | null }>();

export interface FirefoxRoomTabs {
  /** Per browser that answered, by process name. */
  byApp: Map<string, SessionRooms>;
  /** One is running but its tabs could not be read: "no rooms" is unproven. */
  unanswered: boolean;
}

export async function probeFirefoxRoomTabs(): Promise<FirefoxRoomTabs> {
  const byApp = new Map<string, SessionRooms>();
  let unanswered = false;
  for (const { app, dir } of BROWSERS) {
    try {
      if (!(await running(app))) continue;
      const found = newestSession(dir);
      if (!found) { unanswered = true; continue; }
      let hit = cache.get(app);
      if (!hit || hit.file !== found.file || hit.mtimeMs !== found.mtimeMs) {
        if (found.size > MAX_FILE_BYTES) throw new Error('session file too large');
        const bytes = await fs.promises.readFile(found.file);
        let rooms: SessionRooms | null = null;
        try { rooms = roomsOfSession(decodeMozLz4(bytes)); } catch { /* kept as unreadable */ }
        hit = { ...found, rooms };
        cache.set(app, hit);
      }
      if (!hit.rooms) throw new Error('session file unreadable');
      byApp.set(app, hit.rooms);
      failedSaid.delete(app);
    } catch {
      // Not the error itself: a JSON one quotes the file, i.e. some other tab.
      unanswered = true;
      if (!failedSaid.has(app)) rlog(`the open tabs of ${app} could not be read — its Meet rooms are unknown`);
      failedSaid.add(app);
    }
  }
  return { byApp, unanswered };
}
