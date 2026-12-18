# Switches this PC to a FAKE demo shop (grocery, food products, kitchen store, hardware).
# Double-click LOAD-DEMO.bat in the POS folder to run it.
#
# What it does, in order:
#   1. shows the demo shops and asks which one
#   2. asks you to type DEMO to confirm (it replaces what the shop shows right now)
#   3. stops the POS server
#   4. SETS ASIDE the current shop data in data\before-demo-<date and time>. Nothing is deleted.
#   5. loads the demo shop into a fresh database
#   6. starts the server again
# If loading the demo fails, the data that was set aside is put straight back.
# To go back to your real data later: stop the server, move the files out of data\before-demo-... back into data\
# (replacing pos.db), start the server.

$ErrorActionPreference = "Continue"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir = Split-Path -Parent $Here
. (Join-Path $Here "demo-shops.ps1")

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Ok($msg)   { Write-Host ("[OK] " + $msg) -ForegroundColor Green }
function Warn($msg) { Write-Host ("[!]  " + $msg) -ForegroundColor Yellow }
function Bad($msg)  { Write-Host ("[X]  " + $msg) -ForegroundColor Red }

if (-not (Test-Admin)) {
  Write-Host "Windows will now ask for permission to make changes. Click Yes."
  Start-Process -FilePath "powershell.exe" -ArgumentList ("-NoProfile -ExecutionPolicy Bypass -File `"" + $PSCommandPath + "`"") -Verb RunAs
  exit
}

try {
  Write-Host ""
  Write-Host "=== Switch this PC to a FAKE demo shop ===" -ForegroundColor Cyan
  Write-Host "This replaces what the shop shows right now with made-up practice items."
  Write-Host "Your current shop data is NOT deleted. It is set aside in the data folder and can be put back."

  $file = Select-DemoShop $AppDir
  if (-not $file) { Write-Host "Nothing was changed."; return }

  Write-Host ""
  Write-Host ("You chose: " + (Split-Path -Leaf $file))
  $typed = (Read-Host "Type DEMO and press Enter to continue (anything else cancels)").Trim()
  if ($typed -cne "DEMO") { Write-Host "Cancelled. Nothing was changed."; return }

  Write-Host ""
  Write-Host "Stopping the POS server..."
  & schtasks.exe /end /tn "Shop POS Server" 2>&1 | Out-Null
  & taskkill.exe /f /im node.exe 2>&1 | Out-Null
  Start-Sleep -Seconds 2

  $dataDir = Join-Path $AppDir "data"
  $aside = Join-Path $dataDir ("before-demo-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
  $dbNames = @("pos.db", "pos.db-wal", "pos.db-shm")
  $moved = @()
  $hadData = $false
  foreach ($n in $dbNames) { if (Test-Path (Join-Path $dataDir $n)) { $hadData = $true } }
  if ($hadData) {
    New-Item -ItemType Directory -Path $aside -Force | Out-Null
    foreach ($n in $dbNames) {
      $src = Join-Path $dataDir $n
      if (Test-Path $src) {
        try { Move-Item -Path $src -Destination $aside -Force -ErrorAction Stop; $moved += $n }
        catch {
          Bad ("Could not move " + $n + " (is the server still running?). Putting things back. Nothing was changed.")
          foreach ($m in $moved) { Move-Item -Path (Join-Path $aside $m) -Destination $dataDir -Force }
          return
        }
      }
    }
    Ok ("Your current shop data was set aside in: " + $aside)
  }

  Write-Host "Loading the demo shop..."
  Push-Location $AppDir
  & node (Join-Path $AppDir "server\import.js") $file
  $code = $LASTEXITCODE
  Pop-Location

  if ($code -ne 0) {
    Bad "The demo shop was not loaded (see the message above). Putting your data back."
    foreach ($n in $dbNames) { Remove-Item -Path (Join-Path $dataDir $n) -Force -ErrorAction SilentlyContinue }
    foreach ($m in $moved) { Move-Item -Path (Join-Path $aside $m) -Destination $dataDir -Force }
    if ($moved.Count -gt 0) { Ok "Your data is back as it was." }
  } else {
    Ok "The demo shop was loaded."
  }

  Write-Host "Starting the POS server..."
  & schtasks.exe /run /tn "Shop POS Server" 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Warn "Could not start the server automatically. Double-click deploy\start-pos.bat, or restart this PC."
  } else {
    Start-Sleep -Seconds 3
    if ($code -eq 0) { Write-Host "Done. Refresh the till in your browser (press F5) to see the demo shop." -ForegroundColor Green }
  }
} catch {
  Bad ("Something went wrong: " + $_.Exception.Message)
} finally {
  Write-Host ""
  Read-Host "Press Enter to close this window" | Out-Null
}
