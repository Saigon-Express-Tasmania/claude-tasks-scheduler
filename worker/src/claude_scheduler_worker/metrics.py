"""Machine facts for the heartbeat, without dependencies: from /proc on Linux, from the system's own tools on macOS."""

from __future__ import annotations

import ctypes
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path

MACOS = sys.platform == "darwin"


class Metrics:
    def __init__(self) -> None:
        self._last = _cpu_times()

    def read(self, disk_path: Path) -> dict:
        total, idle = _cpu_times()
        elapsed, idle_elapsed = total - self._last[0], idle - self._last[1]
        self._last = total, idle
        info: dict = {"hostname": socket.gethostname(), "os": os_name(),
                      "cpu_percent": round(100 * (1 - idle_elapsed / elapsed), 1) if elapsed > 0 else None}
        try:
            total_kb, available_kb = _memory_kb()
            info["ram_total_mb"] = total_kb // 1024
            info["ram_percent"] = round(100 * (1 - available_kb / total_kb), 1)
        except (OSError, KeyError, ValueError, IndexError, AttributeError):
            pass
        try:
            disk = shutil.disk_usage(disk_path)
            info["disk_free_gb"], info["disk_total_gb"] = round(disk.free / 1e9, 1), round(disk.total / 1e9, 1)
        except OSError:
            pass
        return info


def _cpu_times() -> tuple[int, int]:
    """Total and idle ticks since the start of the computer."""
    try:
        if MACOS:
            libc = ctypes.CDLL(None)
            ticks, count = (ctypes.c_uint32 * 4)(), ctypes.c_uint32(4)  # user, system, idle, nice
            if libc.host_statistics(libc.mach_host_self(), 3, ticks, ctypes.byref(count)):  # 3: HOST_CPU_LOAD_INFO
                return 0, 0
            return sum(ticks), ticks[2]
        values = [int(v) for v in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
        return sum(values), values[3] + values[4]
    except (OSError, ValueError, IndexError, AttributeError):
        return 0, 0


def _memory_kb() -> tuple[int, int]:
    """Total memory, and what programs could still get."""
    if MACOS:
        report = _output("/usr/bin/vm_stat")
        page = int(re.search(r"page size of (\d+) bytes", report)[1]) if "page size of" in report else 0
        pages = {name: int(value) for name, value in re.findall(r"^Pages ([\w ]+):\s+(\d+)\.", report, re.M)}
        return int(_output("/usr/sbin/sysctl", "-n", "hw.memsize")) // 1024, (pages["free"] + pages["inactive"]) * page // 1024
    memory = {line.split(":")[0]: int(line.split()[1]) for line in Path("/proc/meminfo").read_text().splitlines()}
    return memory["MemTotal"], memory["MemAvailable"]


def _output(*args: str) -> str:
    # A fixed language and time zone, so that the same fact always reads the same.
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=5,
                              env={"LC_ALL": "C", "TZ": "UTC"}).stdout
    except subprocess.TimeoutExpired:
        return ""


def os_name() -> str:
    if MACOS:
        return f"macOS {platform.mac_ver()[0]}"
    try:
        return platform.freedesktop_os_release().get("PRETTY_NAME", platform.platform())
    except OSError:
        return platform.platform()


def process_start_time(pid: int) -> str | None:
    """Identifies a process beyond its reusable PID."""
    try:
        if MACOS:
            return _output("/bin/ps", "-o", "lstart=", "-p", str(pid)).strip() or None
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def running_as_root() -> bool:
    return os.geteuid() == 0
