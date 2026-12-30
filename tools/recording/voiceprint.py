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
# relabel_owner_online: a line shorter than this goes by the turns alone.
OWNER_LINE_MIN_S = 0.8
# find_owner_online: fewer pieces of speech than this say nothing. A number of
# pieces; the share of them that must be the user's is ownerOnlineMinPieces.
OWNER_ONLINE_MIN_PIECE_COUNT = 5
# From this many samples on, the owner print is trusted to refuse a new one
# (before that a bad first sample would lock the real voice out).
OWNER_SETTLED_SAMPLES = 3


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
            sys_offset_s=0.0, lag_s=None, room_vectors=None, mic_speech=None, not_a_sample=None):
    """Vectors + matches for one meeting → out_path. Raises on failure;
    diarize.py catches, logs, and leaves the transcript untouched."""
    library = json.loads(Path(library_path).read_text(encoding="utf-8"))
    th = library.get("thresholds") or {}
    min_speech = th.get("minSpeechS")
    if not isinstance(min_speech, (int, float)):
        raise ValueError("library snapshot lacks threshold 'minSpeechS'")
    embed = load_embedder()
    speakers, refused = {}, {}
    audio = read_mono(diar_audio)
    for lab, spans in sorted(clean_turns(turns_by_label).items()):
        # Only now: until here their turns kept them out of the others' speech.
        if lab == not_a_sample:
            log(f"{lab}: the user, through the room's device — no vector")
            continue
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
        if mic_speech is not None:
            # Whisper's lines run on over pauses: on real recordings 7–88 % of
            # a [Me] line's time was nobody speaking, and a sample made of that
            # is a print of the room's hum.
            hush = subtract_spans(spans, mic_speech)
            spans = [(s, e) for s, e in subtract_spans(spans, hush) if e - s >= MIN_PIECE_S]
        total = sum(e - s for s, e in spans)
        if total >= min_speech:
            v, secs = speaker_vector(read_mono(mic_audio), spans, embed)
            # A stored sample shapes every later match, so once the print stands
            # on a few, one that does not sound like it is not added: playback,
            # hum, or somebody else at the user's mic.
            own = next((p for p in library.get("people") or [] if p.get("owner") and p.get("centroid")), None)
            like = cosine(v, own["centroid"]) if v and own else None
            if v and like is not None and own.get("n", 0) >= OWNER_SETTLED_SAMPLES and like < th["candidate"]:
                log(f"Me: {like:.2f} like the owner's print < {th['candidate']} — not kept as a sample of the owner")
                refused["Me"] = {"like": round(like, 2), "secs": round(secs, 1)}
            elif v:
                speakers["Me"] = {"v": v, "secs": round(secs, 1)}
                log(f"Me: owner vector from {secs:.1f} s of mic speech clear of the system channel")
        else:
            log(f"Me: {total:.1f} s of mic speech clear of the system channel < {min_speech} s — no owner vector")
    speakers.update(room_vectors or {})
    matches = match_speakers(speakers, library, mode)
    for lab, m in sorted(matches.items()):
        log(f"{lab}: {m['status']} match score {m['score']:.3f} lead {m['lead']:.3f}")
    out = {"version": 1, "model": MODEL_NAME, "mode": mode, "speakers": speakers, "matches": matches}
    if refused:
        out["refused"] = refused
    tmp = out_path + ".tmp"
    Path(tmp).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, out_path)
    return out


# ── who is on the microphone of an online meeting ───────────────────────
# With people on the line, everything on the mic is labelled [Me]. That is
# wrong when somebody shares the user's room: their lines become the user's.
# split_mic() tells the voices on the mic apart — but only when the evidence
# says somebody else really is there. Otherwise it only points out the lines
# that are plainly the loudspeakers (diarize.py --relabel-playback).
# The thresholds come with the library snapshot, like the matcher's.

