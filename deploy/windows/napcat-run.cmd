@echo off
cd /d C:\DaFeiYu\napcat-shell
echo ==== %DATE% %TIME% ==== >> C:\DaFeiYu\logs\napcat.launch.log
call launcher-win10-user.bat -q 2762309558 >> C:\DaFeiYu\logs\napcat.launch.log 2>&1
