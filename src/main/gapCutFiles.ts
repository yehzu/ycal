// B' (gap cut) on disk — Electron-free so tests/continuous runs the same
// code postProcess does. The rule itself is pure (@shared/continuousRecording
// #remapCutTranscript); this file reads and writes the files next to the audio.

import fs from 'node:fs';
import { remapCutTranscript } from '@shared/continuousRecording';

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
  opts: { since: number; startedAtMs: number; tzOffsetMin: number },
): boolean {
  const base = audioFile.replace(/\.m4a$/, '');
  const tPath = `${base}.transcript.txt`;
  let st: fs.Stats;
  try { st = fs.statSync(tPath); } catch { return false; }
  if (st.mtimeMs < opts.since) return false;
  fs.writeFileSync(`${base}.gaps.json`, JSON.stringify({ version: 1, cuts }, null, 2));
  const text = fs.readFileSync(tPath, 'utf8');
  fs.writeFileSync(tPath, remapCutTranscript(text, cuts, opts.startedAtMs, opts.tzOffsetMin));
  // Loudspeaker lines left out of it carry the same clock.
  const removed = `${base}.removed.txt`;
  if (fs.existsSync(removed)) {
    // The only copy: whole or not at all.
    fs.writeFileSync(`${removed}.tmp`, remapCutTranscript(fs.readFileSync(removed, 'utf8'), cuts, opts.startedAtMs, opts.tzOffsetMin));
    fs.renameSync(`${removed}.tmp`, removed);
  }
  return true;
}
