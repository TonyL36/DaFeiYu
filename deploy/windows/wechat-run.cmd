@echo off
rem Interactive-session launcher for the WeChat channel.
rem UIA can only see the same Windows session, so this MUST run as the logged-on
rem user (session != 0) - not from the SYSTEM boot task.
rem Root is derived from this file's location (deploy\windows\..\..), so the same
rem script works whether the install lives on C: or D:.
set "ROOT=%~dp0..\.."
cd /d "%ROOT%"
echo ==== %DATE% %TIME% ==== >> "%ROOT%\logs\wechat-task.log"
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\dafeiyu.ps1" -Action wechat -Quiet >> "%ROOT%\logs\wechat-task.log" 2>&1
