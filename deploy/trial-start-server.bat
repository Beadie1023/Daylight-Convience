@echo off
title POS Server - leave this window open
cd /d "%~dp0.."
echo ================================================================
echo   Shop POS server
echo   Leave this window open while the shop is trading.
echo   Closing it stops every till.
echo ================================================================
echo.
node server\index.js
echo.
echo The POS server has stopped.
echo If that was a mistake, close this window and start it again from the desktop shortcut.
pause
