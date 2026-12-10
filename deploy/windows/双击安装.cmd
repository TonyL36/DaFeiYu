@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Installing DaFeiYu ... please allow the UAC prompt.
if exist "%~dp0setup\setup-installer.ps1" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\setup-installer.ps1" -PayloadDir "%~dp0payload"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\setup-server.ps1" -PayloadDir "%~dp0payload"
)
echo.
pause
