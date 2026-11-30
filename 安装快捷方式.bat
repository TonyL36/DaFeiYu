@echo off
chcp 65001 >nul
title 大肥鱼 安装快捷方式
echo 正在为大肥鱼创建桌面快捷方式与开机自启…
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dafeiyu.ps1" -Action install-shortcuts
pause
