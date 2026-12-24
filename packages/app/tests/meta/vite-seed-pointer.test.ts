import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { APP_PACKAGE_ROOT } from '../stress/_helpers/server-process.ts';
import { withTempDir } from '../temp-dir.test-helper.ts';

const TEMP_DIR_PREFIX = 'ok-vite-seed-pointer-';

async function serverProcessFor(seedDir: string) {
  vi.stubEnv('OK_TEST_VITE_SEED_DIR', seedDir);
  vi.resetModules();
  try {
    return await import('../stress/_helpers/server-process.ts');
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
}

async function seedPublisherFor(seedDir: string) {
  vi.stubEnv('OK_TEST_VITE_SEED_DIR', seedDir);
  vi.resetModules();
  try {
    const { publishSeed } = await import('../stress/_helpers/global-warm-cache.ts');
    const { resolveViteSeedDir } = await import('../stress/_helpers/server-process.ts');
    return { publishSeed, resolveViteSeedDir };
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
}

async function seedResolverFor(seedDir: string) {
  return (await serverProcessFor(seedDir)).resolveViteSeedDir;
}

describe('vite seed pointer resolution', () => {
  test('a published pointer names the generation workers copy', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (dir) => {
      const seedDir = join(dir, 'seed');
      const published = join(dir, 'published-generation');
      mkdirSync(published);
      writeFileSync(`${seedDir}.current`, `${published}\n`);
      const resolveSeed = await seedResolverFor(seedDir);
      expect(resolveSeed()).toBe(published);
    });
  });

  test('without a pointer there is no seed', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (dir) => {
      const resolveSeed = await seedResolverFor(join(dir, 'seed'));
      expect(resolveSeed()).toBeUndefined();
    });
  });

  test('publishing a new seed leaves the one a worker may still be copying in place', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (dir) => {
      const { publishSeed, resolveViteSeedDir } = await seedPublisherFor(join(dir, 'seed'));
      const build = (name: string) => {
        const built = join(dir, name);
        mkdirSync(built);
        writeFileSync(join(built, 'dependency.js'), name);
        return built;
      };
      publishSeed(build('first'));
      const beingCopied = resolveViteSeedDir() ?? '';

      publishSeed(build('second'));

      expect(readFileSync(join(beingCopied, 'dependency.js'), 'utf8')).toBe('first');
      const current = resolveViteSeedDir() ?? '';
      expect(readFileSync(join(current, 'dependency.js'), 'utf8')).toBe('second');
    });
  });

  test('a pointer that exists but cannot be read is reported with its path and errno', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (dir) => {
      const seedDir = join(dir, 'seed');
      const pointer = `${seedDir}.current`;
      mkdirSync(pointer);
      const resolveSeed = await seedResolverFor(seedDir);
      expect(() => resolveSeed()).toThrow(pointer);
      expect(() => resolveSeed()).toThrow('EISDIR');
    });
  });

  test('a pointer that cannot be read fails cache preparation and leaves no cache directory behind', async ({
    onTestFinished,
  }) => {
    await withTempDir(TEMP_DIR_PREFIX, async (dir) => {
      const seedDir = join(dir, 'seed');
      const pointer = `${seedDir}.current`;
      const { prepareViteCacheDir } = await serverProcessFor(seedDir);
      const cacheParent = join(APP_PACKAGE_ROOT, 'node_modules');
      const prefix = `unreadable-pointer-${randomUUID()}`;
      const prepared = () =>
        readdirSync(cacheParent).filter((name) => name.startsWith(`.vite-${prefix}-`));
      onTestFinished(() => {
        for (const name of prepared()) {
          rmSync(join(cacheParent, name), { recursive: true, force: true });
        }
      });
      const control = basename(prepareViteCacheDir(prefix));
      expect(prepared()).toEqual([control]);

      mkdirSync(pointer);
      expect(() => prepareViteCacheDir(prefix)).toThrow(pointer);
      expect(prepared()).toEqual([control]);
    });
  });
});
