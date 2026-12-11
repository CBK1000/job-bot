@echo off
REM Fast-apply cycle (every 30 min via the JobBotFastApply task). See fast_apply.js.
cd /d "%~dp0"
if not exist logs mkdir logs
for /f %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd"') do set LOGSTAMP=%%I
node fast_apply.js >> "logs\fast-%LOGSTAMP%.log" 2>&1
exit /b 0
