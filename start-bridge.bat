@echo off
setlocal
title MailPulse Local Bridge
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [MailPulse] ERROR: Node.js was not found in PATH.
  echo Please install Node.js 18+ from https://nodejs.org and try again.
  pause
  exit /b 1
)

if /I not "%~1"=="--bridge-only" (
  set "PYTHONW="
  for /f "usebackq delims=" %%I in (`python -c "import sys, pathlib; p=pathlib.Path(sys.executable); pw=p.with_name('pythonw.exe'); print(pw if pw.exists() else p)" 2^>nul`) do set "PYTHONW=%%I"
  if defined PYTHONW (
    echo [MailPulse] Launching Windows desktop corner widget...
    start "" "%PYTHONW%" "%~dp0desktop\widget.py"
  ) else (
    echo [MailPulse] Note: Python 3 not found; skipping desktop widget auto-launch.
  )
)

echo [MailPulse] Starting local bridge server...
node "%~dp0bridge\server.js"
if errorlevel 1 (
  echo.
  echo [MailPulse] Bridge exited with an error.
  pause
)
