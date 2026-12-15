"""One job of the Sound effects plugin, run by its own Python and ended with it: `python runner.py job.json`.

A job is one of three modes: "check" imports what the model needs; "generate" makes one raw recording
per seed as interleaved little-endian 32-bit floats; "encode" writes WAV files again as OGG. The answer
is result.json beside the job: {"ok": true}, or {"ok": false, "code", "detail"}. It never opens the
network. The models load one after another, each let go before the next, so memory holds one at a time.

The sampling follows Stability AI's own optimized/tflite/scripts/sa3_tflite.py, through its modules in
stability/ (MIT).
"""
import gc
import json
import math
import sys
import traceback
from pathlib import Path

# The embedded Python has a ._pth, which leaves a script's own folder off the module path.
sys.path.insert(0, str(Path(__file__).resolve().parent / "stability"))

STEPS = 8
SIGMA_MAX = 1.0
# The decoder's receptive field per side, as the official script gives it for this decoder (SAME-S).
DECODER_TRIM = 16
OGG_BLOCK_FRAMES = 4096
OUT_OF_MEMORY = "out-of-memory"
FAILED = "runner-failed"


def check(job):
    import ai_edge_litert.compiled_model  # noqa: F401
    import ai_edge_litert.cpu_options  # noqa: F401
    import ai_edge_litert.interpreter  # noqa: F401
    import numpy  # noqa: F401
    import sentencepiece  # noqa: F401
    import soundfile  # noqa: F401


def encoded_prompt(job, pipeline):
    ids, mask = pipeline.Tokenizer(job["models"]["tokenizer"])(job["prompt"])
    encoder = pipeline.T5GemmaTFLite(job["models"]["textEncoder"], job["threads"])
    return encoder(ids, mask), mask


def sampled_latents(job, pipeline, hidden, mask, length):
    from rung_dit import RungDiT

    import numpy as np

    dit = RungDiT(
        job["models"]["dit"], length, hidden, mask.astype(np.float32), job["seconds"], threads=job["threads"]
    )
    sigmas = pipeline.build_pingpong_schedule(STEPS, SIGMA_MAX)
    latents = []
    for seed in job["seeds"]:
        start, step_noise = pipeline.make_noise(length, STEPS, seed)
        latents.append(pipeline.sample(dit, start, step_noise, sigmas, None, None))
    return latents


def decoded(decoder, latent, length, samples_per_latent):
    import numpy as np

    # This decoder takes an even length only: one latent more, its audio cut off again.
    even = latent if length % 2 == 0 else np.concatenate([latent, latent[:, :, -1:]], axis=2)
    return decoder.decode(even)[0, :, : length * samples_per_latent]


def generate(job):
    import numpy as np
    import tflite_pipeline as pipeline
    from rung_decoder import RungDecoder

    length = max(1, math.ceil(job["seconds"] * pipeline.SAMPLE_RATE / pipeline.SAMPLES_PER_LATENT))
    hidden, mask = encoded_prompt(job, pipeline)
    gc.collect()
    latents = sampled_latents(job, pipeline, hidden, mask, length)
    gc.collect()
    decoder = RungDecoder(job["models"]["decoder"], threads=job["threads"], trim=DECODER_TRIM)
    for latent, output in zip(latents, job["outputs"]):
        audio = decoded(decoder, latent, length, pipeline.SAMPLES_PER_LATENT)
        Path(output).write_bytes(np.ascontiguousarray(audio.T, dtype="<f4").tobytes())


def encode(job):
    import soundfile

    for item in job["files"]:
        samples, rate = soundfile.read(item["wav"], dtype="float32", always_2d=True)
        with soundfile.SoundFile(
            item["ogg"], "w", samplerate=rate, channels=samples.shape[1], format="OGG", subtype="VORBIS"
        ) as out:
            # In blocks: the Vorbis encoder can run out of stack on one long write.
            for start in range(0, len(samples), OGG_BLOCK_FRAMES):
                out.write(samples[start : start + OGG_BLOCK_FRAMES])


MODES = {"check": check, "generate": generate, "encode": encode}


def main():
    job_file = Path(sys.argv[1])
    job = json.loads(job_file.read_text(encoding="utf-8"))
    try:
        MODES[job["mode"]](job)
        result = {"ok": True}
    except MemoryError:
        result = {"ok": False, "code": OUT_OF_MEMORY, "detail": ""}
    except Exception as error:  # noqa: BLE001 - every failure is answered, with its trace in the log
        traceback.print_exc()
        result = {"ok": False, "code": FAILED, "detail": f"{type(error).__name__}: {error}"}
    job_file.with_name("result.json").write_text(json.dumps(result), encoding="utf-8")


main()
