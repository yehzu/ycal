// B' (gap cut) on disk — Electron-free so tests/continuous runs the same
// code postProcess does. The rule itself is pure (@shared/continuousRecording
// #remapCutTranscript); this file reads and writes the files next to the audio.

import fs from 'node:fs';
import { remapCutTranscript } from '@shared/continuousRecording';
import { MIN_SHIFT_SEC, type PacketTimes, type TimesRecord, stampsOf, timeMap, withoutCuts } from '@shared/transcriptTimes';
import { timesPath } from './transcriptTimesFiles';

/**
 * Put a transcription of the cut copy back on the recording's own timeline
 * (a `[gap …]` line per cut) and keep the cuts in `<base>.gaps.json`.
 * Independent of the summary step: post-meet.sh writes transcript.txt before
 * it summarizes, so a run whose summary fails still leaves a finished
 * transcript in cut-copy time — which the failure path uploads and a later
 * summary-only retry reads (neither knows the cuts). Only a transcript this
 * run wrote (mtime ≥ `since`) is remapped: an older one is already on the
 * recording's timeline. The cuts are written first. true = remapped.
 */
export function remapCutTranscriptFile(
  audioFile: string,
  cuts: ReadonlyArray<{ start: number; end: number }>,
  opts: { since: number; startedAtMs: number; tzOffsetMin: number; packets?: PacketTimes | null },
): boolean {
  const base = audioFile.replace(/\.m4a$/, '');
  const tPath = `${base}.transcript.txt`;
  let st: fs.Stats;
  try { st = fs.statSync(tPath); } catch { return false; }
  if (st.mtimeMs < opts.since) return false;
  fs.writeFileSync(`${base}.gaps.json`, JSON.stringify({ version: 1, cuts }, null, 2));
  const text = fs.readFileSync(tPath, 'utf8');
  // A recording with holes in it: the cut copy lost them as well, so its clock
  // is that of the packets that are left. Said in times.json, like any other.
  const whole = opts.packets ? timeMap(opts.packets) : null;
  const left = whole && !whole.implausible && whole.maxShiftSec >= MIN_SHIFT_SEC ? timeMap(withoutCuts(opts.packets!, cuts)) : null;
  const out = remapCutTranscript(text, cuts, opts.startedAtMs, opts.tzOffsetMin, left?.real);
  if (left) {
    const real = stampsOf(out);
    const record: TimesRecord = { version: 1, how: 'transcribed', at: new Date().toISOString(), decoded: real.map((r) => Math.floor(whole!.decoded(r))), real };
    fs.writeFileSync(timesPath(`${base}`), JSON.stringify(record));
  }
  fs.writeFileSync(tPath, out);
  // Loudspeaker lines left out of it carry the same clock.
  const removed = `${base}.removed.txt`;
  if (fs.existsSync(removed)) {
    // The only copy: whole or not at all.
    fs.writeFileSync(`${removed}.tmp`, remapCutTranscript(fs.readFileSync(removed, 'utf8'), cuts, opts.startedAtMs, opts.tzOffsetMin, left?.real));
    fs.renameSync(`${removed}.tmp`, removed);
  }
  return true;
}
