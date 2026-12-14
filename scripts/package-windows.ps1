# Builds TestPilot and packages it as dist\TestPilot-Setup-<version>.zip.
# Unzip on any Windows PC and double-click "Install TestPilot.cmd".
# Never packages data\, .env.local, keys or fixtures.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$stage = Join-Path $root "dist\TestPilot-Setup-$version"
$zip = "$stage.zip"
$build = ".next-package"

Write-Host "Building production bundle into $build ..."
$env:TESTPILOT_DIST_DIR = $build
& npx next build
if ($LASTEXITCODE -ne 0) { throw "next build failed" }
Remove-Item Env:TESTPILOT_DIST_DIR

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
$app = Join-Path $stage "app"
New-Item -ItemType Directory -Force $app | Out-Null
# The installed copy runs "next start" from .next, so the build goes there without its cache.
& robocopy $build (Join-Path $app ".next") /E /XD cache /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "copy of build failed" }
foreach ($f in "package.json", "package-lock.json", "next.config.ts", "README.md", ".env.example") { Copy-Item $f $app }
Copy-Item installer\* $stage
Remove-Item $build -Recurse -Force

if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path "$stage\*" -DestinationPath $zip
"{0:N1} MB  {1}" -f ((Get-Item $zip).Length / 1MB), $zip
exit 0
