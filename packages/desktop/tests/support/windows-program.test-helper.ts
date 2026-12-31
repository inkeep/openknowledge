import { existsSync } from 'node:fs';
import { encodePowerShellCommand, psQuoteArg } from '../../../core/src/handoff/terminal-launch.ts';
import { spawnSyncBounded } from './bounded-sync-spawn.test-helper.ts';
import { windowsPowerShellPath } from './windows-os-state.test-helper.ts';

export function compileWindowsProgram(executable: string, source: string): void {
  const shell = windowsPowerShellPath();
  if (!existsSync(shell))
    throw new Error('Windows PowerShell 5.1 is required to compile a stand-in program.');
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  const script = `$ErrorActionPreference='Stop'; $source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); Add-Type -TypeDefinition $source -Language CSharp -OutputAssembly ${psQuoteArg(executable)} -OutputType ConsoleApplication`;
  const result = spawnSyncBounded(
    shell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePowerShellCommand(script),
    ],
    { timeoutMs: 60_000, windowsHide: true },
  );
  if (result.status !== 0) {
    throw new Error(
      `${executable} did not compile: status=${result.status} signal=${result.signal} stderr=${result.stderr}`,
    );
  }
}
