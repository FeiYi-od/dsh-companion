"""One optional, private CUDA worker per Voice Lab server. No network control surface."""
import gc
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import threading


class OwnedCuda:
    def __init__(self, idle_seconds, child_env):
        if not 1 <= idle_seconds <= 600:
            raise ValueError("invalid CUDA idle interval")
        self.idle_seconds = idle_seconds
        self.child_env = child_env
        self.lock = threading.Lock()
        self.process = self.timer = self.cache = self.key = None

    def _stop(self):
        # Called only while holding the job lock. Never look up unrelated PIDs.
        child = self.process
        if child is not None:
            try:
                child.stdin.close()  # EOF requests an orderly exit, including on parent shutdown.
                child.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                child.kill()
                child.wait()
            finally:
                child.stdout.close()
            self.process = self.key = None
        if self.cache is not None:
            cache, self.cache = self.cache, None
            cache.cleanup()

    def _expire(self):
        with self.lock:
            # A cancelled timer may already be waiting for a later job to finish.
            if self.timer is threading.current_thread():
                self.timer = None
                self._stop()

    def _cancel(self):
        if self.timer is not None:
            self.timer.cancel()
            self.timer = None

    def close(self):
        with self.lock:
            self._cancel()
            self._stop()

    def _start(self, key):
        self.cache = tempfile.TemporaryDirectory(prefix="voice-gpu-")
        root = Path(self.cache.name).absolute()
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).absolute()), *key],
            cwd=root, env=self.child_env(root), shell=False, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.key = key

    def run(self, job, args, options, timeout=600):
        action, directory, device = args
        if device != "cuda" or action not in ("asr", "clone"):
            raise ValueError("unsupported CUDA task")
        key = (action, str(Path(directory).absolute()))
        frame = json.dumps([str(job.absolute()), options], ensure_ascii=True).encode("ascii") + b"\n"
        if len(frame) > 65536:
            raise ValueError("oversized job")
        with self.lock:
            self._cancel()
            try:
                if self.key != key or self.process.poll() is not None:
                    self._stop()
                    self._start(key)
                child = self.process
                # Preserve the original per-inference timeout even if a backend hangs.
                expired = threading.Event()

                def abort():
                    expired.set()
                    child.kill()

                deadline = threading.Timer(timeout, abort)
                deadline.daemon = True
                deadline.start()
                try:
                    child.stdin.write(frame)
                    child.stdin.flush()
                    reply = child.stdout.read(1)
                finally:
                    deadline.cancel()
                    deadline.join()
                if expired.is_set():
                    raise subprocess.TimeoutExpired("voice-worker", timeout)
                if reply != b"+":
                    raise RuntimeError("inference failed")
                self.timer = threading.Timer(self.idle_seconds, self._expire)
                self.timer.daemon = True
                self.timer.start()
            except BaseException:
                self._cancel()
                self._stop()
                raise


def _request(stream, infer, directory):
    line = stream.readline(65537)
    if not line:
        return False
    if len(line) > 65536 or not line.endswith(b"\n"):
        raise ValueError("invalid frame")
    job, options = json.loads(line)
    infer(directory, "cuda", Path(job), options)
    return True


def _serve():
    action, directory = sys.argv[1:]
    worker = runpy.run_path(str(Path(__file__).with_name("worker.py")))
    sys.addaudithook(worker["offline"])
    infer = worker[{"asr": "transcribe", "clone": "clone"}[action]]
    # Only this private pipe carries completion bytes. Native libraries cannot
    # accidentally acknowledge work by printing to stdout or consume the next job.
    with os.fdopen(os.dup(0), "rb") as source, os.fdopen(os.dup(1), "wb", buffering=0) as result:
        with open(os.devnull, "r+b", buffering=0) as sink:
            os.dup2(sink.fileno(), 0)
            os.dup2(sink.fileno(), 1)
        while _request(source, infer, directory):
            # Drop the entire per-request frame, including clone prompts, before idling.
            gc.collect()
            result.write(b"+")


if __name__ == "__main__":
    _serve()
