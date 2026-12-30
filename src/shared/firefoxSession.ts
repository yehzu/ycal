// The Meet rooms open in Zen or Firefox, read from the browser's own session
// file. Neither can be asked for its tabs the way Chrome and Arc can: a
// window's title is all AppleScript gets, and it names no room. What they do
// is keep every open tab's address in sessionstore-backups/recovery.jsonlz4,
// rewritten within about 15 s of a change (src/main/firefoxTabs.ts finds it).
//
// Pure (tests/companion/check.mjs). Only Meet room codes leave this file.

import { meetingPageCode } from './roomMode';

export interface SessionRooms {
  /** Every room open in a tab. */
  codes: string[];
  /** The one looked at last: the room on screen, when a window shows a Meet. */
  latest: string | null;
}

const MAGIC = 'mozLz40\0';
/** Hundreds of tabs are a few MB; past these it is not worth stopping the app to read. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;

/** Mozilla's .jsonlz4: 8 bytes of magic, the length (LE32), one LZ4 block. Throws on anything else. */
export function decodeMozLz4(file: Buffer): string {
  if (file.length < 12 || file.toString('latin1', 0, 8) !== MAGIC) throw new Error('not a jsonlz4 file');
  const size = file.readUInt32LE(8);
  if (size > MAX_BYTES) throw new Error('session file too large');
  const out = Buffer.allocUnsafe(size);
  let i = 12;
  let o = 0;
  const longer = (n: number): number => {
    if (n !== 15) return n;
    let b: number;
    do {
      if (i >= file.length) throw new Error('session file cut short');
      b = file[i++];
      n += b;
    } while (b === 255);
    return n;
  };
  while (i < file.length) {
    const token = file[i++];
    const literals = longer(token >> 4);
    if (i + literals > file.length || o + literals > size) throw new Error('session file damaged');
    file.copy(out, o, i, i + literals);
    i += literals;
    o += literals;
    if (i >= file.length) break;
    if (i + 2 > file.length) throw new Error('session file cut short');
    const back = file.readUInt16LE(i);
    i += 2;
    const match = longer(token & 15) + 4;
    if (back === 0 || back > o || o + match > size) throw new Error('session file damaged');
    // Byte by byte: a match may overlap what it is writing.
    for (const end = o + match; o < end; o++) out[o] = out[o - back];
  }
  if (o !== size) throw new Error('session file cut short');
  return out.toString('utf8');
}

interface SessionTab { entries?: Array<{ url?: string }>; index?: number; lastAccessed?: number }

/**
 * The rooms in a session file. Which tab is selected can't be read from it:
 * Zen lists the tabs of every workspace, but its `selected` counts within the
 * current one. The browser's window titles say whether a Meet is on screen
 * (meetDetector.ts), and the time each tab was last looked at says which.
 *
 * Throws unless it reads as tabs with addresses: "no Meet open" ends a
 * recording, so a format that changed must not pass for it. A file with no
 * tab at all counts as none only if it says the windows were closed.
 */
export function roomsOfSession(json: string): SessionRooms {
  const { windows, _closedWindows: shut } = JSON.parse(json) as { windows?: Array<{ tabs?: SessionTab[] }>; _closedWindows?: unknown[] };
  if (!Array.isArray(windows)) throw new Error('session file has no windows');
  if (windows.length === 0 && Array.isArray(shut) && shut.length > 0) return { codes: [], latest: null };
  let addresses = 0;
  const codes = new Set<string>();
  let latest: string | null = null;
  let latestAt = -Infinity;
  for (const { tabs } of windows) {
    if (!Array.isArray(tabs)) throw new Error('session file has a window without tabs');
    for (const { entries, index, lastAccessed: at } of tabs) {
      if (!Array.isArray(entries)) throw new Error('session file has a tab without entries');
      if (entries.length === 0) continue;   // not loaded yet
      // `index` counts from 1.
      const url = entries[(index ?? entries.length) - 1]?.url;
      if (typeof url !== 'string') throw new Error('session file has a tab without an address');
      addresses++;
      const code = meetingPageCode(url);
      if (!code) continue;
      if (typeof at !== 'number') throw new Error('session file does not say when a tab was looked at');
      codes.add(code);
      if (at > latestAt) { latest = code; latestAt = at; }
    }
  }
  if (addresses === 0) throw new Error('session file has no tabs');
  return { codes: [...codes], latest };
}
