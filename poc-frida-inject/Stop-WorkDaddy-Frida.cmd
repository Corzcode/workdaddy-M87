@echo off
rem --- Keep this file pure ASCII (same reason as Start-WorkDaddy-Frida.cmd). ---
rem One-click stop: stops the WorkDaddy-Frida CDP bridge and the project-local
rem WorkDaddy daemon/watchdog lifecycle. WorkBuddy itself is left running.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Stop-WorkDaddy-Frida.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
exit /b %EXITCODE%
