#!/usr/bin/env python3
"""
yCal — cross-meeting voiceprints ("記住講者的聲音").

Called from diarize.py (in the diarize venv) after it has labelled the
transcript, only when post-meet.sh passes --voices-out — which it does only
when yCal set YCAL_VOICEPRINT=1, i.e. the setting is on. With the setting
off this module is never imported and nothing here runs or writes.

What it does, per meeting:
  1. a speaker vector for every [SPKn] whose speech, outside any overlap
     with another speaker, adds up to at least `minSpeechS` seconds;
  2. in a remote meeting, a vector for [Me] (the mic channel) — the
     owner's own voice, which yCal accumulates into the owner print. Lines
     the merge marked [Me?] (probably loudspeaker playback) are not used,
     and neither is any mic moment where the system channel was speaking,
     either at the same moment or `bleed lag` later (the mic re-captures the
     loudspeakers that much earlier than the system channel carries them —
     post-meet.sh measures it as speakers.json `merge.bleed.lagMs`);
  3. a match of every [SPKn] against the library snapshot yCal wrote
     (`--voice-library`): auto / candidate / none, one name per meeting.

Model: CAM++ Chinese (iic/speech_campplus_sv_zh-cn_16k-common, Hugging
Face mirror funasr/campplus), Apache-2.0. The network definition is
vendored next to this file (campplus_dtdnn.py / campplus_layers.py, from
modelscope/3D-Speaker, see LICENSE.3D-Speaker.txt); it runs on the torch
the diarize venv already has. The Kaldi filterbank front end is
re-implemented below in torch, so torchaudio is not needed.

The thresholds are NOT defined here. They live in src/shared/voiceprint.ts
(one place) and arrive inside the library snapshot; this file refuses to
match without them.

Output (`--voices-out`, JSON):
  {"version": 1, "model": "...", "mode": "remote|room",
   "speakers": {"SPK1": {"v": [...192 floats], "secs": 31.2}, "Me": {...}},
   "matches":  {"SPK1": {"personId": "...", "name": "...", "score": 0.81,
                         "lead": 0.42, "status": "auto|candidate",
                         "owner": false}}}
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import sys
from pathlib import Path

MODEL_NAME = "campplus-zh-cn-16k-common"
MODEL_REPO = "funasr/campplus"
MODEL_FILE = "campplus_cn_common.bin"
# Pin the snapshot and the bytes: an upstream edit must not change what an
# installed yCal computes (vectors from two models are not comparable).
MODEL_REVISION = "e4b6ede7ce16997aff4ae69fbca1f0175e2afede"
MODEL_SHA256 = "3388cf5fd3493c9ac9c69851d8e7a8badcfb4f3dc631020c4961371646d5ada8"
SR = 16000

# Mechanics of turning turns into audio, not decisions about people (those
# arrive with the snapshot): a piece shorter than this between overlaps is
# not worth embedding; units are at most UNIT_S long; at most MAX_EMBED_S of
# a speaker is embedded (more adds CPU, not accuracy — measured).
MIN_PIECE_S = 1.0
UNIT_S = 15.0
MIN_UNIT_S = 4.0
MAX_EMBED_S = 120.0
# Keep this far from any system-channel speech when collecting the owner's
# mic speech (the measurement used the same guard).
BLEED_GUARD_S = 0.3


def log(msg: str) -> None:
    print(f"[voiceprint] {msg}", file=sys.stderr, flush=True)


# ── interval arithmetic (pure) ───────────────────────────────────────────

def merge_spans(spans):
    out = []
    for s, e in sorted(spans):
        if e <= s:
            continue
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [(s, e) for s, e in out]


def subtract_spans(spans, minus):
    """spans minus every interval of `minus` (both lists of (s, e))."""
    minus = merge_spans(minus)
    out = []
    for s, e in merge_spans(spans):
        cur = s
        for ms, me in minus:
            if me <= cur or ms >= e:
                continue
            if ms > cur:
                out.append((cur, ms))
            cur = max(cur, me)
            if cur >= e:
                break
        if cur < e:
            out.append((cur, e))
    return out


def clean_turns(turns_by_label):
    """Each label's speech minus every moment another label speaks."""
    out = {}
    for lab, spans in turns_by_label.items():
        others = [sp for l2, sps in turns_by_label.items() if l2 != lab for sp in sps]
        out[lab] = [(s, e) for s, e in subtract_spans(spans, others) if e - s >= MIN_PIECE_S]
    return out


