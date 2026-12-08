@echo off
cd /d C:\DaFeiYu
powershell -NoProfile -ExecutionPolicy Bypass -File C:\DaFeiYu\dafeiyu.ps1 -Action start >> C:\DaFeiYu\logs\interactive-start2.log 2>&1

