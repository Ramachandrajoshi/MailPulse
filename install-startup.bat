@echo off
setlocal
cd /d "%~dp0"

set "PYTHONW="
for /f "usebackq delims=" %%I in (`python -c "import sys, pathlib; p=pathlib.Path(sys.executable); pw=p.with_name('pythonw.exe'); print(pw if pw.exists() else p)" 2^>nul`) do set "PYTHONW=%%I"

if not defined PYTHONW (
  echo [MailPulse] ERROR: Python 3 was not found in PATH.
  echo Install Python 3 from https://www.python.org/downloads/ and try again.
  pause
  exit /b 1
)

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "DAEMON_PY=%ROOT_DIR%\scripts\daemon.py"
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MailPulse.lnk"

powershell -NoProfile -Command ^
  "$ws = New-Object -ComObject WScript.Shell;" ^
  "$sc = $ws.CreateShortcut('%SHORTCUT%');" ^
  "$sc.TargetPath = '%PYTHONW%';" ^
  "$sc.Arguments = '\"%DAEMON_PY%\"';" ^
  "$sc.WorkingDirectory = '%ROOT_DIR%';" ^
  "$sc.Description = 'MailPulse background bridge and desktop corner widget';" ^
  "$sc.WindowStyle = 7;" ^
  "$sc.Save();"

if errorlevel 1 (
  echo [MailPulse] ERROR: Could not create Startup shortcut.
  pause
  exit /b 1
)

echo.
echo [MailPulse] Installed Windows Startup shortcut:
echo   %SHORTCUT%
echo.
echo MailPulse will now start automatically and silently at Windows login
echo (no CMD window). You can also manage it in Task Manager -^> Startup apps.
echo.
echo To start it silently right now, double-click: start-mailpulse-background.bat
echo To remove auto-start later, double-click:    uninstall-startup.bat
echo.
pause
