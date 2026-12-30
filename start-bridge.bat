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
  where pythonw >nul 2>&1
  if not errorlevel 1 (
    echo [MailPulse] Launching Windows desktop corner widget...
    start "" pythonw "%~dp0desktop\widget.py"
  ) else (
    echo [MailPulse] Note: pythonw not found; skipping desktop widget auto-launch.
  )
)

echo [MailPulse] Starting local bridge server...
node "%~dp0bridge\server.js"
if errorlevel 1 (
  echo.
  echo [MailPulse] Bridge exited with an error.
  pause
)
