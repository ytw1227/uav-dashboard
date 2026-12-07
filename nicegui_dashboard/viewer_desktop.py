"""Start the portable Windows viewer and reuse its existing Tailscale Funnel."""
from __future__ import annotations

import argparse
import ctypes
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from .desktop import PROJECT, ensure_running


def tailscale_path():
    candidates = [Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Tailscale/tailscale.exe",
                  Path(os.environ.get("ProgramFiles(x86)", "C:/Program Files (x86)")) / "Tailscale/tailscale.exe"]
    found = shutil.which("tailscale")
    if found:
        candidates.append(Path(found))
    return next((path for path in candidates if path.is_file()), None)


def start_sharing(port):
    cli = tailscale_path()
    if cli is None:
        return "대시보드는 열렸습니다. 외부 공유는 노트북 인계 지시서의 Tailscale 최초 설정을 완료해 주세요."
    try:
        result = subprocess.run([str(cli), "funnel", "--bg", str(port)],
                                stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                encoding="utf-8", errors="replace", timeout=25,
                                creationflags=subprocess.CREATE_NO_WINDOW)
    except (OSError, subprocess.TimeoutExpired):
        return "대시보드는 열렸지만 공유 연결을 확인하지 못했습니다. Tailscale이 연결되어 있는지 확인해 주세요."
    log_dir = PROJECT / "data/logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    (log_dir / "sharing.log").write_text(result.stdout + result.stderr, encoding="utf-8")
    if result.returncode or "login.tailscale.com/" in result.stdout + result.stderr:
        return "대시보드는 열렸습니다. 공유를 위해 Tailscale 로그인 또는 Funnel 승인이 필요합니다. 노트북 인계 지시서를 확인해 주세요."
    return None


def launch(port=8092, *, local_only=False, open_browser=True):
    settings_path = PROJECT / "settings.local.json"
    settings = json.loads(settings_path.read_text(encoding="utf-8-sig"))
    if settings.get("UAV_READ_ONLY") is not True:
        raise RuntimeError("노트북 결과 보기용 설정이 아닙니다. 원본 프로젝트 대신 전달받은 노트북 패키지에서 실행해 주세요.")
    data_root = (PROJECT / settings["UAV_DATA_ROOT"]).resolve()
    if not (data_root / "viewer-catalog.json").is_file():
        raise RuntimeError("노트북용 결과 파일을 찾을 수 없습니다. ZIP 전체를 압축 해제한 뒤 다시 실행해 주세요.")
    # The copied settings contain only relative paths. Never inherit another
    # dashboard's research checkout or local service from the agent's terminal.
    for name in tuple(os.environ):
        if name.startswith("UAV_"):
            os.environ.pop(name)
    os.environ["UAV_READ_ONLY"] = "true"
    ensure_running(port=port, results=data_root)
    if open_browser:
        os.startfile(f"http://127.0.0.1:{port}/regions")
    return None if local_only else start_sharing(port)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8092)
    parser.add_argument("--local-only", action="store_true")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    try:
        note = launch(args.port, local_only=args.local_only, open_browser=not args.no_browser)
        if note:
            ctypes.windll.user32.MessageBoxW(None, note, "UAV 대시보드 · 공유 연결", 0x40)
    except (OSError, ValueError, KeyError, RuntimeError, http.client.HTTPException) as exc:
        ctypes.windll.user32.MessageBoxW(None, str(exc), "UAV 대시보드", 0x10)
        sys.exit(1)


if __name__ == "__main__":
    main()
