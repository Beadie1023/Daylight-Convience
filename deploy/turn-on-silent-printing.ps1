# Turns on silent printing (no print window) in the till shortcut(s) already on this PC's desktop.
# It only changes shortcuts that open a web address in their own Chrome/Edge window (the "POS Till" icon).
$desktop = [Environment]::GetFolderPath("Desktop")
$shell = New-Object -ComObject WScript.Shell
$found = 0
Get-ChildItem -Path $desktop -Filter *.lnk | ForEach-Object {
  $link = $shell.CreateShortcut($_.FullName)
  if (($link.TargetPath -match "chrome\.exe|msedge\.exe") -and ($link.Arguments -match "--app=http")) {
    $found++
    if ($link.Arguments -match "--kiosk-printing") {
      Write-Host ("Already on: " + $_.Name)
    } else {
      $link.Arguments = "--kiosk-printing " + $link.Arguments
      $link.Save()
      Write-Host ("[OK] Silent printing turned on: " + $_.Name)
    }
  }
}
if ($found -eq 0) { Write-Host "No till shortcut found on this desktop. Run SETUP.bat, or add --kiosk-printing in front of --app in the shortcut's Target." }
