# Makes this PC's "POS Till" desktop icon match the store name saved on the shop server.
# Run it after the store is renamed (double-click update-icon.bat). It does not need Node.js and is safe to repeat.
. (Join-Path $PSScriptRoot "icon-helper.ps1")
$shell = New-Object -ComObject WScript.Shell
$done = 0
foreach ($d in @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("CommonDesktopDirectory"))) {
  $lnk = Join-Path $d "POS Till.lnk"
  if (-not (Test-Path $lnk)) { continue }
  $link = $shell.CreateShortcut($lnk)
  if ($link.Arguments -notmatch '--app=(https?://[^/\s?]+)') { Write-Host ("Skipped (not a till shortcut): " + $lnk); continue }
  $server = $Matches[1]
  try {
    $brand = Invoke-RestMethod -Uri ($server + "/api/brand") -TimeoutSec 6 -ErrorAction Stop
  } catch {
    Write-Host ("[X] Could not reach the shop server at " + $server + ". Is the main computer on? " + $_.Exception.Message)
    continue
  }
  if (-not $brand.name) { Write-Host "[!] No store name is saved yet. Type it in the till under Settings, Store name, then run this again."; continue }
  $icon = New-BrandIcon -Initials $brand.initials
  if (-not $icon) { Write-Host "[X] Could not draw the icon on this PC."; continue }
  try {
    $link.IconLocation = $icon + ",0"
    $link.Save()
    Write-Host ("[OK] " + $lnk + "  now shows  " + $brand.initials + "   (" + $brand.name + ")")
    $done++
  } catch {
    Write-Host ("[X] Could not change " + $lnk + ": " + $_.Exception.Message + "  (for the all-users icon, run this as administrator)")
  }
}
if ($done -eq 0) { Write-Host "No icon was changed. If the icon is on the desktop of another user, run this while signed in as that user." }
Update-IconCache
