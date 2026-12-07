@echo off
setlocal
pushd "%~dp0" || exit /b 1
if not exist "runtime\pythonw.exe" (
    echo Runtime missing. Extract the complete laptop ZIP first.
    pause
    popd
    exit /b 1
)
start "" "%~dp0runtime\pythonw.exe" -B -m nicegui_dashboard.viewer_desktop %*
popd
