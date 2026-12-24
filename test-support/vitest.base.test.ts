import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { withSharedWorkers } from './vitest.base';

describe('withSharedWorkers', () => {
  const roots: string[] = [];
  afterEach(() => {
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
