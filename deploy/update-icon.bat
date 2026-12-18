@echo off
rem Makes the POS Till desktop icon match the store name saved on the shop server.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-icon.ps1"
echo.
pause
