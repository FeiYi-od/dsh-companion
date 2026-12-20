"""Local hardware capacity only. All sizes are bytes."""
import csv
import ctypes
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

_lock = threading.Lock()
_cache = (None, 0, {})
_MIB = 1024**2


def _read(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _number(value, default=0):
    try:
        return max(0, int(value))
    except (ValueError, TypeError):
        return default


def _run(*args):
    # Do not inherit the server's credentials, proxies or logging settings.
    env = {"LC_ALL": "C"}
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ.get("SystemRoot", r"C:\Windows")
        env["ProgramFiles"] = os.environ.get("ProgramFiles", r"C:\Program Files")
    try:
        result = subprocess.run(args, shell=False, timeout=1.5, check=True, env=env,
                                stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return result.stdout.decode("utf-8", "replace").strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def _nvidia():
    if sys.platform == "win32":
        paths = [Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/nvidia-smi.exe",
                 Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "NVIDIA Corporation/NVSMI/nvidia-smi.exe"]
    else:
        paths = [Path(d) / "nvidia-smi" for d in ("/usr/bin", "/usr/local/bin", "/usr/local/nvidia/bin")]
    exe = next((p for p in paths if p.is_file()), None)
    if not exe:
        return None
    output = _run(str(exe), "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits")
    cards = []
    for row in csv.reader(output.splitlines(), skipinitialspace=True):
        if len(row) == 3 and row[0].strip() and (_number(row[1]) or row[1] in ("N/A", "[N/A]")):
            total = _number(row[1]) * _MIB
            cards.append((row[0].strip(), total, min(total, _number(row[2]) * _MIB)))
    return max(cards, key=lambda card: card[1:], default=None)


def _groups():
    # Both private cgroup namespaces ("/") and nested systemd scopes are common.
    root = Path("/sys/fs/cgroup")
    for line in _read(Path("/proc/self/cgroup")).splitlines() or ["0::/"]:
        fields = line.split(":", 2)
        if len(fields) != 3:
            continue
        controllers, group = fields[1].split(","), Path(fields[2].lstrip("/"))
        if ".." in group.parts:
            group = Path()
        for controller in controllers:
            if controller not in ("", "cpu", "memory"):
                continue
            base = root / controller
            if controller == "cpu" and not base.is_dir():
                base = root / "cpu,cpuacct"
            # A parent may be tighter than the immediate container.
            for rel in (group, *group.parents):
                yield controller, base / rel


def _limits(cores, ram, free):
    for controller, path in _groups():
        if controller != "memory":
            pair = ([_read(path / "cpu.cfs_quota_us"), _read(path / "cpu.cfs_period_us")]
                    if controller else _read(path / "cpu.max").split())
            if len(pair) == 2:
                quota, period = map(_number, pair)
                if quota and period:
                    cores = min(cores, max(1, quota // period))
        if controller != "cpu":
            limit = _number(_read(path / ("memory.limit_in_bytes" if controller else "memory.max")))
            if 0 < limit < 2**60:  # v1 uses a large sentinel for unlimited.
                used = _number(_read(path / ("memory.usage_in_bytes" if controller else "memory.current")), limit)
                ram = min(ram, limit) if ram else limit
                free = min(free, max(0, limit - used))
    return cores, ram, free


def _linux(cores):
    try:
        allowed = len(os.sched_getaffinity(0))  # includes cpuset restrictions
        cores = min(cores, allowed) if cores and allowed else cores or allowed
    except (AttributeError, OSError):
        pass
    info = _read(Path("/proc/cpuinfo"))
    model = re.search(r"^(?:model name|Hardware|Processor)[ \t]*:[ \t]*([^\r\n]+)", info, re.M)
    mem = dict(re.findall(r"^(MemTotal|MemAvailable|MemFree):\s*(\d+)\s+kB", _read(Path("/proc/meminfo")), re.M))
    ram = _number(mem.get("MemTotal")) * 1024
    free = _number(mem.get("MemAvailable", mem.get("MemFree"))) * 1024
    return (model[1] if model else "", *_limits(cores, ram, free))


def _windows(cores):
    import winreg
    cpu = ""
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as key:
            cpu = winreg.QueryValueEx(key, "ProcessorNameString")[0]
    except OSError:
        pass
    # MEMORYSTATUSEX starts with two DWORDs followed by seven DWORDLONGs.
    status = (ctypes.c_uint64 * 8)()
    status[0] = ctypes.sizeof(status)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        return cpu, cores, status[1], status[2]
    return cpu, cores, 0, 0


def _mac(cores):
    cpu = _run("/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string")
    ram = _number(_run("/usr/sbin/sysctl", "-n", "hw.memsize"))
    stats = _run("/usr/bin/vm_stat")
    size = re.search(r"page size of (\d+) bytes", stats)
    pages = re.findall(r"^Pages (?:free|inactive):\s*(\d+)", stats, re.M)
    free = _number(size[1]) * sum(map(_number, pages)) if size else 0
    return cpu, cores, ram, free


def _gpu(cpu):
    try:
        card = _nvidia()
    except (OSError, csv.Error):
        card = None
    if card:
        return card
    cards = []
    if sys.platform == "linux":
        for path in Path("/sys/class/drm").glob("card[0-9]*/device"):
            if "-" in path.parent.name:  # ignore connectors such as card0-HDMI-A-1
                continue
            vendor = {"0x1002": "AMD", "0x8086": "Intel", "0x10de": "NVIDIA"}.get(_read(path / "vendor"))
            if vendor:
                total = _number(_read(path / "mem_info_vram_total"))
                used = _number(_read(path / "mem_info_vram_used"), total)
                cards.append((_read(path / "product_name") or vendor, total, max(0, total - used)))
    elif sys.platform == "win32":
        import winreg
        display = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
        for slot in range(8):
            try:
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, display + f"\\{slot:04}") as key:
                    name = winreg.QueryValueEx(key, "DriverDesc")[0]
                    cards.append((name, 0, 0))
                    size = winreg.QueryValueEx(key, "HardwareInformation.qwMemorySize")[0]
                    if isinstance(size, bytes) and len(size) == 8:
                        size = int.from_bytes(size, "little")
                    cards[-1] = (name, _number(size), 0)
            except OSError:
                pass
    elif sys.platform == "darwin" and cpu.startswith("Apple M"):
        return cpu, 0, 0  # unified memory, no separate VRAM
    return max(cards, key=lambda item: item[1], default=("", 0, 0))


def voice_hardware(directory: Path | None) -> dict:
    """Report local capacity and free space on the work volume, cached for five seconds."""
    global _cache
    with _lock:
        previous, until, result = _cache
        if previous == directory and time.monotonic() < until:
            return result.copy()
        cores = os.cpu_count() or 0
        probe = {"linux": _linux, "win32": _windows, "darwin": _mac}.get(sys.platform)
        cpu, cores, ram, free = probe(cores) if probe else ("", cores, 0, 0)
        gpu, vram, vfree = _gpu(cpu)
        try:
            disk = shutil.disk_usage(directory or tempfile.gettempdir()).free
        except (OSError, ValueError):
            disk = 0
        result = dict(cpu=" ".join(cpu.split())[:120], cores=cores, ram=ram, free=min(free, ram),
                      gpu=" ".join(gpu.split())[:120], vram=vram, vfree=vfree, disk=max(0, disk))
        _cache = (directory, time.monotonic() + 5, result)
        return result.copy()
