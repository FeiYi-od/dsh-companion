"""Offline contract tests. No real weights, credentials or external endpoints."""
import base64
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
import hashlib
from http.client import HTTPConnection
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from audio_io import (ASR_SECONDS, Codec, MIB, PREFIX, Problem, REF_SECONDS, SONG_SECONDS,
                      pcm_wav, raw_args, read_wav, unpack)
import engines
import start
from server import BASE, Server, arguments

TOKEN = "test-only-" * 4
SAMPLE = pcm_wav(b"\x00\x03\x00\xfd" * 12000)
DATA = PREFIX + base64.b64encode(SAMPLE).decode("ascii")
SPEECH = dict(model="local", voice="demo", input="测试合成", speed=1.0, response_format="mp3")
EMPTY = dict(clone=False, asr=False, convert=False, voices=[], vits=False, speakers=0, paraformer=False)

# A temporary worker bootstrap substitutes only the importable ML packages.
# The production child, stdin, FFmpeg, HTTP and core.py invocation remain real.
STUB = r'''
import os, runpy, sys, types, wave
from pathlib import Path
assert os.environ["HF_HUB_OFFLINE"] == "1" and "VOICE_WORKSHOP_TOKEN" not in os.environ
assert os.environ["TRANSFORMERS_OFFLINE"] == "1"
class WhisperModel:
    def __init__(self, path, **kw):
        assert Path(path).is_absolute() and kw["local_files_only"]
    def transcribe(self, path, language):
        with wave.open(path, "rb") as w:
            assert w.getframerate() == 16000 and w.getnchannels() == 1
        assert language in ("zh", None)
        return (types.SimpleNamespace(text=t) for t in ("模拟", "转写")), None
class Qwen:
    @classmethod
    def from_pretrained(cls, path, **kw):
        assert Path(path).is_absolute() and kw["local_files_only"] and not kw["trust_remote_code"]
        return cls()
    def generate_voice_clone(self, **kw):
        ref, rate = kw["ref_audio"]
        assert rate == 24000 and len(ref) == rate and ref.dtype.name == "float32"
        assert kw["text"] == "测试合成" and kw["language"] == "Auto"
        assert kw["x_vector_only_mode"] == (kw["ref_text"] is None)
        assert kw["max_new_tokens"] <= 720
        return [ref], rate
sys.modules["faster_whisper"] = types.SimpleNamespace(WhisperModel=WhisperModel)
sys.modules["torch"] = types.SimpleNamespace(float32="cpu")
sys.modules["qwen_tts"] = types.SimpleNamespace(Qwen3TTSModel=Qwen)
if sys.argv[1] in ("fishy", "pairs"):
    import numpy as np
    NS = types.SimpleNamespace
    def dio(x, rate, **kw):
        assert rate == 24000 and kw["frame_period"] == 10
        frames = len(x) // 240
        return np.full(frames, 220.), np.arange(frames) / 100
    def synthesize(f0, sp, ap, rate, **kw):
        assert np.allclose(f0, 440.)  # +12 semitones
        return np.tile([.2, -.2], len(f0)*120)
    sys.modules["pyworld"] = NS(
        dio=dio, stonemask=lambda x, f0, times, rate: f0,
        cheaptrick=lambda x, f0, times, rate: np.ones((len(times), 65)),
        d4c=lambda x, f0, times, rate: np.zeros((len(times), 65)), synthesize=synthesize)
    if sys.argv[1] == "pairs":
        runpy.run_path(str(Path(WORKER).with_name("fishy_singing.py")), run_name="__main__")
        sys.exit(0)
    class Practice:
        def __init__(self, config):
            path = Path(config.model.vits.model)
            assert path.is_file() and not (Path(sys.argv[2]) / "fishy-v1.npz").exists()
            self.sid = 0 if path.name == "model.onnx" else 6
        def generate(self, text, sid):
            assert sid == self.sid and text and len(text) < 40
            return NS(samples=np.ones(6000) * .1, sample_rate=24000)
    sys.modules["sherpa_onnx"] = NS(OfflineTtsConfig=NS, OfflineTtsModelConfig=NS,
                                   OfflineTtsVitsModelConfig=NS, OfflineTts=Practice)
if sys.argv[1] in ("vits", "paraformer"):
    assert os.environ["OMP_NUM_THREADS"] == "2" and os.environ["OPENBLAS_NUM_THREADS"] == "1"
    NS = types.SimpleNamespace
    class Config(NS):
        def validate(self):
            v = self.model.vits
            assert Path(v.model).name == ("model.onnx" if Path(v.model).parent.name.startswith("dsh-vits-") else "vits-zh-hf-fanchen-C.onnx")
            assert Path(v.lexicon).name == "lexicon.txt" and Path(v.tokens).name == "tokens.txt"
            root = Path(v.model).parent
            expected = ",".join(str(root / f) for f in ("date.fst", "number.fst", "phone.fst"))
            assert self.rule_fsts == (expected if root.name in ("1.13", "dsh-vits-yuyujiang-v2") else "")
            return self.model.num_threads == 2 and self.model.provider == "cpu"
    class Tts:
        def __init__(self, config):
            assert config.validate()
            self.fishy = Path(config.model.vits.model).name == "model.onnx"
        def generate(self, text, *args, **kw):
            assert text in ("测试合成", "打开扣扣，扣扣、扣扣 3点半 AQQ QQ2 _QQ")
            if hasattr(sherpa, "GenerationConfig"):
                assert not kw and args[0].sid == (186 if text == "测试合成" else 16) and args[0].speed == 1.25
            else:
                assert not args and kw == dict(sid=0 if text == "测试合成" else 6, speed=1.0 if self.fishy else 1.25)
            return NS(samples=[0.1, -0.1] * 11025, sample_rate=22050)
    class ASR:
        @classmethod
        def from_paraformer(cls, *, paraformer, tokens, num_threads, provider):
            assert Path(paraformer).name == "model.int8.onnx" and Path(tokens).name == "tokens.txt"
            assert (num_threads, provider) == (2, "cpu")
            return cls()
        def create_stream(self):
            return NS(accept_waveform=self.accept)
        def accept(self, rate, samples):
            assert rate == 16000 and samples.dtype.name == "float32" and 0 < len(samples) <= 480000
        def decode_stream(self, stream):
            stream.result = NS(text="小模型QQ")
    sherpa = NS(OfflineTtsConfig=Config, OfflineTtsModelConfig=NS, OfflineTtsVitsModelConfig=NS,
                OfflineTts=Tts, OfflineRecognizer=ASR)
    if Path(sys.argv[2]).name == "1.13":
        sherpa.GenerationConfig = NS
    sys.modules["sherpa_onnx"] = sherpa
runpy.run_path(WORKER, run_name="__main__")
'''

