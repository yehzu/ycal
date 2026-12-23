// System audio that went missing while a recording ran: how long, what the
// transcript and the note say about it, and when the user hears of it. Pure —
// no Electron, no I/O, no clock. The facts come from record-meet.sh's watcher
// (<id>.system-audio.log: `lost <since>` / `gap <since> <to>`, epoch seconds);
// the microphone keeps recording throughout. Tests: tests/system-audio.
//
// The same for the microphone, when yCal may switch it (YCAL_MIC_FEEDER):
// <id>.mic-gap.log has the same lines, and system audio goes on without it.

import { gapLine } from './continuousRecording';
import type { RecordingStatus } from './types';

export interface AudioGap { from: number; to: number }   // epoch ms

/** Shorter losses are nothing to mention: a screen share starting costs one or two seconds. */
export const SYSTEM_AUDIO_GAP_MIN_MS = 20_000;

/** The microphone: a switch to another one takes a few seconds, more than this means there was none. */
export const MIC_GAP_MIN_MS = 10_000;

/** The silence gate's floor for a recording with such a gap: a microphone alone is quieter than a call. */
export const MIC_ONLY_MEAN_DB_THRESHOLD = -60;

/** The watcher's file → the stretches that ended, and since when it is missing now (null = it is not). */
export function parseSystemAudioLog(text: string): { gaps: AudioGap[]; lostSince: number | null } {
  const gaps: AudioGap[] = [];
  let lostSince: number | null = null;
  for (const line of text.split('\n')) {
    const m = /^(lost|gap) (\d+)(?: (\d+))?$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'lost') lostSince = +m[2] * 1000;
    else if (m[3]) { gaps.push({ from: +m[2] * 1000, to: +m[3] * 1000 }); lostSince = null; }
  }
  return { gaps, lostSince };
}

/** Was any system audio missing in the last `ms`? Then its level says nothing about the call. */
export function systemAudioMissingWithin(text: string, now: number, ms: number): boolean {
  const { gaps, lostSince } = parseSystemAudioLog(text);
  return lostSince !== null || gaps.some((g) => g.to > now - ms);
}

/** The gaps worth mentioning in a recording that ran from `startedAt` to `stoppedAt`. */
export function gapsOfRecording(text: string, startedAt: number, stoppedAt: number, minMs = SYSTEM_AUDIO_GAP_MIN_MS): AudioGap[] {
  const { gaps, lostSince } = parseSystemAudioLog(text);
  return [...gaps, ...(lostSince === null ? [] : [{ from: lostSince, to: stoppedAt }])]
    .map((g) => ({ from: Math.max(g.from, startedAt), to: Math.min(g.to, stoppedAt) }))
    .filter((g) => g.to - g.from >= minMs);
}

/** What follows `[gap HH:MM–HH:MM]` in the transcript. post-meet.sh looks for these words too. */
export const SYSTEM_AUDIO_MARK = 'system audio missing, mic only';

/** …and for a stretch without the microphone. post-meet.sh knows these words as well. */
export const MIC_MARK = 'microphone missing, system audio only';

/** How the lines above such a note begin (post-meet.sh writes them). */
export const AUDIO_NOTICES = ['> ⚠ System audio missing ', '> ⚠ Your microphone was missing '];

const MARK_RE = new RegExp(`^\\[gap \\d{2}:\\d{2}[–-]\\d{2}:\\d{2}\\] (${SYSTEM_AUDIO_MARK}|${MIC_MARK})$`);
/** Is this line about the recording itself, system audio or the microphone? */
export const isSystemAudioMark = (line: string): boolean => MARK_RE.test(line);

/**
 * One line per gap for post-meet.sh (YCAL_SYSTEM_AUDIO_GAPS):
 * `<second it belongs at><TAB><the transcript line>`. The second is on the
 * timeline of what is transcribed: `cuts` = the silent stretches taken out of it.
 */
export function systemAudioMarks(
  gaps: ReadonlyArray<AudioGap>, startedAt: number, tzOffsetMin: number,
  cuts: ReadonlyArray<{ start: number; end: number }> = [],
  micGaps: ReadonlyArray<AudioGap> = [],
): string {
  const all = [...gaps.map((g) => ({ ...g, words: SYSTEM_AUDIO_MARK })), ...micGaps.map((g) => ({ ...g, words: MIC_MARK }))]
    .sort((a, b) => a.from - b.from);
  return all.map((g) => {
    const at = Math.max(0, (g.from - startedAt) / 1000);
    const removed = cuts.reduce((sum, c) => sum + Math.max(0, Math.min(at, c.end) - c.start), 0);
    return `${Math.floor(at - removed)}\t${gapLine(g.from, g.to, tzOffsetMin)} ${g.words}\n`;
  }).join('');
}

