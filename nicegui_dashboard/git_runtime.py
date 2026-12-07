"""Locate Git for desktop/background processes that do not inherit a terminal PATH."""
from pathlib import Path
import os
import shutil
import sys


def _windows_candidates():
    for key in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"):
        if os.environ.get(key):
            yield Path(os.environ[key]) / "Git" / "cmd" / "git.exe"
    if os.environ.get("LOCALAPPDATA"):
        yield Path(os.environ["LOCALAPPDATA"]) / "Programs" / "Git" / "cmd" / "git.exe"
    try:
        import winreg
        for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
            for view in (0, winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
                try:
                    with winreg.OpenKey(hive, r"SOFTWARE\GitForWindows", 0, winreg.KEY_READ | view) as key:
                        location, _ = winreg.QueryValueEx(key, "InstallPath")
                    yield Path(location) / "cmd" / "git.exe"
                except OSError:
                    continue
    except ImportError:
        pass
    # The installed Python runtime can include Git beside Python. These paths
    # remain stable across runtime upgrades and do not depend on a Codex shell.
    dependencies = Path(sys.base_prefix).parent
    yield dependencies / "native" / "git" / "cmd" / "git.exe"
    yield dependencies / "git" / "cmd" / "git.exe"
    yield Path.home() / ".cache" / "codex-runtimes" / "codex-primary-runtime" / "dependencies" / "native" / "git" / "cmd" / "git.exe"


def git_executable():
    explicit = os.environ.get("UAV_GIT_EXE")
    if explicit:
        candidate = Path(explicit).expanduser()
        if candidate.is_file():
            return str(candidate.resolve())
        raise FileNotFoundError("설정한 Git 실행 파일이 없습니다. UAV_GIT_EXE 경로를 확인하세요.")
    found = shutil.which("git")
    if found and Path(found).is_file():
        return str(Path(found).resolve())
    if os.name == "nt":
        seen = set()
        for candidate in _windows_candidates():
            key = os.path.normcase(str(candidate))
            if key in seen:
                continue
            seen.add(key)
            if candidate.is_file():
                return str(candidate.resolve())
    raise FileNotFoundError("사용 가능한 Git 실행 파일을 찾지 못했습니다. Git 설치 또는 UAV_GIT_EXE 설정을 확인하세요.")


def git_environment(executable=None, **overrides):
    executable = Path(executable or git_executable())
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="Never")
    for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"):
        env.pop(key, None)
    git_root = executable.parent.parent
    folders = [executable.parent, git_root / "bin", git_root / "usr" / "bin"]
    prefix = [str(path) for path in folders if path.is_dir()]
    env["PATH"] = os.pathsep.join(prefix + ([env["PATH"]] if env.get("PATH") else []))
    env.update(overrides)
    return env
