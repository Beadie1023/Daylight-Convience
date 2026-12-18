@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Shop POS - setup
cd /d "%~dp0"
set "APPDIR=%~dp0"
if "!APPDIR:~-1!"=="\" set "APPDIR=!APPDIR:~0,-1!"
set "SELF=%~f0"
if /i "%~1"=="main" goto main

:menu
cls
echo ================================================================
echo   Shop POS - setup for trying it out
echo ================================================================
echo.
echo   1   This is the MAIN computer.
echo       It keeps the shop's data and runs the server.
echo       It can also be used as a till.
echo.
echo   2   This is an EXTRA till.
echo       It connects to the main computer. Nothing is installed on it.
echo.
echo   3   Show the address the extra tills must use.
echo.
echo   4   Quit
echo.
set "choice="
set /p "choice=Type 1, 2, 3 or 4, then press Enter: "
if "!choice!"=="1" goto main
if "!choice!"=="2" goto extra
if "!choice!"=="3" goto showaddr
if "!choice!"=="4" exit /b 0
goto menu

:main
cls
echo ================================================================
echo   MAIN computer setup
echo ================================================================
echo.
call :needNode
if errorlevel 1 goto menu
echo [OK] Node.js is installed.
echo.
net session >nul 2>&1
if errorlevel 1 (
  echo The next step lets the other computers reach this one.
  echo It needs Administrator rights. Windows will ask for permission: click Yes.
  echo A new window opens and carries on from here.
  echo.
  pause
  powershell -NoProfile -Command "Start-Process -FilePath '!SELF!' -ArgumentList 'main' -Verb RunAs"
  exit /b 0
)
set "REGID=REG-01"
echo This computer is the first till, with the Register ID  !REGID!
echo.
echo Opening the firewall so the other computers can connect...
netsh advfirewall firewall delete rule name="Shop POS (port 3000)" >nul 2>&1
netsh advfirewall firewall add rule name="Shop POS (port 3000)" dir=in action=allow protocol=TCP localport=3000 profile=private,domain >nul 2>&1
if errorlevel 1 (
  echo [X] Could not open the firewall. Other computers may not be able to connect.
) else (
  echo [OK] Firewall opened for this shop network.
)
echo.
if exist "!APPDIR!\data\pos.db" (
  echo This computer already has POS data. It is kept exactly as it is.
) else (
  echo Load a FAKE demo shop, with sample items and customers, so you can try it?
  echo   1  Grocery store              ^(grocery-shop.json^)
  echo   2  Food products retailer     ^(food-products-shop.json^)
  echo   3  Kitchen and cooking store  ^(kitchen-store.json^)
  echo   4  Hardware shop              ^(hardware-shop.json, about 3,700 items^)
  echo   N  No demo, start with an empty shop
  set "demo="
  set /p "demo=Type 1, 2, 3, 4 or N, or just press Enter for 1: "
  set "demofile="
  if "!demo!"=="" set "demofile=grocery-shop.json"
  if "!demo!"=="1" set "demofile=grocery-shop.json"
  if "!demo!"=="2" set "demofile=food-products-shop.json"
  if "!demo!"=="3" set "demofile=kitchen-store.json"
  if "!demo!"=="4" set "demofile=hardware-shop.json"
  if defined demofile (
    echo Loading the demo shop...
    node "!APPDIR!\server\import.js" "!APPDIR!\demo\!demofile!"
    if errorlevel 1 echo [X] The demo data did not load.
  ) else (
    echo No demo loaded. The shop starts empty.
  )
)
echo.
echo Automatic backup: the server saves a copy after every change on this computer.
echo To be safe it should ALSO copy to a DIFFERENT place: a USB stick, another drive,
echo or a OneDrive / Google Drive folder. Plug the USB stick in first.
set "BKDIR="
set /p "BKDIR=Folder for the backup copy, for example E:\POS-Backup  (press Enter to skip for now): "
if defined BKDIR (
  set "BKDIR=!BKDIR:"=!"
  node "!APPDIR!\server\set-backup.js" "!BKDIR!"
  if errorlevel 1 echo [X] The backup place was not saved. Run deploy\set-backup-folder.bat later.
) else (
  echo Skipped. Run deploy\set-backup-folder.bat later to set it.
)
echo.
echo Making the desktop shortcuts...
set "TILLURL=http://127.0.0.1:3000/?useServer=1&register=!REGID!"
powershell -NoProfile -ExecutionPolicy Bypass -File "!APPDIR!\deploy\make-shortcut.ps1" -Name "POS Server" -Target "!APPDIR!\deploy\trial-start-server.bat" -WorkDir "!APPDIR!" -Icon "!APPDIR!\icon.ico"
powershell -NoProfile -ExecutionPolicy Bypass -File "!APPDIR!\deploy\make-till-shortcut.ps1" -Url "!TILLURL!" -Icon "!APPDIR!\icon.ico"
echo.
echo Starting the server in its own window.
echo Leave that window open while the shop is trading.
start "POS Server - leave this window open" "!APPDIR!\deploy\trial-start-server.bat"
echo Waiting for it to start...
timeout /t 7 /nobreak >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "!APPDIR!\deploy\check-server.ps1" -Address 127.0.0.1
if errorlevel 1 (
  echo [X] The server did not answer yet. Look at the POS Server window for a message.
  echo     If it says the port is already in use, the server is already running.
) else (
  echo [OK] The server is running.
)
echo.
echo ================================================================
echo   Done. This computer is ready.
echo ================================================================
echo.
echo   Desktop shortcut  POS Server  starts the server again.
echo   Desktop shortcut  POS Till    opens the till.
echo.
echo   The other computers use one of these addresses. Run SETUP.bat there
echo   and choose 2. Try the first one, then the second if it does not work.
call :listaddr
call :saveaddr
echo.
start "" "!TILLURL!"
pause
goto menu

