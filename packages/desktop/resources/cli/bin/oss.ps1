$electron = Join-Path $PSScriptRoot '..\..\..\OpenKnowledge-OSS.exe'
$cli = Join-Path $PSScriptRoot '..\dist\cli.mjs'
if (-not (Test-Path -LiteralPath $electron -PathType Leaf) -or -not (Test-Path -LiteralPath $cli -PathType Leaf)) {
  [Console]::Error.WriteLine('The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.')
  [Console]::Error.WriteLine('{"error":"ok-bundle-missing","hint":"The OpenKnowledge-OSS installation is incomplete. Rebuild it from source."}')
  exit 69
}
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
