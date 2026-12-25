import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'tsdown';
import { afterEach, expect, test } from 'vitest';
import config from '../tsdown.brain.ts';
import configs from '../tsdown.config.ts';
import { assertLeanBrainModules } from './brain-bundle-guard.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('the actual bundled startup keeps native modules and deferred folder implementations out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  await build({ ...config, config: false, outDir: root, logLevel: 'silent' });
  const graph = JSON.parse(readFileSync(join(root, 'project-graph.json'), 'utf8'));
  expect(graph.eagerModules).toContain('src/brain-bin.ts');
  expect(graph.eagerModules).toContain('src/brain-cli.ts');
  expect(graph.eagerModules).toContain('../core/src/brain-tool-schemas.ts');
  expect(graph.eagerModules.some((id: string) => id.endsWith('src/commands/skills.ts'))).toBe(
    false,
  );
  expect(graph.externals.every((id: string) => id.startsWith('node:'))).toBe(true);
  expect(
    graph.chunks.some((chunk: { dynamicImports: string[] }) => chunk.dynamicImports.length > 0),
  ).toBe(true);
  expect(graph.gatewayModules).toContain('src/background-host/host/gateway-client.ts');
  expect(graph.gatewayModules).toContain('src/background-host/host/launch.ts');
});

test('a package root on the way to the background process fails the real bundle guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  const client = join(root, 'packages/cli/src/background-host/host/gateway-client.ts');
  const serverRoot = join(root, 'packages/server/src/index.ts');
  for (const file of [client, serverRoot]) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(serverRoot, 'export const assessLockHolder = () => null;');
  writeFileSync(client, `export { assessLockHolder } from ${JSON.stringify(serverRoot)};`);
  writeFileSync(
    join(root, 'entry.ts'),
    `console.log((await import(${JSON.stringify(client)})).assessLockHolder);`,
  );
  await expect(
    build({
      ...config,
      config: false,
      entry: { openknowledge: join(root, 'entry.ts') },
      outDir: join(root, 'out'),
      logLevel: 'silent',
    }),
  ).rejects.toThrow(
    /Forbidden package roots on the way to the background process:[\s\S]*packages\/server\/src\/index\.ts/,
  );
});

test('an indirect generated-schema import of a server barrel fails the real bundle guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  writeFileSync(
    join(root, 'schema.ts'),
    `export * as server from ${JSON.stringify(resolve('../server/dist/index.mjs'))};`,
  );
  writeFileSync(
    join(root, 'entry.ts'),
    "import { server } from './schema.ts'; console.log(server);",
  );
  await expect(
    build({
      ...config,
      config: false,
      entry: { openknowledge: join(root, 'entry.ts') },
      outDir: join(root, 'out'),
      logLevel: 'silent',
    }),
  ).rejects.toThrow(/Forbidden eager project CLI dependencies/);
});

test.each(['source', 'emitted'] as const)(
  'an indirect schema import of the actual %s editor converter fails the real bundle guard',
  async (form) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
    roots.push(root);
    let converter = resolve('../core/src/markdown/html-to-mdast.ts');
    if (form === 'emitted') {
      const outDir = join(root, 'packages/core/dist');
      await build({
        ...config,
        config: false,
        plugins: [],
        entry: { 'markdown/html-to-mdast': converter },
        outDir,
        logLevel: 'silent',
      });
      converter = join(outDir, 'markdown/html-to-mdast.mjs');
    }
    writeFileSync(
      join(root, 'schema.ts'),
      `export { htmlToMdast } from ${JSON.stringify(converter)};`,
    );
    writeFileSync(
      join(root, 'entry.ts'),
      "import { htmlToMdast } from './schema.ts'; console.log(htmlToMdast(process.argv[2]));",
    );
    await expect(
      build({
        ...config,
        config: false,
        entry: { openknowledge: join(root, 'entry.ts') },
        outDir: join(root, 'out'),
        logLevel: 'silent',
      }),
    ).rejects.toThrow(/Forbidden eager project CLI dependencies:\n[^\n]*html-to-mdast\.[cm]?[jt]s/);
  },
);

