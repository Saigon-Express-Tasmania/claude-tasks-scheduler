"""Machine facts for the heartbeat, read from /proc without dependencies."""

from __future__ import annotations

import os
import platform
import shutil
import socket
from pathlib import Path


class Metrics:
    def __init__(self) -> None:
        self._last = self._cpu_times()

    @staticmethod
    def _cpu_times() -> tuple[int, int]:
        try:
            values = [int(v) for v in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
        except (OSError, ValueError, IndexError):
            return 0, 0
        return sum(values), values[3] + values[4]

    def read(self, disk_path: Path) -> dict:
        total, idle = self._cpu_times()
        elapsed, idle_elapsed = total - self._last[0], idle - self._last[1]
        self._last = total, idle
        info: dict = {"hostname": socket.gethostname(), "os": os_name(),
                      "cpu_percent": round(100 * (1 - idle_elapsed / elapsed), 1) if elapsed > 0 else None}
        try:
            memory = {line.split(":")[0]: int(line.split()[1]) for line in Path("/proc/meminfo").read_text().splitlines()}
            info["ram_total_mb"] = memory["MemTotal"] // 1024
            info["ram_percent"] = round(100 * (1 - memory["MemAvailable"] / memory["MemTotal"]), 1)
        except (OSError, KeyError, ValueError, IndexError):
            pass
        try:
            disk = shutil.disk_usage(disk_path)
            info["disk_free_gb"], info["disk_total_gb"] = round(disk.free / 1e9, 1), round(disk.total / 1e9, 1)
        except OSError:
            pass
        return info


def os_name() -> str:
    try:
        return platform.freedesktop_os_release().get("PRETTY_NAME", platform.platform())
    except OSError:
        return platform.platform()


def process_start_time(pid: int) -> str | None:
    """Identifies a process beyond its reusable PID."""
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def running_as_root() -> bool:
    return os.geteuid() == 0
