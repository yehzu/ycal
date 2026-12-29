#!/usr/bin/env python3
"""
yCal — speaker diarization splicer.

Reads one channel of a stereo recording as a mono WAV, runs NVIDIA
Nemotron-3-Diarization through Hugging Face Transformers, then rewrites a
yCal stereo transcript by replacing [Other] labels with [SPK1]/[SPK2]/…
based on the speaker active at each segment's timestamp.

Which channel is post-meet.sh's call: normally the system-audio (right)
channel, where everyone but the user is. In "room" mode — the system channel
was silent, so the whole meeting is on the mic — it hands over the mic
(left) channel instead and has already labelled every mic line [Other];
nothing here needs to know the difference.

Why a separate Python process: the model needs Python + PyTorch + ~379 MB
of weights. Keeping it out-of-process means the main Electron app stays
Node-only and the venv is purely opt-in. post-meet.sh shells out to this
script when YCAL_DIARIZE_ENABLED=1.

Why Nemotron rather than pyannote speaker-diarization-community-1 (used
until this change): on a 15-minute recording on Apple Silicon it ran in
~7 s against pyannote's ~57 s, the two agreed on ~90% of speaker time,
and the model is not gated — no Hugging Face token or licence click.
Trade-offs: Transformers supports it only on an unreleased main-branch
commit (pinned in src/main/recorderSetup.ts), and the model has a fixed
8 speaker channels, so a meeting can have at most 8 separated speakers.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import defaultdict
from pathlib import Path

MODEL_ID = "nvidia/Nemotron-3-Diarization"
# Pin the model snapshot as well as the code. The Transformers support is an
# unreleased commit whose config format may still move; an upstream edit to
# the model repo must not be able to break an already-installed venv.
MODEL_REVISION = "f667ed73aee57d40cc39428eb768b4fd87a0a29e"
# The model emits exactly 8 speaker channels, ordered by first arrival, so
# a ninth voice cannot get a channel of its own.
MODEL_MAX_SPEAKERS = 8
# A 10 ms frame counts as speech for a speaker when that speaker's
# probability exceeds this (the model card's default).
SPEECH_THRESHOLD = 0.5
# Phantom-speaker filter. In the trial recording one channel collected 18 s
# of "speech" made entirely of fragments under 2 s (median ~0.3 s): not a
# person, but noise and crosstalk the model parked on a spare channel. The
# quietest real participant had less in total (12 s) yet several turns of
# 2–3 s, so total time alone cannot tell them apart. A channel therefore
# counts as a speaker only when its turns of at least MIN_TURN_S add up to
# at least MIN_SPEAKER_S.
MIN_TURN_S = 2.0
MIN_SPEAKER_S = 5.0
# Turns are measured after joining same-speaker segments separated by at
# most this gap, so a real speaker whose speech the model chops at every
# breath is not mistaken for fragments. 0.3 s, not 0.5 s: on the trial
# recording 0.3 s lifts the quiet real speaker from ~9 s to ~10 s of
# qualifying turns while the phantom stays at ~2 s, but 0.5 s stitches the
# phantom's bursts into ~9 s and it would pass as a person.
MERGE_GAP_S = 0.3
# A line said in a gap between turns belongs to the nearest one within this.
SNAP_S = 2.0


def parse_transcript(path: Path) -> list[tuple[float, str, str]]:
    out: list[tuple[float, str, str]] = []
    pat = re.compile(r"^\[(\d+):(\d+)\]\s+(Me\?|Me|Other):\s+(.*)$")
    for line in path.read_text().splitlines():
        m = pat.match(line)
        if not m:
            continue
        mins, secs, spk, txt = m.groups()
        out.append((float(int(mins) * 60 + int(secs)), spk, txt))
    return out


def read_segments(path: Path) -> list[dict]:
    """post-meet.sh's unmerged segments (JSONL: off in ms, label, text, and
    dur in ms when voiceprints are on)."""
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def merge_turns(segs: list[tuple[float, float, int]], gap: float) -> list[tuple[float, float, int]]:
    """Join same-speaker segments separated by at most `gap` seconds."""
    by_spk: dict[int, list[tuple[float, float]]] = defaultdict(list)
    for s, e, spk in segs:
        by_spk[spk].append((s, e))
    out: list[tuple[float, float, int]] = []
    for spk, spans in by_spk.items():
        spans.sort()
        cur_s, cur_e = spans[0]
        for s, e in spans[1:]:
            if s - cur_e <= gap + 1e-6:  # times are 2-decimal floats; 1.3 - 1.0 > 0.3
                cur_e = max(cur_e, e)
            else:
                out.append((cur_s, cur_e, spk))
                cur_s, cur_e = s, e
        out.append((cur_s, cur_e, spk))
    return sorted(out)


def select_speakers(
    segs: list[tuple[float, float, int]], max_speakers: int,
) -> tuple[set[int], int, int | None]:
    """Channels that count as real speakers (see MIN_TURN_S / MERGE_GAP_S).

    Returns (kept channels, number of turns after merging, fallback channel).
    The fallback is set when every channel failed the filter: we then keep
    the busiest one rather than label nobody, since an all-[Other]
    transcript reads downstream as "diarization failed, re-run Setup".
    """
    turns = merge_turns(segs, MERGE_GAP_S)
    sustained: dict[int, float] = defaultdict(float)
    total: dict[int, float] = defaultdict(float)
    for s, e, spk in turns:
        total[spk] += e - s
        if e - s >= MIN_TURN_S:
            sustained[spk] += e - s
    keep = {spk for spk, t in sustained.items() if t >= MIN_SPEAKER_S}
    if len(keep) > max_speakers:
        keep = set(sorted(keep, key=lambda spk: -sustained[spk])[:max_speakers])
    fallback: int | None = None
    if not keep and total:
        fallback = max(total, key=lambda spk: (sustained[spk], total[spk]))
        keep = {fallback}
    return keep, len(turns), fallback


def make_labeler(
    intervals: list[tuple[float, float, int]],
    dropped_spans: list[tuple[float, float]],
):
    """label_at(t): the SPKn talking at t, else the nearest within 2 s.

    Labels are compacted by first-appearance order (SPK1, SPK2, …). A time
    inside a dropped channel's segment and inside no kept interval returns
    None (the line stays [Other]): the proximity fallback would otherwise
    hand speech the filter rejected to whichever speaker talked nearby.
    """
    seen: dict[int, str] = {}
    for _, _, lab in intervals:
        if lab not in seen:
            seen[lab] = f"SPK{len(seen) + 1}"

    def label_at(t: float) -> str | None:
        best: str | None = None
        best_dist = float("inf")
        for s, e, lab in intervals:
            if s <= t <= e:
                return seen[lab]
            d = min(abs(t - s), abs(t - e))
            if d < best_dist and d <= SNAP_S:
                best_dist = d
                best = seen[lab]
        if any(s <= t <= e for s, e in dropped_spans):
            return None
        return best

    return label_at


_LOADED = None  # (processor, model): the mic may be read after the system channel


def run_model(audio_path: str) -> list[dict] | int:
    """Speaker turns ({Start, End, Speaker}) for a mono wav, or an exit code.

    Exit codes are part of the contract with post-meet.sh, which records
    them as the reason diarization was skipped: 3 missing dependency,
    4 model load failed, 5 inference failed.
    """
    global _LOADED
    # The model is public; nothing here needs to phone home beyond the
    # one-time weight download.
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

    try:
        import librosa
        import soundfile as sf
        import torch
        from transformers import AutoModelForAudioFrameClassification, AutoProcessor
    except ImportError as e:
        print(f"[diarize] missing dependency: {e}. Run Setup Diarization in yCal.", file=sys.stderr)
        return 3

    if _LOADED is None:
        print("[diarize] loading Nemotron-3-Diarization (first run downloads ~379 MB)…",
              file=sys.stderr, flush=True)
        try:
            _LOADED = (
                AutoProcessor.from_pretrained(MODEL_ID, revision=MODEL_REVISION),
                AutoModelForAudioFrameClassification.from_pretrained(
                    MODEL_ID, revision=MODEL_REVISION, dtype=torch.float32,
                ).eval(),
            )
        except Exception as e:
            print(f"[diarize] model load failed: {e}", file=sys.stderr)
            return 4
    processor, model = _LOADED

    # post-meet.sh hands us 16 kHz mono already; convert anyway so a
    # reprocess of an odd file can't feed the model the wrong rate.
    sr = processor.feature_extractor.sampling_rate
    audio, file_sr = sf.read(audio_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if file_sr != sr:
        audio = librosa.resample(audio, orig_sr=file_sr, target_sr=sr)

    # MPS first, CPU as the fallback: an op the MPS backend doesn't cover
    # must cost speed, not the speaker labels.
    devices = ["mps", "cpu"] if torch.backends.mps.is_available() else ["cpu"]
    raw: list[dict] | None = None
    for device in devices:
        print(f"[diarize] running on {audio_path} (device: {device})…", file=sys.stderr, flush=True)
        try:
            model.to(device)
            inputs = processor(audio, sampling_rate=sr).to(device, dtype=model.dtype)
            with torch.inference_mode():
                logits = model(**inputs).logits  # (1, frames, 8), one frame per 10 ms
            mask = inputs.get("attention_mask")
            raw = processor.extract_speaker_dict(
                logits.cpu(),
                mask.cpu() if mask is not None else None,
                threshold=SPEECH_THRESHOLD,
            )[0]
            break
        except Exception as e:
            print(f"[diarize] inference on {device} failed: {e}", file=sys.stderr, flush=True)
    if raw is None:
        return 5
    return raw


def read_mic_turns(args) -> list[dict] | int:
    """The mic's speaker turns, once per run: two steps want them."""
    if getattr(args, "_mic_turns", None) is None:
        args._mic_turns = (json.loads(Path(args.mic_turns).read_text(encoding="utf-8")) if args.mic_turns
                           else run_model(args.mic_audio))
    return args._mic_turns


