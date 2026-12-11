@echo off
REM Resilient daily application run. The scheduled task starts this at logon, at 9:00,
REM and every 30 minutes after either. daily_run.js keeps working through the day's
REM applications, retries after crashes, and RESUMES a day that was cut short (laptop
REM crash, power loss, Chrome hang). The marker file below is written only when the
REM whole day finished, so every later trigger that day exits immediately.

cd /d "%~dp0"
if not exist logs mkdir logs

for /f %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd"') do set LOGSTAMP=%%I
set LOGFILE=logs\%LOGSTAMP%.log
set MARKER=logs\last-auto-run.txt

if exist "%MARKER%" (
    findstr /x /c:"%LOGSTAMP%" "%MARKER%" >nul 2>&1
    if not errorlevel 1 exit /b 0
)

echo. >> "%LOGFILE%"
echo ============================================================ >> "%LOGFILE%"
echo  Application run (start or resume) at %DATE% %TIME% >> "%LOGFILE%"
echo ============================================================ >> "%LOGFILE%"

node daily_run.js >> "%LOGFILE%" 2>&1
if errorlevel 3 exit /b 0
if errorlevel 1 (
    echo [%DATE% %TIME%] Run unfinished; marker not written, the scheduler will resume it. >> "%LOGFILE%"
    exit /b 1
)

REM daily_run.js writes the marker itself, only when the whole day finished.
echo [%DATE% %TIME%] daily_run exited normally. >> "%LOGFILE%"