CORE = r'''
from pathlib import Path
import sys, wave
assert sys.argv[1] == "infer"
args = dict(zip(sys.argv[2::2], sys.argv[3::2]))
assert args["--f0-method"] == "rmvpe" and args["--embedder-model"] == "contentvec"
assert args["--export-format"] == "WAV" and args["--pitch"] == "-12"
assert Path(args["--pth-path"]).name == "试音 1.pth"
assert Path(args["--index-path"]).name == "试音 1.index"
try:
    sys.audit("socket.connect", None, ("127.0.0.1", 0))
except PermissionError:
    pass
else:
    raise AssertionError("missing offline hook")
with wave.open(args["--input-path"], "rb") as src:
    assert src.getframerate() == 24000 and src.getnchannels() == 1
with wave.open(args["--output-path"], "wb") as dst:
    dst.setparams((2, 2, 44100, 0, "NONE", ""))
    dst.writeframes(b"\x00\x03\x00\xfd" * 44100)
'''


def form(audio, fmt="json"):
    boundary = "----LocalRecording"
    parts = [b'Content-Disposition: form-data; name="file"; filename="../../ignore.wav"\r\n'
             b'Content-Type: audio/wav\r\n\r\n' + audio]
    for name, value in (("model", "whisper-1"), ("response_format", fmt), ("language", "zh")):
        parts.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n{value}'.encode())
    marker = b"--" + boundary.encode()
    body = b"".join(marker + b"\r\n" + p + b"\r\n" for p in parts) + marker + b"--\r\n"
    return body, f'multipart/form-data; boundary="{boundary}"'


def fake_models(root):
    for name in (*engines.BASE_FILES, *engines.ASR_FILES, *engines.APPLIO_FILES,
                 "vocabulary.txt", "试音 1.pth", "试音 1.index", "partial.pth",
                 "bad;.pth", "bad;.index", "trained.pth", "trained.index"):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"mock")
    (root / "core.py").write_text(CORE, encoding="utf-8")
    (root / "config.json").write_text('{"tts_model_type":"base"}')
    config = arguments([])
    config.applio_python = Path(sys.executable)
    config.applio_dir = config.asr_dir = config.tts_dir = config.voices_dir = root
    return config


