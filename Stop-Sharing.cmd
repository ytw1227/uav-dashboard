@echo off
setlocal
if exist "%ProgramFiles%\Tailscale\tailscale.exe" (
    "%ProgramFiles%\Tailscale\tailscale.exe" funnel reset
) else (
    echo Tailscale is not installed in its default location.
)
pause
