@echo off
setlocal
cd /d C:\DaFeiYu
powershell -NoProfile -ExecutionPolicy Bypass -File C:\DaFeiYu\dafeiyu.ps1 -Action wechat -Quiet
exit /b %ERRORLEVEL%