def split_room(args, segments: list[dict], sys_raw: list[dict], label_at) -> tuple[dict, list | None]:
    """The voices on the mic (voiceprint.py#split_mic): other people in the
    user's room, and the loudspeakers. Relabels the [Me] entries of `segments`
    in place; playback heard by a user alone is marked on the entry
    ("playback"). With --relabel-playback, lines that are the loudspeakers
    beyond doubt get "removed" (write_out leaves them out, write_removed keeps
    them) and the rest of the playback becomes [Me?]. Returns the
    room's vectors and when anybody was speaking on the mic (None: not known).
    Any failure leaves every line as it was."""
    speech: list[tuple[float, float]] | None = None
    def say(msg: str) -> None:
        print(f"[diarize] room: {msg}", file=sys.stderr, flush=True)
        if args.speakers_log:
            with open(args.speakers_log, "a", encoding="utf-8") as f:
                f.write(f"room speakers: {msg}\n")

    try:
        mine = [d for d in segments if d["label"] == "Me" and d.get("dur")]
        # The merge's own mark (the level track says playback).
        marked = [d for d in segments if d["label"] == "Me?" and d.get("dur")] if args.relabel_playback or args.playback_report else []
        if not mine and not marked:
            return {}, speech
        raw = read_mic_turns(args)
        if isinstance(raw, int):
            say(f"the mic could not be diarized (exit {raw}) — nothing changed")
            return {}, speech
        turns: dict[int, list[tuple[float, float]]] = defaultdict(list)
        for s in raw:
            if s["End"] > s["Start"]:
                turns[s["Speaker"]].append((float(s["Start"]), float(s["End"])))
        speech = [t for spans in turns.values() for t in spans]
        lag_ms = args.bleed_lag_ms if args.bleed_lag_ms is not None else (args.sys_offset_ms or None)
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import voiceprint
        span = lambda d: (d["off"] / 1000.0, (d["off"] + d["dur"]) / 1000.0)
        got = voiceprint.split_mic(
            mic_audio=args.mic_audio, mic_turns=dict(turns),
            sys_turns=[(float(s["Start"]), float(s["End"])) for s in sys_raw if s["End"] > s["Start"]],
            lines=[span(d) for d in mine], marked=[span(d) for d in marked],
            online_audio=args.audio if args.relabel_playback or args.playback_report else None,
            lag_s=None if lag_ms is None else lag_ms / 1000.0,
            library_path=args.voice_library, say=say,
            room_speakers=args.room_speakers, lag_measured=args.bleed_lag_ms is not None)
        if got is None:
            return {}, speech
        # Playback: the system channel says it `lag` later, which need not be
        # the offset the transcript was aligned by. No known lag: nobody can
        # be looked up, the line stays [Other].
        at = lambda d: None if lag_ms is None else (d["off"] + lag_ms - max(0, args.sys_offset_ms)) / 1000.0
        proof = got.get("proof") or [None] * len(mine)
        marks = got.get("marked") or []
        # A repeat is only a repeat when the remote side's own words were
        # written down there (whisper may have missed them).
        online = [(o["off"], o["off"] + (o.get("dur") or 0)) for o in segments if o["label"] == "Other" and o["text"].strip()]
        def written(d) -> bool:
            a = at(d) * 1000.0
            b = a + d["dur"]
            return sum(max(0.0, min(b, e) - max(a, s)) for s, e in online) >= d["dur"] / 2
        for d, why in [*zip(mine, proof), *zip(marked, marks)]:
            if why and why["why"] is None and not written(d):
                why["why"] = "not written down for the remote side"
        gone = lambda why: why is not None and why["why"] is None
        def remove(d, why) -> None:
            d["removed"] = {**why, "at": at(d), "was": d["label"]}
        kept = defaultdict(int)
        for d, hit, why in zip(mine, got.get("playback") or [], proof):
            if hit is None:
                continue
            d["playback"] = {**hit, "at": at(d)}
            # Nobody online was speaking there: then it was not them either.
            if not hit["keep"] and not label_at(at(d)):
                d["playback"]["keep"] = "nobody"
            d["playback"]["proof"] = why
            kept[d["playback"]["keep"]] += 1
            if args.relabel_playback and not d["playback"]["keep"]:
                if gone(why):
                    remove(d, why)
                else:
                    d["label"] = "Me?"
        if kept:
            say(f"{kept[None]} of {len(mine)} [Me] lines are loudspeaker playback" + (
                "" if args.relabel_playback else " — left as [Me], relabelling is switched off"))
            say(f"under a playback voice but kept as [Me]: {kept['own']} sound like the owner, {kept['short']} under"
                f" {voiceprint.LINE_VOICE_MIN_S} s, {kept['nobody']} with no remote speaker within {SNAP_S} s")
        for d, lab, why in zip(mine, got.get("labels") or [], proof):
            if lab == "Other":
                d["at"] = at(d)
                if why:
                    d["mark"] = {**why, "at": at(d), "was": "Me"}
                if args.relabel_playback and gone(why):
                    remove(d, why)
                elif args.relabel_playback:
                    lab = "Me?"
            d["label"] = lab
        for d, why in zip(marked, marks):
            d["mark"] = {**why, "at": at(d), "was": "Me?"}
            if args.relabel_playback and gone(why):
                remove(d, why)
        left = defaultdict(int)
        for why in [*proof, *marks]:
            if why and why["why"]:
                left[why["why"]] += 1
        if args.relabel_playback and left:
            say("not proven to be the loudspeakers, still in the transcript: " + ", ".join(f"{n} {why}" for why, n in sorted(left.items())))
        return got.get("vectors") or {}, speech
    except Exception as e:  # noqa: BLE001 — the transcript without this step is what it always was
        say(f"failed, nothing changed: {e}")
        return {}, speech


