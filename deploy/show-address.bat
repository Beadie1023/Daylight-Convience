@echo off
rem Shows the address to type into the other tills' browsers.
echo.
echo On the OTHER tills, open Chrome or Edge and type one of these (the one that works on your network):
echo.
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do (
  for /f "tokens=* delims= " %%b in ("%%a") do echo     http://%%b:3000/?useServer=1
)
echo     http://%COMPUTERNAME%:3000/?useServer=1
echo.
echo Ask whoever looks after the router to give this PC a fixed address, so the number never changes.
echo.
pause
