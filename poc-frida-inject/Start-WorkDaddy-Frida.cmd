@echo off
rem One-click launcher: runs the packaged single-file WorkDaddy-Frida.exe
rem (Route 2: fake CDP bridge on 127.0.0.1:9222, stays resident).
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-WorkDaddy-Frida.ps1" %*
echo.
if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