:extra
cls
echo ================================================================
echo   EXTRA till setup
echo ================================================================
echo.
echo You need the MAIN computer's address.
echo On the main computer, run SETUP.bat and choose 3 to see it.
echo It looks like  192.168.1.20  or it is a computer name.
echo.
set "ADDR="
set "ADDRFILE=!APPDIR!\deploy\server-addresses.txt"
if not exist "!ADDRFILE!" goto typeaddr
echo Addresses saved by the main computer. Checking which one answers...
echo.
set /a N=0
for /f "usebackq delims=" %%L in ("!ADDRFILE!") do (
  set /a N+=1
  set "A!N!=%%L"
  powershell -NoProfile -ExecutionPolicy Bypass -File "!APPDIR!\deploy\check-server.ps1" -Address "%%L" >nul 2>&1
  if errorlevel 1 (echo     !N!   %%L      no answer) else (echo     !N!   %%L      ANSWERS - use this one)
)
echo     M   Type an address myself
echo.
set "PICK="
set /p "PICK=Type the number of the address to use: "
if /i "!PICK!"=="M" goto typeaddr
if "!PICK!"=="" goto typeaddr
for %%P in (!PICK!) do if defined A%%P set "ADDR=!A%%P!"
if defined ADDR goto gotaddr
echo That number is not in the list.
:typeaddr
set /p "ADDR=Type the main computer's address: "
:gotaddr
if "!ADDR!"=="" goto menu
set "ADDR=!ADDR:http://=!"
set "ADDR=!ADDR:/=!"
set "ADDR=!ADDR::3000=!"
set "ADDR=!ADDR: =!"
echo.
set "TILLNO=2"
set /p "TILLNO=Which till is this computer? Type 2 for the second, 3 for the third, up to 9. Press Enter for 2: "
echo !TILLNO!| findstr /r "^[2-9]$" >nul
if errorlevel 1 (
  echo Please type a single number from 2 to 9.
  pause
  goto extra
)
set "REGID=REG-0!TILLNO!"
echo.
echo This computer will be the Register ID  !REGID!
echo Checking that the main computer answers...
powershell -NoProfile -ExecutionPolicy Bypass -File "!APPDIR!\deploy\check-server.ps1" -Address "!ADDR!"
if errorlevel 1 (
  echo.
  echo [X] Could not reach the POS server at  !ADDR!
  echo     On the main computer the POS Server window must be open.
  echo     Both computers must be on the same Wi-Fi or network.
  echo     On the main computer, Windows must call the network Private:
  echo     Settings, Network and Internet, your network, Network profile type.
  echo.
  pause
  goto menu
)
echo [OK] Connected to the main computer.
set "TILLURL=http://!ADDR!:3000/?useServer=1&register=!REGID!"
powershell -NoProfile -ExecutionPolicy Bypass -File "!APPDIR!\deploy\make-till-shortcut.ps1" -Url "!TILLURL!" -Icon "!APPDIR!\icon.ico"
echo.
echo ================================================================
echo   Done. A shortcut called POS Till is on the desktop.
echo ================================================================
echo.
start "" "!TILLURL!"
pause
goto menu

:showaddr
cls
echo ================================================================
echo   Addresses for the other computers
echo ================================================================
echo.
echo On each extra till run SETUP.bat, choose 2, and type one of these.
echo Try the first number, then the other if it does not work:
echo.
call :listaddr
call :saveaddr
echo.
echo For a longer trial, ask whoever looks after the router to give this
echo computer a fixed address, so the number never changes.
echo.
pause
goto menu

:listaddr
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4" ^| findstr /v /c:"169.254."') do (
  for /f "tokens=* delims= " %%b in ("%%a") do echo         %%b
)
echo         %COMPUTERNAME%
exit /b 0

:saveaddr
rem Saves this computer's addresses so each extra till can show them as a list to pick from.
> "!APPDIR!\deploy\server-addresses.txt" (
  for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4" ^| findstr /v /c:"169.254."') do (
    for /f "tokens=* delims= " %%b in ("%%a") do echo %%b
  )
  echo %COMPUTERNAME%
)
echo   (The addresses are saved in the deploy folder. Copy this whole folder to each extra till, then run SETUP.bat there.)
exit /b 0

:needNode
where node >nul 2>&1
if errorlevel 1 goto nodeMissing
node -e "require('node:sqlite')" >nul 2>&1
if errorlevel 1 goto nodeOld
exit /b 0

:nodeMissing
echo Node.js is not installed on this computer. It is the free program that runs the POS server.
goto nodeInstall

:nodeOld
echo The Node.js on this computer is too old. The POS needs version 22 or newer.
goto nodeInstall

:nodeInstall
echo.
where winget >nul 2>&1
if errorlevel 1 goto nodeManual
set "yn="
set /p "yn=Install the right version now with Windows' own installer? Type Y for yes: "
if /i not "!yn!"=="Y" goto nodeManual
winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
echo.
echo When that has finished, CLOSE this window and double-click SETUP.bat again.
pause
exit /b 1

:nodeManual
echo Please install Node.js, the LTS version, from https://nodejs.org and accept the defaults.
echo Then close this window and double-click SETUP.bat again.
start "" https://nodejs.org
pause
exit /b 1
