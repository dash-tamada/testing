# Stops the TestPilot server started from this folder.
param([switch]$Quiet)
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -like "*$dir*next*start*" }
foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
if (-not $Quiet) {
  Add-Type -AssemblyName PresentationFramework
  $msg = "TestPilot is not running."
  if ($procs) { $msg = "TestPilot stopped." }
  [System.Windows.MessageBox]::Show($msg, "TestPilot") | Out-Null
}
