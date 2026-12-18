@echo off
rem Sets the second backup place (USB stick, other drive, or synced folder). Run once.
cd /d "%~dp0.."
echo.
echo Backups are saved on this PC after every change. Choose a DIFFERENT place for the copy:
echo a USB stick, another drive, or a OneDrive / Google Drive folder. Plug the USB stick in first.
echo.
set "BK="
set /p "BK=Folder for the backup copy, for example E:\POS-Backup : "
if "%BK%"=="" (
  echo Nothing entered. Nothing was changed.
  pause
  exit /b 1
)
set "BK=%BK:"=%"
node server\set-backup.js "%BK%"
echo.
pause