# Channel lags to try when the merge could not measure one.
ANY_LAG_S = (-2.0, 10.0)
# A single line says something about whose voice it is from about this long.
LINE_VOICE_MIN_S = 1.5
# Taking a line OUT of the transcript asks for proof, not only for a voice that
# is not the user's (prove_playback; its thresholds are playback* in the
# snapshot). A word of the user's inside a line of playback hardly moves the
# line's own score, but it does that of the piece it is in.
PIECE_S = 1.5
PIECE_HOP_S = PIECE_S / 3
# "Nothing online explains it": loud for this line on the mic, while the system
# channel is quiet for ONLINE_PAD_S around (reverb, a lag that is a bit off).
ONLINE_QUIET_DB = -50.0
ONLINE_PAD_S = 0.3
LOUD_BELOW_PEAK_DB = 12.0
LOUD_ABOVE_FLOOR_DB = 6.0
ROOM_LABEL = "Room·{n}"
UNSURE_LABEL = "Unsure"


def _mask(spans, n, shift=0.0):
    """Boolean track (50 per second) of `spans` moved by `shift` seconds."""
    import numpy as np
    m = np.zeros(n, dtype=bool)
    for s, e in spans:
        a, b = int(round((s + shift) * 50)), int(round((e + shift) * 50))
        if b > 0 and a < n:
            m[max(0, a):b] = True
    return m


def echo_cover(spans, sys_spans, lag_s):
    """(share of `spans` with system speech under it, lag used). Without a
    known lag, the lag that explains most of it: a voice that no plausible
    lag can explain is certainly not playback."""
    import numpy as np
    if not spans:
        return 0.0, lag_s or 0.0
    n = int(max([e for _, e in spans] + [e for _, e in sys_spans] + [0.0]) * 50) + 2
    mic = _mask(spans, n)
    total = int(mic.sum())
    if not total:
        return 0.0, lag_s or 0.0
    lags = [lag_s] if lag_s is not None else np.arange(ANY_LAG_S[0], ANY_LAG_S[1] + 0.01, 0.2)
    return max((float((mic & _mask(sys_spans, n, -lag)).sum()) / total, float(lag)) for lag in lags)


def classify_mic(turns, sys_spans, lag_s, vector_of, library):
    """What each voice on the mic is: {channel: owner|room|echo|unknown}.

    turns: {channel: [(start, end)]} from diarizing the mic. vector_of(spans)
    → (vector or None, seconds). Returns (kinds, vectors, notes, scores);
    scores has only the voices that could be compared with the owner's.
    """
    th = library["thresholds"]
    owner = next((p for p in library.get("people") or [] if p.get("owner") and p.get("centroid")), None)
    others = [p for p in library.get("people") or [] if not p.get("owner") and p.get("centroid")]
    clean = clean_turns(turns)
    kinds, vectors, notes = {}, {}, []
    scores = {}
    for ch in sorted(turns):
        cover, lag = echo_cover(turns[ch], sys_spans, lag_s)
        total = sum(e - s for s, e in turns[ch])
        blocked = [(s - lag - BLEED_GUARD_S, e - lag + BLEED_GUARD_S) for s, e in sys_spans]
        spans = [(s, e) for s, e in subtract_spans(clean[ch], blocked) if e - s >= MIN_PIECE_S]
        secs = sum(e - s for s, e in spans)
        v = None
        if cover >= th["echoMinCover"]:
            # The user talking over the others all along is under system speech
            # too: a voice like theirs is never called playback.
            heard = sum(e - s for s, e in clean[ch])
            own, _ = vector_of(clean[ch]) if owner and heard >= th["minSpeechS"] else (None, 0.0)
            if own:
                scores[ch] = cosine(own, owner["centroid"])
            kind = "unknown" if scores.get(ch, 0.0) >= th["candidate"] else "echo"
        elif secs < th["minSpeechS"]:
            kind = "unknown"
        else:
            v, _ = vector_of(spans)
            score = cosine(v, owner["centroid"]) if v and owner else None
            if score is None:
                kind = "unknown"
            elif score >= th["candidate"]:
                rival = max((cosine(v, p["centroid"]) for p in others), default=0.0)
                kind = "owner" if score > rival else "unknown"
            else:
                alone = cover <= th["roomMaxCover"] and secs >= th["roomMinClean"] * total
                kind = "room" if alone else "unknown"
            if score is not None:
                scores[ch] = score
        kinds[ch] = kind
        if v:
            vectors[ch] = {"v": v, "secs": round(secs, 1)}
        notes.append(f"voice {ch}: {total:.1f} s, {cover:.0%} under system speech, "
                     f"{secs:.1f} s clean" + (f", owner score {scores[ch]:.2f}" if ch in scores else "") + f" → {kind}")
    # The user on a bad stretch of audio must not become a second person.
    for ch in [c for c, k in kinds.items() if k == "room"]:
        near = max((cosine(vectors[ch]["v"], vectors[o]["v"]) for o, k in kinds.items() if k == "owner"), default=0.0)
        if near >= th["candidate"]:
            kinds[ch] = "unknown"
            notes.append(f"voice {ch}: {near:.2f} like the owner's voice in this recording → unknown")
    return kinds, vectors, notes, scores


