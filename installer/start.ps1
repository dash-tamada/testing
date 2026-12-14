# Starts the TestPilot server in the background (if it is not already running) and opens it in the browser.
param([switch]$NoBrowser, [int]$Port = 3100)
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://127.0.0.1:$Port"
function Test-Up { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$url/" | Out-Null; return $true } catch { return [bool]$_.Exception.Response } }
if (-not (Test-Up)) {
  $log = Join-Path $dir "data\server.log"
  New-Item -ItemType Directory -Force (Join-Path $dir "data") | Out-Null
  $next = Join-Path $dir "node_modules\next\dist\bin\next"
  # This PC only, unless team sign-in is on and the owner allowed network access in Settings.
  $listen = "127.0.0.1"
  $team = Join-Path $dir "data\team.json"
  if (Test-Path $team) {
    try { $t = Get-Content $team -Raw | ConvertFrom-Json; if ($t.enabled -and $t.lan) { $listen = "0.0.0.0" } } catch {}
  }
  $env:TESTPILOT_LISTEN = $listen
  Start-Process -FilePath "node" -ArgumentList @("`"$next`"", "start", "-H", $listen, "-p", "$Port") -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  for ($i = 0; $i -lt 60 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Up)) {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show("TestPilot did not start. See $log.err", "TestPilot") | Out-Null
    exit 1
  }
}
if (-not $NoBrowser) { Start-Process $url }
