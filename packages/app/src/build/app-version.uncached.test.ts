import { expect, onTestFinished, test, vi } from 'vitest';
import { APP_VERSION_ENV_VAR } from './app-version.ts';

const STAMPED_VERSION = '9.8.7-stamped.1';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { fileURLToPath } = await import('node:url');
  const appPackageJson = fileURLToPath(new URL('../../package.json', import.meta.url));
  const readFileSync = ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) =>
    String(path) === appPackageJson
      ? JSON.stringify({ name: '@inkeep/openknowledge-app', version: STAMPED_VERSION })
      : Reflect.apply(actual.readFileSync, actual, [path, ...rest])) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

test("loading the app's build config publishes the version its package.json carries", async () => {
  vi.stubEnv(APP_VERSION_ENV_VAR, undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  await import('../../vite.config.ts');

  expect(process.env[APP_VERSION_ENV_VAR]).toBe(STAMPED_VERSION);
});
