// What `record-meet.sh which-ffmpeg` says, for the people who don't read logs.
// The script decides which ffmpeg records (yCal's own, or the installed one
// when that is missing or does not run); this only reads its line.

export interface RecorderFfmpegState {
  /** yCal's own ffmpeg is the one that records. */
  installed: boolean;
  /** Which one records, and why it is not our own. */
  detail: string;
}

export function readRecorderFfmpegLine(line: string): RecorderFfmpegState {
  const text = line.trim();
  const m = /^(WARNING )?recording with (.+)$/s.exec(text);
  if (!m) return { installed: false, detail: text || 'could not be checked' };
  return { installed: !m[1], detail: m[2] };
}

/** The notification for a recording that yCal's own ffmpeg does not make; null when it does.
 *  `once`: the installed one is 9.1 or later and records as well, so once per launch is enough. */
export function recorderFfmpegNotice(state: RecorderFfmpegState): { title: string; body: string; once: boolean } | null {
  if (state.installed) return null;
  const loses = /drops 10-20% of the sound/.test(state.detail);
  return {
    once: !loses && !/older than 9\.1|version unknown/.test(state.detail) && /^ffmpeg /.test(state.detail),
    title: loses ? 'yCal · this recording will miss some words' : 'yCal · recording with the installed ffmpeg',
    body: `yCal’s own ffmpeg could not be used${loses ? ', and the installed one loses 10-20% of the sound' : ''}. Installing yCal again should fix it. Details in Settings → Recording.`,
  };
}
