@echo off
rem Run this ONCE on the main PC, as Administrator (right-click, "Run as administrator").
rem It does four things:
rem   1. starts the POS server every time the PC turns on, even before anyone signs in
rem   2. lets the other tills reach it over the shop network (port 3000, private networks only)
rem   3. stops the PC from going to sleep while plugged in
rem   4. starts the server now

net session >nul 2>&1
if errorlevel 1 (
  echo This needs Administrator rights.
  echo Close this window, right-click install-autostart.bat and choose "Run as administrator".
  pause
  exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org first - the LTS version, with Add to PATH ticked - then restart the PC.
  pause
  exit /b 1
)

echo Setting the server to start when the PC turns on...
schtasks /create /tn "Shop POS Server" /tr "\"%~dp0start-pos.bat\"" /sc onstart /ru SYSTEM /rl HIGHEST /f
if errorlevel 1 (
  echo Could not create the start-up task.
  pause
  exit /b 1
)

powershell -NoProfile -Command "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero); Set-ScheduledTask -TaskName 'Shop POS Server' -Settings $s | Out-Null"

echo Opening port 3000 for the shop network...
netsh advfirewall firewall delete rule name="Shop POS (port 3000)" >nul 2>&1
netsh advfirewall firewall add rule name="Shop POS (port 3000)" dir=in action=allow protocol=TCP localport=3000 profile=private,domain
if errorlevel 1 (
  echo Could not add the firewall rule.
  pause
  exit /b 1
)

echo Keeping the PC awake while plugged in...
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

echo Starting the server now...
schtasks /run /tn "Shop POS Server"

echo.
echo Done. In about 10 seconds open  http://localhost:3000  on this PC to check it.
echo Other tills use the address shown by show-address.bat.
echo.
echo If another till cannot connect, make sure this PC's network is set to "Private":
echo Windows Settings, Network and Internet, your network, Network profile type, Private.
pause
