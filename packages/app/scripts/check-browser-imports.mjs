import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { createRequire, isBuiltin, registerHooks } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { rolldown } = createRequire(import.meta.resolve('vite'))('rolldown');

export async function browserTestModules(root) {
  const app = join(root, 'packages/app');
  const { appBrowserVitestConfig: config } = await import(
    pathToFileURL(join(app, 'vitest.browser.config.ts')).href
  );
  const { test } = config;
  const specs = globSync(test.include, { cwd: app, exclude: test.exclude });
  if (specs.length === 0) throw new Error('No app browser tests found');
  const files = new Set();
  const graph = await rolldown({
    cwd: app,
    input: [
      ...specs,
      ...test.setupFiles,
      ...test.browser.instances.flatMap((instance) => instance.setupFiles ?? []),
    ],
    logLevel: 'silent',
    platform: 'browser',
    tsconfig: config.tsconfig,
    resolve: { conditionNames: config.resolve.conditions, alias: { '@': resolve(app, 'src') } },
    external: (id) => id.includes('/node_modules/') || /[?#]|\.(css|svg|png|woff2?|wasm)$/.test(id),
    plugins: [
      {
        name: 'browser-imports',
        resolveId(id) {
          if (isBuiltin(id)) return `\0${id}`;
        },
        load(id) {
          if (id.startsWith('\0') && isBuiltin(id.slice(1))) return 'export default {}';
        },
        buildEnd() {
          for (const id of this.getModuleIds()) {
            if (id.startsWith(`${root}/`) && !id.includes('/node_modules/'))
              files.add(relative(root, id.split(/[?#]/, 1)[0]));
          }
        },
      },
    ],
  });
  try {
    await graph.generate();
  } catch (error) {
    if (!error.errors?.some((issue) => issue.code === 'MISSING_EXPORT')) throw error;
    throw new Error(
      `${error.message}\nKeep Node-only modules out of the browser test graph, or import the namespace and read it only inside a function. Reading a namespace or a default import at the top level still breaks browser tests and cannot be detected by linking.`,
    );
  } finally {
    await graph.close();
  }
  return files;
}

export function checkTypecheckInputs(files, tasks) {
  const inputs = new Set(
    tasks.flatMap(({ directory = '', inputs }) =>
      Object.keys(inputs).map((file) => join(directory, file)),
    ),
  );
  for (const file of files.difference(inputs)) {
    if (/^packages\/app\/src\/(routeTree\.gen\.ts|locales\/[^/]+\/messages\.json)$/.test(file))
      continue;
    throw new Error(
      `${file} is missing from the app typecheck key. Add $TURBO_ROOT$/${file} to typecheck.inputs in packages/app/turbo.json.`,
    );
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '../../..');
  const configFiles = new Set();
  registerHooks({
    load(url, context, next) {
      if (url.startsWith(pathToFileURL(`${root}/`).href) && !url.includes('/node_modules/'))
        configFiles.add(relative(root, fileURLToPath(url)));
      return next(url, context);
    },
  });
  const files = await browserTestModules(root);
  const turbo = fileURLToPath(import.meta.resolve('turbo/bin/turbo'));
  const dry = execFileSync(
    process.execPath,
    [turbo, 'run', '@inkeep/openknowledge-app#typecheck', '--dry=json', '--cache=local:r'],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 },
  );
  const { tasks, globalCacheInputs } = JSON.parse(dry);
  checkTypecheckInputs(files.union(configFiles), [...tasks, { inputs: globalCacheInputs.files }]);
}
