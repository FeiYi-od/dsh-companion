"""Local operator configuration and fixed inference entry points."""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

from audio_io import (ASR_SECONDS, Codec, MIB, Problem, REF_BYTES, REF_SECONDS,
                      SONG_SECONDS, pcm_wav)

WORKER = Path(__file__).with_name("worker.py").absolute()
ASR_FILES = ("config.json", "model.bin", "tokenizer.json")
VITS_FILES = ("vits-zh-hf-fanchen-C.onnx", "lexicon.txt", "tokens.txt")
VITS_SPEAKERS = 187
FISHY_ROOT = WORKER.parent / "fishy"
FISHY_MODEL = "dsh-vits-yuyujiang-v2"
SINGING_MODEL = "fishy-v1.npz"
FISHY_FILES = ("model.onnx", "tokens.txt", "lexicon.txt", "date.fst", "number.fst", "phone.fst", "MODEL_CARD.txt")
PARAFORMER_FILES = ("model.int8.onnx", "tokens.txt")
CPU_DIRS = ("vits-zh-hf-fanchen-C", "sherpa-onnx-paraformer-zh-small-2024-03-09")
BASE_FILES = ("config.json", "model.safetensors", "generation_config.json",
              "merges.txt", "vocab.json", "tokenizer_config.json", "preprocessor_config.json",
              "speech_tokenizer/config.json", "speech_tokenizer/preprocessor_config.json",
              "speech_tokenizer/model.safetensors")
APPLIO_FILES = ("core.py", "rvc/infer/infer.py", "rvc/models/predictors/rmvpe.pt",
                "rvc/models/embedders/contentvec/config.json",
                "rvc/models/embedders/contentvec/pytorch_model.bin")


def child_env(job):
    # Never copy the service environment wholesale (API tokens, proxies, FFREPORT...).
    keep = ("PATH", "SystemRoot", "WINDIR", "SystemDrive", "LD_LIBRARY_PATH",
            "CUDA_PATH", "CUDA_VISIBLE_DEVICES", "NUMBER_OF_PROCESSORS", "LANG", "LC_ALL")
    env = {name: os.environ[name] for name in keep if name in os.environ}
    for name in ("TMP", "TEMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                 "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "HF_HOME", "APPLIO_CONFIG_DIR",
                 "APPLIO_LOGS_DIR"):
        env[name] = str(job)
    env.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
               HF_HUB_DISABLE_IMPLICIT_TOKEN="1", DO_NOT_TRACK="1")
    return env


def local_file(path):
    return path.is_file() and path.stat().st_size > 0


def present(root, names):
    try:
        return bool(root) and all(local_file(root / name) for name in names)
    except OSError:
        return False


def fishy_dir(install_dir=None):
    """Prefer the managed copy, then the independently installed voice."""
    roots = (install_dir / "fishy", FISHY_ROOT) if install_dir else (FISHY_ROOT,)
    for root in roots:
        folder = root / FISHY_MODEL
        try:
            for path in (root, folder, *(folder / name for name in FISHY_FILES)):
                info = path.lstat()
                if getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    break
                if path in (root, folder):
                    if not stat.S_ISDIR(info.st_mode):
                        break
                elif not stat.S_ISREG(info.st_mode) or not info.st_size:
                    break
            else:
                return folder
        except OSError:
            continue
    return None


def asr_files(root):
    return present(root, ASR_FILES) and any(
        present(root, [name]) for name in ("vocabulary.txt", "vocabulary.json")
    )


def read_limited(path, limit):
    if path.is_symlink() or not path.is_file():
        raise Problem(502, "missing_local_file")
    with path.open("rb") as source:
        data = source.read(limit + 1)
    if len(data) > limit:
        raise Problem(413, "audio_too_large")
    return data


