# TestPilot installer for Windows (per-user, no admin rights needed).
# Usage: double-click "Install TestPilot.cmd", or:
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-InstallDir <path>] [-NoShortcuts] [-SkipBrowser] [-AllBrowsers] [-Yes]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\TestPilot"),
  [switch]$NoShortcuts,
  [switch]$SkipBrowser,
  [switch]$AllBrowsers,
  [switch]$Yes
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$app = Join-Path $here "app"

function Say($m) { Write-Host "  $m" }
function Step($m) { Write-Host ""; Write-Host "== $m" -ForegroundColor Cyan }
function Ask($q) {
  if ($Yes) { return $true }
  $a = Read-Host "$q [Y/n]"
  return ($a -eq "" -or $a -match "^[Yy]")
}
function Update-PathFromRegistry {
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}
function Get-NodeVersion {
  try { $v = (& node --version) 2>$null; if ($v -match "^v(\d+)\.(\d+)") { return [version]"$($Matches[1]).$($Matches[2])" } } catch {}
  return $null
}

Write-Host ""
Write-Host "TestPilot setup" -ForegroundColor Green
Say "Install folder: $InstallDir"
if (-not (Test-Path (Join-Path $app "package.json"))) { throw "The 'app' folder is missing next to install.ps1. Unzip the whole package first." }

# 1. Node.js 22.13+ (TestPilot uses the built-in node:sqlite)
Step "Checking Node.js"
$nv = Get-NodeVersion
if (-not $nv -or $nv -lt [version]"22.13") {
  if ($nv) { Say "Node.js $nv is too old (need 22.13 or newer)." } else { Say "Node.js is not installed." }
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Ask "Install Node.js LTS with winget now?")) {
    winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
    Update-PathFromRegistry
    $nv = Get-NodeVersion
  }
  if (-not $nv -or $nv -lt [version]"22.13") { throw "Install Node.js 22.13+ (LTS) from https://nodejs.org, then run this installer again." }
}
Say "Node.js $nv OK"

# 2. Git (used to read repos and their history)
Step "Checking Git"
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Say "Git is not installed. TestPilot needs it to scan repositories."
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Ask "Install Git with winget now?")) {
    winget install -e --id Git.Git --accept-source-agreements --accept-package-agreements
    Update-PathFromRegistry
  }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Warning "Git still not found. Install it from https://git-scm.com before scanning." }
} else { Say "Git OK" }

# 3. Stop a running copy, then copy files (keeps data\ and .env.local on upgrade)
Step "Copying files"
$stop = Join-Path $InstallDir "stop.ps1"
if (Test-Path $stop) { & powershell -NoProfile -ExecutionPolicy Bypass -File $stop -Quiet }
New-Item -ItemType Directory -Force $InstallDir | Out-Null
$rc = Start-Process robocopy -ArgumentList @("`"$app`"", "`"$InstallDir`"", "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/XD", "data", "node_modules", "/XF", ".env.local") -NoNewWindow -Wait -PassThru
if ($rc.ExitCode -ge 8) { throw "Copy failed (robocopy exit $($rc.ExitCode))" }
foreach ($f in "start.ps1", "stop.ps1", "uninstall.ps1", "TestPilot.vbs") { Copy-Item (Join-Path $here $f) $InstallDir -Force }
Get-ChildItem $InstallDir -Recurse -File -Include *.ps1, *.vbs, *.cmd | Unblock-File
New-Item -ItemType Directory -Force (Join-Path $InstallDir "data") | Out-Null
$envLocal = Join-Path $InstallDir ".env.local"
if (-not (Test-Path $envLocal)) {
  "# TestPilot settings. See .env.example for every option (GitHub App, Claude, alerts, team sign-in).`r`nTESTPILOT_MAILCATCHER_PORT=1025`r`n" | Set-Content -Encoding ascii $envLocal
}
Say "Files copied"

# 4. Packages
Step "Installing packages (a few minutes)"
Push-Location $InstallDir
try {
  & npm ci --omit=dev --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit $LASTEXITCODE)" }
  # 5. Browsers for live testing
  if (-not $SkipBrowser) {
    Step "Downloading the test browser (Chromium, about 150 MB)"
    $browsers = @("chromium")
    if ($AllBrowsers) { $browsers += @("webkit", "firefox") }
    & npx --no-install playwright install @browsers
    if ($LASTEXITCODE -ne 0) { Write-Warning "Browser download failed. Live tests need it: run 'npx playwright install chromium' in $InstallDir later." }
  }
} finally { Pop-Location }

# 6. Shortcuts
if (-not $NoShortcuts) {
  Step "Creating shortcuts"
  $sh = New-Object -ComObject WScript.Shell
  $menu = Join-Path ([Environment]::GetFolderPath("Programs")) "TestPilot"
  New-Item -ItemType Directory -Force $menu | Out-Null
  $targets = @(
    @{ Path = (Join-Path ([Environment]::GetFolderPath("Desktop")) "TestPilot.lnk"); Args = "`"$InstallDir\TestPilot.vbs`""; Desc = "Start TestPilot" },
    @{ Path = (Join-Path $menu "TestPilot.lnk"); Args = "`"$InstallDir\TestPilot.vbs`""; Desc = "Start TestPilot" },
    @{ Path = (Join-Path $menu "Stop TestPilot.lnk"); Args = "`"$InstallDir\TestPilot.vbs`" stop"; Desc = "Stop the TestPilot server" },
    @{ Path = (Join-Path $menu "Uninstall TestPilot.lnk"); Args = $null; Desc = "Remove TestPilot" }
  )
  foreach ($t in $targets) {
    $l = $sh.CreateShortcut($t.Path)
    if ($t.Args) { $l.TargetPath = "$env:WINDIR\System32\wscript.exe"; $l.Arguments = $t.Args }
    else { $l.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"; $l.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\uninstall.ps1`"" }
    $l.WorkingDirectory = $InstallDir
    $l.Description = $t.Desc
    $l.IconLocation = "$env:WINDIR\System32\shell32.dll,22"
    $l.Save()
  }
  Say "Desktop and Start menu shortcuts created"
}

Write-Host ""
Write-Host "TestPilot is installed." -ForegroundColor Green
Say "Open it from the TestPilot shortcut. It runs at http://127.0.0.1:3100 (this PC only)."
Say "Settings file: $envLocal"
if (-not $NoShortcuts -and (Ask "Start TestPilot now?")) { & wscript.exe "$InstallDir\TestPilot.vbs" }