def name_owner_online(args, segments: list[dict], sys_raw: list[dict], intervals, label_at) -> str | None:
    """The user among the remote speakers (voiceprint.py#find_owner_online): a
    room device in the same call sends their voice back. Puts the label to show
    on the entry ("who"); "label" stays what it was, which channel a line is
    from. No line is taken out. Returns their [SPKn], or None when nothing
    changed; speakers.log always says why."""
    def say(msg: str) -> None:
        print(f"[diarize] owner online: {msg}", file=sys.stderr, flush=True)
        try:
            if args.speakers_log:
                with open(args.speakers_log, "a", encoding="utf-8") as f:
                    f.write(f"owner online: {msg}\n")
        except OSError as e:
            print(f"[diarize] owner online: could not write the log: {e}", file=sys.stderr, flush=True)

    try:
        if args.bleed_lag_ms is None:
            say("nothing changed: the lag between the channels was not measured")
            return None
        raw = read_mic_turns(args)
        if isinstance(raw, int):
            say(f"nothing changed: the mic could not be diarized (exit {raw})")
            return None
        mic_turns: dict[int, list[tuple[float, float]]] = defaultdict(list)
        for s in raw:
            if s["End"] > s["Start"]:
                mic_turns[s["Speaker"]].append((float(s["Start"]), float(s["End"])))
        # Same numbering as make_labeler; the turns on their own clock.
        offset_s, lag_s = max(0, args.sys_offset_ms) / 1000.0, args.bleed_lag_ms / 1000.0
        names: dict[int, str] = {}
        speakers: dict[str, list[tuple[float, float]]] = defaultdict(list)
        for s, e, spk in intervals:
            names.setdefault(spk, f"SPK{len(names) + 1}")
        for s in sys_raw:
            if s["End"] > s["Start"] and s["Speaker"] in names:
                speakers[names[s["Speaker"]]].append((float(s["Start"]), float(s["End"])))
        if not mic_turns or not speakers:
            say("nothing changed: nobody speaks on one of the channels")
            return None
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import voiceprint
        library = json.loads(Path(args.voice_library).read_text(encoding="utf-8"))
        if not any(p.get("owner") and p.get("centroid") for p in library.get("people") or []):
            say("nothing changed: no print of your voice yet")
            return None
        audio, embed = voiceprint.read_mono(args.mic_audio), voiceprint.load_embedder()
        found, why = voiceprint.find_owner_online(
            audio=audio, embed=embed, library=library, mic_turns=dict(mic_turns),
            sys_turns=[(float(s["Start"]), float(s["End"])) for s in sys_raw if s["End"] > s["Start"]],
            speakers=dict(speakers), lag_s=lag_s)
        if found is None:
            say(f"nothing changed: {why}")
            return None
        rows, lines = [], []
        for d in segments:
            if "removed" in d or not d.get("dur"):
                continue
            t, dur = d["off"] / 1000.0, d["dur"] / 1000.0
            if d["label"] in ("Me", "Me?"):
                rows.append(d)
                lines.append({"at": (t, t + dur), "label": d["label"]})
            elif d["label"] == "Other" and "at" not in d and label_at(t) == found["label"]:
                # An online line's time is the system channel's, moved by the offset.
                on = t + offset_s - lag_s
                rows.append(d)
                lines.append({"at": (on, on + dur), "label": found["label"]})
        new = voiceprint.relabel_owner_online(
            lines, found=found, audio=audio, embed=embed, mic_turns=dict(mic_turns),
            speakers=dict(speakers), lag_s=lag_s, th=library["thresholds"])
        count: dict[tuple[str, str], int] = defaultdict(int)
        for ln, lab in zip(lines, new):
            count[(ln["label"], lab or ln["label"])] += 1
        # All worked out before the first line changes: a failure changes none.
        for d, lab in zip(rows, new):
            if lab is not None:
                d["who"] = lab
        say(why)
        say(", ".join(f"{n} {a} → {b}" if a != b else f"{n} {a} kept" for (a, b), n in sorted(count.items())))
        return found["label"]
    except Exception as e:  # noqa: BLE001 — the transcript without this step is what it always was
        for d in segments:
            d.pop("who", None)
        say(f"nothing changed: failed ({e})")
        return None


