import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  describeGitReadRefusal,
  inspectGitFolder,
  prepareFolderGitRead,
} from '@inkeep/openknowledge-core/git-repository';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { gitExecutable } from './git-preflight.ts';

const execFileAsync = promisify(execFile);

const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

export async function readBrainGit(
  brainDir: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  const inspection = inspectGitFolder(brainDir);
  if (inspection.refusal !== null)
    throw new Error(`git was not started: ${describeGitReadRefusal(inspection.refusal)}`);
  const read = prepareFolderGitRead(brainDir, args, inspection);
  if (read === null) throw new Error('git was not started: no empty hooks folder could be made');
  const { stdout } = await execFileAsync(
    gitExecutable(),
    read.args,
    withHiddenWindowsConsole({
      cwd: read.cwd,
      env: read.env,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
    }),
  );
  return stdout;
}
