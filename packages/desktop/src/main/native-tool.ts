import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { xattrFailureCode } from './cloud/quarantine.ts';

const TOOL_FAILURE_CAUSES: ReadonlyMap<string, string> = new Map([
  ['Permission denied', 'EACCES'],
  ['Operation not permitted', 'EPERM'],
  ['No such file or directory', 'ENOENT'],
  ['Not a directory', 'ENOTDIR'],
  ['Is a directory', 'EISDIR'],
  ['File exists', 'EEXIST'],
  ['No space left on device', 'ENOSPC'],
  ['Disc quota exceeded', 'EDQUOT'],
  ['File too large', 'EFBIG'],
  ['Read-only file system', 'EROFS'],
  ['Input/output error', 'EIO'],
  ['Resource busy', 'EBUSY'],
  ['Operation timed out', 'ETIMEDOUT'],
]);

export type RunTool = (
  path: string,
  args: readonly string[],
  signal: AbortSignal,
) => Promise<string>;

function toolFailureCode(tool: string, stderr: string): string {
  if (tool === 'xattr') return xattrFailureCode(stderr) ?? 'xattr-failed';
  const cause = stderr.trim().split('\n').at(-1)?.split(': ').at(-1) ?? '';
  return TOOL_FAILURE_CAUSES.get(cause) ?? `${tool}-failed`;
}

export const runTool: RunTool = (path, args, signal) => {
  const tool = basename(path);
  return new Promise((resolveRun, rejectRun) => {
    signal.throwIfAborted();
    execFile(path, args, { windowsHide: true, signal }, (error, stdout, stderr) => {
      if (error === null) resolveRun(String(stdout));
      else if (error.name === 'AbortError') rejectRun(signal.reason);
      else
        rejectRun(
          Object.assign(new Error(`${tool} failed`), {
            code: toolFailureCode(tool, String(stderr)),
          }),
        );
    });
  });
};
