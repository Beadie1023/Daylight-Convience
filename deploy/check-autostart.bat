@echo off
rem Run this on the MAIN PC when the till says it cannot reach the server, or the server did not start by itself.
rem For the start-up task line, right-click this file and choose Run as administrator.
cd /d "%~dp0.."
echo ===== POS server check =====
echo.
net session >nul 2>&1
if errorlevel 1 (
  echo NOTE: this is NOT an administrator window. Windows hides the start-up task from normal users,
  echo so the task line below can be wrong. Right-click this file and choose Run as administrator.
  echo.
)
where node >nul 2>&1
if errorlevel 1 (
  echo [X] Node.js was not found. Install it from https://nodejs.org with Add to PATH ticked, then restart the PC.
) else (
  for /f %%v in ('node --version') do echo [OK] Node.js %%v
)
echo.
schtasks /query /tn "Shop POS Server" >nul 2>&1
if errorlevel 1 goto notask
echo [OK] The start-up task exists. Its details:
schtasks /query /tn "Shop POS Server" /fo list /v | findstr /b /c:"Status" /c:"Last Run Time" /c:"Last Result" /c:"Task To Run" /c:"Run As User"
echo     Last Result 0 or 267009 is good. Task To Run must point at THIS folder, not an old one.
goto aftertask
:notask
net session >nul 2>&1
if errorlevel 1 (
  echo [?] Cannot tell if the start-up task exists, because this is not an administrator window.
  echo     The real test: restart the PC and see if the server comes up by itself.
) else (
  echo [X] The start-up task "Shop POS Server" does not exist.
  echo     Right-click deploy\install-autostart.bat and choose Run as administrator.
)
:aftertask
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0check-server.ps1"
if errorlevel 1 (
  echo [X] The server is NOT answering on this PC.
) else (
  echo [OK] The server is answering on this PC.
)
netsh advfirewall firewall show rule name="Shop POS (port 3000)" >nul 2>&1
if errorlevel 1 (
  echo [X] The firewall rule for the other tills is missing or cannot be seen. Run install-autostart.bat as administrator.
) else (
  echo [OK] The firewall rule for the other tills is there.
)
echo.
echo The last lines of data\server.log:
if exist data\server.log (
  powershell -NoProfile -Command "Get-Content -Tail 12 data\server.log"
) else (
  echo     no log yet - the start-up task has never run here
)
echo.
echo To start the server now without restarting: schtasks /run /tn "Shop POS Server"
echo.
pause