def take_out(args, segments: list[dict], label_at) -> str | None:
    """Keep the lines marked "removed" in --removed-out, then say so in a line
    for the top of the transcript. Kept on disk first; what cannot be kept is
    not taken out (it stays, as [Me?])."""
    out = [d for d in segments if "removed" in d]
    if not out:
        return None
    try:
        if not args.removed_out:
            raise ValueError("no file to keep them in")
        write_removed(args.removed_out, segments, label_at)
        note = f"{len(out)} lines are the loudspeakers beyond doubt → taken out ({sum(d['removed']['was'] == 'Me?' for d in out)} of them were [Me?])"
        # @shared/playbackCheck REMOVED_LINES_MARK
        mark = f"[loudspeaker lines left out: {len(out)} — kept in {Path(args.removed_out).name} on the Mac that recorded this]"
    except Exception as e:  # noqa: BLE001
        for d in out:
            del d["removed"]
            d["label"] = "Me?"
        note, mark = f"could not keep the {len(out)} loudspeaker lines on disk, they stay as [Me?]: {e}", None
    print(f"[diarize] {note}", file=sys.stderr, flush=True)
    if args.speakers_log:
        with open(args.speakers_log, "a", encoding="utf-8") as f:
            f.write(f"room speakers: {note}\n")
    return mark


