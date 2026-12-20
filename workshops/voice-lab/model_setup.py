"""Install a pinned CPU bundle. Pre-position <install-dir>/<name>.tar.bz2 for offline use."""
import bz2
from dataclasses import dataclass
import errno
import hashlib
import os
from pathlib import Path
import shutil
import stat
import sys
import tarfile
import tempfile
import threading
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

import engines
import hardware

BUNDLE = "cpu-zh"
MIB = 1024 * 1024
CHUNK = 256 * 1024
RESERVE = 64 * MIB


@dataclass(frozen=True)
class Package:
    name: str
    release: str
    size: int
    sha256: str
    files: tuple[str, ...]
    repository: str = "k2-fsa/sherpa-onnx"

    @property
    def filename(self):
        return self.name + ".tar.bz2"

    @property
    def url(self):
        return f"https://github.com/{self.repository}/releases/download/{self.release}/{self.filename}"


PACKAGES = (
    Package("vits-zh-hf-fanchen-C", "tts-models", 119326431,
            "523aae3e6cf1bef3c05e2b0105d1ee15d53987a3bb559f78ba84fb7c4f990bd6",
            ("tokens.txt", "phone.fst", "date.fst", "number.fst", "lexicon.txt", "vits-zh-hf-fanchen-C.onnx")),
    Package("sherpa-onnx-paraformer-zh-small-2024-03-09", "asr-models", 77920048,
            "da92b3db5218c5be53aad53e57d1b6e63e7fc98a0e054fbdd6dbe18e9c6b1450",
            ("model.int8.onnx", "tokens.txt")),
)
FISHY = Package(engines.FISHY_MODEL, "v1.3.0", 60464111,
                "f7ff18369018f324d60aa618450cfdea9bd8158fbdbf799f148d15cde2691eed",
                engines.FISHY_FILES, "bbfang2025-cyber/dsh-pet-voice-fishy")
ASSET_HOSTS = frozenset(("release-assets.githubusercontent.com", "objects.githubusercontent.com",
                         "github-releases.githubusercontent.com"))
BAD_ARCHIVE = "模型压缩包不完整或包含不安全的条目。"
BAD_HASH = "模型包大小或 SHA-256 校验失败，请检查离线压缩包。"
BAD_PATH = "安装目录或离线包不安全，请检查链接和文件类型。"
OCCUPIED = "安装目标已存在，未覆盖原文件。请检查已安装的套餐或更换安装目录。"
DISK_FULL = "磁盘空间不足，请释放空间后重试。"
NO_RENAME = "当前系统或文件系统不支持安全提交模型目录。"


class _Failure(Exception):
    """Only these fixed messages may leave the helper."""


class _Cancelled(Exception):
    pass


def _check(stop):
    if stop.is_set():
        raise _Cancelled


def _check_url(url, package=None):
    parts = urlsplit(url)
    if not ((package is not None and url == package.url) or
            (parts.scheme == "https" and parts.netloc in ASSET_HOSTS)):
        raise _Failure("模型下载重定向被拒绝，请使用离线压缩包。")


class _Redirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(package):
    # Do not forward service credentials or inherit proxy credentials.
    opener = build_opener(ProxyHandler({}), _Redirect())
    reply = opener.open(package.url, timeout=20)
    try:
        _check_url(reply.geturl(), package)
        length = reply.headers.get("Content-Length")
        if reply.status != 200 or (length is not None and length != str(package.size)):
            raise _Failure(BAD_HASH)
        return reply
    except Exception:
        reply.close()
        raise


