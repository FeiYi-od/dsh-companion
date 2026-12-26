import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url))

// Use the actual distributed Python entry points with synthetic ML imports. No listener,
// model files, third-party packages, CUDA runtime, downloads, or user configuration.
const fixture = String.raw`
import contextlib, io, os, subprocess, sys, tempfile, time, wave, zipfile
from pathlib import Path
from unittest.mock import patch
def network_off(event, args):
    if event in ("socket.bind", "socket.connect", "socket.getaddrinfo", "urllib.Request"):
        raise AssertionError("unexpected network access")
sys.addaudithook(network_off)
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name).absolute()
with zipfile.ZipFile("voice-lab.zip") as archive:
    assert archive.testzip() is None
    assert archive.read("owned_cuda.py") == Path("../workshops/voice-lab/owned_cuda.py").read_bytes()
    for name in ("engines.py","audio_io.py","server.py","worker.py","owned_cuda.py"):
        (root/name).write_bytes(archive.read(name))
sys.path.insert(0, str(root))
import engines, owned_cuda, server
bootstrap = r'''
import os, sys, time, types
from pathlib import Path
def load(directory):
    assert "SYNTHETIC_PARENT_ONLY" not in os.environ
    assert os.environ["HF_HUB_OFFLINE"] == "1"
    with (Path(directory)/"loads").open("a", encoding="ascii") as f:
        f.write("loaded\n")
class ASR:
    def __init__(self, directory, **kwargs):
        assert kwargs["device"] == "cuda" and kwargs["local_files_only"]
        load(directory)
    def transcribe(self, path, language):
        if __name__ != "__main__":
            assert Path(path).parent != Path.cwd()
        print("+", flush=True)
        if language == "slow":
            time.sleep(1.2)
        if language == "fail":
            raise ValueError("synthetic_private_value")
        return [types.SimpleNamespace(text=language)], None
sys.modules["faster_whisper"] = types.SimpleNamespace(WhisperModel=ASR)
class Samples:
    size = 1
    def astype(self, kind): return self
    def reshape(self, size): return self
    def __truediv__(self, n): return self
    def __mul__(self, n): return self
    def all(self): return True
    def tobytes(self): return bytes(2)
sys.modules["numpy"] = types.SimpleNamespace(float32=1, frombuffer=lambda *a,**k:Samples(),
    asarray=lambda data,**k:data, isfinite=lambda data:data, clip=lambda data,*a:data)
sys.modules["torch"] = types.SimpleNamespace(float32=1, float16=2, cuda=types.SimpleNamespace(is_bf16_supported=lambda:False))
class TTS:
    @classmethod
    def from_pretrained(cls, directory, **kwargs):
        assert kwargs["device_map"] == "cuda:0" and kwargs["local_files_only"]
        assert not kwargs["trust_remote_code"] and kwargs["use_safetensors"]
        load(directory)
        return cls()
    def generate_voice_clone(self, **kwargs):
        return [Samples()], 16000
sys.modules["qwen_tts"] = types.SimpleNamespace(Qwen3TTSModel=TTS)
'''
worker = root/"worker.py"
worker.write_text(bootstrap + worker.read_text(encoding="utf8"), encoding="utf8")
os.environ["SYNTHETIC_PARENT_ONLY"] = "fixture"
def engine(*args):
    config = server.arguments(list(args))
    with patch.object(engines.shutil, "which", return_value=None):
        return engines.Engines(config)
def cuda(seconds=30):
    return engine("--device","cuda","--gpu-idle-seconds",str(seconds))
model = root/"mock"
model.mkdir()
asr = ["asr",str(model),"cuda"]
def loads():
    return (model/"loads").read_text(encoding="ascii").count("loaded")
def transcribe(engine, name):
    with tempfile.TemporaryDirectory(dir=root) as job:
        engine._inference(Path(job), asr, {"language":name})
        assert (Path(job)/"result.txt").read_text(encoding="utf8") == name
def speak(engine):
    with tempfile.TemporaryDirectory(dir=root) as job:
        with wave.open(str(Path(job)/"input.wav"), "wb") as f:
            f.setparams((1,2,16000,0,"NONE",""))
            f.writeframes(bytes(2))
        engine._inference(Path(job), ["clone",str(model),"cuda"], {"input":"synthetic","reference_text":""})
        assert (Path(job)/"output.wav").stat().st_size > 44
`