class Offline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(prefix="workshop-test-")
        cls.addClassCleanup(tmp.cleanup)
        cls.root = root = Path(tmp.name).absolute()
        cls.enterClassContext(patch.object(engines, "FISHY_ROOT", root / "fishy"))
        cls.config = fake_models(root)
        wrapper = root / "simulate.py"
        wrapper.write_text("WORKER = " + repr(str(engines.WORKER)) + "\n" + STUB, encoding="utf-8")
        with patch.object(engines, "probe"):
            cls.backend = engines.Engines(cls.config)
        if not cls.backend.ffmpeg:
            raise RuntimeError("Tests require local FFmpeg")
        stub = patch.object(engines, "WORKER", wrapper)
        stub.start()
        cls.addClassCleanup(stub.stop)
        with patch("server.ModelSetup", None):
            cls.httpd = Server(("127.0.0.1", 0), TOKEN, cls.backend)
        thread = threading.Thread(target=cls.httpd.serve_forever, args=(0.05,))
        thread.start()
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.httpd.server_close)
        cls.addClassCleanup(cls.httpd.shutdown)

    def request(self, route="capabilities", body=None, mime="application/json", token=TOKEN, **extra):
        headers = {"Content-Type": mime, **extra}
        if token:
            headers["Authorization"] = "Bearer " + token
        if isinstance(body, dict):
            body = json.dumps(body).encode()
        client = HTTPConnection(*self.httpd.server_address, timeout=15)
        try:
            client.request("GET" if body is None else "POST", BASE + route, body, headers)
            res = client.getresponse()
            return res.status, res.getheader("Content-Type"), res.read()
        finally:
            client.close()

    def test_capabilities_and_degradation(self):
        self.assertEqual(json.loads(self.request()[2]), dict(
            EMPTY, clone=True, asr=True, convert=True, voices=["试音 1"]))
        empty = engines.Engines(arguments([]))
        with patch.object(self.httpd, "engines", empty):
            self.assertEqual(json.loads(self.request()[2]), EMPTY)
            self.assertEqual(self.request("speech", SPEECH)[0], 503)
            self.assertEqual(self.request("convert", dict(audio=DATA, voice="x"))[0], 503)
            self.assertEqual(self.request("transcriptions", *form(SAMPLE))[0], 503)
        with tempfile.TemporaryDirectory() as tmp, patch.object(engines, "probe"):
            path = Path(tmp)
            cfg = fake_models(path)
            active = engines.Engines(cfg)
            self.assertTrue(active.capabilities()["convert"])
            (path / "tokenizer.json").unlink()
            (path / "rvc/models/embedders/contentvec/config.json").unlink()
            self.assertEqual(active.capabilities(), {**EMPTY, "clone": True})
            self.assertEqual(engines.Engines(cfg).capabilities(), {**EMPTY, "clone": True})
            (path / "config.json").write_text('{"tts_model_type":"custom_voice"}')
            self.assertEqual(engines.Engines(cfg).capabilities(), EMPTY)

    def test_only_one_extra_speaker_and_manual_selection(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(engines, "FISHY_ROOT", Path(tmp) / "fishy"):
            root = Path(tmp)
            for name in engines.VITS_FILES:
                (root / name).write_bytes(b"mock")
            def no_world(python, job, *packages):
                if "pyworld" in packages:
                    raise subprocess.CalledProcessError(1, "probe")

            with patch.object(engines, "probe", side_effect=no_world):
                cpu = engines.Engines(arguments(["--vits-dir", tmp]))
            self.assertEqual(cpu.capabilities()["speakers"], engines.VITS_SPEAKERS)
            for name in ("unused-old-model", engines.FISHY_MODEL):
                folder = engines.FISHY_ROOT / name
                folder.mkdir(parents=True)
                for f in engines.FISHY_FILES:
                    (folder / f).write_bytes(b"mock")
            self.assertEqual(cpu.capabilities(), dict(
                EMPTY, vits=True, speakers=engines.VITS_SPEAKERS + 1, fishy=1))
            with patch.object(self.httpd, "engines", cpu):
                req = dict(SPEECH, model="sherpa-vits", voice="187", speed=1.25)
                status, _, fast = self.request("speech", req)
                self.assertEqual(status, 200)
                status, _, normal = self.request("speech", dict(req, speed=1.0))
                self.assertEqual(status, 200)
                self.assertLess(len(fast), len(normal)*0.9)
                self.assertEqual(self.request("speech", dict(req, voice="0"))[0], 200)
                invalid = dict(req, voice=str(engines.VITS_SPEAKERS + 1))
                self.assertEqual(self.request("speech", invalid)[0], 400)
                (folder / "model.onnx").write_bytes(b"")
                self.assertNotIn("fishy", cpu.capabilities())
                self.assertEqual(self.request("speech", req)[0], 400)

    def test_fishy_first_conversion_fits_once_and_preserves_rvc(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(engines, "probe"):
            root = Path(tmp)
            cfg = fake_models(root)
            cfg.tts_dir = None
            cfg.install_dir = root
            cpu = engines.Engines(cfg)
            self.assertEqual(cpu.available_voices(), ["试音 1"])
            fish = root / "fishy" / engines.FISHY_MODEL
            vits, asr = cpu.bundle_dirs()
            for folder, files in ((fish, engines.FISHY_FILES), (vits, engines.VITS_FILES),
                                  (asr, engines.PARAFORMER_FILES)):
                folder.mkdir(parents=True)
                for name in files:
                    (folder / name).write_bytes(b"mock")
            model = fish / "fishy-v1.npz"
            self.assertEqual(cpu.available_voices(), ["试音 1"])
            cpu.activate(vits, asr)
            with patch.object(self.httpd, "engines", cpu):
                caps = json.loads(self.request()[2])
                self.assertTrue(caps["convert"])
                self.assertEqual(caps["voices"], ["fishy", "试音 1"])
                self.assertFalse(model.exists())
                req = dict(audio=DATA, voice="fishy", pitch=12)
                self.assertEqual(self.request("convert", dict(req, pitch=13))[0], 400)
                self.assertFalse(model.exists())
                status, mime, wav = self.request("convert", req)
                self.assertEqual((status, mime), (200, "audio/wav"), wav[:100])
                pcm, channels, rate = read_wav(wav, 1)
                self.assertEqual((len(pcm), channels, rate), (48000, 1, 24000))
                saved = model.read_bytes()
                self.assertTrue(saved.startswith(b"PK"))
                self.assertEqual(self.request("convert", req)[0], 200)
                self.assertEqual(model.read_bytes(), saved)
                self.assertEqual(self.request("convert", dict(req, voice="试音 1", pitch=-12))[0], 200)
                model.write_bytes(b"broken")
                self.assertEqual(self.request("convert", req)[0], 502)
                self.assertEqual(model.read_bytes(), b"broken")

    def test_custom_pairs_model_without_source_vits(self):
        with (tempfile.TemporaryDirectory() as tmp, patch.object(engines, "probe"),
              patch.object(engines, "FISHY_ROOT", Path(tmp) / "fishy")):
            fish = engines.FISHY_ROOT / engines.FISHY_MODEL
            fish.mkdir(parents=True)
            for name in engines.FISHY_FILES:
                (fish / name).write_bytes(b"mock")
            model = fish / "fishy-v1.npz"
            src, dst = Path(tmp) / "src", Path(tmp) / "dst"
            for folder in (src, dst):
                folder.mkdir()
                for i in range(3):
                    (folder / f"{i}.wav").write_bytes(SAMPLE)
            subprocess.run([sys.executable, "-I", "-B", engines.WORKER, "pairs", model, src, dst],
                           cwd=tmp, env=engines.child_env(Path(tmp)), capture_output=True, check=True, timeout=15)
            saved = model.read_bytes()
            cpu = engines.Engines(arguments([]))
            self.assertEqual(cpu.available_voices(), ["fishy"])
            with patch.object(self.httpd, "engines", cpu):
                self.assertEqual(self.request("convert", dict(audio=DATA, voice="fishy", pitch=12))[0], 200)
            self.assertEqual(model.read_bytes(), saved)
            model.write_bytes(b"")
            self.assertEqual(cpu.available_voices(), [])

    def test_optional_world_installation(self):
        with (patch.object(start, "ready", side_effect=[False, True, True]),
              patch.object(start, "confirm"), patch.object(start.subprocess, "run") as run,
              redirect_stdout(io.StringIO())):
            start.prepare_environment()
            self.assertIn("pyworld-prebuilt==0.3.6.post1", run.call_args.args[0])
        with (patch.object(start, "ready", side_effect=[True, False]), patch("builtins.input", return_value="y"),
              patch.object(start, "install_packages", side_effect=OSError) as install, redirect_stdout(io.StringIO())):
            start.prepare_environment()
            install.assert_called_once_with("pyworld-prebuilt==0.3.6.post1")

    def test_cpu_sherpa_versions(self):
        for version, sid in (("1.12", "0"), ("1.13", "186")):
            with self.subTest(version=version), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / version
                root.mkdir()
                for name in (*engines.VITS_FILES, *engines.PARAFORMER_FILES):
                    (root / name).write_bytes(b"mock")
                for name in ("date.fst", "number.fst", "phone.fst"):
                    if version == "1.13" or name != "phone.fst":
                        (root / name).write_bytes(b"mock")
                cfg = arguments(["--vits-dir", str(root), "--paraformer-dir", str(root)])
                with patch.object(engines, "probe"):
                    cpu = engines.Engines(cfg)
                with patch.object(self.httpd, "engines", cpu):
                    self.assertEqual(json.loads(self.request()[2]), dict(
                        EMPTY, asr=True, paraformer=True, vits=True, speakers=187))
                    req = dict(SPEECH, model="sherpa-vits", voice=sid, speed=1.25)
                    status, mime, data = self.request("speech", req)
                    self.assertEqual((status, mime, data[:3]), (200, "audio/mpeg", b"ID3"))
                    short = dict(req, input="打开QQ，qq、Qq 3点半 AQQ QQ2 _QQ",
                                 voice="6" if version == "1.12" else "16")
                    for key in ("voice", "sid"):
                        short[key] = short.pop("voice")
                        status, mime, data = self.request("speech", short)
                        self.assertEqual((status, mime, data[:3]), (200, "audio/mpeg", b"ID3"))
                    body, mime = form(SAMPLE)
                    for selector in (b"model", b"asr"):
                        payload = body.replace(b'name="model"', b'name="' + selector + b'"')
                        response = self.request("transcriptions", payload.replace(b"whisper-1", b"paraformer"), mime)
                        self.assertEqual(json.loads(response[2]), {"text": "小模型qq"})
                    self.assertEqual(self.request("speech", dict(SPEECH, reference_audio=DATA))[0], 503)
                    (root / "lexicon.txt").unlink()
                    self.assertEqual(cpu.capabilities(), dict(EMPTY, asr=True, paraformer=True))
                    self.assertEqual(self.request("speech", req)[0], 503)

    def test_setup_http_and_activation(self):
        bundle = {"id": "cpu-zh"}
        with tempfile.TemporaryDirectory() as tmp, patch.object(engines, "probe"):
            cfg = arguments(["--install-dir", tmp])
            cpu = engines.Engines(cfg)
            self.assertTrue(cpu.install_available)
            self.assertFalse(cpu.ready())
            report = dict(cpu="mock", cores=2, ram=2000000000, free=1234, gpu="",
                          vram=0, vfree=0, disk=4000000000, canInstall=True, ready=False)
            with patch("server.ModelSetup") as setup, Server(("127.0.0.1", 0), TOKEN, cpu) as srv:
                setup.assert_called_once_with(Path(tmp), cpu.activate, cpu.ready, True)
                handle = srv.model_setup.handle
                handle.return_value = report
            with patch.object(self.httpd, "model_setup", srv.model_setup), patch.object(self.httpd, "engines", cpu):
                self.assertEqual(json.loads(self.request("setup")[2]), report)
                handle.assert_called_once_with("setup", {})
                with self.httpd.inference:
                    for action, state in (("install", "downloading"), ("cancel", "cancelled")):
                        job = dict(bundle, state=state, bytes=10, total=100)
                        handle.return_value = dict(report, job=job)
                        result = self.request(action, bundle)
                        self.assertEqual((result[0], json.loads(result[2])["job"]), (200, job))
                        handle.assert_called_with(action, bundle)
                vits, asr = cpu.bundle_dirs()
                self.assertEqual(vits, Path(tmp) / "cpu-zh" / "vits-zh-hf-fanchen-C")
                self.assertEqual(asr.name, "sherpa-onnx-paraformer-zh-small-2024-03-09")
                vits.mkdir(parents=True)
                for name in engines.VITS_FILES:
                    (vits / name).write_bytes(b"mock")
                with self.assertRaises(ValueError):
                    cpu.activate(vits, asr)
                self.assertEqual(cpu.capabilities(), EMPTY)
                asr.mkdir()
                for name in engines.PARAFORMER_FILES:
                    (asr / name).write_bytes(b"mock")
                with self.assertRaises(ValueError):
                    cpu.activate(asr, vits)
                cpu.activate(vits, asr)
                self.assertTrue(cpu.ready())
                self.assertEqual(json.loads(self.request()[2]), dict(
                    EMPTY, vits=True, speakers=187, asr=True, paraformer=True))
                self.assertTrue(engines.Engines(cfg).ready())
                (asr / "tokens.txt").unlink()
                self.assertFalse(cpu.ready())
                self.assertEqual(engines.Engines(cfg).capabilities(), EMPTY)

    def test_setup_rejects_untrusted_input(self):
        with patch.object(self.httpd, "model_setup") as helper:
            self.assertEqual(self.request("setup", token=None)[0], 401)
            self.assertEqual(self.request("setup?url=test")[0], 404)
            for action in ("install", "cancel"):
                self.assertEqual(self.request(action, {"id": "cpu-zh"}, token="wrong")[0], 401)
                for bad in ({}, {"id": "../bad"}, {"id": "cpu-zh", "url": "https://invalid.example"},
                            {"id": "cpu-zh", "path": "."}, {"id": "cpu-zh", "token": "private"},
                            b'{"id":"cpu-zh","id":"cpu-zh"}'):
                    self.assertEqual(self.request(action, bad)[0], 400)
                self.assertEqual(self.request(action, b"x" * 1025)[0], 413)
                self.assertEqual(self.request(action, b"{}", "text/plain")[0], 415)
            for value in (False, 1, 0, "true", None, {}, []):
                self.assertEqual(self.request("install", {"id": "cpu-zh", "fishy": value})[0], 400)
            self.assertEqual(self.request("install", b'{"id":"cpu-zh","fishy":false,"fishy":true}')[0], 400)
            self.assertEqual(self.request("cancel", {"id": "cpu-zh", "fishy": True})[0], 400)
            helper.handle.assert_not_called()
            helper.handle.side_effect = ValueError("private details")
            status, _, body = self.request("install", {"id": "cpu-zh"})
            self.assertEqual(status, 400)
            self.assertNotIn(b"private", body)

    def test_install_requires_opt_in_and_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            for extra in ([], ["--tts-dir", tmp], ["--reference-wav", tmp],
                          ["--vits-dir", tmp], ["--paraformer-dir", tmp]):
                cfg = arguments(["--install-dir", tmp, *extra] if extra else [])
                with patch.object(engines, "probe"):
                    self.assertFalse(engines.Engines(cfg).install_available)
            cfg = arguments(["--install-dir", tmp])
            with patch.object(engines, "probe", side_effect=OSError):
                self.assertFalse(engines.Engines(cfg).install_available)
            cfg.ffmpeg = Path(tmp) / "missing.exe"
            self.assertFalse(engines.Engines(cfg).install_available)

    def test_local_archive_install(self):
        # Exercise the actual helper and HTTP integration with tiny in-memory fixtures.
        from server import ModelSetup
        if ModelSetup is None:
            self.skipTest("optional model_setup.py absent")
        import model_setup
        info = dict(cpu="mock", cores=2, ram=4096, free=1024, gpu="", vram=0, vfree=0, disk=10**10)
        with (tempfile.TemporaryDirectory() as tmp, patch.object(engines, "probe"),
              patch.object(model_setup.hardware, "voice_hardware", return_value=info),
              patch.object(model_setup, "_download", side_effect=AssertionError) as download):
            cfg = arguments(["--install-dir", tmp])
            cpu = engines.Engines(cfg)
            packages = []
            for pkg in (model_setup.FISHY, *model_setup.PACKAGES):
                archive = Path(tmp) / pkg.filename
                with tarfile.open(archive, "w:bz2") as out:
                    for filename in pkg.files:
                        entry = tarfile.TarInfo(pkg.name + "/" + filename)
                        entry.size = 4
                        out.addfile(entry, io.BytesIO(b"mock"))
                data = archive.read_bytes()
                packages.append(replace(pkg, size=len(data), sha256=hashlib.sha256(data).hexdigest()))
            voice = packages.pop(0)
            with (patch.object(model_setup, "PACKAGES", tuple(packages)),
                  patch.object(model_setup, "FISHY", voice),
                  Server(("127.0.0.1", 0), TOKEN, cpu) as srv,
                  patch.object(self.httpd, "model_setup", srv.model_setup),
                  patch.object(self.httpd, "engines", cpu)):
                def wait_for_job():
                    deadline = time.monotonic() + 5
                    while True:
                        result = json.loads(self.request("setup")[2])
                        if result["job"]["state"] != "downloading":
                            return result
                        if time.monotonic() >= deadline:
                            self.fail("installer did not stop")
                        time.sleep(0.02)

                bundle = {"id": "cpu-zh"}
                opted_in = dict(bundle, fishy=True)
                self.assertEqual(json.loads(self.request("setup")[2]), dict(info, canInstall=True, ready=False))
                with patch.object(model_setup, "_copy_package",
                                  side_effect=lambda root, pkg, out, stop, progress: stop.wait(3)):
                    self.assertEqual(self.request("install", bundle)[0], 200)
                    self.assertEqual(self.request("cancel", bundle)[0], 200)
                    self.assertEqual(wait_for_job()["job"]["state"], "cancelled")
                archive.write_bytes(b"truncated")
                self.assertEqual(self.request("install", opted_in)[0], 200)
                failed = wait_for_job()
                self.assertEqual(failed["job"]["state"], "failed")
                self.assertNotIn(tmp, failed["job"]["reason"])
                self.assertFalse(failed["ready"])
                self.assertIsNone(engines.fishy_dir(Path(tmp)))
                archive.write_bytes(data)
                self.assertEqual(self.request("install", bundle)[0], 200)
                report = wait_for_job()
                self.assertEqual(report["job"]["state"], "done", report)
                self.assertEqual(report["job"]["bytes"], sum(pkg.size for pkg in packages))
                self.assertTrue(report["ready"])
                self.assertEqual(json.loads(self.request()[2])["speakers"], 187)
                self.assertEqual(self.request("install", {"id": "cpu-zh"})[0], 400)
                self.assertTrue(engines.Engines(cfg).ready())
                # An offline archive alone is not consent. Retry the extra voice without reinstalling CPU.
                voice_path = Path(tmp) / voice.filename
                original = voice_path.read_bytes()
                voice_path.write_bytes(b"truncated")
                self.assertEqual(self.request("install", opted_in)[0], 200)
                failed = wait_for_job()
                self.assertTrue(failed["ready"])
                self.assertEqual(failed["job"]["state"], "failed")
                self.assertIn("鱼鱼酱", failed["job"]["reason"])
                self.assertNotIn("fishy", json.loads(self.request()[2]))
                voice_path.write_bytes(original)
                self.assertEqual(self.request("install", opted_in)[0], 200)
                completed = wait_for_job()
                self.assertEqual(completed["job"], dict(bundle, state="done", bytes=voice.size, total=voice.size))
                caps = json.loads(self.request()[2])
                self.assertEqual(caps["fishy"], 1)
                self.assertEqual(caps["speakers"], engines.VITS_SPEAKERS + 1)
                self.assertEqual(engines.Engines(cfg).capabilities(), caps)
                req = dict(SPEECH, model="sherpa-vits", voice="187", speed=1.25)
                self.assertEqual(self.request("speech", req)[0], 200)
                download.assert_not_called()

    def test_level_speech(self):
        from array import array
        import math
        codec = Codec(self.backend.ffmpeg, engines.child_env(self.root))
        for length in (7200, 96000):
            pcm = array("h", (int(1800 * math.sin(i * math.pi / 40)) for i in range(length)))
            wav = pcm_wav(pcm.tobytes())
            def decoded(adjust):
                mp3 = codec.mp3(wav, 1.2, level_speech=adjust)
                return array("h", codec.normalize(mp3, 6, recording=True))
            quiet, loud = decoded(False), decoded(True)
            rms = lambda samples: math.sqrt(sum(x*x for x in samples)/len(samples))
            self.assertGreater(rms(loud), 1.6 * rms(quiet))
            self.assertLess(max(map(abs, loud)), 32000)
            self.assertLess(abs(len(loud)-len(quiet)), 1200)

    def test_cpu_mutual_exclusion(self):
        for flag in ("--tts-dir", "--reference-wav"):
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                arguments(["--vits-dir", ".", flag, "."])
        req = dict(SPEECH, model="sherpa-vits", voice="0")
        for extra in (dict(reference_audio=DATA), dict(reference_text="原文"),
                      dict(voice="187"), dict(voice="-1"), dict(voice="x"), dict(voice=1), dict(sid="6")):
            self.assertEqual(self.request("speech", {**req, **extra})[0], 400)
        self.assertEqual(self.request("speech", req)[0], 503)
        body, mime = form(SAMPLE)
        self.assertEqual(self.request("transcriptions", body.replace(b"whisper-1", b"paraformer"), mime)[0], 503)

    def test_missing_token_and_package_probe(self):
        env = engines.child_env(self.root)
        result = subprocess.run([sys.executable, "-B", "-X", "utf8", "server.py"],
                                cwd=Path(__file__).parent, env=env, capture_output=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"VOICE_WORKSHOP_TOKEN", result.stderr)
        original = Path(engines.__file__).with_name("worker.py")
        with patch.object(engines, "WORKER", original):
            engines.probe(sys.executable, self.root, "json")
            with self.assertRaises(subprocess.CalledProcessError):
                engines.probe(sys.executable, self.root, "workshop_test_missing_dependency")

    def test_ambiguous_headers(self):
        for header, value, expected in (("Authorization", "Bearer " + TOKEN, 401),
                                        ("Content-Length", "1", 411),
                                        ("Transfer-Encoding", "chunked", 400)):
            client = HTTPConnection(*self.httpd.server_address, timeout=5)
            try:
                client.putrequest("POST", BASE + "speech")
                client.putheader("Authorization", "Bearer " + TOKEN)
                client.putheader("Content-Length", "0")
                client.putheader(header, value)
                client.endheaders()
                self.assertEqual(client.getresponse().status, expected)
            finally:
                client.close()

    def test_auth_and_body_limit(self):
        for token in (None, "wrong", "wrong-" * 10):
            self.assertEqual(self.request(token=token)[0], 401)
            self.assertEqual(self.request("speech", SPEECH, token=token)[0], 401)
        self.assertEqual(self.request("capabilities?token=test")[0], 404)
        self.assertEqual(self.request("convert", b"", **{"Content-Length": str(44 * MIB)})[0], 413)
        with self.httpd.inference:
            self.assertEqual(self.request("speech", SPEECH)[0], 429)
            self.assertEqual(self.request()[0], 200)
        with self.assertRaises(ValueError):
            Server(("127.0.0.1", 0), "", self.backend)

    def test_conversion_real_cli_boundary(self):
        status, mime, output = self.request("convert", dict(audio=DATA, voice="试音 1", pitch=-12))
        self.assertEqual((status, mime), (200, "audio/wav"), output[:150])
        pcm, ch, rate = read_wav(output, 1)
        self.assertEqual((len(pcm), ch, rate), (48000, 1, 24000))

    def test_speech_with_and_without_transcript(self):
        self.assertEqual(self.request("speech", SPEECH)[0], 400)
        status, mime, mp3 = self.request("speech", dict(SPEECH, reference_audio=DATA, reference_text="参考"))
        self.assertEqual((status, mime), (200, "audio/mpeg"), mp3[:150])
        self.assertTrue(mp3.startswith(b"ID3"))
        default = self.root / "default.wav"
        default.write_bytes(SAMPLE)
        with patch.object(self.config, "reference_wav", default):
            status, _, fast = self.request("speech", dict(SPEECH, speed=2))
        self.assertEqual(status, 200)
        self.assertLess(len(fast), len(mp3) * 0.7)

    def test_recording_formats(self):
        self.assertEqual(json.loads(self.request("transcriptions", *form(SAMPLE))[2]), {"text": "模拟转写"})
        codec = Codec(self.backend.ffmpeg, engines.child_env(self.root))
        for fmt, enc in (("webm", "libopus"), ("ogg", "libopus"), ("mp4", "aac"), ("mp3", "libmp3lame")):
            with self.subTest(fmt=fmt):
                flags = ["-movflags", "frag_keyframe+empty_moov"] if fmt == "mp4" else []
                recording = codec._run(SAMPLE[44:] * 2, raw_args(24000),
                                       ["-c:a", enc, *flags, "-f", fmt], MIB)
                with self.assertRaisesRegex(Problem, "audio_too_long"):
                    codec.normalize(recording, 1, recording=True)
                status, _, text = self.request("transcriptions", *form(recording, "text"))
                self.assertEqual((status, text.decode()), (200, "模拟转写"))

    def test_invalid_inputs(self):
        for pitch in (-13, 13, True, 0.5, "-1"):
            self.assertEqual(self.request("convert", dict(audio=DATA, voice="试音 1", pitch=pitch))[0], 400)
        for voice in ("../试音 1", "试音 1.index", "partial", "试音 1 & echo"):
            self.assertEqual(self.request("convert", dict(audio=DATA, voice=voice))[0], 400)
        for value in ("file:///bad", "https://invalid.example", PREFIX + "***",
                      PREFIX + base64.b64encode(SAMPLE[:-2]).decode()):
            self.assertEqual(self.request("speech", dict(SPEECH, reference_audio=value))[0], 400)
        for extra in (dict(speed=True), dict(speed=5), dict(input="x" * 601), dict(path="a"),
                      dict(reference_text=False), dict(response_format="wav")):
            self.assertEqual(self.request("speech", {**SPEECH, **extra})[0], 400)
        long = PREFIX + base64.b64encode(pcm_wav(b"\0\0" * 8000 * 16, 8000)).decode()
        self.assertEqual(self.request("speech", dict(SPEECH, reference_audio=long))[0], 413)
        self.assertEqual(self.request("transcriptions", *form(b"#EXTM3U\nfile:///bad"))[0], 415)
        self.assertEqual(self.request("transcriptions", b"broken", "multipart/form-data; boundary=a")[0], 400)

    def test_audio_boundaries(self):
        self.assertEqual(unpack(DATA, len(SAMPLE)), SAMPLE)
        with self.assertRaisesRegex(Problem, "audio_too_large"):
            unpack(DATA, len(SAMPLE) - 1)
        for seconds in (REF_SECONDS, ASR_SECONDS, SONG_SECONDS):
            pcm = b"\0\0" * (8000 * seconds)
            self.assertEqual(read_wav(pcm_wav(pcm, 8000), seconds)[0], pcm)
            with self.assertRaisesRegex(Problem, "audio_too_long"):
                read_wav(pcm_wav(pcm + b"\0\0", 8000), seconds)
        # A forged byte rate cannot buy a longer clip.
        with self.assertRaisesRegex(Problem, "invalid_pcm16_wav"):
            read_wav(SAMPLE[:28] + b"\xff" * 4 + SAMPLE[32:], 1)

    def test_sanitized_failure_and_cleanup(self):
        logs = io.StringIO()
        for error, code in ((RuntimeError("private-123"), 502), (subprocess.TimeoutExpired("private-123", 1), 504)):
            with patch.object(engines, "run_worker", side_effect=error) as run:
                with redirect_stdout(logs), redirect_stderr(logs):
                    status, _, data = self.request("speech", dict(SPEECH, reference_audio=DATA))
                self.assertEqual(status, code)
                self.assertFalse(run.call_args.args[2].exists())
                for secret in (TOKEN, "private-123", "测试合成", str(self.root)):
                    self.assertNotIn(secret, logs.getvalue() + data.decode())


if __name__ == "__main__":
    unittest.main()