def owner_spans(me_segments, sys_turns_raw, sys_offset_s, lag_s):
    """The mic channel's [Me] speech that can safely be called the owner's.

    me_segments: (start, end) on the mic clock of lines labelled exactly Me
    ([Me?] never reaches here). sys_turns_raw: diarization turns on the
    system channel's own clock. Removed: any moment the system channel is
    speaking at the same aligned time (raw - offset), or is about to carry
    what the mic just heard (raw - lag), with a guard either side.
    """
    blocked = []
    for s, e in sys_turns_raw:
        for shift in {sys_offset_s, lag_s, 0.0}:
            blocked.append((s - shift - BLEED_GUARD_S, e - shift + BLEED_GUARD_S))
    keep = subtract_spans(me_segments, blocked)
    return [(s, e) for s, e in keep if e - s >= MIN_PIECE_S]


# ── vectors (pure maths) ─────────────────────────────────────────────────

def _norm(v):
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v] if n > 0 else list(v)


def cosine(a, b):
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    if na == 0 or nb == 0:
        return 0.0
    return sum(x * y for x, y in zip(a, b)) / (na * nb)


def mean_vector(vs):
    vs = [_norm(v) for v in vs if v]
    if not vs:
        return []
    return _norm([sum(col) / len(vs) for col in zip(*vs)])


# ── matching (pure) ──────────────────────────────────────────────────────

def match_speakers(speakers, library, mode):
    """Map each [SPKn] vector to at most one library person.

    speakers: {label: {"v": [...], "secs": float}}. library: the snapshot
    (thresholds + people with centroids + negatives). Returns
    {label: {personId, name, score, lead, status, owner}} for auto and
    candidate matches only. Rules (thresholds from the snapshot):
      - a person is out for a speaker when one of that person's negatives
        (不是他) is at least `negativeBlock` similar to the speaker AND more
        similar to it than the person's own print is — so the rejected
        voice is never suggested as that person again, while the real
        person (closer to their own print) still is;
      - auto: score >= auto AND lead over the runner-up >= lead;
        candidate: score >= candidate otherwise; else nothing;
      - one person per meeting: pairs are taken best score first, and a
        person (or speaker) already taken is skipped;
      - in a remote meeting the owner is the [Me] channel, never an [SPKn].
    """
    th = library.get("thresholds") or {}
    for k in ("auto", "lead", "candidate", "negativeBlock"):
        if not isinstance(th.get(k), (int, float)):
            raise ValueError(f"library snapshot lacks threshold {k!r}")
    people = [p for p in (library.get("people") or []) if p.get("centroid")]
    if mode != "room":
        people = [p for p in people if not p.get("owner")]
    negatives = library.get("negatives") or []
    scores = {}  # label -> [(score, person)]
    for lab, sp in speakers.items():
        if lab in ("Me", "Me?", "Other") or not sp.get("v"):
            continue
        row = []
        for p in people:
            score = cosine(sp["v"], p["centroid"])
            blocked = False
            for n in negatives:
                if n.get("personId") != p["id"] or not n.get("v"):
                    continue
                near = cosine(sp["v"], n["v"])
                if near >= th["negativeBlock"] and near >= score:
                    blocked = True
                    break
            if blocked:
                continue
            row.append((score, p))
        row.sort(key=lambda x: -x[0])
        scores[lab] = row
    pairs = sorted(((sc, lab, p) for lab, row in scores.items() for sc, p in row),
                   key=lambda x: (-x[0], x[1], x[2]["id"]))
    out, used_p = {}, set()
    for sc, lab, p in pairs:
        if lab in out or p["id"] in used_p or sc < th["candidate"]:
            continue
        others = [s2 for s2, p2 in scores[lab] if p2["id"] != p["id"]]
        runner = max(others) if others else 0.0
        lead = sc - max(runner, 0.0)
        status = "auto" if (sc >= th["auto"] and lead >= th["lead"]) else "candidate"
        out[lab] = {"personId": p["id"], "name": p.get("name") or "", "score": round(sc, 4),
                    "lead": round(lead, 4), "status": status, "owner": bool(p.get("owner"))}
        used_p.add(p["id"])
    return out


# ── audio front end + model (torch, diarize venv only) ───────────────────

_MEL_CACHE = {}