def _linked(info):
    return (stat.S_ISLNK(info.st_mode) or
            getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _directory(root, *, create=False):
    # Check each component before descending, including Windows junctions.
    for path in (*reversed(root.parents), root):
        if path.name == "..":
            raise _Failure(BAD_PATH)
        try:
            info = path.lstat()
        except FileNotFoundError:
            if not create:
                raise _Failure(BAD_PATH) from None
            path.mkdir(mode=0o700)
            info = path.lstat()
        if _linked(info) or not stat.S_ISDIR(info.st_mode):
            raise _Failure(BAD_PATH)
    return info


def _offline(path, package):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if _linked(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise _Failure(BAD_PATH)
    if info.st_size != package.size:
        raise _Failure(BAD_HASH)
    flags = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    stream = open(path, "rb", opener=lambda name, mode: os.open(name, mode | flags))
    opened = os.fstat(stream.fileno())
    if not os.path.samestat(info, opened) or opened.st_nlink != 1 or not stat.S_ISREG(opened.st_mode):
        stream.close()
        raise _Failure(BAD_PATH)
    return stream


def _space(root, needed):
    if shutil.disk_usage(root).free < needed + RESERVE:
        raise _Failure(DISK_FULL)


def _copy_package(root, package, output, stop, progress, *, offline_only=False):
    # Snapshot even a pre-positioned file. Only unpack the exact bytes we verified.
    stream = _offline(root / package.filename, package) if root is not None else None
    if stream is None:
        if offline_only:
            raise _Failure("未找到指定的离线模型包。")
        _check(stop)
        stream = _download(package)
    digest = hashlib.sha256()
    remaining = package.size
    with stream:
        read = getattr(stream, "read1", stream.read)
        while True:
            _check(stop)
            block = read(min(remaining + 1, CHUNK))
            _check(stop)
            if not block:
                break
            if len(block) > remaining:
                raise _Failure(BAD_HASH)
            output.write(block)
            digest.update(block)
            remaining -= len(block)
            progress(len(block))
    if remaining or digest.hexdigest() != package.sha256:
        raise _Failure(BAD_HASH)
    output.seek(0)


class _TarStream:
    """Bound decompression and check cancellation even when tar skips large unused models."""

    def __init__(self, stream, stop):
        self.stream = stream
        self.stop = stop
        self.remaining = 1024 * MIB

    def read(self, size):
        _check(self.stop)
        block = self.stream.read(min(size, CHUNK))
        self.remaining -= len(block)
        if self.remaining < 0:
            raise _Failure(BAD_ARCHIVE)
        return block


def _unpack(source, package, bundle, stop):
    folder = bundle / package.name
    folder.mkdir(mode=0o700)
    wanted = {package.name + "/" + name: folder / name for name in package.files}
    seen = set()
    with (bz2.BZ2File(source, "rb") as decoded,
          tarfile.open(fileobj=_TarStream(decoded, stop), mode="r|") as archive):
        for member in archive:
            _check(stop)
            name = member.name.removeprefix("./")
            if (name in seen or len(seen) >= 4096 or "\\" in name or ":" in name
                    or any(part in ("", ".", "..") for part in name.split("/"))
                    or member.type not in (tarfile.DIRTYPE, tarfile.REGTYPE, tarfile.AREGTYPE)
                    or member.sparse is not None or not 0 <= member.size <= 1024 * MIB):
                raise _Failure(BAD_ARCHIVE)
            seen.add(name)
            if name not in wanted:
                continue
            if not member.isfile() or not member.size:
                raise _Failure(BAD_ARCHIVE)
            _space(folder, member.size)
            # Destination names are exclusively from PACKAGES, never from the tar.
            with archive.extractfile(member) as data, wanted.pop(name).open("xb") as out:
                remaining = member.size
                while remaining:
                    _check(stop)
                    block = data.read(min(CHUNK, remaining))
                    if not block:
                        raise _Failure(BAD_ARCHIVE)
                    out.write(block)
                    remaining -= len(block)
    if wanted:
        raise _Failure(BAD_ARCHIVE)


def _vacant(target):
    try:
        target.lstat()
    except FileNotFoundError:
        return
    raise _Failure(OCCUPIED)


def _publish(stage, target):
    _vacant(target)
    # POSIX rename can replace an empty directory created after the check.
    # Ask the kernel for an exclusive rename where the platform provides one.
    if sys.platform in ("linux", "darwin"):
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == "linux" and hasattr(libc, "renameat2"):
            cwd, no_replace = -100, 1  # AT_FDCWD, RENAME_NOREPLACE
            result = libc.renameat2(cwd, os.fsencode(stage), cwd, os.fsencode(target), no_replace)
        elif sys.platform == "darwin" and hasattr(libc, "renamex_np"):
            result = libc.renamex_np(os.fsencode(stage), os.fsencode(target), 4)  # RENAME_EXCL
        else:
            raise _Failure(NO_RENAME)
        if result == 0:
            return
        code = ctypes.get_errno()
        if code == errno.EEXIST:
            raise _Failure(OCCUPIED)
        if code in (errno.ENOSYS, errno.ENOTSUP, errno.EINVAL):
            raise _Failure(NO_RENAME)
        raise OSError(code, os.strerror(code))
    stage.rename(target)  # Windows rename always refuses existing destinations.


def install_fishy(root, source, stop, progress, before_publish, *, offline_only=False):
    """Called only after explicit consent. Stage the extra voice independently of CPU models."""
    _check(stop)
    parent = root / "fishy"
    original = _directory(parent, create=True)
    target = parent / FISHY.name
    if engines.fishy_dir(root) == target:
        return
    _vacant(target)
    if source is not None:
        _directory(source)
    _space(parent, FISHY.size * 2)
    with tempfile.TemporaryDirectory(dir=parent, prefix=".fishy-") as work:
        with tempfile.TemporaryFile(dir=work) as archive:
            _copy_package(source, FISHY, archive, stop, progress, offline_only=offline_only)
            _unpack(archive, FISHY, Path(work), stop)
        if not os.path.samestat(original, _directory(parent)):
            raise _Failure(BAD_PATH)
        before_publish()
        _publish(Path(work) / FISHY.name, target)
    if engines.fishy_dir(root) != target:
        raise _Failure("鱼鱼酱文件不完整，请检查声线目录。")


class ModelSetup:
    def __init__(self, directory: Path | None, activate, ready, available: bool):
        self._root = directory.absolute() if directory is not None else None
        self._activate = activate
        self._ready = ready
        self._enabled = bool(self._root is not None and available)
        self._lock = threading.Lock()
        self._job = None
        self._stop = None

    def handle(self, action: str, payload: dict) -> dict:
        if not isinstance(payload, dict) or action not in ("setup", "install", "cancel"):
            raise ValueError("invalid_setup_request")
        expected = {} if action == "setup" else {"id": BUNDLE}
        if action == "install" and "fishy" in payload:
            if payload["fishy"] is not True:
                raise ValueError("invalid_setup_request")
            expected["fishy"] = True
        if payload != expected:
            raise ValueError("invalid_setup_request")
        # Hardware probes can block. Signal the worker before polling them.
        if action == "cancel":
            with self._lock:
                if self._stop is None:
                    raise ValueError("no_active_installation")
                self._stop.set()
        info = hardware.voice_hardware(self._root)
        report = {key: info[key] for key in ("cpu", "cores", "ram", "free", "gpu", "vram", "vfree", "disk")}
        with self._lock:
            report.update(canInstall=self._enabled, ready=bool(self._ready()))
            if action == "install":
                if not self._enabled or (self._job and self._job["state"] == "downloading"):
                    raise ValueError("installation_unavailable")
                cpu = not report["ready"]
                requested = payload.get("fishy", False)
                voice = requested and engines.fishy_dir(self._root) is None
                if not cpu and not voice:
                    raise ValueError("installation_unavailable")
                self._stop = threading.Event()
                total = (sum(p.size for p in PACKAGES) if cpu else 0) + (FISHY.size if voice else 0)
                self._job = dict(id=BUNDLE, state="downloading", bytes=0, total=total)
                try:
                    threading.Thread(target=self._run, args=(self._stop, cpu, requested, voice),
                                     name="voice-model-setup").start()
                except RuntimeError:
                    self._job = self._stop = None
                    raise ValueError("installation_unavailable") from None
            if self._job:
                report["job"] = self._job.copy()
        return report

    def _progress(self, amount):
        with self._lock:
            self._job["bytes"] += amount

    def _before_publish(self, stop, *, final=True):
        # Once a component is committed, cancellation can only affect the next one.
        with self._lock:
            _check(stop)
            if final:
                self._stop = None

    def _run(self, stop, cpu, requested, voice):
        reason = None
        cpu_ready = False
        try:
            if cpu:
                self._install_cpu(stop, final=not voice)
            cpu_ready = self._ready()
            if not cpu_ready:
                raise _Failure("CPU 组合未就绪，请检查本地模型。")
            if voice:
                install_fishy(self._root, self._root, stop, self._progress, lambda: self._before_publish(stop))
            if requested and engines.fishy_dir(self._root) is None:
                raise _Failure("请检查声线目录。")
        except _Cancelled:
            pass
        except _Failure as error:
            reason = str(error)
        except (tarfile.TarError, EOFError):
            reason = BAD_ARCHIVE
        except OSError as error:
            reason = DISK_FULL if error.errno == errno.ENOSPC else "无法下载或写入模型，请检查目录权限或使用离线压缩包。"
        except Exception:
            reason = "安装未完成，请检查模型包和本地运行环境。"
        with self._lock:
            self._stop = None
            if stop.is_set():
                self._job.update(state="cancelled")
            elif reason:
                if cpu_ready and requested:
                    reason = "CPU 组合已就绪，鱼鱼酱安装失败。" + reason
                self._job.update(state="failed", reason=reason)
            else:
                self._job.update(state="done")

    def _install_cpu(self, stop, *, final):
        _check(stop)
        root = self._root
        original = _directory(root, create=True)
        target = root / BUNDLE
        _vacant(target)
        _space(root, sum(p.size for p in PACKAGES) * 2)
        with tempfile.TemporaryDirectory(dir=root, prefix=".cpu-zh-") as work:
            stage = Path(work) / BUNDLE
            stage.mkdir(mode=0o700)
            for package in PACKAGES:
                _check(stop)
                _space(root, package.size)
                with tempfile.TemporaryFile(dir=work) as source:
                    _copy_package(root, package, source, stop, self._progress)
                    _check(stop)
                    _unpack(source, package, stage, stop)

            self._before_publish(stop, final=final)
            if not os.path.samestat(original, _directory(root)):
                raise _Failure(BAD_PATH)
            staged = _directory(stage)
            _publish(stage, target)
            try:
                self._activate(*(target / p.name for p in PACKAGES))
            except Exception:
                if os.path.samestat(staged, target.lstat()):
                    _publish(target, stage)
                raise _Failure("模型激活失败，请检查本地依赖和启动选项。") from None
