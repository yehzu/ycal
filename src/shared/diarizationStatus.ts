// Did speaker separation actually run for this recording?
//
// post-meet.sh used to fall back to [Me]/[Other] without a trace whenever
// diarization could not run, so a transcript with no speaker labels looked
// the same whether the toggle was off or the venv had been broken for weeks
// (a Homebrew python upgrade leaves the venv's interpreter a dangling
// symlink). The script now writes <base>.speakers.json next to the audio
// with `diarization: "ok" | "disabled" | "skipped:<reason>"`, and the upload
// copies it into the archive's meta.json.
//
// The sidecar is written when the recording is processed and is the ONLY
// source. An earlier version inferred "enabled but venv not ready" at upload
// time from the current settings, which let a later re-upload rewrite the
// record ("disabled" → "skipped:venv-not-ready" or back). That case is now
// reported by the script itself: yCal passes YCAL_DIARIZE_REQUESTED=1
// whenever the toggle is on, and the script writes "skipped:venv-not-ready"
// when it was not also handed an interpreter.
//
// Pure on purpose (tests/speakers/check.mjs).

export interface SpeakerSidecar {
  // 'remote' — mic = the user, system channel = everyone else.
  // 'room'   — the system channel was silent: everyone is on the mic.
  // 'mono'   — one-channel recording, nothing to separate.
  mode?: string;
  diarization?: string;
}

export function parseSpeakerSidecar(text: string | null | undefined): SpeakerSidecar | null {
  if (!text) return null;
  try {
    const d: unknown = JSON.parse(text);
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    const o = d as Record<string, unknown>;
    return {
      mode: typeof o.mode === 'string' ? o.mode : undefined,
      diarization: typeof o.diarization === 'string' ? o.diarization : undefined,
    };
  } catch {
    return null;
  }
}

export function isDiarizationSkipped(status: string | undefined): boolean {
  return typeof status === 'string' && status.startsWith('skipped:');
}
