@echo off
title TrailBloom Local Launcher
rem TrailBloom double-click launcher (immune to PowerShell script ExecutionPolicy).
rem Double-click opens the browser automatically and keeps errors visible.
set "TRAILBLOOM_OPEN_BROWSER=1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" %*
set "TB_EXIT=%ERRORLEVEL%"
echo.
if not "%TB_EXIT%"=="0" echo [TrailBloom] Startup failed, exit code: %TB_EXIT%
echo [TrailBloom] Press any key to close this window...
pause >nul
