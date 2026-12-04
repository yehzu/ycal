// recorderMemory — the recorder's "do not do this again" table, on disk.
//
// Which rooms' recordings ended here (and how), which events were already
// asked about, which recordings the owner stopped by hand. In memory alone,
// an app relaunch (an update, a crash) forgot all three: a room recording
// stopped by hand started again off its still-open tab, and the "record?"
// prompt repeated. The rules and the file format are in @shared/roomMode
// (pure); this is only the file.
//
// Per-device, next to device.json in userData — never cloud-routed: what
// one Mac recorded says nothing about another.

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { type RecorderMemory, parseRecorderMemory, pruneRecorderMemory } from '@shared/roomMode';

const FILE = (): string => path.join(app.getPath('userData'), 'recorder-state.json');

export function loadRecorderMemory(now: number): RecorderMemory {
  let raw: string | null = null;
  try { raw = fs.readFileSync(FILE(), 'utf8'); } catch { /* first run */ }
  return parseRecorderMemory(raw, now);
}

// Temp + rename, so a crash mid-write leaves the previous file, not half of
// a new one. Best-effort: a failed write costs the memory across a restart,
// never a recording.
export function saveRecorderMemory(memory: RecorderMemory, now: number): void {
  const file = FILE();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(pruneRecorderMemory(memory, now)));
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* */ }
    console.error('[yCal recorder] failed to save recorder-state.json', e);
  }
}
