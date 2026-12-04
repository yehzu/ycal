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
// One case the script cannot see: yCal only asks it to diarize when the venv
// is ready, so "enabled in Settings, venv not ready" reaches the script as
// plain "not asked" and it reports "disabled". That is resolved here, from
// the setting and the venv probe.
//
// Pure on purpose (tests/speakers/check.mjs): main reads the sidecar,
// the setting and the probe, and hands them over.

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

// undefined = nothing is known (a recording processed before the sidecar
// existed): the caller keeps whatever the archive already says rather than
// stamping a guess.
export function resolveDiarizationStatus(input: {
  sidecar: SpeakerSidecar | null;
  enabled: boolean;
  venvReady: boolean;
}): string | undefined {
  const reported = input.sidecar?.diarization;
  if (!reported) return undefined;
  if (reported === 'disabled' && input.enabled && !input.venvReady) {
    return 'skipped:venv-not-ready';
  }
  return reported;
}

export function isDiarizationSkipped(status: string | undefined): boolean {
  return typeof status === 'string' && status.startsWith('skipped:');
}
