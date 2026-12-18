@echo off
rem Turns on silent printing for the till icon on this PC: receipts print with no print window.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0turn-on-silent-printing.ps1"
echo.
echo Now CLOSE every Chrome / Edge window, then open the till from its desktop icon.
echo Receipts and reports print straight to the Windows DEFAULT printer, so make the receipt printer the default.
echo.
pause