def label_mic_lines(lines, turns, kinds, names, th):
    """Label for each (start, end) line on the mic: Me, Room·n, Other (it is
    playback) or Unsure. Returns (labels, number of lines too short to tell)."""
    out, short = [], 0
    for s, e in lines:
        by = {}
        for ch, spans in turns.items():
            got = sum(max(0.0, min(e, b) - max(s, a)) for a, b in spans)
            if got > 0:
                who = {"owner": "Me", "echo": "Other", "room": names.get(ch)}.get(kinds.get(ch)) or UNSURE_LABEL
                by[who] = by.get(who, 0.0) + got
        total = sum(by.values())
        if total < th["lineMinSpeechS"]:
            short += 1
            out.append(UNSURE_LABEL)
            continue
        who = max(by, key=lambda k: by[k])
        out.append(who if by[who] >= th["lineMinShare"] * total else UNSURE_LABEL)
    return out, short


def find_owner_online(*, audio, embed, library, mic_turns, sys_turns, speakers, lag_s):
    """Which remote speaker is really the user: they sit in a room whose own
    device is in the same call, so what they say comes back on the system
    channel. That copy went through another microphone and does not sound like
    their print; the user's own mic at that moment does.

    mic_turns: {channel: [(start, end)]}; sys_turns and speakers ({"SPK1":
    [(start, end)]}) on the system channel's own clock. Returns (found, why):
    found is None unless every test holds (naming somebody else as the user is
    the worse mistake), else {"label", "channel", "vectors"}; `why` is one line
    with the scores for speakers.log.

    1. The user's print stands on enough samples to be trusted.
    2. The voice on the mic most like the user's is theirs (auto), and speech
       online lies under nearly all of it. At a desk of their own it does not:
       without this test the colleague of a quick one-to-one passes, because
       the user answers inside their lines.
    3. At least two remote speakers can be compared, and while one of them talks
       the mic hears the user (auto), clearly more so than under any other
       (lead) and more than anybody else in the library. The mic's own voices
       are not enough: the model puts two people with alike voices on one
       channel.
    4. The other way round, the user is on the mic for most of the remote
       speaker's time: by the mic's turns, and piece by piece by the print (the
       model may take loudspeakers and user for one voice). They are not when
       the user talks over somebody, or when the far end echoes them and the
       model takes echo and speaker for one.
    """
    th = library["thresholds"]
    owner = next((p for p in library.get("people") or [] if p.get("owner") and p.get("centroid")), None)
    if owner is None:
        return None, "no print of your voice yet"
    if owner.get("n", 0) < OWNER_SETTLED_SAMPLES:
        return None, f"your print stands on {owner.get('n', 0)} samples, fewer than {OWNER_SETTLED_SAMPLES}"
    vector_of = lambda spans: speaker_vector(audio, spans, embed)
    kinds, _, _, scores = classify_mic(mic_turns, sys_turns, lag_s, vector_of, library)
    if "owner" in kinds.values():
        return None, "you are heard on the mic with nobody online speaking (best " + f"{max(scores.values()):.2f})"
    if not scores:
        return None, "no voice on the mic could be compared with yours"
    channel = max(scores, key=lambda c: scores[c])
    cover, _ = echo_cover(mic_turns[channel], sys_turns, lag_s)
    heard = f"the voice on the mic most like yours: {scores[channel]:.2f}, {cover:.0%} of it under speech online"
    if scores[channel] < th["auto"]:
        return None, f"your voice was not recognised on the mic ({heard})"
    if cover < th["ownerOnlineMinCover"]:
        return None, f"you are not heard online ({heard})"
    vectors, like = {}, {}
    for label, spans in clean_turns(speakers).items():
        moved = [(max(0.0, s - lag_s), e - lag_s) for s, e in spans if e - lag_s > 0]
        moved = [(s, e) for s, e in moved if e - s >= MIN_PIECE_S]
        if sum(e - s for s, e in moved) < th["minSpeechS"]:
            continue
        v, _ = vector_of(moved)
        if v:
            vectors[label], like[label] = v, cosine(v, owner["centroid"])
    if len(like) < 2:
        return None, f"{len(like)} remote speakers talked long enough to compare, it takes two ({heard})"
    order = sorted(like, key=lambda k: -like[k])
    label = order[0]
    second = like[order[1]]
    each = ", ".join(f"{k} {like[k]:.2f}" for k in order)
    known = max((cosine(vectors[label], p["centroid"]) for p in library["people"]
                 if not p.get("owner") and p.get("centroid")), default=0.0)
    if like[label] < th["auto"] or like[label] - second < th["lead"]:
        return None, f"no remote speaker is clearly you (the mic while each talks, likeness to you: {each}; {heard})"
    if known >= like[label]:
        return None, f"{label} is closer to somebody else you named ({known:.2f}; the mic while each talks, likeness to you: {each})"
    theirs = [(s - lag_s, e - lag_s) for s, e in speakers[label]]
    n = int(max([e for _, e in theirs] + [e for _, e in mic_turns[channel]]) * 50) + 2
    turns = _mask(theirs, n)
    under = float((turns & _mask(mic_turns[channel], n)).sum()) / max(1, int(turns.sum()))
    pieces = [(s + i * PIECE_S, s + (i + 1) * PIECE_S) for s, e in ((max(0.0, a), b) for a, b in merge_spans(theirs))
              for i in range(int((e - s) // PIECE_S) if e > s else 0)]
    heard_in = [embed(audio[int(s * SR):int(e * SR)]) for s, e in pieces]
    yours = sum(1 for x in heard_in if x and cosine(x, owner["centroid"]) >= th["ownerOnlinePieceMatch"])
    if len(pieces) < OWNER_ONLINE_MIN_PIECE_COUNT:
        return None, f"{label} talks in stretches too short to check ({len(pieces)} pieces of {PIECE_S} s; {heard})"
    counted = f"{yours} of {len(pieces)} pieces of {PIECE_S} s sound like you"
    if under < th["ownerOnlineMinHeard"] or yours / len(pieces) < th["ownerOnlineMinPieces"]:
        return None, f"{label} also talks when you do not: your voice is on the mic for {under:.0%} of their time, {counted} (the mic while each talks, likeness to you: {each}; {heard})"
    return ({"label": label, "channel": channel, "vectors": vectors, "print": owner["centroid"]},
            f"{label} is you (the mic while each talks, likeness to you: {each}; {heard}; your voice on the mic for {under:.0%} of {label}'s time, {counted})")


def _share(spans, s, e):
    return sum(max(0.0, min(e, b) - max(s, a)) for a, b in spans) / max(1e-6, e - s)


def relabel_owner_online(lines, *, found, audio, embed, mic_turns, speakers, lag_s, th):
    """New label for each line of a meeting where find_owner_online found the
    user online (None = keep). lines: [{"at": (start, end) on the mic's clock,
    "label": "Me" | "Me?" for a mic line, or the [SPKn] of an online one}].

    [Me] needs the online turns to name the user and nobody else, and the voice
    on the mic to be theirs: like their stored print, not only like what this
    recording holds of that remote speaker, which may have a colleague's words
    in it. A mic line said by somebody else goes to them: the room's device
    picked them up as well. Whatever is left is [Me?]."""
    me, vectors, part = found["label"], found["vectors"], th["ownerOnlineLineShare"]
    online = {k: [(s - lag_s, e - lag_s) for s, e in v] for k, v in speakers.items()}
    out = []
    for ln in lines:
        s, e = max(0.0, ln["at"][0]), ln["at"][1]
        if ln["label"].startswith("SPK") and ln["label"] != me:
            out.append(None)
            continue
        if e <= s:   # before the mic began: nothing to listen to
            out.append("Me?")
            continue
        near, own = None, None
        if e - s >= OWNER_LINE_MIN_S:
            v = embed(audio[int(s * SR):int(e * SR)])
            if v:
                like = {k: cosine(v, x) for k, x in vectors.items()}
                near, own = max(like, key=lambda k: like[k]), cosine(v, found["print"])
        share = {k: _share(v, s, e) for k, v in online.items()}
        there = [k for k in share if share[k] >= part]
        # Two people in one line, one after the other or at once: nobody's.
        who = there[0] if len(there) == 1 else None
        sounds = near == me and own >= th["candidate"]
        heard = {c: _share(v, s, e) for c, v in mic_turns.items()}
        ch = max(heard, key=lambda c: heard[c])
        on_channel = ch == found["channel"] and heard[ch] >= part
        if ln["label"] == me:
            # Too short to go by the voice: then the mic's turns must agree.
            mine = sounds and there in ([], [me]) or near is None and who == me and on_channel
            out.append("Me" if mine else "Me?")
            continue
        if who == me:
            new = "Me" if sounds or near is None and on_channel else "Me?"
        elif not there:
            new = ln["label"] if sounds else "Me?"
        elif who is not None and not on_channel and near in (None, who):
            new = who
        else:
            new = "Me?"
        out.append(new)
    return out


def _levels(x):
    """dB per 20 ms."""
    import numpy as np
    h = SR // 50
    n = len(x) // h
    return 10 * np.log10((x[: n * h].reshape(n, h).astype(np.float64) ** 2).mean(axis=1) + 1e-12)


def _units(s, e):
    """[s, e) in pieces of UNIT_S; a tail too short to embed joins the last."""
    at = [s + i * UNIT_S for i in range(max(1, int((e - s) // UNIT_S) + 1))]
    if len(at) > 1 and e - at[-1] < MIN_PIECE_S:
        at.pop()
    return list(zip(at, at[1:] + [e]))


def _pieces(s, e):
    """PIECE_S windows over [s, e), the last one ending at e."""
    at, out = s, []
    while True:
        a = max(s, min(at, e - PIECE_S))
        out.append((a, min(e, a + PIECE_S)))
        if out[-1][1] >= e:
            return out
        at += PIECE_HOP_S


# What the loudspeakers alone would have put on the mic, worked out from the
# system channel (a linear echo path per frequency, fitted on the line and
# ECHO_CONTEXT_S around it): anything the mic has beyond that is somebody in
# the room, whoever it is. It does not go by voices at all.
ECHO_FFT, ECHO_HOP = 512, 128           # 32 ms, every 8 ms
ECHO_TAPS = range(-3, 12)               # frames of the system channel a mic frame may come from: −24…+88 ms around the lag
ECHO_CONTEXT_S = 20.0
ECHO_BAND_HZ = (300, 5000)
ECHO_SMOOTH_S = 0.1
ECHO_MAX_MISFIT = 1.0


def unexplained_db(mic, online, s, e, lag_s):
    """(dB per frame of [s, e), seconds per frame): how far the mic is above
    what the loudspeakers and the room's own noise account for. None when
    there is not enough to work it out from."""
    import numpy as np
    n, hop, taps = ECHO_FFT, ECHO_HOP, list(ECHO_TAPS)
    a, b = max(0.0, s - ECHO_CONTEXT_S, -lag_s), min(len(mic) / SR, e + ECHO_CONTEXT_S)
    m = mic[int(a * SR):int(b * SR)]
    o = online[int((a + lag_s) * SR):][:len(m)]
    m = m[:len(o)]
    if a > s or len(m) < (e - a) * SR - hop or len(m) < SR:
        return None
    lo, hi = (int(f * n / SR) for f in ECHO_BAND_HZ)
    win = np.hanning(n + 1)[:n].astype(np.float32)
    at = np.arange(n)[None] + hop * np.arange(1 + (len(m) - n) // hop)[:, None]
    spec = lambda x: np.fft.rfft(np.asarray(x, dtype=np.float32)[at] * win, axis=1)[:, lo:hi].astype(np.complex64)
    played, heard = spec(o), spec(m)
    past = np.zeros((*played.shape, len(taps)), dtype=np.complex64)      # frame, frequency, tap
    for i, k in enumerate(taps):
        if k > 0:
            past[k:, :, i] = played[:-k]
        elif k < 0:
            past[:k, :, i] = played[-k:]
        else:
            past[:, :, i] = played
    past = past.transpose(1, 0, 2)
    cov = (past.conj().transpose(0, 2, 1) @ past).astype(np.complex128)
    load = 1e-4 * np.trace(cov, axis1=1, axis2=2).real / len(taps) + 1e-9
    cov += load[:, None, None] * np.eye(len(taps))
    path = np.linalg.solve(cov, (past.conj().transpose(0, 2, 1) @ heard.T[:, :, None]).astype(np.complex128))
    echo = (past @ path.astype(np.complex64))[:, :, 0].T
    left, echo = np.abs(heard - echo) ** 2, np.abs(echo) ** 2

    def smooth(x, k):
        c = np.cumsum(np.pad(x.astype(np.float64), ((k // 2 + 1, k - k // 2 - 1), (0, 0)), mode="edge"), axis=0)
        return (c[k:] - c[:-k]) / k
    echo = smooth(echo, 3)
    power = np.abs(heard) ** 2
    # … and nothing 30 dB under what the mic mostly hears counts (codec dirt).
    noise = np.maximum(np.percentile(smooth(power, 5), 10, axis=0), 1e-3 * power.mean()) + 1e-12
    t = a + (np.arange(len(heard)) * hop + n / 2) / SR
    inside = (t >= s) & (t < e)
    # How well the path fits, from the playback around the line when there is
    # any: the line itself may have somebody talking all through it.
    loud = echo.sum(axis=1)
    around = ~inside & (loud > np.median(loud))
    misfit = np.minimum(np.median(left[around] / (echo[around] + 1e-12), axis=0), ECHO_MAX_MISFIT) if around.sum() * hop / SR >= 1.0 else np.full(hi - lo, ECHO_MAX_MISFIT)
    # A median is ln 2 of the mean it stands for.
    over = (left / ((misfit * echo + noise) / math.log(2)))[inside].mean(axis=1)
    k = max(1, int(ECHO_SMOOTH_S * SR / hop))
    return 10 * np.log10(smooth(over[:, None], k)[:, 0] + 1e-9), hop / SR


def prove_playback(lines, *, mic, online, lag_s, mic_turns, sys_turns, foreign, prints, embed, th):
    """For each (start, end) line on the mic: is it the loudspeakers beyond
    doubt? {"why": None = proven, or what is missing, "like": …, "match": …}.

    like: how much it sounds like the user (highest over the line's units).
    match: how much it sounds like what the system channel says `lag_s` later
    (lowest over the units, then asked again of every PIECE_S). foreign: the channels of mic_turns that are not a
    loudspeaker voice. Every test has to pass; a line that cannot be tested is
    not proven."""
    import numpy as np
    level, played = _levels(mic), _levels(online) > ONLINE_QUIET_DB
    pad = int(ONLINE_PAD_S * 50)
    played = np.convolve(played, np.ones(2 * pad + 1), "same") > 0
    awake = level[level > -85.0]
    floor = float(np.percentile(awake, 10)) if len(awake) else -85.0
    n, lag = len(level), int(round(lag_s * 50))
    voiced = _mask([t for spans in mic_turns.values() for t in spans], n)
    others = _mask([t for ch in foreign for t in mic_turns.get(ch, [])], n)
    under = _mask(sys_turns, n, -lag_s)
    def heard_at(u, v):
        """(like the user, like what was online) for [u, v), None = too short to say."""
        m, o = embed(mic[int(u * SR):int(v * SR)]), embed(online[max(0, int((u + lag_s) * SR)):max(0, int((v + lag_s) * SR))])
        return (max(cosine(m, p) for p in prints), cosine(m, o)) if m and o else None

    out = []
    for s, e in lines:
        hit = {"why": None, "like": None, "match": None}
        out.append(hit)
        a, b = max(0, int(s * 50)), min(n, int(e * 50))
        speech = voiced[a:b]
        if e - s < LINE_VOICE_MIN_S or not speech.any():
            hit["why"] = "too short"
            continue
        scores = [heard_at(u, v) for u, v in _units(s, e)]
        if not all(scores):
            hit["why"] = "too short"
            continue
        hit["like"], hit["match"] = max(x for x, _ in scores), min(y for _, y in scores)
        x = level[a:b]
        loud = (x >= np.percentile(x, 95) - LOUD_BELOW_PEAK_DB) & (x > floor + LOUD_ABOVE_FLOOR_DB)
        at = np.arange(a, b) + lag
        heard = np.zeros(b - a, dtype=bool)
        inside = (at >= 0) & (at < len(played))
        heard[inside] = played[at[inside]]
        if hit["like"] >= th["candidate"] or hit["like"] >= hit["match"]:
            hit["why"] = "may be you"
        elif loud.sum() / 50 < th["playbackMaxForeignS"]:
            hit["why"] = "too quiet to tell"
        elif others[a:b].sum() / 50 >= th["playbackMaxForeignS"]:
            hit["why"] = "another voice in it"
        elif (loud & ~heard).sum() / 50 >= th["playbackMaxForeignS"]:
            hit["why"] = "a sound that was not online"
        elif under[a:b][speech].mean() < th["playbackMinCover"]:
            hit["why"] = "not all of it under speech online"
        elif hit["match"] < th["playbackMinMatch"]:
            hit["why"] = "not clearly the voice online"
        elif not all(p and p[1] >= th["playbackPieceMatch"] and p[1] - p[0] >= th["playbackPieceLead"] for p in (heard_at(u, v) for u, v in _pieces(s, e))):
            hit["why"] = "a piece of it may be somebody else"
        else:
            got = unexplained_db(mic, online, s, e, lag_s)
            # Written so that anything not a number keeps the line.
            if not (got and (~(got[0] <= th["playbackExtraDb"])).sum() * got[1] < th["playbackMaxExtraS"]):
                hit["why"] = "more on the mic than the loudspeakers"
    return out


def split_mic(*, mic_audio, mic_turns, sys_turns, lines, lag_s, library_path, say,
              room_speakers=True, lag_measured=True, online_audio=None, marked=()):
    """New labels for the mic's lines (None = keep that one), or None when
    there is nothing to change at all.

    mic_turns: {channel: [(start, end)]}; sys_turns: [(start, end)] on the
    system channel's own clock; lines: [(start, end)] of the [Me] lines.
    [Room·n] and [Unsure] appear only when BOTH the user and somebody else in
    the room were recognised as such, and room_speakers is on. Returns
    {"labels": [...], "vectors": {label: …}}.

    Otherwise the user is alone at the mic, and the answer is {"playback":
    [None or {"like": …, "keep": …}]}: the lines under a loudspeaker voice, how
    much each sounds like the user, and why it stays [Me] all the same: "own"
    (it does), "short" (too short to tell) or None (it is playback). What
    cannot be told is left alone: a voice with too little clear speech to
    compare with the user's, and everything when the lag was not measured.

    With online_audio (the system channel) each line that is playback also
    gets prove_playback's answer: "proof" (one per line, None = not playback)
    and "marked" (one per span in `marked`, the merge's [Me?] lines).
    """
    library = json.loads(Path(library_path).read_text(encoding="utf-8"))
    if not any(p.get("owner") and p.get("centroid") for p in library.get("people") or []):
        say("no print of the owner's voice yet — nothing changed")
        return None
    audio, embed = read_mono(mic_audio), load_embedder()
    kinds, vectors, notes, scores = classify_mic(
        mic_turns, sys_turns, lag_s, lambda spans: speaker_vector(audio, spans, embed), library)
    say("channel lag " + (f"{lag_s:.2f} s" if lag_s is not None else "not known — every plausible lag tried"))
    for n in notes:
        say(n)
    room = [c for c, k in kinds.items() if k == "room"]
    prints = [p["centroid"] for p in library["people"] if p.get("owner") and p.get("centroid")]
    prints += [vectors[c]["v"] for c, k in kinds.items() if k == "owner"]

    def with_proof(got, is_playback):
        if online_audio is None or lag_s is None or not lag_measured:
            return got
        prove = lambda spans: prove_playback(
            spans, mic=audio, online=read_mono(online_audio), lag_s=lag_s, mic_turns=mic_turns, sys_turns=sys_turns,
            # A voice that could not be compared with the user's may be theirs.
            foreign=[c for c, k in kinds.items() if k != "echo" or c not in scores], prints=prints, embed=embed, th=library["thresholds"])
        # The user not clearly recognised in this recording: another microphone,
        # a cold, or they never spoke. Then "it is not them" means nothing.
        best = max(scores.values(), default=0.0)
        if best < library["thresholds"]["auto"]:
            say(f"your voice was not clearly recognised in this recording (best {best:.2f}) — no line is taken out")
            prove = lambda spans: [{"why": "your voice was not recognised", "like": None, "match": None} for _ in spans]
        proof = iter(prove([ln for ln, yes in zip(lines, is_playback) if yes] + list(marked)))
        return {**got, "proof": [next(proof) if yes else None for yes in is_playback], "marked": list(proof)}

    if not room_speakers or not room or "owner" not in kinds.values():
        say("nobody else heard in the room" if not room
            else "other voices in the room — not told apart, switched off" if not room_speakers
            else "other voices in the room but the owner's was not recognised — nobody named")
        # Without the measured lag, what lies under the others' speech is a guess.
        if lag_s is None or not lag_measured:
            say("channel lag not measured — no line is called playback")
            return None
        for c in [c for c, k in kinds.items() if k == "echo" and c not in scores]:
            say(f"voice {c}: too little of it is clear of the other voices to tell it from the owner → left alone")
        echo = {c: "echo" if k == "echo" and c in scores else "owner" for c, k in kinds.items()}
        labels, _ = label_mic_lines(lines, mic_turns, echo, {}, library["thresholds"])
        found = [{"like": None, "keep": "short"} if lab == "Other" else None for lab in labels]
        # Each line is asked once more on its own: the user's words must not
        # be handed to somebody else, so one that sounds like them stays, and
        # so does one too short to ask (a "yes" of theirs under that voice).
        for hit, (s, e) in zip(found, lines):
            if hit is None or e - s < LINE_VOICE_MIN_S:
                continue
            # All of it, a unit at a time: whisper runs lines on over a
            # pause, with the loudspeakers first and the user after.
            starts = [s + i * UNIT_S for i in range(int((e - s) // UNIT_S) + 1)]
            heard = [embed(audio[int(b * SR):int(min(e, b + UNIT_S) * SR)]) for b in starts if e - b >= LINE_VOICE_MIN_S]
            if any(heard):
                hit["like"] = max(cosine(v, p) for v in heard if v for p in prints)
                hit["keep"] = "own" if hit["like"] >= library["thresholds"]["candidate"] else None
        if not any(found) and not marked:
            say("nothing changed")
            return None
        return with_proof({"playback": found}, [bool(hit) and not hit["keep"] for hit in found])
    # One person the model put on two channels is one label.
    names, first = {}, {}
    th = library["thresholds"]
    for ch in sorted(room, key=lambda c: min(s for s, _ in mic_turns[c])):
        twin = next((o for o in first if cosine(vectors[ch]["v"], vectors[o]["v"]) >= th["auto"]), None)
        if twin is None:
            first[ch] = names[ch] = ROOM_LABEL.format(n=len(first) + 1)
        else:
            names[ch] = first[twin]
    labels, short = label_mic_lines(lines, mic_turns, kinds, names, th)
    count = {k: labels.count(k) for k in ["Me", *first.values(), "Other", UNSURE_LABEL]}
    say(f"{len(lines)} [Me] lines → " + ", ".join(f"{k} {n}" for k, n in count.items()) + " (Other = loudspeaker playback)")
    say(f"Unsure: {short} lines with under {th['lineMinSpeechS']} s of speech, {count[UNSURE_LABEL] - short} with no voice on "
        f"at least {th['lineMinShare']:.0%} of it")
    return with_proof({"labels": labels, "vectors": {lab: vectors[ch] for ch, lab in first.items()}},
                      [lab == "Other" for lab in labels])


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