/**
 * Tell the user now that only the microphone is being recorded? Once per
 * recording, after 20 s without system audio. While the screen is locked or
 * the display asleep (that is what "no display" means) macOS holds
 * notifications back without a sound, so it waits; and it waits one more look
 * after that, because system audio usually returns with the display.
 */
export function judgeMicOnlyNotice(o: {
  lostSince: number | null; now: number; screenOff: boolean; sent: boolean; seenOnBefore: boolean;
}): { notify: boolean; seenOn: boolean } {
  const due = o.lostSince !== null && o.now - o.lostSince >= SYSTEM_AUDIO_GAP_MIN_MS && !o.sent && !o.screenOff;
  return { notify: due && o.seenOnBefore, seenOn: due };
}

/**
 * Tell the user now that their microphone is not being recorded? Once per
 * loss: a second one may last for the rest of the meeting. Behind a locked
 * screen it waits, as above. `log` = <id>.mic-gap.log, where `told` is noted.
 */
export function micLostToTell(log: string, now: number, locked: boolean): number | null {
  const { lostSince } = parseSystemAudioLog(log);
  if (lostSince === null || locked || now - lostSince < MIC_GAP_MIN_MS) return null;
  return log.lastIndexOf('told') > log.lastIndexOf('lost') ? null : lostSince;
}

/**
 * Did the recording start on another microphone because the first gave no
 * sound? From what record-meet.sh wrote while starting. Null when none has
 * delivered yet: that is a microphone missing, which is told on its own.
 */
export function startedOnAnotherMic(stderr: string): { silent: string; used: string } | null {
  if (/^\[record-meet\] mic: no audio yet/m.test(stderr)) return null;
  const silent = /^\[record-meet\] mic: no audio from "(.*)" — trying another device$/m.exec(stderr)?.[1];
  const used = [...stderr.matchAll(/^\[record-meet\] mic: "(.*)" \[avfoundation :\d+\]/gm)].pop()?.[1];
  if (!silent || !used || silent === used) return null;
  return silent === 'voiceproc-mic' ? { silent: 'voice processing', used: `${used} without it` } : { silent, used };
}

/** What a live recording goes without right now, in the words of the menus; null = nothing. */
export function missingNow(r: Pick<RecordingStatus, 'systemAudioLostSince' | 'micLostSince'>): { short: string; long: string } | null {
  const [sys, mic] = [r.systemAudioLostSince !== undefined, r.micLostSince !== undefined];
  if (sys && mic) return { short: 'no sound', long: 'System audio and the microphone are both missing. yCal keeps trying.' };
  if (sys) return { short: 'mic only', long: 'System audio is missing — the microphone keeps recording.' };
  if (mic) return { short: 'no mic', long: 'Your microphone is missing — the others are still being recorded.' };
  return null;
}

/** How long a recording that stopped by itself stays in the menu bar. */
export const STOPPED_NOTICE_MS = 30 * 60_000;

/**
 * The menu bar's words about recordings; null = nothing to say, show the next
 * meeting. A recording that stopped by itself is shown until the user opened
 * the menu, another recording started, or half an hour passed.
 */
export function menuBarRecording(
  recordings: ReadonlyArray<RecordingStatus>, menuOpenedAt: number, now: number,
): { mark: string; title: string } | null {
  const live = recordings.find((r) => r.state === 'recording');
  if (live) {
    const title = live.title?.trim() || 'Recording';
    const missing = missingNow(live);
    return missing ? { mark: `⚠ ${missing.short} ·`, title } : { mark: '●', title };
  }
  const stopped = recordings
    .filter((r) => r.stoppedItselfAt !== undefined && r.stoppedItselfAt > menuOpenedAt && now - r.stoppedItselfAt < STOPPED_NOTICE_MS
      && !recordings.some((o) => o !== r && o.startedAt > r.stoppedItselfAt!))
    .sort((a, b) => b.stoppedItselfAt! - a.stoppedItselfAt!)[0];
  return stopped ? { mark: '✗ Rec stopped ·', title: stopped.title?.trim() || 'Recording' } : null;
}
