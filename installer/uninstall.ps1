# Removes TestPilot: stops the server, deletes shortcuts and the program files.
# Your reports, database and encrypted test logins (data folder) are kept unless you choose to delete them.
$ErrorActionPreference = "Continue"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host "Uninstall TestPilot from $dir"
$a = Read-Host "Continue? [y/N]"
if ($a -notmatch "^[Yy]") { exit 0 }
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dir "stop.ps1") -Quiet
Remove-Item (Join-Path ([Environment]::GetFolderPath("Desktop")) "TestPilot.lnk") -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath("Programs")) "TestPilot") -Recurse -Force -ErrorAction SilentlyContinue
$deleteData = (Read-Host "Also delete your reports, settings and test logins (data folder and .env.local)? [y/N]") -match "^[Yy]"
Get-ChildItem $dir -Force | Where-Object { $_.Name -ne "uninstall.ps1" -and ($deleteData -or ($_.Name -ne "data" -and $_.Name -ne ".env.local")) } | Remove-Item -Recurse -Force
Remove-Item $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
if ($deleteData) {
  Set-Location $env:TEMP
  Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "Deleted everything."
} else {
  Write-Host "Kept your data in $dir (data folder and .env.local)."
}
Write-Host "TestPilot removed."
Read-Host "Press Enter to close"
