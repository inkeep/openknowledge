# Wrapper script shipped inside the OpenKnowledge Windows install
# (<INSTDIR>\resources\cli\bin\openknowledge.ps1). PowerShell sibling of openknowledge.cmd for
# hosts that resolve .ps1 ahead of .cmd (or where cmd.exe is unavailable).
# Re-uses the bundled Electron runtime as a Node host via
# ELECTRON_RUN_AS_NODE=1 - no separate Node install required.

$installDir = Resolve-Path (Join-Path $PSScriptRoot '..\..\..')
$electron = @('OpenKnowledge.exe', 'OpenKnowledge Beta.exe', 'OpenKnowledge Cloud.exe') |
  ForEach-Object { Join-Path $installDir $_ } |
  Where-Object { Test-Path $_ } |
  Select-Object -First 1
$cli = Join-Path $PSScriptRoot '..\dist\cli.mjs'

if (-not $electron -or -not (Test-Path $cli)) {
  # Mirrors ok.sh / ok.cmd's ok-bundle-missing contract: two-line stderr
  # (human-readable + machine-readable JSON), exit 69 (EX_UNAVAILABLE).
  [Console]::Error.WriteLine('OpenKnowledge is being updated or was removed. Try again in a minute. If that does not help, reinstall it from the OpenKnowledge installer.')
  [Console]::Error.WriteLine('{"error":"ok-bundle-missing","hint":"OpenKnowledge is being updated or was removed. Wait a minute and try again. If it is still missing then, ask the user to reinstall it."}')
  exit 69
}

# Sanitize NODE_OPTIONS (VS Code pattern; mirrors ok.sh) - re-export under a
# scoped name so the CLI can opt to honor them explicitly.
$env:OK_NODE_OPTIONS = $env:NODE_OPTIONS
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue

$env:ELECTRON_RUN_AS_NODE = '1'
if ($MyInvocation.ExpectingInput -and $MyInvocation.Line) {
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $consoleOutput = [Console]::OutputEncoding
  try {
    if ([Console]::InputEncoding.GetPreamble().Length -gt 0) { [Console]::InputEncoding = $OutputEncoding }
    [Console]::OutputEncoding = $OutputEncoding
  } catch {
    $consoleOutput = $null
  }
  try {
    $piped = Get-Variable input -ValueOnly
    $piped | & $electron $cli @args | Write-Output
  } finally {
    if ($consoleOutput) { [Console]::OutputEncoding = $consoleOutput }
  }
} else {
  & $electron $cli @args
}
exit $LASTEXITCODE
