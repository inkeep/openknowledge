import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ViteUserConfig } from 'vitest/config';
import { createVitest } from 'vitest/node';
import { okVitestBase, withSharedWorkers } from './vitest.base';

describe('withSharedWorkers', () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function packageRoot(): URL {
    const root = mkdtempSync(join(tmpdir(), 'ok-shared-workers-'));
    roots.push(root);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/listed.test.ts'), "test('x', () => {});\n");
    return pathToFileURL(`${root}/`);
  }

  const config = { test: { exclude: [] as string[] } };

  test('fresh modules reset each file and run its exit handlers once in a shared fork', async () => {
    vi.stubEnv('VITEST_MAX_WORKERS', undefined);
    const root = packageRoot();
    writeFileSync(new URL('src/state.ts', root), 'export const state = {};');
    for (const name of ['listed', 'other']) {
      writeFileSync(
        new URL(`src/${name}.test.ts`, root),
        `import { appendFileSync, existsSync } from 'node:fs';
         import { state } from './state';
         const trace = new URL('../trace', import.meta.url);
         test('worker ' + process.pid, () => {
           const first = !existsSync(trace);
           appendFileSync(trace, 'start ');
           const key = Symbol.for('shared-worker-probe');
           expect(state.dirty).toBeUndefined();
           expect(globalThis.workerProbe).toBeUndefined();
           expect(process.env.OK_TEST_WORKER_PROBE).toBeUndefined();
           expect(process[key]).toBeUndefined();
           expect(process.listenerCount(key)).toBe(0);
           expect(process.listeners('exit').some(fn => fn.name === 'recordExit')).toBe(false);
           state.dirty = globalThis.workerProbe = process[key] = true;
           process.env.OK_TEST_WORKER_PROBE = '1';
           process.on(key, () => {});
           if (first) process.on('exit', function recordExit() { appendFileSync(trace, 'exit ' + process.env.OK_TEST_WORKER_PROBE + ' '); });
         });`,
      );
    }
    const dir = fileURLToPath(root);
    const project: ViteUserConfig = withSharedWorkers(
      { root: dir, test: { ...okVitestBase.test, globals: true, include: ['src/*.test.ts'] } },
      { root, pool: 'forks', isolated: [], freshModules: true },
    );
    const runner = await createVitest(
      { root: dir, config: false, watch: false, maxWorkers: 1, reporters: [] },
      project,
    );
    try {
      const { testModules, unhandledErrors } = await runner.start();
      expect(unhandledErrors).toEqual([]);
      expect(testModules.flatMap((file) => file.errors())).toEqual([]);
      const cases = testModules.flatMap((file) => [...file.children.allTests()]);
      expect(cases).toHaveLength(2);
      expect(new Set(cases.map((entry) => entry.name)).size).toBe(1);
      for (const entry of cases) {
        expect(entry.result().errors ?? []).toEqual([]);
        expect(entry.result().state).toBe('passed');
      }
    } finally {
      await runner.close();
    }
    expect(readFileSync(new URL('trace', root), 'utf8')).toBe('start exit 1 start ');
  });

  test('routes a hand-listed file that exists to the isolated project only', () => {
    const result = withSharedWorkers(config, {
      root: packageRoot(),
      pool: 'forks',
      isolated: ['src/listed.test.ts'],
    });
    const [shared, isolated] = result.test.projects;
    expect(shared?.test.exclude).toContain('src/listed.test.ts');
    expect(isolated?.test).toMatchObject({ include: ['src/listed.test.ts'], isolate: true });
  });

  test('refuses a hand-listed file that is not under the package root', () => {
    expect(() =>
      withSharedWorkers(config, {
        root: packageRoot(),
        pool: 'forks',
        isolated: ['src/listed.test.ts', 'src/renamed-away.test.ts'],
      }),
    ).toThrow('src/renamed-away.test.ts');
  });

  test('routes a test that opens a V8 inspector session to its own worker without a listing', () => {
    const root = packageRoot();
    writeFileSync(
      new URL('src/coverage.test.ts', root),
      "import { Session } from 'node:inspector';\ntest('x', () => {});\n",
    );
    writeFileSync(
      new URL('src/session.test-helper.ts', root),
      "export { Session } from 'node:inspector/promises';\n",
    );
    writeFileSync(
      new URL('src/uses-helper.test.ts', root),
      "import { Session } from './session.test-helper.ts';\ntest('x', () => {});\n",
    );
    writeFileSync(new URL('src/plain.test.ts', root), "test('x', () => {});\n");
    const result = withSharedWorkers(config, { root, pool: 'forks', isolated: [] });
    const byName = Object.fromEntries(
      result.test.projects.map((project) => [project.test.name, project.test]),
    );
    expect(byName.isolated).toMatchObject({
      include: ['src/coverage.test.ts', 'src/uses-helper.test.ts'],
    });
    expect(byName.shared?.exclude).not.toContain('src/plain.test.ts');
  });

  test('routes a test that requires the V8 inspector to its own worker, and leaves one that only names it shared', () => {
    const root = packageRoot();
    writeFileSync(
      new URL('src/debugger.test.ts', root),
      "new Worker(`const inspector = require('node:inspector');`, { eval: true });\ntest('x', () => {});\n",
    );
    writeFileSync(
      new URL('src/watchdog.ts', root),
      "export const workerSource = `const { Session } = require('node:inspector/promises');`;\n",
    );
    writeFileSync(
      new URL('src/watchdog.test.ts', root),
      "import { workerSource } from './watchdog.ts';\ntest('x', () => {});\n",
    );
    writeFileSync(
      new URL('src/names-inspector.test.ts', root),
      "test('x', () => expect(builtinModules).toContain('node:inspector'));\n",
    );
    const result = withSharedWorkers(config, { root, pool: 'forks', isolated: [] });
    const byName = Object.fromEntries(
      result.test.projects.map((project) => [project.test.name, project.test]),
    );
    const ownWorker = ['src/debugger.test.ts', 'src/watchdog.test.ts'];
    expect(byName.isolated).toMatchObject({ include: ownWorker });
    expect(byName.shared).toMatchObject({ exclude: ownWorker });
  });

  test('with fresh modules, routes a test that loads files through Node to its own worker', () => {
    const root = packageRoot();
    writeFileSync(
      new URL('src/native.test.ts', root),
      "const load = createRequire(import.meta.url);\ntest('x', () => {});\n",
    );
    writeFileSync(
      new URL('src/settings.test-helper.ts', root),
      "export const settings = require('./settings.cjs');\n",
    );
    writeFileSync(
      new URL('src/uses-settings.test.ts', root),
      "import { settings } from './settings.test-helper.ts';\ntest('x', () => {});\n",
    );
    const inTheirOwn = (freshModules: boolean) =>
      withSharedWorkers(config, { root, pool: 'forks', isolated: [], freshModules }).test.projects
        .filter((project) => project.test.isolate)
        .flatMap((project) => project.test.include);
    expect(inTheirOwn(true)).toEqual(['src/native.test.ts', 'src/uses-settings.test.ts']);
    expect(inTheirOwn(false)).toEqual([]);
  });

  test('routes .mjs tests by the same rules as TypeScript ones', () => {
    const root = packageRoot();
    writeFileSync(
      new URL('src/mocked.test.mjs', root),
      "vi.mock('node:child_process');\ntest('x', () => {});\n",
    );
    writeFileSync(
      new URL('src/mocks.test-helper.mjs', root),
      "vi.doMock('node:fs', () => ({}));\nexport const mocked = true;\n",
    );
    writeFileSync(
      new URL('src/uses-mjs-helper.test.mjs', root),
      "import { mocked } from './mocks.test-helper.mjs';\ntest('x', () => {});\n",
    );
    writeFileSync(new URL('src/plain.test.mjs', root), "test('x', () => {});\n");
    const result = withSharedWorkers(config, { root, pool: 'forks', isolated: [] });
    const byName = Object.fromEntries(
      result.test.projects.map((project) => [project.test.name, project.test]),
    );
    expect(byName.isolated).toMatchObject({
      include: ['src/mocked.test.mjs', 'src/uses-mjs-helper.test.mjs'],
    });
    expect(byName.shared?.exclude).not.toContain('src/plain.test.mjs');
  });

  test('routes integration-listed files out of the unit projects, keeping their isolation', () => {
    const root = packageRoot();
    writeFileSync(
      new URL('src/mocked.test.ts', root),
      "vi.mock('./dep.ts');\ntest('x', () => {});\n",
    );
    writeFileSync(new URL('src/heavy.test.ts', root), "test('x', () => {});\n");
    writeFileSync(new URL('src/plain.test.ts', root), "test('x', () => {});\n");
    const result = withSharedWorkers(config, {
      root,
      pool: 'threads',
      isolated: ['src/listed.test.ts'],
      integration: ['src/heavy.test.ts', 'src/listed.test.ts', 'src/mocked.test.ts'],
    });
    const byName = Object.fromEntries(
      result.test.projects.map((project) => [project.test.name, project.test]),
    );
    expect(Object.keys(byName)).toEqual(['shared', 'integration', 'integration-isolated']);
    expect(byName.shared?.exclude).toEqual(
      expect.arrayContaining(['src/heavy.test.ts', 'src/listed.test.ts', 'src/mocked.test.ts']),
    );
    expect(byName.shared?.exclude).not.toContain('src/plain.test.ts');
    expect(byName.integration).toMatchObject({
      include: ['src/heavy.test.ts'],
      isolate: false,
      pool: 'threads',
    });
    expect(byName['integration-isolated']).toMatchObject({
      include: ['src/listed.test.ts', 'src/mocked.test.ts'],
      isolate: true,
      pool: 'forks',
    });
  });

  test('keeps the isolated project for files the integration list does not take', () => {
    const root = packageRoot();
    writeFileSync(new URL('src/heavy.test.ts', root), "test('x', () => {});\n");
    const result = withSharedWorkers(config, {
      root,
      pool: 'forks',
      isolated: ['src/listed.test.ts'],
      integration: ['src/heavy.test.ts'],
    });
    const byName = Object.fromEntries(
      result.test.projects.map((project) => [project.test.name, project.test]),
    );
    expect(byName.isolated).toMatchObject({ include: ['src/listed.test.ts'] });
    expect(byName.integration).toMatchObject({ include: ['src/heavy.test.ts'] });
  });

  test('refuses an integration-listed file that is not under the package root', () => {
    expect(() =>
      withSharedWorkers(config, {
        root: packageRoot(),
        pool: 'forks',
        isolated: [],
        integration: ['src/renamed-away.test.ts'],
      }),
    ).toThrow('the integration list names src/renamed-away.test.ts');
  });

  test('refuses a hand-listed path that names a directory', () => {
    expect(() =>
      withSharedWorkers(config, { root: packageRoot(), pool: 'forks', isolated: ['src'] }),
    ).toThrow('which is not a file under');
  });
});
