import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { readOwnerLocalIdsForCloud } from './cloud-owner.ts';

const OWNER = 'local-11111111-1111-4111-8111-111111111111';

let base = '';
let folder = '';

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-owner-')));
  folder = join(base, 'handbook');
  await mkdir(brainLockDir(folder), { recursive: true });
  await writeFile(
    join(brainLockDir(folder), 'principal.json'),
    JSON.stringify({ id: OWNER, display_name: 'Me' }),
  );
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

test.skipIf(process.platform === 'win32')(
  'asking git about the principal file never starts the program core.fsmonitor names',
  async () => {
    const repository = brainStateRoot(folder);
    const program = join(base, 'monitor');
    const started = join(base, 'monitor-started');
    await writeFile(program, `#!/bin/sh\ntouch '${started}'\nexit 1\n`, { mode: 0o755 });
    git(repository, 'init', '-q');
    await writeFile(join(repository, '.gitignore'), '.openknowledge/local/\n');
    git(repository, 'add', '.gitignore');
    git(repository, 'config', 'core.fsmonitor', program);

    expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
      ids: [OWNER],
    });
    await expect(access(started)).rejects.toThrow('ENOENT');

    git(repository, 'ls-files');
    await access(started);
  },
);

test('git is not asked about the principal file once the folder names an ignore file on a network path', async () => {
  const repository = brainStateRoot(folder);
  git(repository, 'init', '-q');
  await writeFile(join(repository, '.gitignore'), '.openknowledge/local/\n');
  const ownerIds = () => readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder });
  expect(await ownerIds()).toEqual({ ids: [OWNER] });

  git(repository, 'config', 'core.excludesFile', '//server.invalid/share/ignore');

  expect(await ownerIds()).toEqual({ ids: [] });
});
