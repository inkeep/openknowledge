import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { withTempDir } from '../../../../test-support/temp-dir.test-helper.ts';

const WORKSPACE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const APP = '@inkeep/openknowledge-app';
const TURBO_LIMIT_MS = 120_000;

interface TurboTask {
  readonly taskId: string;
  readonly dependencies: readonly string[];
}

function turboTasks(...args: string[]): Map<string, TurboTask> {
  const { status, stdout, stderr } = spawnSync(
    join(WORKSPACE_ROOT, 'node_modules/.bin/turbo'),
    ['run', ...args, '--dry=json'],
    {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf8',
      timeout: TURBO_LIMIT_MS,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (status !== 0) throw new Error(`turbo could not resolve its task graph:\n${stderr}${stdout}`);
  const { tasks } = JSON.parse(stdout.slice(stdout.indexOf('{'))) as { tasks: TurboTask[] };
  return new Map(tasks.map((task) => [task.taskId, task]));
}

test(
  "the app's Playwright suite waits for its build",
  () => {
    const suite = turboTasks('test:e2e', `--filter=${APP}`).get(`${APP}#test:e2e`);
    expect(suite?.dependencies).toContain(`${APP}#build`);
  },
  TURBO_LIMIT_MS,
);

test('a failed catalog compile stops the end-to-end and first-load runs before they start', async () => {
  await withTempDir('ok-failed-catalog-setup-', async (appRoot) => {
    mkdirSync(join(appRoot, 'scripts'));
    writeFileSync(join(appRoot, 'scripts', 'compile-i18n-catalogs.ts'), 'process.exit(17)');
    vi.resetModules();
    vi.doMock('../stress/_helpers/seed-key.ts', () => ({ APP_PACKAGE_ROOT: appRoot }));
    try {
      const { default: compile } = await import('../stress/_helpers/i18n-catalog-compile.ts');
      expect(() => compile()).toThrow('exited 17');
    } finally {
      vi.doUnmock('../stress/_helpers/seed-key.ts');
      vi.resetModules();
    }
  });
});
