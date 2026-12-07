"""Conservative limits for separate regional simulation processes."""
import ctypes
import os
from pathlib import Path


GIB = 1024 ** 3


def _cgroup_memory():
    """A hosted container can have much less RAM than the physical host."""
    for limit_name, used_name in (
            ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory.current"),
            ("/sys/fs/cgroup/memory/memory.limit_in_bytes", "/sys/fs/cgroup/memory/memory.usage_in_bytes")):
        limit = Path(limit_name)
        if not limit.is_file():
            continue
        try:
            raw = limit.read_text().strip()
            if raw == "max":
                return None
            total = int(raw)
            used = int(Path(used_name).read_text().strip())
            return total, max(0, total - used)
        except (OSError, ValueError):
            return 0, 0
    return None


def _physical_memory():
    """Return total and currently available RAM, or None if unverified."""
    try:
        if os.name == "nt":
            class MemoryStatus(ctypes.Structure):
                _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32),
                            ("total_physical", ctypes.c_uint64), ("available_physical", ctypes.c_uint64),
                            ("total_page", ctypes.c_uint64), ("available_page", ctypes.c_uint64),
                            ("total_virtual", ctypes.c_uint64), ("available_virtual", ctypes.c_uint64),
                            ("extended_virtual", ctypes.c_uint64)]
            status = MemoryStatus()
            status.length = ctypes.sizeof(status)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return status.total_physical, status.available_physical
        else:
            page = os.sysconf("SC_PAGE_SIZE")
            total, available = os.sysconf("SC_PHYS_PAGES") * page, os.sysconf("SC_AVPHYS_PAGES") * page
            constrained = _cgroup_memory()
            return (min(total, constrained[0]), min(available, constrained[1])) if constrained else (total, available)
    except (OSError, AttributeError, ValueError):
        pass
    return None


def worker_capacity(requested=2):
    """Keep at most two jobs; reserve RAM and CPUs for the interactive dashboard."""
    if type(requested) is not int or requested not in (1, 2):
        raise ValueError("동시 계산 지역 수는 1 또는 2여야 합니다.")
    if requested == 1 or (os.cpu_count() or 1) < 4:
        return 1
    memory = _physical_memory()
    return 2 if memory and memory[0] >= 16 * GIB and memory[1] >= 8 * GIB else 1
