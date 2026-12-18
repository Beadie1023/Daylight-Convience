# Makes the "POS Till" shortcut on the desktop. It opens the till in its own window using Chrome
# or Edge. If neither is found it makes an ordinary internet shortcut that opens the default browser.
param(
  [string]$Url,
  [string]$Name = "POS Till",
  [string]$Icon = "",
  [switch]$AllUsers,
  [string]$Initials = ""
)
. (Join-Path $PSScriptRoot "icon-helper.ps1")
# With the shop's initials (for example KH) the icon is drawn from them; otherwise (or if drawing fails) the plain POS icon is used.
$drawn = $null
if ($Initials) { $drawn = New-BrandIcon -Initials $Initials }
if ($drawn) { $Icon = $drawn } else { $Icon = Get-PosIcon $Icon }
$desktop = [Environment]::GetFolderPath("Desktop")
if ($AllUsers) { $desktop = [Environment]::GetFolderPath("CommonDesktopDirectory") }
$candidates = @(
  (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
  (Join-Path $env:LocalAppData "Google\Chrome\Application\chrome.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
  (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
)
$browser = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if ($browser) {
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut((Join-Path $desktop ($Name + ".lnk")))
  $link.TargetPath = $browser
  # --kiosk-printing: receipts print straight to the default printer with no print window (it only takes effect when the till window is the first Chrome/Edge window opened)
  $link.Arguments = "--kiosk-printing --app=" + $Url
  $link.IconLocation = "$Icon,0"
  $link.Save()
  Write-Host ("[OK] Shortcut made on the desktop: " + $Name)
} else {
  $path = Join-Path $desktop ($Name + ".url")
  Set-Content -Path $path -Value ("[InternetShortcut]`r`nURL=" + $Url + "`r`nIconFile=" + $Icon + "`r`nIconIndex=0") -Encoding ASCII
  Write-Host ("[OK] Internet shortcut made on the desktop: " + $Name)
}
Remove-OldShortcuts -Name $Name -KeepFolder $desktop
Update-IconCache
