import { HOST_CHILD_ARG_PREFIX } from '@inkeep/openknowledge-core/server';

export function runsForBackgroundProcess(argv: readonly string[]): boolean {
  if (argv[0] === 'host') return argv[1] !== 'mcp-proxy';
  return argv.some((arg) => arg.startsWith(HOST_CHILD_ARG_PREFIX));
}

export function followsEnvironmentProxy(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.NODE_USE_ENV_PROXY === '1' || !runsForBackgroundProcess(argv);
}
