import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';
import pkg from '../../package.json' with { type: 'json' };
import { createCliBundleLayout } from './cli-bundle-layout.test-helper.ts';

const DEPENDENCIES = resolve(import.meta.dirname, '../../node_modules');
const LOAD_EACH = resolve(import.meta.dirname, 'load-each.test-helper.ts');

export function installBuild(root: string) {
  const home = realpathSync(root);
  const installed = dirname(dirname(createCliBundleLayout(home, 'present').launcher));
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    const link = join(installed, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(DEPENDENCIES, name), link, 'junction');
  }
  const run = (program: string, args: readonly string[]) =>
    spawnSync(process.execPath, [program, ...args], {
      cwd: home,
      encoding: 'utf8',
      env: testHomeEnvironment({
        home,
        launchingHome: home,
        environment: { SystemRoot: process.env.SystemRoot, NODE_DISABLE_COMPILE_CACHE: '1' },
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
    });
  return {
    partsOf: (folder: string, entries: readonly string[]): string[] => {
      const files = readdirSync(join(installed, folder)).filter((name) => name.endsWith('.mjs'));
      const parts = new Set(entries);
      for (const part of parts) {
        const words = new Set(readFileSync(join(installed, folder, part), 'utf8').split(/["'`/]/));
        for (const name of files) if (words.has(name)) parts.add(name);
      }
      return [...parts];
    },
    start: (program: string, ...args: readonly string[]) => run(join(installed, program), args),
    refusalsToLoad: (folder: string, names: readonly string[]): string[] => {
      const { stdout, stderr, status, signal, error } = run(LOAD_EACH, [
        join(installed, folder),
        ...names,
      ]);
      if (stdout === '')
        throw new Error(
          `The files of ${folder} were not all loaded: exit ${status}, signal ${signal}\n${stderr}`,
          { cause: error },
        );
      return JSON.parse(stdout);
    },
  };
}
