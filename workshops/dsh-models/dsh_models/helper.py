"""Local ComfyUI model allowlist and single-job installer. Never loads model code."""

import hashlib
import hmac
import json
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import shutil
import stat
import tempfile
import threading
from typing import NamedTuple
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


CATALOG = Path(__file__).resolve().with_name("catalog.json")
FOLDERS = {"diffusion_models", "text_encoders", "vae", "checkpoints"}
CHUNK = 1024 * 1024
ID = re.compile(r"(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


class Problem(Exception):
    """Only these messages, never upstream URLs, local paths or tokens, reach HTTP clients."""

    def __init__(self, reason, status=400):
        super().__init__(reason)
        self.status = status


class Cancelled(Exception):
    pass


class File(NamedTuple):
    path: str
    url: str
    size: int
    sha256: str


def _linked(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or _linked(info):
        raise Problem("拒绝链接或非常规文件")
    return info


def local_key(configured, key_file):
    """Read only an explicit secret or a private, persistent file outside custom_nodes."""
    if configured is not None:
        value = configured.strip()
    else:
        key_file = Path(key_file)
        if key_file.parent.resolve().is_relative_to(CATALOG.parent):
            raise Problem("密钥目录不安全")
        key_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if _linked(key_file.parent.lstat()):
            raise Problem("密钥目录不安全")
        try:
            fd = os.open(key_file, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600)
        except FileExistsError:
            pass
        else:
            with os.fdopen(fd, "w", encoding="ascii") as output:
                output.write(secrets.token_urlsafe(32) + "\n")
        info = _regular(key_file)
        if info.st_size > 1024 or info.st_nlink != 1 or (os.name != "nt" and info.st_mode & 0o077):
            raise Problem("请检查助手密钥文件权限")
        value = key_file.read_text(encoding="ascii").strip()
    if not 24 <= len(value) <= 1024 or not value.isascii() or not value.isprintable() or " " in value:
        raise Problem("DSH_MODEL_KEY 需要至少 24 个可见的非空白 ASCII 字符")
    return value


def authorize(headers, key):
    if "Origin" in headers:
        raise Problem("不接受浏览器来源请求", 403)
    values = headers.getall("Authorization", [])
    if len(values) != 1 or not hmac.compare_digest(values[0].encode(), ("Bearer " + key).encode()):
        raise Problem("需要模型助手访问密钥", 401)


def _safe_url(url):
    if not isinstance(url, str) or any(c.isspace() for c in url) or "\\" in url:
        return False
    parts = urlsplit(url)
    host = parts.hostname or ""
    return (parts.scheme == "https" and parts.port in (None, 443) and parts.username is None
            and not parts.fragment and "." in host and not host.endswith((".local", ".localhost"))
            and bool(re.fullmatch(r"[A-Za-z0-9.-]+\.[A-Za-z]{2,}", host)))


class _Redirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        host = urlsplit(newurl).hostname
        if not _safe_url(newurl) or not (
            host == urlsplit(req.full_url).hostname or host.endswith((".hf.co", ".huggingface.co", ".huggingfaceusercontent.com"))
        ):
            raise Problem("下载地址重定向不在许可范围")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(url):
    request = Request(url, headers={"Accept-Encoding": "identity", "User-Agent": "DSH-Models/1"})
    return build_opener(ProxyHandler({}), _Redirect()).open(request, timeout=20)


def _valid_path(path):
    if not isinstance(path, str):
        return False
    parts = path.split("/")
    return (len(parts) >= 2 and parts[0] in FOLDERS and path.endswith((".safetensors", ".gguf"))
            and all(p and p not in (".", "..") and not p.endswith((" ", ".")) and
                    not re.search(r'[\\:*?"<>|\x00-\x1f]', p) and not PureWindowsPath(p).is_reserved()
                    for p in parts))


def read_catalog():
    """The bundled file is the sole source of download locations and destinations."""
    models, paths = {}, {}
    try:
        if _regular(CATALOG).st_size > 2 * CHUNK:
            raise ValueError()
        entries = json.loads(CATALOG.read_text(encoding="utf-8-sig"))["models"]
        if not isinstance(entries, list):
            raise ValueError()
        for entry in entries:
            name = entry["id"]
            if not ID.fullmatch(name) or name in models or name == "moss-hf" or not entry["files"]:
                raise ValueError()
            files = []
            for source in entry["files"]:
                path, url, size, digest = (source[k] for k in ("path", "url", "size", "sha256"))
                if (not _valid_path(path) or not _safe_url(url) or type(size) is not int or size <= 0
                        or not re.fullmatch(r"[0-9a-fA-F]{64}", digest)):
                    raise ValueError()
                item = File(path, url, size, digest.lower())
                previous = paths.setdefault(path.casefold(), item)
                if previous != item or item in files:
                    raise ValueError()
                files.append(item)
            models[name] = tuple(files)
    except (KeyError, ValueError, TypeError, OSError, RecursionError) as exc:
        raise Problem("助手模型清单无效，请检查 catalog.json", 503) from exc
    return models


def moss_path(directory):
    """Only the MOSS SFT Diffusers layout supported by MOSSImageHFLoader."""
    if not directory or str(directory).startswith(("//", "\\\\")):
        return None
    try:
        root = Path(directory)
        if not root.is_absolute() or ".." in root.parts:
            return None
        root = root.resolve(strict=True)

        def metadata(path):
            if not 0 < _regular(path).st_size <= 16 * CHUNK:
                raise ValueError()
            value = json.loads(path.read_text(encoding="utf-8-sig"))
            if not isinstance(value, dict):
                raise ValueError()
            return value

        metadata(root / "model_index.json")
        for folder in ("tokenizer", "vae", "text_encoder", "transformer"):
            info = (root / folder).lstat()
            if _linked(info) or not stat.S_ISDIR(info.st_mode):
                return None
        for filename in ("tokenizer/tokenizer.json", "vae/diffusion_pytorch_model.safetensors"):
            if _regular(root / filename).st_size == 0:
                return None
        for folder, filename in (("text_encoder", "model.safetensors.index.json"),
                                 ("transformer", "diffusion_pytorch_model.safetensors.index.json")):
            base = root / folder
            mapping = metadata(base / filename)["weight_map"]
            if not isinstance(mapping, dict) or not mapping:
                return None
            shards = set(mapping.values())
            if len(shards) >= 128:
                return None
            for name in shards:
                if (not re.fullmatch(r"[\w.-]+\.safetensors", name) or PureWindowsPath(name).is_reserved()
                        or _regular(base / name).st_size == 0):
                    return None
        return str(root)
    except (OSError, ValueError, TypeError, KeyError, Problem, RuntimeError):
        return None


def _check(stop):
    if stop.is_set():
        raise Cancelled()


def _stamp(path):
    info = _regular(path)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


class ModelHelper:
    def __init__(self, models_dir, moss_dir=None, *, fetch=_download):
        self.root = Path(models_dir).resolve()
        self.moss_dir = moss_dir
        self.models = read_catalog()
        self.fetch = fetch
        self.lock = threading.Lock()
        self.job = None
        self.worker = None
        self.stop = threading.Event()
        self._verified = {}
        self._checking = False

    def _target(self, item, create=False):
        parent = self.root
        if _linked(parent.lstat()) or parent.resolve() != parent:
            raise Problem("模型根目录发生变化")
        parts = item.path.split("/")
        for name in parts[:-1]:
            parent = parent / name
            if create:
                parent.mkdir(exist_ok=True)
            info = parent.lstat()
            if _linked(info) or not stat.S_ISDIR(info.st_mode) or parent.resolve() != parent:
                raise Problem("模型子目录无效或指向外部")
        return parent / parts[-1]

    def _verify(self, item, stop, *, fast=False):
        try:
            target = self._target(item)
            stamp = _stamp(target)
        except FileNotFoundError:
            return False
        if stamp[2] != item.size:
            raise Problem("已有同名文件大小不符，已保留原文件")
        with self.lock:
            cached = self._verified.get(item)
        if cached is None or cached[0] != stamp:
            if fast and item.size > 8 * CHUNK:
                return None
            digest = hashlib.sha256()
            with target.open("rb") as source:
                while True:
                    _check(stop)
                    chunk = source.read(CHUNK)
                    if not chunk:
                        break
                    digest.update(chunk)
            if _stamp(target) != stamp:
                raise Problem("校验期间目标文件发生变化")
            cached = (stamp, digest.hexdigest() == item.sha256)
            with self.lock:
                self._verified[item] = cached
        if not cached[1]:
            raise Problem("已有同名文件校验不符，已保留原文件")
        return True

    def _scan(self, pending):
        try:
            for item in pending:
                try:
                    self._verify(item, threading.Event())
                except (OSError, Problem):
                    pass
        finally:
            with self.lock:
                self._checking = False

    def status(self):
        # 大模型首次核验放在后台。轮询只比较文件标识和时间戳，不反复读取权重。
        pending = set()
        scan_stop = threading.Event()
        installed = []
        for name, files in self.models.items():
            complete = True
            for item in files:
                try:
                    ok = self._verify(item, scan_stop, fast=True)
                except (Problem, OSError, Cancelled):
                    ok = False
                if ok is None:
                    pending.add(item)
                if not ok:
                    complete = False
            if complete:
                installed.append(name)
        result = {"installed": installed}
        with self.lock:
            if self.job:
                result["job"] = self.job.copy()
            if pending and not self._checking and not self._busy():
                self._checking = True
                threading.Thread(target=self._scan, args=(pending,), daemon=True).start()
        moss = moss_path(self.moss_dir)
        if moss:
            result["mossPath"] = moss
            installed.append("moss-hf")
        return result

    def _busy(self):
        return self.worker is not None and self.worker.is_alive()

    def install(self, name):
        if name not in self.models:
            raise Problem("模型不在助手清单中", 404)
        files = self.models[name]
        with self.lock:
            if self._busy():
                raise Problem("已有下载任务正在进行", 409)
            self.stop = threading.Event()
            self.job = {"id": name, "state": "downloading", "bytes": 0, "total": sum(item.size for item in files)}
            self.worker = threading.Thread(target=self._run, args=(files,), daemon=True)
            self.worker.start()
            return self.job.copy()

    def cancel(self, name):
        with self.lock:
            if not self._busy() or self.job["id"] != name or self.job["state"] != "downloading":
                raise Problem("没有匹配的下载任务", 409)
            self.stop.set()
            self.job["state"] = "cancelled"
            return self.job.copy()

    def _advance(self, count):
        with self.lock:
            _check(self.stop)
            self.job["bytes"] += count

    def _write(self, item, temp):
        digest = hashlib.sha256()
        received = 0
        _check(self.stop)
        with self.fetch(item.url) as response:
            _check(self.stop)
            length = response.headers.get("Content-Length")
            if response.status != 200 or (length is not None and int(length) != item.size):
                raise Problem("模型响应状态或文件大小不符")
            while True:
                _check(self.stop)
                chunk = response.read(min(CHUNK, item.size - received + 1))
                _check(self.stop)
                if not chunk:
                    break
                received += len(chunk)
                if received > item.size:
                    raise Problem("模型文件超过清单大小")
                temp.write(chunk)
                digest.update(chunk)
                self._advance(len(chunk))
        if received != item.size or digest.hexdigest() != item.sha256:
            raise Problem("模型文件大小或 SHA-256 校验不符")
        temp.flush()
        os.fsync(temp.fileno())

    def _run(self, files):
        staged = {}
        state, reason = "failed", None
        try:
            missing = []
            for item in files:
                _check(self.stop)
                if self._verify(item, self.stop):
                    self._advance(item.size)
                else:
                    missing.append(item)
            if shutil.disk_usage(self.root).free < sum(item.size for item in missing):
                raise Problem("可用磁盘空间不足")
            for item in missing:
                _check(self.stop)
                target = self._target(item, create=True)
                if shutil.disk_usage(target.parent).free < item.size:
                    raise Problem("模型目录可用空间不足")
                with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".dsh-", suffix=".part", delete=False) as temp:
                    staged[item] = (Path(temp.name), None)
                    self._write(item, temp)
                    info = os.fstat(temp.fileno())
                stamp = _stamp(Path(temp.name))
                if stamp[:3] != (info.st_dev, info.st_ino, item.size):
                    raise Problem("下载临时文件发生变化")
                staged[item] = (Path(temp.name), stamp)
            # 全部校验通过后才发布。同盘硬链接原子创建目标，目标已存在时绝不覆盖。
            with self.lock:
                _check(self.stop)
                for item, (temp, stamp) in staged.items():
                    target = self._target(item)
                    if _stamp(temp) != stamp or temp.parent != target.parent:
                        raise Problem("下载临时文件发生变化")
                    if os.path.lexists(target):
                        raise Problem("目标文件已存在，已保留原文件")
                for item in missing:
                    temp, stamp = staged[item]
                    target = self._target(item)
                    os.link(temp, target)
                    temp.unlink()
                    del staged[item]
                    self._verified[item] = (_stamp(target), True)
                state = "done"
                self.job["state"] = state
        except Cancelled:
            state = "cancelled"
        except Problem as exc:
            reason = str(exc)
        except FileExistsError:
            reason = "目标文件已存在，已保留原文件"
        except Exception:
            reason = "下载或写入失败，请检查网络、目录权限和磁盘空间"
        finally:
            for item, (temp, _) in staged.items():
                try:
                    if temp.parent == self._target(item).parent:
                        temp.unlink(missing_ok=True)
                except (Problem, OSError):
                    pass
            with self.lock:
                if state != "done":
                    self.job["state"] = "cancelled" if self.stop.is_set() else state
                    if reason and self.job["state"] == "failed":
                        self.job["reason"] = reason