def write_removed(path: str, segments: list[dict], label_at) -> None:
    """The lines taken out of the transcript, in full, for a person to read:
    beside the recording, so none is lost."""
    clock = lambda ms: f"{int(ms / 1000 // 60):02d}:{int(ms / 1000 % 60):02d}"
    rows = []
    for d in segments:
        r = d.get("removed")
        if r:
            who = (label_at(r["at"]) if r["at"] is not None else None) or "Other"
            rows.append(f"[{clock(d['off'])}] {r['was']}: {d['text']}\n"
                        f"        {d['dur'] / 1000:.1f} s; the voice of {who} playing at that moment: {r['match']:.2f}; your voice: {r['like']:.2f}\n")
    if not rows:
        return
    head = (f"{len(rows)} lines your microphone picked up from the loudspeakers. They are not in the transcript;\n"
            "what was said is there under the remote speaker.\n"
            "To put one back: copy its text into the line of that time in Notes.\n\n")
    tmp = Path(path + ".tmp")
    tmp.write_text(head + "".join(rows), encoding="utf-8")
    os.replace(tmp, path)


def write_playback_report(path: str, segments: list[dict], label_at) -> None:
    """The mic lines --relabel-playback is about, for `ycal recordings
    check-playback`: what it does with each (or would), how sure that is, and
    what the remote side was saying at that moment."""
    remote = [(d["off"], d["off"] + (d.get("dur") or 0), d["text"])
              for d in segments if d["label"] == "Other" and "playback" not in d and "mark" not in d and "at" not in d]
    rows = []
    for d in segments:
        hit = d.get("playback")
        if hit is None and "mark" in d:   # the merge's [Me?], or playback with somebody else in the room
            hit = {"like": d["mark"]["like"], "keep": None, "at": d["mark"]["at"], "proof": d["mark"]}
        if hit is None:
            continue
        a, b = (hit["at"] * 1000.0, hit["at"] * 1000.0 + d["dur"]) if hit["at"] is not None else (0, 0)
        rows.append({
            "off": d["off"], "dur": d["dur"], "text": d["text"], "was": d["mark"]["was"] if "mark" in d else "Me", "like": hit["like"], "keep": hit["keep"],
            "to": label_at(hit["at"]) if hit["at"] is not None else None,
            "remote": " ".join(t for s, e, t in remote if s < b and e > a),
            "remove": bool(hit.get("proof")) and hit["proof"]["why"] is None and not hit["keep"],
        })
    mine = sum(1 for d in segments if d["label"] == "Me" or "playback" in d or d.get("mark", {}).get("was") == "Me")
    Path(path).write_text(json.dumps({"version": 1, "me": mine, "lines": rows}, ensure_ascii=False), encoding="utf-8")


