@echo off
rem Brings the shop back from a backup. See the Recovery sheet.
rem   restore.bat                    shows the backups that exist
rem   restore.bat "path\to\backup"   restores that backup (the server must be stopped first)
cd /d "%~dp0.."
node server\restore.js %*
echo.
pause
