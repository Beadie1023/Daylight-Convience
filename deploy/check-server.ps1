# Exit code 0 if the POS server at the given address answers, 1 if it does not.
param([string]$Address = "127.0.0.1")
try {
  $r = Invoke-WebRequest -Uri ("http://{0}:3000/api/health" -f $Address) -UseBasicParsing -TimeoutSec 6
  if ($r.StatusCode -eq 200 -and $r.Content -match '"status"\s*:\s*"ok"') { exit 0 }
} catch { }
exit 1
