"""Offline CPU bundle tests. Tiny synthetic archives, no models or network."""
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import tarfile
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.request import Request

import engines
import install_fishy
import model_setup as setup

OFFICIAL = setup.PACKAGES
HARDWARE = dict(cpu="Mock CPU", cores=4, ram=8 << 30, free=5 << 30, gpu="", vram=0, vfree=0, disk=4 << 30)
ID = {"id": "cpu-zh"}
WITH_VOICE = dict(ID, fishy=True)


def pack(package, extra=None, omit=None):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode="w:bz2") as archive:
        root = tarfile.TarInfo(package.name)
        root.type = tarfile.DIRTYPE
        archive.addfile(root)
        for name in (*package.files, "other.onnx", "doc/readme.txt"):
            if name == omit:
                continue
            entry = tarfile.TarInfo(package.name + "/" + name)
            data = name.encode()
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
        if extra:
            name, kind = extra
            item = tarfile.TarInfo(name)
            item.type = kind
            if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                item.linkname = "../outside"
            archive.addfile(item)
    return result.getvalue()


class Reply(io.BytesIO):
    status = 200

    def __init__(self, data, url="https://release-assets.githubusercontent.com/fixture"):
        super().__init__(data)
        self.url = url
        self.headers = {"Content-Length": str(len(data))}

    def geturl(self):
        return self.url


