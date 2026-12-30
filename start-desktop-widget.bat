@echo off
setlocal
cd /d "%~dp0"

where pythonw >nul 2>&1
if not errorlevel 1 (
  start "" pythonw "%~dp0desktop\widget.py"
  exit /b 0
)

where python >nul 2>&1
if not errorlevel 1 (
  start "" python "%~dp0desktop\widget.py"
  exit /b 0
)

echo [MailPulse] ERROR: Python 3 was not found in PATH.
echo Install Python 3 from https://www.python.org/downloads/ to use the desktop widget.
pause
exit /b 1