def write_voices(args, raw, keep, intervals, segments, room_vectors, mic_speech, owner_online=None) -> None:
    """Voiceprints for this meeting (voiceprint.py). Never fatal: the
    transcript is already written, and a failure here only means this
    meeting teaches and recognises nobody."""
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import voiceprint
        # Same compaction as make_labeler: SPKn by first appearance.
        names: dict[int, str] = {}
        for _, _, lab in intervals:
            if lab not in names:
                names[lab] = f"SPK{len(names) + 1}"
        # Embedding reads the diarized channel itself, so its own clock:
        # the raw turns, not the ones moved onto the transcript's clock.
        turns: dict[str, list[tuple[float, float]]] = defaultdict(list)
        for s in raw:
            if s["End"] > s["Start"] and s["Speaker"] in keep:
                turns[names[s["Speaker"]]].append((float(s["Start"]), float(s["End"])))
        me_segments: list[tuple[float, float]] = []
        for d in segments:
            if "playback" in d and d["playback"]["keep"] != "own":
                continue   # not (surely) the user's voice, relabelled or not
            if d.get("who", "Me") != "Me":
                continue   # name_owner_online: somebody else's, or nobody can tell
            if d.get("label") == "Me" and d.get("dur"):
                me_segments.append((d["off"] / 1000.0, (d["off"] + d["dur"]) / 1000.0))
        voiceprint.compute(
            mode=args.voice_mode,
            diar_audio=args.audio,
            turns_by_label=dict(turns),
            library_path=args.voice_library,
            out_path=args.voices_out,
            mic_audio=args.mic_audio,
            me_segments=me_segments,
            sys_turns_raw=[(float(s["Start"]), float(s["End"])) for s in raw if s["End"] > s["Start"]],
            sys_offset_s=max(0, args.sys_offset_ms) / 1000.0,
            lag_s=(args.bleed_lag_ms / 1000.0) if args.bleed_lag_ms is not None else None,
            room_vectors=room_vectors,
            mic_speech=mic_speech,
            # No [SPKn] of that name is in the transcript.
            not_a_sample=owner_online,
        )
        print(f"[diarize] voiceprints written to {args.voices_out}", file=sys.stderr, flush=True)
    except Exception as e:  # noqa: BLE001 — any failure only costs the voiceprints
        print(f"[diarize] voiceprints skipped: {e}", file=sys.stderr, flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True,
                    help="mono wav of the channel to separate (system audio; the mic in room mode)")
    ap.add_argument("--transcript", required=True, help="original [Me]/[Other] transcript")
    ap.add_argument("--out", required=True, help="output diarized transcript path")
    ap.add_argument("--max-speakers", type=int, default=MODEL_MAX_SPEAKERS)
    ap.add_argument("--sys-offset-ms", type=int, default=0,
                    help="how far post-meet.sh moved the system channel earlier to align it"
                         " with the mic; speaker turns move by the same amount")
    ap.add_argument("--segments",
                    help="post-meet.sh's unmerged segments (JSONL); when present each segment"
                         " is labelled on its own and same-speaker runs are joined afterwards")
    ap.add_argument("--voices-out",
                    help="voiceprints (記住講者的聲音): write per-speaker vectors + library matches"
                         " here. Only passed when yCal's setting is on; without it nothing is computed")
    ap.add_argument("--voice-library", help="yCal's library snapshot (people, negatives, thresholds)")
    ap.add_argument("--voice-mode", default="remote", help="remote | room (post-meet.sh's mode)")
    ap.add_argument("--mic-audio", help="mono wav of the mic channel (remote mode: the owner's voice)")
    ap.add_argument("--bleed-lag-ms", type=int, default=None,
                    help="speakers.json merge.bleed.lagMs: how much later the system channel"
                         " carries what the mic re-captured")
    ap.add_argument("--room-speakers", action="store_true",
                    help="online meeting: also separate the voices on the mic, so somebody sharing"
                         " the user's room is [Room·n] and not [Me] (needs --mic-audio, --voice-library,"
                         " --segments)")
    ap.add_argument("--relabel-playback", action="store_true",
                    help="online meeting: mic lines that are the loudspeakers beyond doubt are taken out of the"
                         " transcript and kept in --removed-out; the user alone at the mic, the other playback"
                         " lines become [Me?] (needs what --room-speakers needs)")
    ap.add_argument("--owner-online", action="store_true",
                    help="the user's room has a device in the same call, which sends their voice back:"
                         " find them among the remote speakers and label those lines [Me]")
    ap.add_argument("--removed-out", help="text file for the lines --relabel-playback takes out")
    ap.add_argument("--playback-report", help="write those lines here as JSON, relabelled or not")
    ap.add_argument("--speakers-log", help="post-meet.sh's decision log, appended to")
    ap.add_argument("--mic-turns", help="like --turns, for the mic")
    ap.add_argument("--turns",
                    help="JSON list of {Start, End, Speaker} turns to use instead of running the"
                         " model — lets the labelling be tested without torch or the weights")
    args = ap.parse_args()

    # An earlier run's output must not pass for this one's.
    Path(args.out).unlink(missing_ok=True)
    max_speakers = max(1, min(args.max_speakers, MODEL_MAX_SPEAKERS))
    if max_speakers != args.max_speakers:
        print(f"[diarize] --max-speakers clamped to {max_speakers} (model limit {MODEL_MAX_SPEAKERS})",
              file=sys.stderr)

    if args.turns:
        raw = json.loads(Path(args.turns).read_text(encoding="utf-8"))
    else:
        got = run_model(args.audio)
        if isinstance(got, int):
            return got
        raw = got

    # The model's times are on the system channel's own clock, but the
    # transcript's [Other] times were shifted onto the mic clock when
    # post-meet.sh aligned the channels. Move the turns the same way (and
    # clamp at 0 the same way) or every lookup lands that many seconds early.
    offset_s = max(0, args.sys_offset_ms) / 1000.0
    segs = [(max(0.0, s["Start"] - offset_s), s["End"] - offset_s, s["Speaker"])
            for s in raw if s["End"] > s["Start"] and s["End"] - offset_s > 0]
    if offset_s:
        print(f"[diarize] speaker turns moved −{offset_s:.2f} s to match the aligned transcript",
              file=sys.stderr, flush=True)
    keep, n_turns, fallback = select_speakers(segs, max_speakers)
    dropped = sorted({spk for _, _, spk in segs} - keep)
    print(
        f"[diarize] {len(segs)} raw segments, {n_turns} after joining gaps <= {MERGE_GAP_S} s",
        file=sys.stderr, flush=True,
    )
    if fallback is not None:
        print(
            f"[diarize] no channel passed the fragment filter — keeping the busiest"
            f" (channel {fallback}) so the transcript is not left all [Other]",
            file=sys.stderr, flush=True,
        )

    # Labelling uses the raw segments; the merge only decides which channels
    # are people.
    intervals = sorted((s, e, spk) for s, e, spk in segs if spk in keep)
    dropped_spans = [(s, e) for s, e, spk in segs if spk not in keep]
    n_spk = len({i[2] for i in intervals})
    print(
        f"[diarize] {len(intervals)} turns, {n_spk} speakers detected"
        f" ({len(dropped)} fragment-only channel(s) dropped)",
        file=sys.stderr, flush=True,
    )
    label_at = make_labeler(intervals, dropped_spans)

    # Label segment by segment when post-meet.sh supplied them: its merged
    # transcript joins every run of [Other] segments into one line, and a run
    # can hold several speakers. The merged transcript stays the fallback.
    seg_path = Path(args.segments) if args.segments else None
    segments: list[dict] = []
    room_vectors: dict = {}
    mic_speech = None
    if seg_path is not None and seg_path.is_file() and seg_path.stat().st_size > 0:
        segments = read_segments(seg_path)
    else:
        segments = [{"off": t * 1000.0, "label": spk, "text": txt}
                    for t, spk, txt in parse_transcript(Path(args.transcript))]

    def write_out(first_line: str | None = None) -> tuple[int, int, int]:
        rows: list[list] = []  # [t, label, text], same-label neighbours joined
        upgraded = unmatched = 0
        for d in segments:
            if "removed" in d:
                continue
            t, lab, txt = d["off"] / 1000.0, d["label"], d["text"]
            if "who" in d:   # name_owner_online
                lab = d["who"]
                upgraded += d["label"] == "Other"
            # The mic's lines are not this channel's to name. [Me?] is the
            # merge's mark for a mic line that is probably playback;
            # [Room·n] / [Unsure] come from split_room.
            elif lab == "Other":
                at = d.get("at", t)  # when to look the speaker up
                lab = label_at(at) if at is not None else None
                if lab:
                    upgraded += 1
                else:
                    unmatched += 1
                    lab = "Other"
            if rows and rows[-1][1] == lab:
                rows[-1][2] += " " + txt
            else:
                rows.append([t, lab, txt])
        tmp = Path(args.out + ".tmp")
        tmp.write_text((f"{first_line}\n" if first_line else "") + "".join(f"[{int(t // 60):02d}:{int(t % 60):02d}] {lab}: {txt}\n" for t, lab, txt in rows) or "\n")
        os.replace(tmp, args.out)
        return upgraded, unmatched, len(rows)

    # Written before the mic is looked at: should the system kill this process
    # there (memory), post-meet.sh still has the remote speakers' labels.
    upgraded, unmatched, written = write_out()
    first_line = None
    if ((args.room_speakers or args.relabel_playback or args.playback_report)
            and args.mic_audio and args.voice_library and args.voice_mode != "room"):
        room_vectors, mic_speech = split_room(args, segments, raw, label_at)
        if args.playback_report:
            write_playback_report(args.playback_report, segments, label_at)
        first_line = take_out(args, segments, label_at)
        upgraded, unmatched, written = write_out(first_line)
    owner_online = None
    if args.owner_online and args.mic_audio and args.voice_library and args.voice_mode != "room" and segments:
        owner_online = name_owner_online(args, segments, raw, intervals, label_at)
        if owner_online:
            upgraded, unmatched, written = write_out(first_line)
    if args.voices_out and args.voice_library:
        write_voices(args, raw, keep, intervals, segments, room_vectors, mic_speech, owner_online)
    print(
        f"[diarize] upgraded {upgraded} [Other] segments, "
        f"{unmatched} unmatched (kept as [Other]); {written} lines written",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
