"""Voiceover for the long-form video (jobs/longform.ts, .github/workflows/longform.yml).

Runs in a container without any secrets:  voice.py <in.json> <out dir> <model dir>

in.json: {"voice": "af_heart", "tracks": [{"name": "video", "min": 600, "max": 720,
          "lines": [{"text": "...", "pause": 0.35}]}]}
For each track it writes <name>.wav (24 kHz mono) and <name>.json: {"total", "speed", "lines": [{"start", "end"}]}
in seconds. The whole track is read again a little slower or faster when it misses its min-max length.
"""
import json
import os
import sys
import wave

import numpy as np

RATE = 24_000
SLOWEST, FASTEST = 0.88, 1.14


def read(kokoro, voice, track, speed):
    parts, lines, at = [], [], 0
    for line in track["lines"]:
        audio, rate = kokoro.create(line["text"], voice=voice, speed=speed, lang="en-gb" if voice[0] == "b" else "en-us")
        audio = np.asarray(audio, dtype=np.float32).reshape(-1)
        if rate != RATE or len(audio) < RATE // 5 or not np.isfinite(audio).all() or float(np.abs(audio).max()) < 0.01:
            raise SystemExit(f'no usable audio for: {line["text"][:80]}')
        lines.append({"start": at / RATE, "end": (at + len(audio)) / RATE})
        gap = np.zeros(int(line["pause"] * RATE), dtype=np.float32)
        parts += [audio, gap]
        at += len(audio) + len(gap)
    return np.concatenate(parts), lines


def fit(seconds, pauses, lo, hi, speed):
    """The speed that brings a track to the nearest edge of its range, with a little room to spare."""
    want = min(max(seconds, lo * 1.015), hi * 0.985)
    return min(max(speed * (seconds - pauses) / max(want - pauses, 1), SLOWEST), FASTEST)


def main(src, out, models):
    from kokoro_onnx import Kokoro

    with open(src, encoding="utf-8") as f:
        job = json.load(f)
    kokoro = Kokoro(os.path.join(models, "kokoro-v1.0.onnx"), os.path.join(models, "voices-v1.0.bin"))
    for track in job["tracks"]:
        pauses = sum(x["pause"] for x in track["lines"])
        speed = 1.0
        for _ in range(3):
            audio, lines = read(kokoro, job["voice"], track, speed)
            total = len(audio) / RATE
            print(f'{track["name"]}: {len(lines)} lines, {total:.1f} s at speed {speed:.2f}', flush=True)
            again = fit(total, pauses, track["min"], track["max"], speed)
            if track["min"] <= total <= track["max"] or abs(again - speed) < 0.005:
                break
            speed = again
        # The caller checks the length; it knows what to do when a track can't be made to fit.
        with wave.open(os.path.join(out, track["name"] + ".wav"), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
        with open(os.path.join(out, track["name"] + ".json"), "w", encoding="utf-8") as f:
            json.dump({"total": total, "speed": speed, "lines": lines}, f)


if __name__ == "__main__":
    main(*sys.argv[1:4])
