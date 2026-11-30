@echo off
chcp 65001 >nul
title 大肥鱼 卸载快捷方式
echo 正在移除大肥鱼的桌面快捷方式与开机自启…
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dafeiyu.ps1" -Action uninstall-shortcuts
pause
