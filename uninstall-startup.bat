@echo off
setlocal

set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MailPulse.lnk"

if exist "%SHORTCUT%" (
  del /f /q "%SHORTCUT%"
  echo [MailPulse] Removed Windows Startup shortcut:
  echo   %SHORTCUT%
) else (
  echo [MailPulse] No Windows Startup shortcut found (already removed).
)

echo.
pause
