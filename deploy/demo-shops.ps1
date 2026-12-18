# The list of FAKE demo shops, shared by INSTALL-STORE (first install) and LOAD-DEMO (switching later).
# The list comes from demo\demos.json, so adding a demo shop is: put the .json file in the demo folder and add a line there.
# Dot-source this file:  . (Join-Path $PSScriptRoot "demo-shops.ps1")

function Get-DemoShops($appDir) {
  $manifest = Join-Path $appDir "demo\demos.json"
  $shops = @()
  if (Test-Path $manifest) {
    try {
      $rows = @(Get-Content -Raw -Path $manifest | ConvertFrom-Json)
      foreach ($r in $rows) {
        $path = Join-Path $appDir ("demo\" + $r.file)
        if (Test-Path $path) { $shops += [pscustomobject]@{ File = $path; Title = [string]$r.title; About = [string]$r.about } }
      }
    } catch { }
  }
  if ($shops.Count -eq 0) {
    # No manifest (or it could not be read): fall back to whatever demo files are in the folder.
    Get-ChildItem -Path (Join-Path $appDir "demo") -Filter "*.json" -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -ne "demos.json" } |
      ForEach-Object { $shops += [pscustomobject]@{ File = $_.FullName; Title = $_.BaseName; About = "" } }
  }
  return $shops
}

# Shows the demo shops as a numbered list. Returns the chosen file's full path, or "" if the person backs out (Enter).
function Select-DemoShop($appDir) {
  $shops = @(Get-DemoShops $appDir)
  if ($shops.Count -eq 0) {
    Write-Host "No demo shop files were found in the demo folder." -ForegroundColor Yellow
    return ""
  }
  while ($true) {
    Write-Host ""
    Write-Host "FAKE demo shops (made-up items for practice only, no real prices or customers):"
    for ($i = 0; $i -lt $shops.Count; $i++) {
      Write-Host ("  " + ($i + 1) + "   " + $shops[$i].Title)
      if ($shops[$i].About) { Write-Host ("        " + $shops[$i].About) -ForegroundColor DarkGray }
    }
    Write-Host "  Enter   Go back"
    $a = (Read-Host "Which demo shop").Trim()
    if ($a -eq "") { return "" }
    if ($a -match '^\d+$') {
      $n = [int]$a
      if ($n -ge 1 -and $n -le $shops.Count) { return $shops[$n - 1].File }
    }
    Write-Host "Type a number from the list, or press Enter to go back." -ForegroundColor Yellow
  }
}
