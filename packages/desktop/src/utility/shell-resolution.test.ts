import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { resolveShellWithDetails } from './shell-resolution.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-shell-res-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== 'linux')('Linux default shell usability checks', () => {
  test('skips a directory and a non-executable file in SHELL and falls back to a runnable passwd shell', () => {
    const root = tempDir();
    const dirShell = join(root, 'not-a-binary');
    mkdirSync(dirShell);
    const nonExec = join(root, 'plain.sh');
    writeFileSync(nonExec, '#!/bin/sh\necho hi\n');
    chmodSync(nonExec, 0o644);

    for (const bad of [dirShell, nonExec]) {
      const resolved = resolveShellWithDetails(
        { SHELL: bad },
        { platform: 'linux', userInfoShell: () => '/bin/sh' },
      );
      expect(resolved).toEqual({ shell: '/bin/sh', rung: 'passwd-shell' });
      const run = spawnSync(resolved.shell, ['-c', 'printf ready'], { encoding: 'utf8' });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      expect(run.stdout).toBe('ready');
    }
  });

  test('keeps an executable symlink in SHELL and falls back past an unusable passwd shell', () => {
    const root = tempDir();
    const link = join(root, 'sh-link');
    symlinkSync('/bin/sh', link);

    const linked = resolveShellWithDetails(
      { SHELL: link },
      { platform: 'linux', userInfoShell: () => '/bin/sh' },
    );
    expect(linked).toEqual({ shell: link, rung: 'env-shell' });

    const badPasswd = join(root, 'passwd-dir');
    mkdirSync(badPasswd);
    const fallback = resolveShellWithDetails(
      { SHELL: join(root, 'missing') },
      { platform: 'linux', userInfoShell: () => badPasswd },
    );
    expect(['bash', 'sh']).toContain(fallback.rung);
    expect(fallback.shell).not.toBe(badPasswd);
  });
});
