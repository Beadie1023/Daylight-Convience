@echo off
rem Stops the POS server (needed before a restore). Run as Administrator if it was started at boot.
schtasks /end /tn "Shop POS Server" >nul 2>&1
taskkill /f /im node.exe >nul 2>&1
echo The POS server has been stopped. Run deploy\start-pos.bat or restart the PC to start it again.
pause