function exercise(code: string) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-X', 'utf8', '-'], {
    cwd: scripts, input: fixture + code + '\ntmp.cleanup()\n', encoding: 'utf8', timeout: 25_000,
    windowsHide: true, maxBuffer: 16_384,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr.slice(-1000))
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
}

test('语音工坊默认逐任务退出，仅显式 CUDA 允许复用，CPU 与其他后端走原入口', () => {
  exercise(String.raw`
assert engine().gpu is None
plain = engine("--device","cuda")
assert plain.gpu is None
transcribe(plain, "en")
transcribe(plain, "fr")
assert loads() == 2
opt = cuda()
assert opt.gpu.process is None
with patch.object(engines, "run_worker") as run:
    plain._inference(root, asr, {})
    opt._inference(root, ["paraformer",str(model)], {})
    opt._inference(root, ["asr",str(model),"cpu"], {})
    assert run.call_count == 3 and opt.gpu.process is None
for argv in (["--gpu-idle-seconds","10"], ["--device","cuda","--gpu-idle-seconds","601"],
             ["--device","cuda","--gpu-idle-seconds","-1"]):
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            server.arguments(argv)
        except SystemExit as exc:
            assert exc.code != 0
        else:
            raise AssertionError("invalid CUDA policy")
`)
})

test('真实专属子进程懒加载，推理超过空闲期仍可完成，空闲后退出并自动重载', () => {
  exercise(String.raw`
service = cuda(1)
other = cuda()
gpu = service.gpu
try:
    transcribe(other, "en")
    independent = other.gpu.process
    transcribe(service, "fr")
    first = gpu.process
    cache = Path(gpu.cache.name)
    assert loads() == 2 and first.poll() is None
    transcribe(service, "slow")
    gpu._expire()  # A stale timer is no longer the current timer.
    assert gpu.process is first and first.poll() is None and loads() == 2
    first.wait(timeout=6)
    with gpu.lock:
        assert gpu.process is None and not cache.exists()
    assert independent.poll() is None
    transcribe(service, "de")
    last = gpu.process
    assert last is not first and loads() == 3
    host = server.Server.__new__(server.Server)
    host.engines = service
    with patch.object(server.ThreadingHTTPServer, "server_close") as drain:
        host.server_close()
        drain.assert_called_once()
    assert last.poll() is not None and gpu.process is None
    assert independent.poll() is None
finally:
    gpu.close()
    other.gpu.close()
assert independent.poll() is not None
`)
})

test('ASR 与克隆轮换时先回收旧进程，异常和超时清场，不自动重复推理', () => {
  exercise(String.raw`
service = cuda()
gpu = service.gpu
try:
    transcribe(service, "en")
    first = gpu.process
    speak(service)
    second = gpu.process
    assert first.poll() is not None and loads() == 2
    speak(service)
    assert gpu.process is second and loads() == 2
    try:
        transcribe(service, "fail")
    except RuntimeError as exc:
        assert "synthetic_private_value" not in str(exc)
    else:
        raise AssertionError("expected backend failure")
    assert second.poll() is not None and gpu.process is None and loads() == 3
    transcribe(service, "ok")
    third = gpu.process
    try:
        gpu.run(root, asr, {"language":"slow"}, timeout=0.2)
    except subprocess.TimeoutExpired:
        pass
    else:
        raise AssertionError("expected timeout")
    assert third.poll() is not None and gpu.process is None and loads() == 4
finally:
    gpu.close()
`)
})
