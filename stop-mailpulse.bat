@echo off
setlocal
cd /d "%~dp0"

set "DATA_DIR=%~dp0bridge\data"
set "STOP_SIG=%DATA_DIR%\stop.signal"
set "DAEMON_JSON=%DATA_DIR%\daemon.json"

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
echo stop>"%STOP_SIG%"

echo [MailPulse] Requesting graceful shutdown...
timeout /t 2 /nobreak >nul

if exist "%DAEMON_JSON%" (
  powershell -NoProfile -Command ^
    "$j = Get-Content -Raw '%DAEMON_JSON%' | ConvertFrom-Json;" ^
    "foreach ($k in 'widgetPid','bridgePid','daemonPid') {" ^
    "  $pidVal = $j.$k;" ^
    "  if ($pidVal) {" ^
    "    $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue;" ^
    "    if ($proc -and $proc.ProcessName -match '^(node|python|pythonw)$') {" ^
    "      Stop-Process -Id $pidVal -Force -ErrorAction SilentlyContinue;" ^
    "    }" ^
    "  }" ^
    "}" >nul 2>&1
  del /f /q "%DAEMON_JSON%" >nul 2>&1
)

if exist "%STOP_SIG%" del /f /q "%STOP_SIG%" >nul 2>&1
echo [MailPulse] Background bridge and desktop widget stopped.
timeout /t 2 /nobreak >nul
