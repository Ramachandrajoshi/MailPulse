@echo off
setlocal
cd /d "%~dp0"

set "PYTHONW="
for /f "usebackq delims=" %%I in (`python -c "import sys, pathlib; p=pathlib.Path(sys.executable); pw=p.with_name('pythonw.exe'); print(pw if pw.exists() else p)" 2^>nul`) do set "PYTHONW=%%I"

if not defined PYTHONW (
  echo [MailPulse] ERROR: Python 3 was not found in PATH.
  echo Install Python 3 from https://www.python.org/downloads/ to use the desktop widget.
  pause
  exit /b 1
)

start "" "%PYTHONW%" "%~dp0desktop\widget.py"
exit /b 0
