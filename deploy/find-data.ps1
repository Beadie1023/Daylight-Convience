# Finds out why a register shows no items. Run on the MAIN computer (double-click find-data.bat).
# It shows what the running server says, and every shop database on this PC with its item count,
# then works out which database the server is using and where your items really are.
$ErrorActionPreference = "Continue"

function Get-DataCounts($dbFile) {
  $js = "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});const n=t=>db.prepare('SELECT COUNT(*) c FROM '+t).get().c;console.log([n('products'),n('sales'),n('customers'),n('staff')].join(' '));"
  try {
    $out = & node -e $js $dbFile 2>$null
    $text = (@($out) | Select-Object -Last 1)
    if ($LASTEXITCODE -eq 0 -and $text -match '^\d+ \d+ \d+ \d+$') { return $text }
  } catch { }
  return $null
}

Write-Host ""
Write-Host "=== 1. The server running on this PC ==="
$serverUp = $false
$serverItems = $null
$liveFolder = ""
try {
  $r = Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/health" -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
  $serverUp = $true
  $h = $r.Content | ConvertFrom-Json
  if ($h.items -ne $null) { $serverItems = [int]$h.items }
  if ($h.dataFolder) { $liveFolder = [string]$h.dataFolder }
} catch {
  Write-Host "[X] No server answers on this PC at port 3000. Run deploy\check-autostart.bat as administrator."
}
if ($serverUp -and $serverItems -eq $null) {
  # an older server that cannot report its item count: ask for the item list instead
  try {
    $pr = Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/products" -UseBasicParsing -TimeoutSec 20 -ErrorAction Stop
    $pj = $pr.Content | ConvertFrom-Json
    $serverItems = @($pj.products).Count
  } catch { Write-Host "(The server needs a sign-in to list items, so its item count could not be read.)" }
}
if ($serverUp) {
  Write-Host "The server answers."
  if ($serverItems -ne $null) { Write-Host ("Items the running server holds: " + $serverItems) }
  if ($liveFolder) { Write-Host ("It keeps its data in: " + $liveFolder) }
}
$conn = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
  $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $conn.OwningProcess) -ErrorAction SilentlyContinue
  if ($proc) {
    $par = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $proc.ParentProcessId) -ErrorAction SilentlyContinue
    if ($par -and $par.CommandLine) {
      Write-Host ("Started by: " + $par.CommandLine)
      if (-not $liveFolder -and $par.CommandLine -match '([A-Za-z]:\\[^"]*?)\\deploy\\start-pos\.bat') { $liveFolder = Join-Path $Matches[1] "data" }
    }
  }
}

Write-Host ""
Write-Host "=== 2. Every shop database found on this PC ==="
$found = @()
foreach ($root in @("C:\POS", "C:\Users")) {
  if (Test-Path $root) { $found += @(Get-ChildItem -Path $root -Filter "pos.db" -Recurse -Depth 8 -File -ErrorAction SilentlyContinue) }
}
$dbs = @()
if ($found.Count -eq 0) { Write-Host "None found under C:\POS or C:\Users." }
foreach ($f in $found) {
  $c = Get-DataCounts $f.FullName
  $items = $null
  $label = "could not read"
  if ($c) {
    $p = $c.Split(" ")
    $items = [int]$p[0]
    $label = $p[0] + " items, " + $p[1] + " sales, " + $p[2] + " customers, " + $p[3] + " staff"
  }
  $dbs += [pscustomobject]@{ Path = $f.FullName; Items = $items; Label = $label; Changed = $f.LastWriteTime }
  Write-Host ("  " + $f.FullName + "   " + $label + "   (changed " + $f.LastWriteTime.ToString("d MMM h:mm tt") + ")")
}

Write-Host ""
Write-Host "=== What this means ==="
if (-not $serverUp) {
  Write-Host "The server is not running, so it cannot be checked. Start it with: schtasks /run /tn ""Shop POS Server"""
  Write-Host "(or run deploy\check-autostart.bat as administrator), then run this again."
} else {
  # which database is the server using? Its own report, or the folder that started it, or the one whose item count matches
  $live = ""
  if ($liveFolder) { $live = Join-Path $liveFolder "pos.db" }
  if (-not $live -and $serverItems -ne $null) {
    $match = @($dbs | Where-Object { $_.Items -eq $serverItems })
    if ($match.Count -eq 1) { $live = $match[0].Path }
  }
  $withItems = @($dbs | Where-Object { $_.Items -gt 0 })

  if ($live) { Write-Host ("The server is using: " + $live) } else { Write-Host "Which database the server uses could not be told for sure." }

  if ($serverItems -ne $null -and $serverItems -gt 0) {
    Write-Host ("The server holds " + $serverItems + " items, so every register should show them.")
    Write-Host "If one register still shows none: press Ctrl+F5 on it, and check the address in its icon is this PC's address."
  } elseif ($withItems.Count -gt 0) {
    Write-Host "The server has NO items, but your items are sitting in another copy of the POS:"
    foreach ($w in $withItems) { Write-Host ("    " + $w.Path + "   " + $w.Label) }
    Write-Host ""
    Write-Host "That is why the registers are empty: the items went into a different copy than the one the server runs from."
    if ($live) {
      $liveRoot = Split-Path -Parent (Split-Path -Parent $live)
      Write-Host "Fix, in Command Prompt (load your backup into the copy the server really uses):"
      Write-Host ("    cd /d " + $liveRoot)
      Write-Host "    node server\import.js your-backup-file.json"
    } else {
      Write-Host "Fix: run INSTALL-STORE.bat from the C:\POS folder and choose 1. It stops the old server and loads your backup into C:\POS."
    }
    Write-Host "Afterwards delete the extra copies of the POS folder so this cannot happen again."
  } else {
    Write-Host "No database on this PC has items. The import did not work or was never run."
    Write-Host "Run INSTALL-STORE.bat and choose 1, then pick your backup file."
  }
  if (-not $liveFolder) { Write-Host "(Tip: restart the server after updating the POS files so this check can show its exact folder: schtasks /end /tn ""Shop POS Server"" then schtasks /run /tn ""Shop POS Server"")" }
}
Write-Host ""