def run_worker(python, cwd, job, args, options=None, timeout=600):
    env = child_env(job)
    if args[0] in ("vits", "paraformer") or "sherpa_onnx" in args:
        env.update(OMP_NUM_THREADS="2", OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1")
    subprocess.run([str(python), "-I", "-B", "-X", "utf8", str(WORKER), *args],
                   shell=False, cwd=cwd, env=env,
                   input=json.dumps(options).encode("utf-8"),
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   check=True, timeout=timeout)


def probe(python, job, *packages):
    run_worker(python, job, job, ["probe", *packages], timeout=15)


def usable_pair(pair):
    try:
        return all(not p.is_symlink() and local_file(p) for p in pair)
    except OSError:
        return False


def presets(root):
    result = {}
    if root and root.is_dir():
        for path in root.glob("*.pth"):
            name = path.stem
            index = path.with_suffix(".index")
            # Applio 3.7.2 otherwise rewrites "trained" to "added" in index paths.
            if (re.fullmatch(r"\w[\w -]{0,63}", name) and name == name.strip()
                    and "trained" not in str(index) and usable_pair((path, index))):
                result[name] = (path, index)
    return result


class Engines:
    def __init__(self, config):
        self.config = config
        self.gpu = None
        idle = getattr(config, "gpu_idle_seconds", 0)
        if idle and config.device == "cuda":
            from owned_cuda import OwnedCuda
            self.gpu = OwnedCuda(idle, child_env)
        self.asr_dir = self.base_dir = self.ffmpeg = None
        self.cpu_dirs = (None, None)
        self.install_available = False
        self.world_available = False
        self.voices = {}
        with tempfile.TemporaryDirectory(prefix="voice-check-") as tmp:
            job = Path(tmp).absolute()
            try:
                ff = config.ffmpeg or shutil.which("ffmpeg")
                if not ff or (os.name == "nt" and Path(ff).suffix.lower() != ".exe"):
                    return
                program = str(Path(ff).absolute())
                encoders = subprocess.run(
                    [program, "-nostdin", "-hide_banner", "-encoders"], env=child_env(job),
                    shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL, check=True, timeout=10,
                ).stdout
                self.ffmpeg = program
            except (OSError, subprocess.SubprocessError):
                return
            # Each backend is optional. Never load weights as part of discovery.
            checks = [self._asr, self._applio, self._world]
            vits = b"libmp3lame" in encoders and present(config.vits_dir, VITS_FILES)
            paraformer = present(config.paraformer_dir, PARAFORMER_FILES)
            # Never replace a manually selected voice or recognition directory.
            allow_bundle = bool(config.install_dir and b"libmp3lame" in encoders and not any(
                (config.tts_dir, config.reference_wav, config.vits_dir, config.paraformer_dir)))
            if vits or paraformer or allow_bundle:
                try:
                    probe(sys.executable, job, "sherpa_onnx", "numpy")
                except (OSError, subprocess.SubprocessError):
                    pass
                else:
                    self.cpu_dirs = (config.vits_dir if vits else None,
                                     config.paraformer_dir if paraformer else None)
                    self.install_available = allow_bundle
                    if allow_bundle:
                        try:
                            self.activate(*self.bundle_dirs())
                        except ValueError:
                            pass  # A missing or partial bundle can still be installed.
            if b"libmp3lame" in encoders:
                checks.append(self._base)
            for check in checks:
                try:
                    check(job)
                except (OSError, ValueError, RecursionError, subprocess.SubprocessError, Problem):
                    continue

    def bundle_dirs(self):
        root = self.config.install_dir / "cpu-zh"
        return tuple(root / name for name in CPU_DIRS)

    def activate(self, vits_dir, paraformer_dir):
        """Publish the pair in one assignment, only after both models are complete."""
        pair = (Path(vits_dir), Path(paraformer_dir))
        if not self.install_available or pair != self.bundle_dirs():
            raise ValueError("invalid_bundle")
        try:
            root = self.config.install_dir.resolve(strict=True)
            for folder, files in zip(pair, (VITS_FILES, PARAFORMER_FILES)):
                if folder.resolve(strict=True) != root / "cpu-zh" / folder.name:
                    raise ValueError("invalid_bundle")
                if not present(folder, files) or any((folder / name).is_symlink() for name in files):
                    raise ValueError("incomplete_bundle")
        except (OSError, RuntimeError):
            raise ValueError("incomplete_bundle") from None
        self.cpu_dirs = pair

    def ready(self):
        vits, paraformer = self.cpu_dirs
        return present(vits, VITS_FILES) and present(paraformer, PARAFORMER_FILES)

    def _asr(self, job):
        root = self.config.asr_dir
        if asr_files(root):
            probe(sys.executable, job, "faster_whisper", "ctranslate2", "av", "tokenizers")
            self.asr_dir = root

    def _base(self, job):
        root = self.config.tts_dir
        if not present(root, BASE_FILES):
            return
        cfg = json.loads(read_limited(root / "config.json", MIB))
        if isinstance(cfg, dict) and cfg.get("tts_model_type") == "base":
            probe(sys.executable, job, "qwen_tts", "torch", "numpy", "accelerate", "transformers")
            self.base_dir = root

    def _applio(self, job):
        root, python = self.config.applio_dir, self.config.applio_python
        if not python or not present(root, APPLIO_FILES):
            return
        if os.name == "nt" and python.suffix.lower() != ".exe":
            return
        core = read_limited(root / "core.py", MIB)
        if not all(flag in core for flag in (b"--input-path", b"--output-path", b"--pth-path",
                                             b"--index-path", b"--pitch", b"--export-format")):
            return
        probe(python, job, "click", "torch", "numpy", "soundfile", "transformers", "faiss")
        self.voices = presets(self.config.voices_dir)

    def _world(self, job):
        if local_file(Path(__file__).with_name("fishy_singing.py")):
            probe(sys.executable, job, "pyworld", "numpy")
            self.world_available = True

    def _singing_dir(self):
        if not self.world_available:
            return None
        folder = fishy_dir(self.config.install_dir)
        if folder is None:
            return None
        try:
            info = (folder / SINGING_MODEL).lstat()
        except FileNotFoundError:
            # Only the first conversion needs a local source VITS voice.
            return folder if present(self.cpu_dirs[0], VITS_FILES) else None
        except OSError:
            return None
        if (stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 512000
                and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            return folder
        return None

    def _converters(self):
        fish = self._singing_dir()
        names = ["fishy"] if fish else []
        if self.voices and present(self.config.applio_dir, APPLIO_FILES):
            names.extend(sorted(name for name, pair in self.voices.items()
                                if not (fish and name == "fishy") and usable_pair(pair)))
        return names, fish

    def available_voices(self):
        return self._converters()[0]

    def capabilities(self):
        voices = self.available_voices()
        vits_dir, paraformer_dir = self.cpu_dirs
        vits = present(vits_dir, VITS_FILES)
        paraformer = present(paraformer_dir, PARAFORMER_FILES)
        extra = int(vits and fishy_dir(self.config.install_dir) is not None)
        return {"clone": present(self.base_dir, BASE_FILES), "convert": bool(voices),
                "asr": paraformer or asr_files(self.asr_dir), "voices": voices,
                "vits": vits, "speakers": VITS_SPEAKERS + extra if vits else 0, "paraformer": paraformer,
                **({"fishy": extra} if extra else {})}

    def _inference(self, job, args, options):
        if self.gpu is not None and args[0] in ("asr", "clone") and args[2] == "cuda":
            self.gpu.run(job, args, options)
        else:
            run_worker(sys.executable, job, job, args, options)

    def transcribe(self, recording, language, selector=None):
        _, paraformer_dir = self.cpu_dirs
        if selector == "paraformer" or (not selector and not self.asr_dir and paraformer_dir):
            if not present(paraformer_dir, PARAFORMER_FILES):
                raise Problem(503, "paraformer_unavailable")
            args = ["paraformer", str(paraformer_dir)]
        elif asr_files(self.asr_dir):
            args = ["asr", str(self.asr_dir), self.config.device]
        else:
            raise Problem(503, "asr_unavailable")
        with tempfile.TemporaryDirectory(prefix="voice-asr-") as tmp:
            job = Path(tmp).absolute()
            codec = Codec(self.ffmpeg, child_env(job))
            pcm = codec.normalize(recording, ASR_SECONDS, 16000, recording=True)
            (job / "input.wav").write_bytes(pcm_wav(pcm, 16000))
            self._inference(job, args, {"language": language})
            return read_limited(job / "result.txt", 128 * 1024).decode("utf-8")

    def vits(self, text, speed, sid):
        fishy = sid == VITS_SPEAKERS
        voice_dir = fishy_dir(self.config.install_dir) if fishy else None
        if not 0 <= sid < VITS_SPEAKERS and voice_dir is None:
            raise Problem(400, "invalid_speaker")
        vits_dir, _ = self.cpu_dirs
        if not present(vits_dir, VITS_FILES):
            raise Problem(503, "vits_unavailable")
        if fishy:
            vits_dir = voice_dir
            sid = 0
        with tempfile.TemporaryDirectory(prefix="voice-vits-") as tmp:
            job = Path(tmp).absolute()
            # Fishy quantizes phoneme lengths. For predictable playback, synthesize
            # once at native speed and change tempo without shifting the pitch.
            run_worker(sys.executable, job, job, ["vits", str(vits_dir)],
                       {"input": text, "speed": 1.0 if fishy else speed, "sid": sid, "fishy": fishy})
            return Codec(self.ffmpeg, child_env(job)).mp3(
                read_limited(job / "output.wav", 12 * MIB), speed if fishy else 1.0, level_speech=fishy)

    def speech(self, text, speed, reference, reference_text):
        if not present(self.base_dir, BASE_FILES):
            raise Problem(503, "clone_unavailable")
        if reference is None:
            if not self.config.reference_wav:
                raise Problem(400, "reference_audio_required")
            reference = read_limited(self.config.reference_wav, REF_BYTES)
        with tempfile.TemporaryDirectory(prefix="voice-tts-") as tmp:
            job = Path(tmp).absolute()
            codec = Codec(self.ffmpeg, child_env(job))
            pcm = codec.normalize(reference, REF_SECONDS)
            (job / "input.wav").write_bytes(pcm_wav(pcm))
            self._inference(job, ["clone", str(self.base_dir), self.config.device],
                            {"input": text, "reference_text": reference_text})
            return codec.mp3(read_limited(job / "output.wav", 12 * MIB), speed)

    def convert(self, audio, voice, pitch):
        available, fish = self._converters()
        if not available:
            raise Problem(503, "convert_unavailable")
        if voice not in available:
            raise Problem(400, "unknown_voice")
        with tempfile.TemporaryDirectory(prefix="voice-convert-") as tmp:
            job = Path(tmp).absolute()
            codec = Codec(self.ffmpeg, child_env(job))
            source, target = job / "input.wav", job / "output.wav"
            source.write_bytes(pcm_wav(codec.normalize(audio, SONG_SECONDS)))
            if voice == "fishy" and fish:
                base = self.cpu_dirs[0]
                run_worker(sys.executable, job, job, ["fishy", str(fish)],
                           {"base": str(base) if base else None, "pitch": pitch})
            else:
                pth, index = self.voices[voice]
                if self.gpu is not None:
                    self.gpu.close()  # leave room for the separate Applio interpreter
                run_worker(self.config.applio_python, self.config.applio_dir, job, [
                    "infer", "--input-path", str(source), "--output-path", str(target),
                    "--pth-path", str(pth), "--index-path", str(index), "--pitch", str(pitch),
                    "--f0-method", "rmvpe", "--embedder-model", "contentvec",
                    "--export-format", "WAV",
                ])
            output = read_limited(target, 64 * MIB)
            return pcm_wav(codec.normalize(output, SONG_SECONDS))
