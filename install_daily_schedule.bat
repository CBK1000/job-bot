@echo off
REM Install or update the daily 9 AM and at-logon application task.
schtasks.exe /create /tn JobBotDailyRun /xml "%~dp0JobBotDailyRun.xml" /f
if errorlevel 1 exit /b 1
schtasks.exe /query /tn JobBotDailyRun /fo list /v
