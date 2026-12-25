import { withFileLockSync } from '@inkeep/openknowledge-core/server';

export function withConfigFileLock<T>(configPath: string, edit: () => T): T {
  return withFileLockSync(`${configPath}.lock`, edit, {
    onWarn: (message, context) =>
      process.stderr.write(`[openknowledge] ${message} ${JSON.stringify(context)}\n`),
  });
}
