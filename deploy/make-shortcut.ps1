# Makes a shortcut on the desktop.
param(
  [string]$Name,
  [string]$Target,
  [string]$Arguments = "",
  [string]$WorkDir = "",
  [string]$Icon = ""
)
. (Join-Path $PSScriptRoot "icon-helper.ps1")
$Icon = Get-PosIcon $Icon
$desktop = [Environment]::GetFolderPath("Desktop")
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut((Join-Path $desktop ($Name + ".lnk")))
$link.TargetPath = $Target
if ($Arguments) { $link.Arguments = $Arguments }
if ($WorkDir) { $link.WorkingDirectory = $WorkDir }
$link.IconLocation = "$Icon,0"
$link.Save()
Write-Host ("[OK] Shortcut made on the desktop: " + $Name)
Update-IconCache
