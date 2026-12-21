export const LEGACY_WIN_V6_CHAIN = `# ok-mcp-win-v6
if ($env:PATHEXT -notmatch 'CMD') { $env:PATHEXT = '.COM;.EXE;.BAT;.CMD;' + $env:PATHEXT }
if ($env:APPDATA) {
  $shim = Join-Path $env:APPDATA 'npm\\openknowledge.cmd'
  if (Test-Path -LiteralPath $shim -PathType Leaf) { & $shim mcp; exit $LASTEXITCODE }
}
$cli = Get-Command openknowledge.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($cli) { & $cli.Source mcp; exit $LASTEXITCODE }
[Console]::Error.WriteLine('OpenKnowledge: no installed OpenKnowledge can serve your brains. Install or update OpenKnowledge, then restart your editor')
exit 127`;

export const LEGACY_WIN_V6_ENTRY = {
  command: 'powershell',
  args: ['-NoProfile', '-NonInteractive', '-Command', LEGACY_WIN_V6_CHAIN],
} as const;

export const SYSTEM_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