class TestModelSetup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "install"
        self.target = self.root / "cpu-zh"
        self.calls = []
        self.active = False
        self.hardware = self.enterContext(patch.object(setup.hardware, "voice_hardware", return_value=HARDWARE))
        self.disk = self.enterContext(patch.object(setup.shutil, "disk_usage", return_value=SimpleNamespace(free=4 << 30)))
        self.opener = self.enterContext(patch.object(setup, "build_opener")).return_value
        self.data = {p.url: pack(p) for p in OFFICIAL}
        self.voice_data = pack(setup.FISHY)
        self.enterContext(patch.object(engines, "FISHY_ROOT", self.root.parent / "manual" / "fishy"))
        self.enterContext(patch.object(setup, "FISHY", replace(
            setup.FISHY, size=len(self.voice_data), sha256=hashlib.sha256(self.voice_data).hexdigest())))
        self.voice = self.root / "fishy" / setup.FISHY.name
        self.opener.open.side_effect = lambda url, timeout: Reply(
            self.voice_data if url == setup.FISHY.url else self.data[url])
        self.install = setup.ModelSetup(self.root, self.activate, lambda: self.active, True)
        self.enterContext(patch.object(setup, "PACKAGES", self.packages()))

    def packages(self):
        return tuple(replace(p, size=len(self.data[p.url]), sha256=hashlib.sha256(self.data[p.url]).hexdigest())
                     for p in OFFICIAL)

    def activate(self, vits, paraformer):
        self.calls.append((vits, paraformer))
        self.active = True

    def report(self):
        return self.install.handle("setup", {})

    def start(self):
        return self.install.handle("install", ID)

    def finish(self, state):
        deadline = time.monotonic() + 5
        while True:
            result = self.report()
            if result["job"]["state"] != "downloading":
                break
            self.assertLess(time.monotonic(), deadline, "setup worker stalled")
            time.sleep(.005)
        self.assertEqual(result["job"]["state"], state, result)
        self.assertNotIn(str(self.root), json.dumps(result, ensure_ascii=False))
        self.assertFalse(list(self.root.glob(".cpu-zh-*")))
        self.assertFalse(list((self.root / "fishy").glob(".fishy-*")))
        return result

    def test_manifest_and_request_boundary(self):
        self.assertEqual([p.url for p in OFFICIAL], [
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-zh-hf-fanchen-C.tar.bz2",
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2",
        ])
        self.assertEqual([(p.size, p.sha256) for p in OFFICIAL], [
            (119326431, "523aae3e6cf1bef3c05e2b0105d1ee15d53987a3bb559f78ba84fb7c4f990bd6"),
            (77920048, "da92b3db5218c5be53aad53e57d1b6e63e7fc98a0e054fbdd6dbe18e9c6b1450"),
        ])
        self.assertEqual(set(OFFICIAL[0].files), {"tokens.txt", "phone.fst", "date.fst", "number.fst",
                                                 "lexicon.txt", "vits-zh-hf-fanchen-C.onnx"})
        self.assertEqual(set(OFFICIAL[1].files), {"model.int8.onnx", "tokens.txt"})
        self.assertEqual(self.report(), dict(HARDWARE, ready=False, canInstall=True))
        self.hardware.assert_called_once_with(self.root)
        for directory, available in [(None, True), (self.root, False)]:
            helper = setup.ModelSetup(directory, self.activate, lambda: False, available)
            self.assertEqual(helper.handle("setup", {}), dict(HARDWARE, ready=False, canInstall=False))
            with self.assertRaises(ValueError):
                helper.handle("install", ID)
        for action, payload in (("unknown", {}), ("setup", ID), ("cancel", ID), ("install", None),
                                ("install", []), ("install", {}), ("install", {"id": "other"}),
                                ("install", dict(ID, url="https://example.invalid")),
                                ("cancel", dict(ID, path="elsewhere"))):
            with self.assertRaises(ValueError):
                self.install.handle(action, payload)
        self.opener.open.assert_not_called()
        self.assertFalse(self.root.exists())

    def test_offline_and_mixed_install(self):
        for count in (2, 1):
            with self.subTest(offline=count):
                self.root = self.root.parent / str(count)
                self.target = self.root / "cpu-zh"
                self.root.mkdir()
                self.active = False
                self.install = setup.ModelSetup(self.root, self.activate, lambda: self.active, True)
                for p in OFFICIAL[:count]:
                    (self.root / p.filename).write_bytes(self.data[p.url])
                initial = self.start()
                total = sum(map(len, self.data.values()))
                self.assertEqual(initial["job"], dict(ID, state="downloading", bytes=0, total=total))
                result = self.finish("done")
                self.assertTrue(result["ready"])
                self.assertEqual(result["job"], dict(ID, state="done", bytes=total, total=total))
                self.assertEqual(initial["job"]["bytes"], 0)
                self.assertEqual(self.calls[-1], tuple(self.target / p.name for p in OFFICIAL))
                self.assertEqual([c.args[0] for c in self.opener.open.call_args_list], [p.url for p in OFFICIAL[count:]])
                for p in OFFICIAL:
                    folder = self.target / p.name
                    self.assertEqual({f.name for f in folder.iterdir()}, set(p.files))
                    for name in p.files:
                        self.assertEqual((folder / name).read_bytes(), name.encode())
                for p in OFFICIAL[:count]:
                    self.assertEqual((self.root / p.filename).read_bytes(), self.data[p.url])
                with self.assertRaises(ValueError):
                    self.start()

    def test_offline_corruption_does_not_fall_back_or_modify_source(self):
        self.root.mkdir()
        package = OFFICIAL[0]
        path = self.root / package.filename
        data = self.data[package.url]
        for broken in (data[:-1], data + b"x", bytes([data[0] ^ 1]) + data[1:]):
            path.write_bytes(broken)
            self.start()
            self.assertIn("校验", self.finish("failed")["job"]["reason"])
            self.assertEqual(path.read_bytes(), broken)
            self.assertFalse(self.target.exists())
        self.opener.open.assert_not_called()
        self.assertFalse(self.calls)

    def test_only_explicit_personal_use_requests_the_voice(self):
        for value in (False, 1, 0, "true", None, [], {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.install.handle("install", dict(ID, fishy=value))
        for action in ("setup", "cancel"):
            with self.assertRaises(ValueError):
                self.install.handle(action, WITH_VOICE)
        self.opener.open.assert_not_called()
        self.install.handle("install", ID)
        result = self.finish("done")
        self.assertTrue(result["ready"])
        self.assertEqual([c.args[0] for c in self.opener.open.call_args_list], [p.url for p in OFFICIAL])
        self.assertFalse(self.voice.parent.exists())

    def test_combined_download_verifies_and_publishes_one_voice(self):
        self.assertEqual(setup.FISHY.url, "https://github.com/bbfang2025-cyber/dsh-pet-voice-fishy/"
                         "releases/download/v1.3.0/dsh-vits-yuyujiang-v2.tar.bz2")
        initial = self.install.handle("install", WITH_VOICE)
        total = sum(map(len, self.data.values())) + len(self.voice_data)
        self.assertEqual(initial["job"]["total"], total)
        result = self.finish("done")
        self.assertTrue(result["ready"])
        self.assertEqual(result["job"]["bytes"], total)
        self.assertEqual([c.args[0] for c in self.opener.open.call_args_list],
                         [p.url for p in (*OFFICIAL, setup.FISHY)])
        self.assertEqual(engines.fishy_dir(self.root), self.voice)
        self.assertEqual({p.name for p in self.voice.iterdir()}, set(engines.FISHY_FILES))
        with self.assertRaises(ValueError):
            self.install.handle("install", WITH_VOICE)

    def test_bad_offline_voice_keeps_cpu_then_retries_only_voice(self):
        self.root.mkdir()
        for package in OFFICIAL:
            (self.root / package.filename).write_bytes(self.data[package.url])
        archive = self.root / setup.FISHY.filename
        broken = bytes(len(self.voice_data))
        archive.write_bytes(broken)
        self.install.handle("install", WITH_VOICE)
        failed = self.finish("failed")
        self.assertTrue(failed["ready"])
        self.assertIn("鱼鱼酱", failed["job"]["reason"])
        self.assertIn("校验", failed["job"]["reason"])
        self.assertFalse(self.voice.exists())
        self.assertEqual(archive.read_bytes(), broken)
        keep = self.target / "custom.txt"
        keep.write_text("keep")
        archive.write_bytes(self.voice_data)
        initial = self.install.handle("install", WITH_VOICE)
        self.assertEqual(initial["job"]["total"], len(self.voice_data))
        self.assertTrue(self.finish("done")["ready"])
        self.assertEqual(keep.read_text(), "keep")
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(engines.fishy_dir(self.root), self.voice)
        self.opener.open.assert_not_called()

    def test_voice_failure_preserves_existing_files_and_never_claims_success(self):
        self.active = True
        self.voice.mkdir(parents=True)
        keep = self.voice / "model.onnx"
        keep.write_bytes(b"custom model")
        self.install.handle("install", WITH_VOICE)
        self.assertTrue(self.finish("failed")["ready"])
        self.assertEqual(keep.read_bytes(), b"custom model")
        with patch.object(setup, "install_fishy", return_value=None):
            self.install.handle("install", WITH_VOICE)
            self.assertIn("鱼鱼酱", self.finish("failed")["job"]["reason"])
        self.opener.open.assert_not_called()

    def test_cancel_voice_keeps_the_already_activated_cpu_pair(self):
        def download(url, timeout):
            if url == setup.FISHY.url:
                self.install.handle("cancel", ID)
                return Reply(self.voice_data)
            return Reply(self.data[url])

        self.opener.open.side_effect = download
        self.install.handle("install", WITH_VOICE)
        self.assertTrue(self.finish("cancelled")["ready"])
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(self.voice.exists())

    def test_standalone_consent_offline_only_and_reuse(self):
        self.root.mkdir()
        args = ["--from-dir", str(self.root)]
        with redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(SystemExit) as denied:
                install_fishy.main(args)
            self.assertEqual(denied.exception.code, 2)
            with self.assertRaises(SystemExit) as missing:
                install_fishy.main(["--personal-use", *args])
            self.assertEqual(missing.exception.code, 1)
            self.assertNotIn("已安装", output.getvalue())
            (self.root / setup.FISHY.filename).write_bytes(self.voice_data)
            install_fishy.main(["--personal-use", *args])
            self.assertIn("187", output.getvalue())
        self.opener.open.assert_not_called()
        self.assertEqual(engines.fishy_dir(), engines.FISHY_ROOT / setup.FISHY.name)
        self.install.handle("install", WITH_VOICE)
        self.assertEqual(self.finish("done")["job"]["total"], sum(map(len, self.data.values())))
        self.assertEqual(self.opener.open.call_count, 2)
        self.assertFalse(self.voice.exists())

    def test_bad_response_and_secret_free_errors(self):
        for data in [b"bad", b"", self.data[OFFICIAL[0].url] + b"x", bytes(setup.PACKAGES[0].size)]:
            reply = Reply(data)
            reply.headers.clear()
            self.opener.open.side_effect = None
            self.opener.open.return_value = reply
            self.start()
            job = self.finish("failed")["job"]
            self.assertLessEqual(job["bytes"], job["total"])
            self.assertTrue(reply.closed)
        self.opener.open.side_effect = OSError("https://example.invalid/private?token=secret")
        self.start()
        result = self.finish("failed")
        self.assertNotIn("secret", json.dumps(result))
        self.assertFalse(self.target.exists())
        self.assertFalse(self.calls)

    def test_redirects_restricted_before_and_after_open(self):
        redirect = setup._Redirect()
        origin = Request(OFFICIAL[0].url)
        for url in ["http://release-assets.githubusercontent.com/asset", "file:///tmp/file",
                    "https://example.invalid", "https://github.com/other/download",
                    "https://example.invalid@objects.githubusercontent.com/a",
                    "https://objects.githubusercontent.com.example.invalid/a"]:
            with self.assertRaises(setup._Failure):
                redirect.redirect_request(origin, None, 302, "", {}, url)
        url = "https://release-assets.githubusercontent.com/asset?sig=fixture"
        self.assertEqual(redirect.redirect_request(origin, None, 302, "", {}, url).full_url, url)
        reply = Reply(self.data[origin.full_url], "https://example.invalid/bad")
        self.opener.open.side_effect = None
        self.opener.open.return_value = reply
        self.start()
        self.finish("failed")
        self.assertTrue(reply.closed)
        self.assertFalse(self.target.exists())

    def test_only_complete_plain_files_in_whitelist(self):
        p = OFFICIAL[1]
        name = p.name + "/tokens.txt"
        cases = [(name, tarfile.REGTYPE), ("../outside", tarfile.REGTYPE), ("/outside", tarfile.REGTYPE),
                 (r"C:\outside", tarfile.REGTYPE), ("link", tarfile.SYMTYPE), ("hard", tarfile.LNKTYPE),
                 ("fifo", tarfile.FIFOTYPE), ("device", tarfile.CHRTYPE), None]
        for extra in cases:
            with self.subTest(entry=extra):
                self.data[p.url] = pack(p, extra=extra, omit=None if extra else "tokens.txt")
                with patch.object(setup, "PACKAGES", self.packages()):
                    self.start()
                    self.finish("failed")
                self.assertFalse(self.target.exists())
                self.assertFalse(self.calls)
                self.assertEqual(list(self.root.iterdir()), [])

    def test_existing_destinations_and_linked_archives_rejected(self):
        self.target.mkdir(parents=True)
        self.start()
        self.finish("failed")
        self.assertEqual(list(self.target.iterdir()), [])
        keep = self.target / "keep"
        keep.write_text("unchanged")
        self.start()
        self.finish("failed")
        self.assertEqual(keep.read_text(), "unchanged")
        keep.unlink()
        self.target.rmdir()
        p = OFFICIAL[0]
        path = self.root / p.filename
        outside = self.root.parent / "outside"
        outside.write_bytes(self.data[p.url])
        os.link(outside, path)
        self.start()
        self.finish("failed")
        self.assertEqual(outside.read_bytes(), self.data[p.url])
        self.opener.open.assert_not_called()

    def test_disk_checked_before_network_and_while_extracting(self):
        self.disk.return_value.free = 0
        self.start()
        self.assertIn("磁盘", self.finish("failed")["job"]["reason"])
        self.opener.open.assert_not_called()
        self.disk.side_effect = [SimpleNamespace(free=n) for n in (1 << 30, 1 << 30, 0)]
        self.start()
        self.assertIn("磁盘", self.finish("failed")["job"]["reason"])
        self.assertFalse(self.calls)
        self.assertFalse(self.target.exists())

    def test_parent_symlink_and_windows_junction_are_not_followed(self):
        # Simulate lstat even on Windows machines without symlink privileges.
        original = Path.lstat
        parent = self.root
        self.root = parent / "models"
        self.install = setup.ModelSetup(self.root, self.activate, lambda: False, True)
        for mode, flags in [(stat.S_IFLNK, 0), (stat.S_IFDIR, stat.FILE_ATTRIBUTE_REPARSE_POINT)]:
            def info(path):
                if path == parent:
                    return SimpleNamespace(st_mode=mode, st_file_attributes=flags)
                return original(path)

            with patch.object(Path, "lstat", info):
                self.start()
                self.assertIn("链接", self.finish("failed")["job"]["reason"])
            self.assertFalse(parent.exists())
        self.opener.open.assert_not_called()

    def test_concurrent_destination_kept_even_if_empty(self):
        def open_fake(url, timeout):
            if url == OFFICIAL[1].url:
                self.target.mkdir()
            return Reply(self.data[url])

        self.opener.open.side_effect = open_fake
        self.start()
        self.assertIn("未覆盖", self.finish("failed")["job"]["reason"])
        self.assertEqual(list(self.target.iterdir()), [])
        self.assertFalse(self.calls)

    def test_linux_exclusive_rename_refuses_last_moment_collision(self):
        # Simulate the kernel finding a new destination after the lstat check.
        stage = self.root.parent / "stage"
        stage.mkdir()
        self.root.mkdir()
        with (patch("ctypes.CDLL") as cdll, patch("ctypes.get_errno", return_value=errno.EEXIST),
              patch.object(setup.sys, "platform", "linux")):
            rename = cdll.return_value.renameat2
            rename.return_value = -1
            with self.assertRaisesRegex(setup._Failure, "未覆盖"):
                setup._publish(stage, self.target)
            rename.assert_called_once_with(-100, os.fsencode(stage), -100, os.fsencode(self.target), 1)
        self.assertTrue(stage.is_dir())
        self.assertFalse(self.target.exists())

    def test_cancel_during_extraction_does_not_fetch_next_package(self):
        read = tarfile.ExFileObject.read

        def cancel(file, size):
            block = read(file, size)
            self.install.handle("cancel", ID)
            return block

        with patch.object(tarfile.ExFileObject, "read", cancel):
            self.start()
            self.finish("cancelled")
        self.assertEqual(self.opener.open.call_count, 1)
        self.assertFalse(self.calls)
        self.assertFalse(self.target.exists())

    def test_progress_cancel_busy_and_retry(self):
        entered, release = threading.Event(), threading.Event()
        second = OFFICIAL[1]

        def open_fake(url, timeout):
            if url == second.url:
                entered.set()
                release.wait(3)
            return Reply(self.data[url])

        self.opener.open.side_effect = open_fake
        self.start()
        try:
            self.assertTrue(entered.wait(3))
            self.assertEqual(self.report()["job"]["bytes"], len(self.data[OFFICIAL[0].url]))
            self.assertFalse(self.target.exists())
            with self.assertRaises(ValueError):
                self.start()
            self.install.handle("cancel", ID)
        finally:
            release.set()
        result = self.finish("cancelled")
        self.assertFalse(self.calls)
        self.assertFalse(result["ready"])
        self.assertFalse(self.target.exists())
        self.start()
        self.finish("done")
        self.assertEqual(len(self.calls), 1)

    def test_activation_failure_rolls_back_only_new_bundle(self):
        def fail(vits, paraformer):
            raise RuntimeError("private path " + str(vits))

        self.install = setup.ModelSetup(self.root, fail, lambda: False, True)
        self.start()
        result = self.finish("failed")
        self.assertIn("激活", result["job"]["reason"])
        self.assertFalse(self.target.exists())
        self.assertFalse(result["ready"])


if __name__ == "__main__":
    unittest.main()
