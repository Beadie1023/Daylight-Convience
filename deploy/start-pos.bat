@echo off
rem Starts the shop POS server and starts it again if it ever stops.
rem You normally never run this yourself: install-autostart.bat sets it to run when the PC turns on.
rem Everything the server prints is saved in data\server.log.

cd /d "%~dp0.."
rem Node.js installed a moment ago may not be on this task's PATH yet, so add its usual folder.
if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"
if not exist data mkdir data

:loop
echo [%date% %time%] POS server starting >> data\server.log
node server\index.js >> data\server.log 2>&1
echo [%date% %time%] POS server stopped. Starting again in 5 seconds. >> data\server.log
timeout /t 5 /nobreak >nul
goto loop
