# Shop POS - one-step install for a new store.
# Double-click INSTALL-STORE.bat in the main folder.
#
#   MAIN computer : installs Node.js if needed, copies the POS to C:\POS, loads your shop data (optional),
#                   sets the backup place (optional), makes the server start by itself whenever the PC is on,
#                   starts it, makes the till icon and shows the addresses the other registers need.
#   EXTRA register: finds the main computer, asks which register number this is, and makes the till icon.
#
# No restart is needed. Everything it does is written to a log file whose path is shown at the end.
param([string]$Role = "")

$ErrorActionPreference = "Continue"
$script:Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:AppDir = Split-Path -Parent $script:Here
$script:StartDir = $script:AppDir
$script:Relaunched = $false
$script:ImportedOk = $false
. (Join-Path $script:Here "demo-shops.ps1")
$script:StoreInitials = ""
$LogFile = Join-Path $env:TEMP ("pos-install-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".txt")
try { Start-Transcript -Path $LogFile -Force | Out-Null } catch { }

function Ok($msg)   { Write-Host ("[OK] " + $msg) -ForegroundColor Green }
function Warn($msg) { Write-Host ("[!]  " + $msg) -ForegroundColor Yellow }
function Bad($msg)  { Write-Host ("[X]  " + $msg) -ForegroundColor Red }
function Stop-Install($msg) { Bad $msg; throw "STOP" }

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-Server($address) {
  try {
    $r = Invoke-WebRequest -Uri ("http://" + $address + ":3000/api/health") -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
    return ($r.StatusCode -eq 200 -and $r.Content -match '"status"\s*:\s*"ok"')
  } catch { return $false }
}

function Test-NodeReady {
  $p = Join-Path $env:ProgramFiles "nodejs"
  if ((Test-Path (Join-Path $p "node.exe")) -and ($env:Path -notlike ("*" + $p + "*"))) { $env:Path = $p + ";" + $env:Path }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
  & node -e "require('node:sqlite')" *> $null
  return ($LASTEXITCODE -eq 0)
}

function Install-Node {
  $dirs = @($script:AppDir, $script:Here, (Join-Path $env:USERPROFILE "Downloads"), (Join-Path $env:PUBLIC "Downloads"))
  Get-ChildItem -Path "C:\Users" -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    $dirs += (Join-Path $_.FullName "Downloads")
    $dirs += (Join-Path $_.FullName "Desktop")
  }
  $dirs = @($dirs | Where-Object { $_ -and (Test-Path $_) })
  $msi = Get-ChildItem -Path $dirs -Filter "node-v*.msi" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($msi) {
    Write-Host ("Installing Node.js from " + $msi.FullName + " (about a minute)...")
    $proc = Start-Process -FilePath "msiexec.exe" -ArgumentList ("/i `"" + $msi.FullName + "`" /qn /norestart") -Wait -PassThru
    if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) { Warn ("The Node.js installer returned code " + $proc.ExitCode + ".") }
  } elseif (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host "No Node.js installer file found, so downloading it (needs the internet)..."
    & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
  } else {
    Start-Process "https://nodejs.org"
    Stop-Install "Node.js is needed. Download the Windows Installer (.msi, LTS) from nodejs.org, save it in the POS folder or in Downloads, then run INSTALL-STORE.bat again."
  }
}

function Get-ServerAddresses {
  $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "169.254.*" -and $_.IPAddress -ne "127.0.0.1" } |
    ForEach-Object { $_.IPAddress })
  # Shop-network addresses (192.168.x.x, 10.x.x.x, 172.16-31.x.x) first. VPN-style addresses such as Tailscale's 100.x.x.x
  # only work while that VPN is running on both computers, so they go last.
  $lan = @($ips | Where-Object { $_ -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)' })
  $other = @($ips | Where-Object { $lan -notcontains $_ })
  return @($lan + $other + $env:COMPUTERNAME)
}

# Finds Faith Ave backup files in the usual places (this folder, Downloads, Desktop, Documents, OneDrive, C:\POS-Data,
# and the main folders of every drive such as a USB stick). Newest first.
function Find-BackupFiles {
  $dirs = New-Object System.Collections.ArrayList
  foreach ($d in @($script:StartDir, $script:AppDir, $script:Here, "C:\POS-Data")) { [void]$dirs.Add($d) }
  Get-ChildItem -Path "C:\Users" -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    foreach ($sub in @("Downloads", "Desktop", "Documents", "OneDrive\Desktop", "OneDrive\Documents")) { [void]$dirs.Add((Join-Path $_.FullName $sub)) }
  }
  Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue | ForEach-Object {
    $root = $_.Root
    [void]$dirs.Add($root)
    Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'POS|backup' } | ForEach-Object { [void]$dirs.Add($_.FullName) }
  }
  $found = @()
  foreach ($d in @($dirs | Select-Object -Unique)) {
    if (-not $d -or -not (Test-Path $d)) { continue }
    $found += @(Get-ChildItem -Path $d -Filter "pos-backup-*.json" -File -ErrorAction SilentlyContinue)
    $found += @(Get-ChildItem -Path $d -Filter "pos-data.json" -File -ErrorAction SilentlyContinue)
  }
  return @($found | Sort-Object FullName -Unique | Sort-Object LastWriteTime -Descending | Select-Object -First 8)
}

# Asks which backup to load. Dragging a file into this window does NOT work (this window runs as administrator
# and Windows blocks drag and drop into it), so offer a list, a Browse window, or typing the path.
# Returns a file path, "DEMO", or "" for an empty start.
function Select-BackupFile {
  $list = @(Find-BackupFiles)
  while ($true) {
    Write-Host ""
    Write-Host "Load your shop's items and customers from a Faith Ave backup?"
    if ($list.Count -gt 0) {
      Write-Host "Backups found on this PC (newest first):"
      for ($i = 0; $i -lt $list.Count; $i++) {
        $f = $list[$i]
        Write-Host ("  " + ($i + 1) + "   " + $f.LastWriteTime.ToString("d MMM yyyy h:mm tt") + "   " + [math]::Round($f.Length / 1KB) + " KB   " + $f.FullName)
      }
    } else {
      Write-Host "No backup file was found automatically."
    }
    Write-Host "  B       Browse: opens a window so you can pick the file"
    Write-Host "  T       Type or paste the full path of the file"
    Write-Host "  D       A FAKE demo shop (grocery, food products, kitchen store, hardware: for practice only)"
    Write-Host "  Enter   Start with an empty shop"
    $a = (Read-Host "Your choice").Trim().Trim('"')
    if ($a -eq "") { return "" }
    if ($a -match '^[Dd]$') {
      $demo = Select-DemoShop $script:AppDir
      if ($demo) { return $demo }
      continue
    }
    if ($a -match '^[Bb]$') {
      try {
        Add-Type -AssemblyName System.Windows.Forms
        $dlg = New-Object System.Windows.Forms.OpenFileDialog
        $dlg.Title = "Pick your Faith Ave backup file"
        $dlg.Filter = "POS backup (*.json)|*.json|All files (*.*)|*.*"
        $dl = Join-Path ([Environment]::GetFolderPath("UserProfile")) "Downloads"
        if (Test-Path $dl) { $dlg.InitialDirectory = $dl }
        $owner = New-Object System.Windows.Forms.Form
        $owner.TopMost = $true
        Write-Host "A window is opening. If you do not see it, look in the taskbar."
        $res = $dlg.ShowDialog($owner)
        $owner.Dispose()
        if ($res -eq [System.Windows.Forms.DialogResult]::OK) { return $dlg.FileName }
      } catch { Warn "Could not open the file window. Use T to type the path instead." }
      continue
    }
    if ($a -match '^[Tt]$') {
      $p = (Read-Host "Full path of the backup file, for example C:\Users\Shop\Downloads\pos-backup-2026-11-20.json").Trim().Trim('"')
      if ($p -and (Test-Path $p -PathType Leaf)) { return $p }
      Warn "That file was not found. Check the path and try again."
      continue
    }
    if ($a -match '^\d+$') {
      $n = [int]$a
      if ($n -ge 1 -and $n -le $list.Count) { return $list[$n - 1].FullName }
    }
    if (Test-Path $a -PathType Leaf) { return $a }
    Warn "I did not understand that. Type a number from the list, B, T, D, or press Enter."
  }
}

# How many items, sales, customers and staff are in a shop database? Returns "0 0 0 0" style text, or $null if it cannot tell.
function Get-DataCounts($dbFile) {
  $js = "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});const n=t=>db.prepare('SELECT COUNT(*) c FROM '+t).get().c;console.log([n('products'),n('sales'),n('customers'),n('staff')].join(' '));"
  try {
    $out = & node -e $js $dbFile 2>$null
    $text = (@($out) | Select-Object -Last 1)
    if ($LASTEXITCODE -eq 0 -and $text -match '^\d+ \d+ \d+ \d+$') { return $text }
  } catch { }
  return $null
}

# ------------------------------------------------------------------ MAIN computer
function Install-Main {
  if (-not (Test-Admin)) {
    Write-Host "Windows will now ask for permission to make changes. Click Yes."
    $argList = "-NoProfile -ExecutionPolicy Bypass -File `"" + $PSCommandPath + "`" -Role main"
    Start-Process -FilePath "powershell.exe" -ArgumentList $argList -Verb RunAs
    $script:Relaunched = $true
    throw "RELAUNCHED"
  }

  Write-Host ""
  Write-Host "=== Step 1 of 7: put the POS in C:\POS ==="
  $target = "C:\POS"
  if ($script:AppDir.TrimEnd("\") -ine $target) {
    Write-Host ("Copying the POS to " + $target + " (shop data already there is never overwritten)...")
    & robocopy.exe $script:AppDir $target /E /XD data node_modules .git /XF *.log /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { Stop-Install ("Could not copy the POS to " + $target + ".") }
    $script:AppDir = $target
    $script:Here = Join-Path $target "deploy"
    Ok ("The POS is in " + $target + ". You can delete the folder you started from when everything works.")
  } else {
    Ok "The POS is already in C:\POS."
  }

  Write-Host ""
  Write-Host "=== Step 2 of 7: Node.js (the program that runs the POS server) ==="
  if (-not (Test-NodeReady)) {
    Install-Node
    if (-not (Test-NodeReady)) { Stop-Install "Node.js still is not working. Try restarting the PC and run INSTALL-STORE.bat again." }
  }
  Ok ("Node.js " + (& node --version) + " is ready.")

  Write-Host ""
  Write-Host "=== Step 3 of 7: your shop data ==="
  Stop-ScheduledTask -TaskName "Shop POS Server" -ErrorAction SilentlyContinue
  Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    $owner = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
    if ($owner -and $owner.ProcessName -eq "node") {
      Warn "An older POS server is still running (a trial window?). Stopping it so the new one can start."
      Stop-Process -Id $owner.Id -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 2
    }
  }
  $dataDb = Join-Path $script:AppDir "data\pos.db"
  $hasData = $false
  if (Test-Path $dataDb) {
    $counts = Get-DataCounts $dataDb
    if ($counts -ne "0 0 0 0") {
      $hasData = $true
    } else {
      Warn "This PC has an EMPTY shop database (left by an earlier try). Setting it aside so your backup can be loaded."
      $aside = Join-Path $script:AppDir ("data\empty-database-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
      New-Item -ItemType Directory -Path $aside -Force | Out-Null
      foreach ($f in @("pos.db", "pos.db-wal", "pos.db-shm")) {
        $fp = Join-Path $script:AppDir ("data\" + $f)
        if (Test-Path $fp) { Move-Item -Path $fp -Destination $aside -Force }
      }
    }
  }
  if ($hasData) {
    Ok "This PC already has shop data. Keeping it."
  } else {
    $choice = Select-BackupFile
    $file = ""
    if ($choice) { $file = $choice }
    if ($file) {
      if (-not (Test-Path $file)) {
        Warn "That file was not found, so nothing was loaded. You can load it later with:  node server\import.js yourfile.json"
      } else {
        Push-Location $script:AppDir
        & node (Join-Path $script:AppDir "server\import.js") $file
        $code = $LASTEXITCODE
        Pop-Location
        if ($code -eq 0) { $script:ImportedOk = $true; Ok "Your data was loaded. Check the counts above." }
        else { Warn "The data was not loaded (see the message above). Nothing half-loaded is kept. Fix the file and import it later." }
      }
    }
  }

  Write-Host ""
  Write-Host "=== Step 4 of 7: the store's name ==="
  Write-Host "The name shows on the till, on every receipt and in the desktop icon (for example KTAR Hardware gives KH)."
  $current = ""
  try {
    $j = (& node (Join-Path $script:AppDir "server\shop-name.js")) | Select-Object -Last 1 | ConvertFrom-Json
    $current = [string]$j.name
  } catch { }
  $prompt = "Store name"
  if ($current) {
    Write-Host ("The name saved so far is: " + $current)
    $prompt = "Store name (press Enter to keep " + $current + ")"
  }
  $typed = (Read-Host $prompt).Trim()
  if ($typed -and $typed -ne $current) {
    & node (Join-Path $script:AppDir "server\shop-name.js") $typed | Out-Null
    if ($LASTEXITCODE -ne 0) { Warn "The name was not saved. Type it in the till under Settings, Store name, later." }
  }
  try {
    $final = (& node (Join-Path $script:AppDir "server\shop-name.js")) | Select-Object -Last 1 | ConvertFrom-Json
    if ($final -and $final.name) {
      $script:StoreInitials = [string]$final.initials
      Ok ("Store name: " + $final.name + "   desktop icon: " + $final.initials)
    } else {
      Warn "No store name yet, so the desktop icon will be the plain POS picture. Set the name in the till, then run deploy\update-icon.bat."
    }
  } catch { Warn "Could not read the store name." }

  Write-Host ""
  Write-Host "=== Step 5 of 7: backup copy ==="
  Write-Host "The POS saves to this PC after every change. For safety it should ALSO copy to a different place:"
  Write-Host "a USB stick or a second drive (not OneDrive or Google Drive). Plug the USB stick in now."
  $bk = (Read-Host "Backup folder, for example E:\POS-Backup (press Enter to skip for now)").Trim().Trim('"')
  if ($bk) {
    Push-Location $script:AppDir
    & node (Join-Path $script:AppDir "server\set-backup.js") $bk
    $code = $LASTEXITCODE
    Pop-Location
    if ($code -ne 0) { Warn "The backup place was not saved. Run deploy\set-backup-folder.bat later." }
  } else {
    Warn "No backup copy set. Run deploy\set-backup-folder.bat soon: backups on this PC alone are not enough."
  }

  Write-Host ""
  Write-Host "=== Step 6 of 7: start by itself, and start now ==="
  $startBat = Join-Path $script:Here "start-pos.bat"
  try {
    $action = New-ScheduledTaskAction -Execute $startBat
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName "Shop POS Server" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null
    Ok "The server will now start by itself whenever this PC turns on, with no time limit."
  } catch {
    Stop-Install ("Could not create the start-up task: " + $_.Exception.Message)
  }
  try {
    Remove-NetFirewallRule -DisplayName "Shop POS (port 3000)" -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName "Shop POS (port 3000)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private,Domain -ErrorAction Stop | Out-Null
    Ok "Port 3000 is open for the other registers on the shop network."
  } catch { Warn ("Could not open the firewall for the other registers: " + $_.Exception.Message) }
  try {
    $pub = @(Get-NetConnectionProfile -ErrorAction Stop | Where-Object { $_.NetworkCategory -eq "Public" })
    if ($pub.Count -gt 0) {
      $pub | Set-NetConnectionProfile -NetworkCategory Private -ErrorAction Stop
      Ok "The shop network was set to Private so the other registers can connect."
    }
  } catch { Warn "Could not change the network to Private. If a register cannot connect: Windows Settings, Network, your network, Network profile type, Private." }
  & powercfg /change standby-timeout-ac 0
  & powercfg /change hibernate-timeout-ac 0
  Ok "The PC will not go to sleep while plugged in."

  Write-Host "Starting the server..."
  Start-ScheduledTask -TaskName "Shop POS Server"
  $up = $false
  for ($i = 0; $i -lt 45; $i++) {
    if (Test-Server "127.0.0.1") { $up = $true; break }
    Start-Sleep -Seconds 1
  }
  if ($up) {
    Ok "The server is running."
    try {
      $h = (Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/health" -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop).Content | ConvertFrom-Json
      if ($h.items -gt 0) { Ok ("The server holds " + $h.items + " items.") }
      elseif ($script:ImportedOk) { Warn "You loaded a backup, but the running server shows 0 items. Run deploy\find-data.bat to see why." }
      else { Write-Host "The server has no items yet (an empty start)." }
    } catch { }
  } else {
    Bad "The server did not answer within 45 seconds."
    $logPath = Join-Path $script:AppDir "data\server.log"
    if (Test-Path $logPath) { Write-Host "Last lines of data\server.log:"; Get-Content $logPath -Tail 12 }
    Stop-Install "Fix the problem above, then run INSTALL-STORE.bat again (it is safe to repeat)."
  }

  Write-Host ""
  Write-Host "=== Step 7 of 7: till icon and addresses ==="
  try {
    $url = "http://127.0.0.1:3000/?useServer=1&register=REG-01"
    & (Join-Path $script:Here "make-till-shortcut.ps1") -Url $url -Icon (Join-Path $script:AppDir "icon.ico") -AllUsers -Initials $script:StoreInitials
  } catch { Warn ("Could not make the desktop icon: " + $_.Exception.Message) }
  $addresses = Get-ServerAddresses
  Set-Content -Path (Join-Path $script:Here "server-addresses.txt") -Value $addresses -Encoding ASCII

  $info = @()
  $info += "SHOP POS - SERVER INFORMATION"
  $info += ""
  $info += "This is the MAIN computer. Its till is REG-01."
  $info += "Other registers connect to one of these addresses (port 3000):"
  foreach ($a in $addresses) { $info += ("    http://" + $a + ":3000") }
  $info += ""
  $info += "To set up another register: copy this whole C:\POS folder to it (USB stick),"
  $info += "double-click INSTALL-STORE.bat there and choose 2. It finds this PC by itself."
  $info += "Tip: ask whoever looks after the router to reserve the first address for this PC."
  $info += "Check on the server any time: deploy\check-autostart.bat (right-click, Run as administrator)."
  Set-Content -Path (Join-Path $script:AppDir "SERVER-INFO.txt") -Value $info -Encoding ASCII

  Write-Host ""
  Write-Host "================================================================" -ForegroundColor Green
  Write-Host "  The MAIN computer is ready." -ForegroundColor Green
  Write-Host "================================================================" -ForegroundColor Green
  $info | ForEach-Object { Write-Host $_ }
  Write-Host ""
  Write-Host "Open the 'POS Till' icon on the desktop. The first time, fill in the shop details (name, address, VAT number)."
  Write-Host "These notes are saved in C:\POS\SERVER-INFO.txt"
  Start-Process "http://127.0.0.1:3000/?useServer=1&register=REG-01"
}

# ------------------------------------------------------------------ EXTRA register
function Install-Extra {
  Write-Host ""
  $addrFile = Join-Path $script:Here "server-addresses.txt"
  $addr = ""
  $cands = @()
  if (Test-Path $addrFile) { $cands = @(Get-Content $addrFile | Where-Object { $_ -and $_.Trim() }) }
  if ($cands.Count -gt 0) {
    Write-Host "Looking for the main computer..."
    foreach ($a in $cands) {
      if (Test-Server $a.Trim()) { $addr = $a.Trim(); Ok ("The main computer answers at " + $addr); break }
      else { Write-Host ("    " + $a + "   no answer") }
    }
  }
  if (-not $addr) {
    Warn "Could not find the main computer by itself."
    Write-Host "On the main computer, open C:\POS\SERVER-INFO.txt to see its address (like 192.168.1.20)."
    $typed = (Read-Host "Type the main computer's address (or press Enter to stop)").Trim()
    $typed = $typed -replace '^https?://', '' -replace '/.*$', '' -replace ':3000$', ''
    if (-not $typed) { Stop-Install "No address given." }
    if (Test-Server $typed) { $addr = $typed; Ok ("The main computer answers at " + $addr) }
    else {
      Warn "Nothing answered at that address. Check: the main PC is on, both PCs are on the same Wi-Fi or network."
      $go = Read-Host "Make the icon anyway? Type Y for yes, anything else to stop"
      if ($go -notmatch '^[Yy]') { Stop-Install "Stopped. Fix the connection and run INSTALL-STORE.bat again." }
      $addr = $typed
    }
  }

  $n = ""
  while ($n -notmatch '^[2-9]$') {
    $n = (Read-Host "Which register is this? Type 2 for the second, 3 for the third, up to 9 (each must be different)").Trim()
  }
  $reg = "REG-0" + $n
  $url = "http://" + $addr + ":3000/?useServer=1&register=" + $reg
  $ini = ""
  try {
    $brand = Invoke-RestMethod -Uri ("http://" + $addr + ":3000/api/brand") -TimeoutSec 6 -ErrorAction Stop
    if ($brand.name) { $ini = [string]$brand.initials; Ok ("Store: " + $brand.name + "   desktop icon: " + $ini) }
  } catch { }
  try {
    & (Join-Path $script:Here "make-till-shortcut.ps1") -Url $url -Icon (Join-Path $script:AppDir "icon.ico") -Initials $ini
  } catch { Warn ("Could not make the desktop icon: " + $_.Exception.Message) }

  Write-Host ""
  Write-Host "================================================================" -ForegroundColor Green
  Write-Host ("  This register is " + $reg + " and is ready.") -ForegroundColor Green
  Write-Host "================================================================" -ForegroundColor Green
  Write-Host "Use the 'POS Till' icon on the desktop. Receipts print straight to this PC's default printer."
  Write-Host "If this register has a receipt printer and cash drawer, see drawer-helper\SETUP.txt."
  Start-Process $url
}

# ------------------------------------------------------------------ run
try {
  Write-Host ""
  Write-Host "================================================================"
  Write-Host "  Shop POS - install"
  Write-Host "================================================================"
  if ($Role -eq "") {
    Write-Host ""
    Write-Host "Which computer is this?"
    Write-Host "  1   The MAIN computer (stays on all day and holds the shop data)"
    Write-Host "  2   An EXTRA register (a second or third till)"
    $c = (Read-Host "Type 1 or 2").Trim()
    if ($c -eq "1") { $Role = "main" } elseif ($c -eq "2") { $Role = "extra" } else { Stop-Install "Please run it again and type 1 or 2." }
  }
  if ($Role -eq "main") { Install-Main } else { Install-Extra }
} catch {
  $m = $_.Exception.Message
  if ($m -ne "STOP" -and $m -ne "RELAUNCHED") { Bad ("Something went wrong: " + $m) }
  if ($m -ne "RELAUNCHED") {
    Write-Host ""
    Write-Host ("The install did not finish. Running it again is safe. A log of what happened: " + $LogFile)
  }
} finally {
  try { Stop-Transcript | Out-Null } catch { }
  if (-not $script:Relaunched) {
    Write-Host ""
    Read-Host "Press Enter to close this window" | Out-Null
  }
}
