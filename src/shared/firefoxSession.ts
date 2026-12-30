// The Meet rooms open in Zen or Firefox, read from the browser's own session
// file. Neither can be asked for its tabs the way Chrome and Arc can: a
// window's title is all AppleScript gets, and it names no room. What they do
// is keep every open tab's address in sessionstore-backups/recovery.jsonlz4,
// rewritten within about 15 s of a change (src/main/firefoxTabs.ts finds it).
//
// Pure (tests/zen-tabs/check.mjs). Only Meet room codes leave this file.

import { meetingPageCode } from './roomMode';

export interface SessionRooms {
  /** Every room open in a tab. */
  codes: string[];
  /** The one looked at last: the room on screen, when a window shows a Meet. */
  latest: string | null;
}

const MAGIC = 'mozLz40\0';
const MAX_BYTES = 256 * 1024 * 1024;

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
 */
export function roomsOfSession(json: string): SessionRooms {
  const { windows } = JSON.parse(json) as { windows?: Array<{ tabs?: SessionTab[] }> };
  if (!Array.isArray(windows)) throw new Error('session file has no windows');
  const codes = new Set<string>();
  let latest: string | null = null;
  let latestAt = -Infinity;
  for (const tab of windows.flatMap((w) => w.tabs ?? [])) {
    const entries = tab.entries ?? [];
    // `index` counts from 1.
    const url = entries[(tab.index ?? entries.length) - 1]?.url;
    const code = url ? meetingPageCode(url) : null;
    if (!code) continue;
    codes.add(code);
    const at = tab.lastAccessed ?? 0;
    if (at > latestAt) { latest = code; latestAt = at; }
  }
  return { codes: [...codes], latest };
}
