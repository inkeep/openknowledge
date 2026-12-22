import { statSync } from 'node:fs';
import { resolveDesktopProductName } from '@inkeep/openknowledge-core/constants/product';
import { earlyPipeLaunch } from '../early-handshake.ts';
import { FULL_MCP_COMMAND } from './full-mcp-command.ts';
import { runMcpRelay } from './relay.ts';

export function relayLaunch(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): (() => Promise<void>) | undefined {
  const launch = earlyPipeLaunch(argv, env);
  const entry = process.argv[1];
  if (!launch || entry === undefined || resolveDesktopProductName(env) === 'oss') return undefined;
  const { startupCwd = process.cwd() } = launch;
  if (!statSync(startupCwd, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return async () => {
    const { RUNTIME_VERSION } = await import('@inkeep/openknowledge-server/version-constants');
    if (process.platform === 'win32') {
      const { registerWindowsProcessStartReader } = await import(
        '../../../commands/windows-process-start-reader.ts'
      );
      registerWindowsProcessStartReader();
    }
    runMcpRelay({
      version: RUNTIME_VERSION,
      startupCwd,
      fullServer: {
        command: process.execPath,
        args: (connectionId) => [
          ...process.execArgv,
          entry,
          FULL_MCP_COMMAND,
          connectionId,
          ...argv,
        ],
      },
      ...(launch.brain === undefined ? {} : { brain: launch.brain }),
      ...(launch.brainId === undefined ? {} : { brainId: launch.brainId }),
      env,
    });
  };
}
