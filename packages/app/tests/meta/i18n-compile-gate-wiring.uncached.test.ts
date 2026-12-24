import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
  readonly resolvedTaskDefinition: Readonly<Record<string, unknown>>;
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
  'both Playwright tiers of the app wait for its build',
  () => {
    const tasks = turboTasks('test:e2e', 'test:a11y', `--filter=${APP}`);
    for (const tier of ['test:e2e', 'test:a11y'])
      expect(tasks.get(`${APP}#${tier}`)?.dependencies, tier).toContain(`${APP}#build`);
  },
  TURBO_LIMIT_MS,
);

test(
  "the app's own test:a11y entry in turbo.json, which replaces the shared one, differs only in what it waits for",
  () => {
    const definitions = [...turboTasks('test:a11y')].flatMap(([taskId, task]) => {
      if (!taskId.endsWith('#test:a11y')) return [];
      const { dependsOn: _dependsOn, ...rest } = task.resolvedTaskDefinition;
      return [{ own: taskId.startsWith(`${APP}#`), rest }];
    });
    const own = definitions.find((definition) => definition.own);
    const shared = definitions.filter((definition) => !definition.own);
    expect(own).toBeDefined();
    expect(shared.length).toBeGreaterThan(0);
    for (const { rest } of shared) expect(own?.rest).toEqual(rest);
  },
  TURBO_LIMIT_MS,
);

test('a failed catalog compile clears a stale report only for the accessibility run', async () => {
  await withTempDir('ok-failed-catalog-setup-', async (appRoot) => {
    mkdirSync(join(appRoot, 'scripts'));
    mkdirSync(join(appRoot, 'test-results'));
    const report = join(appRoot, 'test-results', 'a11y-results.json');
    writeFileSync(report, 'previous run');
    writeFileSync(join(appRoot, 'scripts', 'compile-i18n-catalogs.ts'), 'process.exit(17)');
    vi.resetModules();
    vi.doMock('../stress/_helpers/seed-key.ts', () => ({ APP_PACKAGE_ROOT: appRoot }));
    try {
      const { default: compile } = await import('../stress/_helpers/i18n-catalog-compile.ts');
      for (const sibling of ['playwright.config.ts', 'tests/measure/first-load.config.ts']) {
        expect(() => compile({ configFile: join(appRoot, sibling) })).toThrow('exited 17');
        expect(existsSync(report)).toBe(true);
      }
      expect(() => compile({ configFile: join(appRoot, 'playwright.a11y.config.ts') })).toThrow(
        'exited 17',
      );
      expect(existsSync(report)).toBe(false);
    } finally {
      vi.doUnmock('../stress/_helpers/seed-key.ts');
      vi.resetModules();
    }
  });
});