def kaldi_fbank(wave):
    """80-bin log-mel filterbank, Kaldi defaults (25 ms / 10 ms, povey
    window, pre-emphasis 0.97, DC removal, power spectrum, no dither, frames
    snipped at the edges), on a 1-D float waveform in [-1, 1]. Written from
    the Kaldi feature definition; returns (frames, 80)."""
    import torch
    win, hop, nfft, nmel = 400, 160, 512, 80
    x = wave.to(torch.float32)
    if x.numel() < win:
        return torch.zeros((0, nmel))
    n = 1 + (x.numel() - win) // hop
    frames = x.as_strided((n, win), (hop, 1)).clone()
    frames = frames - frames.mean(dim=1, keepdim=True)
    prev = torch.cat([frames[:, :1], frames[:, :-1]], dim=1)
    frames = frames - 0.97 * prev
    window = torch.hann_window(win, periodic=False, dtype=torch.float32).pow(0.85)
    frames = frames * window
    frames = torch.nn.functional.pad(frames, (0, nfft - win))
    power = torch.fft.rfft(frames).abs().pow(2)  # (n, 257)
    if "mel" not in _MEL_CACHE:
        def mel(f):
            return 1127.0 * torch.log(1.0 + f / 700.0)
        lo, hi = mel(torch.tensor(20.0)), mel(torch.tensor(SR / 2.0))
        delta = (hi - lo) / (nmel + 1)
        b = torch.arange(nmel, dtype=torch.float32).unsqueeze(1)
        left = lo + b * delta
        center = left + delta
        right = center + delta
        m = mel((SR / nfft) * torch.arange(nfft // 2, dtype=torch.float32)).unsqueeze(0)
        up = (m - left) / (center - left)
        down = (right - m) / (right - center)
        banks = torch.clamp(torch.minimum(up, down), min=0.0)
        _MEL_CACHE["mel"] = torch.nn.functional.pad(banks, (0, 1))  # (80, 257)
    energies = power @ _MEL_CACHE["mel"].T
    eps = torch.finfo(torch.float32).eps
    return torch.log(torch.clamp(energies, min=eps))


def model_weights() -> str:
    """Local path of the pinned CAM++ weights (downloaded once, ~28 MB)."""
    override = os.environ.get("YCAL_VOICEPRINT_WEIGHTS")
    if override:
        path = override
    else:
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        from huggingface_hub import hf_hub_download
        path = hf_hub_download(MODEL_REPO, MODEL_FILE, revision=MODEL_REVISION)
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != MODEL_SHA256:
        raise RuntimeError(f"voiceprint weights at {path} do not match the pinned checksum")
    return path


def load_embedder():
    """embed(np.ndarray float32 mono 16 kHz) -> list[float] (192)."""
    if os.environ.get("YCAL_VOICEPRINT_FAKE_EMBED") == "1":
        return fake_embedder()
    import torch
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from campplus_dtdnn import CAMPPlus
    model = CAMPPlus(feat_dim=80, embedding_size=192)
    state = torch.load(model_weights(), map_location="cpu", weights_only=True)
    missing, _unexpected = model.load_state_dict(state, strict=False)
    if missing:
        raise RuntimeError(f"voiceprint weights are missing {len(missing)} tensors")
    model.eval()

    def embed(x):
        import numpy as np
        with torch.inference_mode():
            f = kaldi_fbank(torch.from_numpy(np.ascontiguousarray(x, dtype=np.float32)))
            if f.shape[0] < 10:
                return []
            f = f - f.mean(0, keepdim=True)
            out = model(f.unsqueeze(0))
            return [float(v) for v in out[0]]
    return embed


def fake_embedder():
    """Test stand-in (YCAL_VOICEPRINT_FAKE_EMBED=1): a 192-bin log spectrum
    of the samples, mean-removed. Two synthetic voices on the same carrier
    come out nearly identical, different carriers far apart — enough to
    drive the pipeline end to end without the model or torch."""
    import numpy as np

    def embed(x):
        x = np.asarray(x, dtype=np.float64)
        if len(x) < 400:
            return []
        spec = np.abs(np.fft.rfft(x[: (len(x) // 2) * 2])) + 1e-9
        freqs = np.fft.rfftfreq((len(x) // 2) * 2, 1.0 / SR)
        edges = np.linspace(60, 1000, 193)
        v = np.array([spec[(freqs >= a) & (freqs < b)].sum() for a, b in zip(edges[:-1], edges[1:])])
        v = np.log(v + 1e-6)
        v = v - v.mean()
        return [float(t) for t in v]
    return embed


def read_mono(path):
    import numpy as np
    try:
        import soundfile as sf
        audio, sr = sf.read(path, dtype="float32")
    except ImportError:
        # post-meet.sh's channel wavs are 16-bit PCM; the stdlib reads those.
        import wave
        with wave.open(str(path), "rb") as w:
            sr, ch = w.getframerate(), w.getnchannels()
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
        audio = pcm.reshape(-1, ch) if ch > 1 else pcm
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != SR:
        import librosa
        audio = librosa.resample(audio, orig_sr=sr, target_sr=SR)
    return np.asarray(audio, dtype=np.float32)


def speaker_vector(audio, spans, embed):
    """(vector, seconds) for one speaker's clean spans, or (None, secs)."""
    import numpy as np
    secs = sum(e - s for s, e in spans)
    take, got = [], 0.0
    for s, e in sorted(spans, key=lambda x: -(x[1] - x[0])):
        if got >= MAX_EMBED_S:
            break
        e = min(e, s + (MAX_EMBED_S - got))
        a, b = int(s * SR), min(int(e * SR), len(audio))
        if b - a > SR * MIN_PIECE_S:
            take.append(audio[a:b])
            got += (b - a) / SR
    if not take:
        return None, secs
    buf = np.concatenate(take)
    unit = int(UNIT_S * SR)
    units = [buf[i:i + unit] for i in range(0, len(buf), unit)]
    units = [u for u in units if len(u) >= MIN_UNIT_S * SR] or units[:1]
    vecs = [v for v in (embed(u) for u in units) if v]
    if not vecs:
        return None, secs
    return [round(x, 5) for x in mean_vector(vecs)], secs


def compute(*, mode, diar_audio, turns_by_label, library_path, out_path,
            mic_audio=None, me_segments=None, sys_turns_raw=None,
            sys_offset_s=0.0, lag_s=None):
    """Vectors + matches for one meeting → out_path. Raises on failure;
    diarize.py catches, logs, and leaves the transcript untouched."""
    library = json.loads(Path(library_path).read_text(encoding="utf-8"))
    th = library.get("thresholds") or {}
    min_speech = th.get("minSpeechS")
    if not isinstance(min_speech, (int, float)):
        raise ValueError("library snapshot lacks threshold 'minSpeechS'")
    embed = load_embedder()
    speakers = {}
    audio = read_mono(diar_audio)
    for lab, spans in sorted(clean_turns(turns_by_label).items()):
        total = sum(e - s for s, e in spans)
        if total < min_speech:
            log(f"{lab}: {total:.1f} s of clean speech < {min_speech} s — no vector")
            continue
        v, secs = speaker_vector(audio, spans, embed)
        if v:
            speakers[lab] = {"v": v, "secs": round(secs, 1)}
            log(f"{lab}: vector from {secs:.1f} s of clean speech")
    if mode != "room" and mic_audio and me_segments:
        spans = owner_spans(me_segments, sys_turns_raw or [], sys_offset_s, lag_s or 0.0)
        total = sum(e - s for s, e in spans)
        if total >= min_speech:
            v, secs = speaker_vector(read_mono(mic_audio), spans, embed)
            if v:
                speakers["Me"] = {"v": v, "secs": round(secs, 1)}
                log(f"Me: owner vector from {secs:.1f} s of mic speech clear of the system channel")
        else:
            log(f"Me: {total:.1f} s of mic speech clear of the system channel < {min_speech} s — no owner vector")
    matches = match_speakers(speakers, library, mode)
    for lab, m in sorted(matches.items()):
        log(f"{lab}: {m['status']} match score {m['score']:.3f} lead {m['lead']:.3f}")
    out = {"version": 1, "model": MODEL_NAME, "mode": mode, "speakers": speakers, "matches": matches}
    tmp = out_path + ".tmp"
    Path(tmp).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, out_path)
    return out


def _cli(argv):
    """`voiceprint.py match <speakers.json> <library.json> <mode>` — the
    matcher alone, for yCal's tests and the backfill's dry checks."""
    if len(argv) == 4 and argv[0] == "match":
        speakers = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        library = json.loads(Path(argv[2]).read_text(encoding="utf-8"))
        print(json.dumps(match_speakers(speakers, library, argv[3]), ensure_ascii=False, sort_keys=True))
        return 0
    print("usage: voiceprint.py match <speakers.json> <library.json> <remote|room>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_cli(sys.argv[1:]))
