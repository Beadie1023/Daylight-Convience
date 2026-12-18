@echo off
rem Checks that every backup place (main PC, USB drive, synced folder) can be written to.
cd /d "%~dp0.."
node server\check-backup.js
echo.
pause
