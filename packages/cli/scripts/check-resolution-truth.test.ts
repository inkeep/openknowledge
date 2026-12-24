import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const okRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CORE = '@inkeep/openknowledge-core';

function trace(cwd: string, args: string[]): string {
  const run = spawnSync(
    'pnpm',
    ['exec', 'tsc', '--noEmit', '--noCheck', '--listFilesOnly', ...args],
    {
      cwd: path.join(okRoot, cwd),
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
    },
  );
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') {
    throw new Error(
      `the trace from ${cwd} exceeded the 512 MiB capture buffer, so it was truncated and nothing below read a complete resolution log. Raise maxBuffer or narrow the traced project rather than reading a partial trace as a verdict.`,
    );
  }
  if (run.error) {
    throw new Error(`tsc could not be run in ${cwd}: ${run.error.message}`);
  }
  if (run.signal) {
    throw new Error(
      `tsc was killed by ${run.signal} in ${cwd} before it finished tracing, so this trace proves nothing about how ${CORE} resolved. That is a harness or budget fault, not a resolution defect.`,
    );
  }
  if (run.status !== 0) {
    const diagnostics = output.split('\n').filter((line) => /error TS\d+/.test(line));
    throw new Error(
      `tsc exited ${run.status} in ${cwd}, so this trace proves nothing about how ${CORE} resolved. ` +
        `${diagnostics.length} diagnostic(s):\n${diagnostics.join('\n')}\n` +
        `A compile that fails here is a defect in what the build config reads, most often a sibling dist that is absent or whose emitted declarations mis-classify an export. Rebuild the siblings and read the diagnostics above before touching this test.`,
    );
  }
  return output;
}

describe('CLI declaration build', () => {
  it('keeps core source out of the CLI declaration program, so its build writes nothing into core/src', () => {
    const files = trace('packages/cli', ['-p', 'tsconfig.build.json'])
      .split('\n')
      .filter((line) => line.length > 0);
    expect(files.some((file) => file.endsWith('/packages/cli/src/index.ts'))).toBe(true);
    expect(files.filter((file) => file.includes('/packages/core/src/'))).toEqual([]);
  }, 90_000);
});
