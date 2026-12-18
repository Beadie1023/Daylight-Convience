@echo off
rem Removes the desktop shortcuts made by SETUP.bat and, if you run it as Administrator,
rem the firewall rule. It does not touch the shop's data.
del "%USERPROFILE%\Desktop\POS Server.lnk" >nul 2>&1
del "%USERPROFILE%\Desktop\POS Till.lnk" >nul 2>&1
del "%USERPROFILE%\Desktop\POS Till.url" >nul 2>&1
netsh advfirewall firewall delete rule name="Shop POS (port 3000)" >nul 2>&1
echo The shortcuts are removed. The shop's data in the data folder was not touched.
pause
