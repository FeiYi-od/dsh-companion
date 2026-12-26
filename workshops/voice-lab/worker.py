"""Isolated inference process. No HTTP or token handling."""
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re
import runpy
import sys
import wave

# ASCII boundaries allow "打开QQ吧" but leave identifiers such as "aQQ2" intact.
QQ = re.compile(r"\bqq\b", re.ASCII | re.IGNORECASE)


def offline(event, args):
    if event in ("socket.connect", "socket.sendto", "socket.getaddrinfo", "urllib.Request"):
        raise PermissionError("offline")


@lru_cache(maxsize=1)
def _whisper(model_dir, device):
    from faster_whisper import WhisperModel

    return WhisperModel(model_dir, device=device, local_files_only=True,
                         compute_type="int8" if device == "cpu" else "float16")


def transcribe(model_dir, device, job, options):
    model = _whisper(model_dir, device)
    segments, _ = model.transcribe(str(job / "input.wav"), language=options["language"])
    pieces = []
    length = 0
    for segment in segments:  # Inference is lazy in faster-whisper.
        length += len(segment.text)
        if length > 32768:
            raise ValueError("transcript limit")
        pieces.append(segment.text)
    (job / "result.txt").write_text("".join(pieces).strip(), encoding="utf-8")


@lru_cache(maxsize=1)
def _qwen(model_dir, device):
    import torch
    from qwen_tts import Qwen3TTSModel

    dtype = torch.float32
    if device == "cuda":
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    return Qwen3TTSModel.from_pretrained(
        model_dir, device_map="cuda:0" if device == "cuda" else "cpu",
        dtype=dtype, local_files_only=True, use_safetensors=True, trust_remote_code=False,
    )


def clone(model_dir, device, job, options):
    import numpy as np
    model = _qwen(model_dir, device)
    with wave.open(str(job / "input.wav"), "rb") as source:
        ref = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2")
        reference = (ref.astype(np.float32) / 32768, source.getframerate())
    transcript = options["reference_text"]
    wavs, rate = model.generate_voice_clone(
        text=options["input"], language="Auto", ref_audio=reference, ref_text=transcript,
        x_vector_only_mode=not transcript, max_new_tokens=720,
    )
    write_speech(job, wavs[0], rate)


def write_speech(job, waveform, rate):
    import numpy as np

    samples = np.asarray(waveform, dtype=np.float32).reshape(-1)
    if not 8000 <= rate <= 96000 or not 0 < samples.size <= 60 * rate or not np.isfinite(samples).all():
        raise ValueError("invalid output")
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    with wave.open(str(job / "output.wav"), "wb") as out:
        out.setparams((1, 2, int(rate), 0, "NONE", ""))
        out.writeframes(pcm.tobytes())


def vits(root, job, options):
    import sherpa_onnx as sherpa

    text = QQ.sub("扣扣", options["input"])
    rules = [root / name for name in ("date.fst", "number.fst", "phone.fst")]
    use_rules = all(p.is_file() and not p.is_symlink() and "," not in str(p) for p in rules)
    config = sherpa.OfflineTtsConfig(
        rule_fsts=",".join(map(str, rules)) if use_rules else "",
        model=sherpa.OfflineTtsModelConfig(
            vits=sherpa.OfflineTtsVitsModelConfig(
                model=str(root / ("model.onnx" if options.get("fishy") else "vits-zh-hf-fanchen-C.onnx")),
                lexicon=str(root / "lexicon.txt"), tokens=str(root / "tokens.txt"),
            ),
            provider="cpu", num_threads=2,
        ),
        max_num_sentences=1,
    )
    if not config.validate():
        raise ValueError("invalid VITS config")
    tts = sherpa.OfflineTts(config)
    # Newer releases use a GenerationConfig instead of keyword arguments.
    if hasattr(sherpa, "GenerationConfig"):
        gen = sherpa.GenerationConfig()
        gen.sid, gen.speed = options["sid"], options["speed"]
        audio = tts.generate(text, gen)
    else:
        audio = tts.generate(text, sid=options["sid"], speed=options["speed"])
    write_speech(job, audio.samples, audio.sample_rate)


def paraformer(root, job):
    import numpy as np
    import sherpa_onnx as sherpa

    recognizer = sherpa.OfflineRecognizer.from_paraformer(
        paraformer=str(root / "model.int8.onnx"), tokens=str(root / "tokens.txt"),
        num_threads=2, provider="cpu",
    )
    pieces = []
    with wave.open(str(job / "input.wav"), "rb") as source:
        # Bound attention memory on long recordings. Decode one stream at a time.
        while frames := source.readframes(16000 * 30):
            samples = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
            stream = recognizer.create_stream()
            stream.accept_waveform(16000, samples)
            recognizer.decode_stream(stream)
            pieces.append(stream.result.text)
    text = QQ.sub("qq", "".join(pieces).strip())
    if len(text) > 32768:
        raise ValueError("transcript limit")
    (job / "result.txt").write_text(text, encoding="utf-8")


def fishy(root, job, options):
    # -I omits the script directory. Import only from the workshop, never the job.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import fishy_singing as singing

    model = root / singing.MODEL
    if model.is_symlink():
        raise ValueError("invalid singing model")
    if not model.exists():
        # Only built-in practice phrases enter training. The upload is conversion input only.
        singing.fit(singing.practice(Path(options["base"]), root), model)
    singing.convert(job / "input.wav", job / "output.wav", model, options["pitch"])


def main():
    sys.addaudithook(offline)
    action, *args = sys.argv[1:]
    if action == "probe":
        if not all(importlib.util.find_spec(name) for name in args):
            raise SystemExit(1)
        if "sherpa_onnx" in args:
            # Detect unusable native wheels in this isolated process before offering a download.
            import numpy
            from sherpa_onnx import OfflineRecognizer, OfflineTts, OfflineTtsVitsModelConfig
        if "pyworld" in args:
            from importlib.metadata import version
            from pyworld import cheaptrick, d4c, dio, stonemask, synthesize
            if version("pyworld-prebuilt") != "0.3.6.post1":
                raise SystemExit(1)
    elif action == "fishy":
        fishy(Path(args[0]), Path.cwd(), json.loads(sys.stdin.buffer.read()))
    elif action == "infer":
        # Equivalent to "python core.py infer ..." with the offline hook installed first.
        core = Path.cwd() / "core.py"
        sys.path.insert(0, str(core.parent))
        sys.argv = [str(core), "infer", *args]
        runpy.run_path(str(core), run_name="__main__")
    elif action == "vits":
        vits(Path(args[0]), Path.cwd(), json.loads(sys.stdin.buffer.read()))
    elif action == "paraformer":
        paraformer(Path(args[0]), Path.cwd())
    elif action in ("asr", "clone"):
        model_dir, device = args
        options = json.loads(sys.stdin.buffer.read())
        fn = transcribe if action == "asr" else clone
        fn(model_dir, device, Path.cwd(), options)
    else:
        raise ValueError("unsupported action")


if __name__ == "__main__":
    main()
