import { isAbsolute } from 'node:path';
import { errnoCodeOrUnknown } from '@inkeep/openknowledge-core/util/cause-code';
import { scanRootArgv } from './commands/single-file-dispatch.ts';

interface EarlyHandshake {
  fail(error: unknown): void;
}

let earlyHandshake: EarlyHandshake | undefined;

export function markEarlyHandshake(session: EarlyHandshake): () => void {
  earlyHandshake = session;
  return () => {
    if (earlyHandshake === session) earlyHandshake = undefined;
  };
}

export function earlyHandshakeAnswers(): boolean {
  return earlyHandshake !== undefined;
}

export function failEarlyHandshake(error: unknown): void {
  earlyHandshake?.fail(error);
}

export class WorkingDirectoryError extends Error {
  override readonly name = 'WorkingDirectoryError';

  constructor(directory: string, cause: unknown) {
    const code =
      cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
        ? cause.code
        : 'unknown error';
    super(`cannot chdir to --cwd ${directory}: ${code}`, { cause });
  }
}

export function enterWorkingDirectory(argv: readonly string[]): boolean {
  try {
    process.cwd();
    return true;
  } catch (error) {
    if (errnoCodeOrUnknown(error) !== 'ENOENT') throw error;
  }
  const { cwd } = scanRootArgv(argv);
  let refusal =
    'The folder this command was started in no longer exists. Change to another folder, then try again.';
  if (cwd !== null && isAbsolute(cwd)) {
    try {
      process.chdir(cwd);
      return true;
    } catch (error) {
      refusal = `error: ${new WorkingDirectoryError(cwd, error).message}`;
    }
  }
  process.stderr.write(`${refusal}\n`);
  process.exitCode = 1;
  return false;
}
