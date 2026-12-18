@echo off
rem Shows which POS database the server uses and which ones hold your items. Run on the MAIN computer.
cd /d "%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0find-data.ps1"
pause
