@echo off
rem Undoes install-autostart.bat. Run as Administrator. Your data is not touched.
net session >nul 2>&1
if errorlevel 1 (
  echo This needs Administrator rights. Right-click and choose "Run as administrator".
  pause
  exit /b 1
)
schtasks /end /tn "Shop POS Server" >nul 2>&1
schtasks /delete /tn "Shop POS Server" /f
netsh advfirewall firewall delete rule name="Shop POS (port 3000)"
echo.
echo The server will no longer start by itself. Any server that is running now keeps running until the PC restarts.
pause