test.each([
  'packages/server/src/brain-runtime.ts',
  'packages/server/src/mcp/brain/handler.ts',
  'packages/server/dist/brain-runtime.mjs',
  'packages/server/dist/storage-runtime.mjs',
  'packages/server/dist/brain-mcp.mjs',
])('an eager %s in the project CLI graph fails the bundle guard', (id) => {
  expect(() => assertLeanBrainModules([`/repo/public/openknowledge/${id}`])).toThrow(
    `Forbidden eager project CLI dependencies:\n/repo/public/openknowledge/${id}`,
  );
});

test.each([
  'packages/server/dist/brain-mcp-catalog.mjs',
  'packages/server/dist/brain-mcp-request-body.mjs',
  'packages/server/dist/brain-mcp-transport-error.mjs',
  'packages/server/dist/brain-tool-definitions.mjs',
])('the lightweight %s entry stays allowed in the project CLI graph', (id) => {
  expect(() => assertLeanBrainModules([`/repo/public/openknowledge/${id}`])).not.toThrow();
});

test.each([
  ['openknowledge', config],
  ['cli', configs[0]],
] as const)(
  'a package the %s entry loads before the program is known fails its real build',
  async (name, base) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
    roots.push(root);
    writeFileSync(
      join(root, 'flags.ts'),
      `export { parse } from ${JSON.stringify(resolve('node_modules/smol-toml/dist/index.js'))};`,
    );
    writeFileSync(
      join(root, 'entry.ts'),
      "import { parse } from './flags.ts'; console.log(parse(process.argv[2]));",
    );
    await expect(
      build({
        ...base,
        config: false,
        entry: { [name]: join(root, 'entry.ts') },
        outDir: join(root, 'out'),
        logLevel: 'silent',
      }),
    ).rejects.toThrow(
      new RegExp(`Forbidden packages in the ${name} entry[\\s\\S]*/node_modules/smol-toml/`),
    );
  },
);

test('a package that the start behind the cli entry loads fails its real build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  const start = join(root, 'packages/cli/src/bin.ts');
  mkdirSync(dirname(start), { recursive: true });
  writeFileSync(
    start,
    `import { parse } from ${JSON.stringify(resolve('node_modules/smol-toml/dist/index.js'))}; console.log(parse(process.argv[2]));`,
  );
  writeFileSync(join(root, 'entry.ts'), `await import(${JSON.stringify(start)});`);
  await expect(
    build({
      ...configs[0],
      config: false,
      entry: { cli: join(root, 'entry.ts') },
      outDir: join(root, 'out'),
      logLevel: 'silent',
    }),
  ).rejects.toThrow(/Forbidden packages in the cli entry[\s\S]*\/node_modules\/smol-toml\//);
});

test('a native addon the cli entry loads before the program is known fails its real build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  writeFileSync(
    join(root, 'entry.ts'),
    "import Database from 'better-sqlite3'; console.log(new Database(process.argv[2]));",
  );
  await expect(
    build({
      ...configs[0],
      config: false,
      entry: { cli: join(root, 'entry.ts') },
      outDir: join(root, 'out'),
      logLevel: 'silent',
    }),
  ).rejects.toThrow(/Forbidden packages in the cli entry[^\n]*\nbetter-sqlite3/);
});

test.each([
  [
    'a shell',
    "import { run } from './packages/server/src/bash/run.ts'; run(String(process.argv[2]));",
    /packages\/server\/src\/bash\/run\.ts/,
  ],
  [
    'the keychain',
    "import { Entry } from '@napi-rs/keyring'; console.log(new Entry('ok', 'me').getPassword());",
    /\n@napi-rs\/keyring/,
  ],
  [
    'the keychain on demand',
    "const { Entry } = await import('@napi-rs/keyring'); console.log(new Entry('ok', 'me').getPassword());",
    /\n@napi-rs\/keyring/,
  ],
])('%s in the brain-check helper fails its real build', async (_what, source, named) => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  const shell = join(root, 'packages/server/src/bash/run.ts');
  mkdirSync(dirname(shell), { recursive: true });
  writeFileSync(shell, 'export const run = (line: string) => console.log(line);');
  writeFileSync(join(root, 'entry.ts'), source);
  await expect(
    build({
      ...configs[2],
      config: false,
      entry: { 'brain-check-helper': join(root, 'entry.ts') },
      outDir: join(root, 'out'),
      logLevel: 'silent',
    }),
  ).rejects.toThrow(
    new RegExp(`Forbidden modules in the brain-check helper:[\\s\\S]*${named.source}`),
  );
});
