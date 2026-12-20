"""Offline fixtures for the workshop hardware snapshot."""
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

import hardware as hw

MIB = 1024**2
GIB = 1024**3
EMPTY = dict(cpu="", cores=0, ram=0, free=0, gpu="", vram=0, vfree=0, disk=0)


class HardwareTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(hw, "_cache", (None, 0, {})))
        self.enterContext(patch.object(hw.os, "cpu_count", return_value=16))
        self.disk = self.enterContext(patch.object(hw.shutil, "disk_usage", return_value=SimpleNamespace(free=9*GIB)))
        self.enterContext(patch.object(hw.tempfile, "gettempdir", return_value="scratch"))

    def linux(self, files, affinity=8):
        self.enterContext(patch.object(hw.sys, "platform", "linux"))
        self.enterContext(patch.object(hw.os, "sched_getaffinity", return_value=set(range(affinity)), create=True))
        self.enterContext(patch.object(hw, "_read", lambda p: files.get(p.as_posix(), "")))
        self.enterContext(patch.object(hw, "_nvidia", return_value=None))
        self.enterContext(patch.object(Path, "glob", return_value=[]))

    def test_v2_nested_parent_limit_and_cpuset(self):
        self.linux({
            "/proc/cpuinfo": "model name : Demo  CPU\nSerial : not-public",
            "/proc/meminfo": "MemTotal: 16777216 kB\nMemAvailable: 8388608 kB",
            "/proc/self/cgroup": "0::/parent/worker",
            "/sys/fs/cgroup/parent/worker/cpu.max": "max 100000",
            "/sys/fs/cgroup/parent/cpu.max": "200000 100000",
            "/sys/fs/cgroup/parent/worker/memory.max": str(4*GIB),
            "/sys/fs/cgroup/parent/worker/memory.current": str(GIB),
            "/sys/fs/cgroup/parent/memory.max": str(6*GIB),
            "/sys/fs/cgroup/parent/memory.current": str(5*GIB),
        })
        self.assertEqual(hw.voice_hardware(None), dict(EMPTY, cpu="Demo CPU", cores=2, ram=4*GIB, free=GIB, disk=9*GIB))
        self.disk.assert_called_once_with("scratch")

    def test_v1_quota_over_limit_and_unknowns(self):
        files = {
            "/proc/meminfo": "MemTotal: 4194304 kB\nMemFree: 1024 kB",
            "/proc/self/cgroup": "3:cpu,cpuacct:/\n4:memory:/",
            "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us": "50000",
            "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us": "100000",
            "/sys/fs/cgroup/memory/memory.limit_in_bytes": str(GIB),
            "/sys/fs/cgroup/memory/memory.usage_in_bytes": str(GIB+1),
        }
        self.linux(files, affinity=3)
        with patch.object(Path, "is_dir", return_value=False):
            self.assertEqual(hw._linux(16), ("", 1, GIB, 0))
            files["/sys/fs/cgroup/memory/memory.limit_in_bytes"] = str(2**63-4096)
            files["/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us"] = "-1"
            self.assertEqual(hw._linux(16), ("", 3, 4*GIB, MIB))

    def test_linux_drm_without_nvidia(self):
        self.linux({"card0/device/vendor": "0x1002", "card0/device/product_name": "AMD Demo",
                    "card0/device/mem_info_vram_total": str(8*GIB), "card0/device/mem_info_vram_used": str(2*GIB)})
        Path.glob.return_value = [Path("card0/device")]
        self.assertEqual(hw._gpu(""), ("AMD Demo", 8*GIB, 6*GIB))

    def test_windows_memory_and_nvidia_command(self):
        registry = MagicMock()
        registry.QueryValueEx.return_value = ("Fixture CPU", 1)

        def memory(pointer):
            status = pointer._obj
            self.assertEqual(status[0], 64)
            status[1], status[2] = 32*GIB, 12*GIB
            return 1

        dll = SimpleNamespace(kernel32=SimpleNamespace(GlobalMemoryStatusEx=memory))
        output = b"bad line\nSmall, 4096, 1024\nNVIDIA Demo, 12288, 9216\n"
        with patch.object(hw.sys, "platform", "win32"), patch.dict(hw.sys.modules, winreg=registry), \
                patch.object(hw.ctypes, "windll", dll, create=True), patch.object(Path, "is_file", return_value=True), \
                patch.object(hw.subprocess, "run", return_value=SimpleNamespace(stdout=output)) as run:
            result = hw.voice_hardware(Path("work"))
        self.assertEqual(result, dict(cpu="Fixture CPU", cores=16, ram=32*GIB, free=12*GIB,
                                      gpu="NVIDIA Demo", vram=12*GIB, vfree=9*GIB, disk=9*GIB))
        args, options = run.call_args
        self.assertTrue(args[0][0].endswith("nvidia-smi.exe"))
        self.assertEqual(args[0][1:], ("--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"))
        self.assertFalse(options["shell"])
        self.assertLessEqual(options["timeout"], 2)
        self.assertEqual(set(options["env"]), {"SystemRoot", "ProgramFiles", "LC_ALL"})
        self.assertEqual(options["stderr"], subprocess.DEVNULL)

    def test_macos_unified_memory(self):
        stats = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 128.\nPages inactive: 64."
        with patch.object(hw.sys, "platform", "darwin"), patch.object(hw, "_nvidia", return_value=None), \
                patch.object(hw, "_run", side_effect=["Apple M3", str(16*GIB), stats]):
            self.assertEqual(hw.voice_hardware(None), dict(EMPTY, cpu="Apple M3", cores=16, ram=16*GIB,
                                                          free=192*16384, gpu="Apple M3", disk=9*GIB))

    def test_windows_without_smi_does_not_invent_free_vram(self):
        registry = MagicMock()
        registry.QueryValueEx.side_effect = [("Display adapter", 1), ((4*GIB).to_bytes(8, "little"), 3)] + [OSError()] * 7
        with patch.object(hw.sys, "platform", "win32"), patch.dict(hw.sys.modules, winreg=registry), \
                patch.object(Path, "is_file", return_value=False), patch.object(hw.subprocess, "run") as run:
            self.assertEqual(hw._gpu(""), ("Display adapter", 4*GIB, 0))
            run.assert_not_called()

    def test_partial_and_invalid_nvidia_values(self):
        with patch.object(Path, "is_file", return_value=True), patch.object(hw, "_run") as run:
            run.return_value = "NVIDIA Demo, 4096, [N/A]"
            self.assertEqual(hw._nvidia(), ("NVIDIA Demo", 4*GIB, 0))
            run.return_value = "not a card\ninvalid, unknown, error"
            self.assertIsNone(hw._nvidia())

    def test_timeout_missing_metrics_and_disk_failure(self):
        self.disk.side_effect = OSError("private path")
        with patch.object(hw.sys, "platform", "darwin"), patch.object(hw.os, "cpu_count", return_value=None), \
                patch.object(Path, "is_file", return_value=True), \
                patch.object(hw.subprocess, "run", side_effect=subprocess.TimeoutExpired("probe", 1)):
            self.assertEqual(hw.voice_hardware(None), EMPTY)

    def test_cache_copies_expiry_and_disk_selection(self):
        with patch.object(hw, "_gpu", return_value=("", 0, 0)) as gpu, patch.object(hw.sys, "platform", "other"), \
                patch.object(hw.time, "monotonic", return_value=100) as now:
            hw.voice_hardware(Path("one"))["disk"] = 0
            now.return_value = 101
            self.assertEqual(hw.voice_hardware(Path("one"))["disk"], 9*GIB)
            self.assertEqual(gpu.call_count, 1)
            now.return_value = 106
            hw.voice_hardware(Path("one"))
            hw.voice_hardware(Path("two"))
            self.assertEqual(gpu.call_count, 3)
            self.disk.assert_called_with(Path("two"))


if __name__ == "__main__":
    unittest.main()
