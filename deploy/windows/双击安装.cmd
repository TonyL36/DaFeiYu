@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Installing DaFeiYu ... please allow the UAC prompt.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\setup-server.ps1" -PayloadDir "%~dp0payload"
echo.
pause

