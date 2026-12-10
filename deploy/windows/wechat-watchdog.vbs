' Run wechat-watchdog.ps1 without any console window.
' Scheduled tasks start a fresh console for powershell.exe; -WindowStyle Hidden
' still flashes briefly on an interactive session. WScript.Shell.Run with
' window style 0 avoids the flash completely.
Dim fso, shell, here, ps1
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = fso.BuildPath(here, "wechat-watchdog.ps1")
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """", 0, False
