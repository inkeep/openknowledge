import { spawn } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import linguiConfig from '../../lingui.config';
import {
  APP_ROOT,
  COMPILE_TIMEOUT_MS,
  compileI18nCatalogs,
} from '../../scripts/compile-i18n-catalogs.ts';
import { withTempDir } from '../temp-dir.test-helper.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, mkdtempSync: vi.fn(actual.mkdtempSync) };
});

const mockedMkdtemp = vi.mocked(mkdtempSync);

const TEMP_DIR_PREFIX = 'ok-i18n-catalog-compile-';
const EDITED_LOCALE = 'es';
const UNCOMPILED_LOCALE = 'fr';
const UNCONFIGURED_LOCALE = 'xx';
const PROBE_TRANSLATION = 'catalog compile probe';
const PLAIN_MSGSTR = /^msgstr "([^"\\{}#]+)"$/m;
const CONCURRENT_RUNS = 4;
const CONFIGURED_LOCALES = [...linguiConfig.locales].sort();
const COMPILE_SCRIPT = join(APP_ROOT, 'scripts', 'compile-i18n-catalogs.ts');

function buildAppPackageFixture(fixtureRoot: string): string {
  mkdirSync(fixtureRoot, { recursive: true });
  copyFileSync(join(APP_ROOT, 'lingui.config.ts'), join(fixtureRoot, 'lingui.config.ts'));
  const sourceDir = join(APP_ROOT, 'src', 'locales');
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name, 'messages.po');
    if (!entry.isDirectory() || !existsSync(source)) continue;
    const targetDir = join(fixtureRoot, 'src', 'locales', entry.name);
    mkdirSync(targetDir, { recursive: true });
    copyFileSync(source, join(targetDir, 'messages.po'));
  }
  return fixtureRoot;
}

function compiledPath(appRoot: string, locale: string): string {
  return join(appRoot, 'src', 'locales', locale, 'messages.json');
}

function catalogIdentity(appRoot: string, locale: string): number[] {
  const stat = statSync(compiledPath(appRoot, locale));
  return [stat.ino, stat.mtimeMs];
}

function compiledBytes(appRoot: string): Map<string, string> {
  return new Map(
    CONFIGURED_LOCALES.map((locale) => [
      locale,
      readFileSync(compiledPath(appRoot, locale), 'utf-8'),
    ]),
  );
}

function editOneTranslation(appRoot: string, locale: string): void {
  const catalogPath = join(appRoot, 'src', 'locales', locale, 'messages.po');
  const catalog = readFileSync(catalogPath, 'utf-8');
  const target = PLAIN_MSGSTR.exec(catalog);
  expect(
    target,
    `the mutation this test relies on never landed: ${locale}/messages.po carries no single-line plain msgstr to edit, so a green result below would prove nothing`,
  ).not.toBeNull();
  writeFileSync(
    catalogPath,
    catalog.replace(PLAIN_MSGSTR, `msgstr "${PROBE_TRANSLATION}"`),
    'utf-8',
  );
}

function raiseFrom(run: () => void): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return undefined;
}

function compileInChild(appRoot: string, sample: () => void): Promise<void> {
  const program = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (basename(to) !== 'messages.json') return;
      fs.renameSync = rename;
      syncBuiltinESMExports();
      fs.writeSync(1, '+');
      fs.readSync(0, Buffer.alloc(1));
    };
    syncBuiltinESMExports();
    const { compileI18nCatalogs } = await import(${JSON.stringify(pathToFileURL(COMPILE_SCRIPT).href)});
    compileI18nCatalogs(${JSON.stringify(appRoot)});
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
      timeout: COMPILE_TIMEOUT_MS + 15_000,
    });
    child.stdout.once('data', (chunk: Buffer) => {
      if (chunk.toString() === '+') sample();
      child.stdin.end();
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(`a concurrent compile exited ${String(code)} ${String(signal)}: ${stderr}`),
          ),
    );
  });
}

describe('i18n catalog compile', { timeout: COMPILE_TIMEOUT_MS + 30_000 }, () => {
  let compiledTemplate = '';

  beforeAll(() => {
    compiledTemplate = buildAppPackageFixture(mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX)));
    compileI18nCatalogs(compiledTemplate);
  }, COMPILE_TIMEOUT_MS);

  afterAll(() => rmSync(compiledTemplate, { recursive: true, force: true }));

  function compiledApp(fixtureRoot: string): string {
    cpSync(compiledTemplate, fixtureRoot, { recursive: true });
    return fixtureRoot;
  }

  test('a checkout with no compiled catalogs gets one for every configured locale, the pseudolocale included', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = buildAppPackageFixture(fixtureRoot);

      expect(
        compileI18nCatalogs(appRoot).sort(),
        'src/locales/*/messages.json is ignored by git, so a fresh clone starts with none; a locale left out here is one the app imports and Vite cannot resolve',
      ).toEqual(CONFIGURED_LOCALES);
      for (const locale of CONFIGURED_LOCALES) {
        expect(JSON.parse(readFileSync(compiledPath(appRoot, locale), 'utf-8'))).toHaveProperty(
          'messages',
        );
      }
    });
  });

  test('a run over current catalogs writes nothing, with its stamp, without it, or after a config change that voids it', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = compiledApp(fixtureRoot);
      const before = CONFIGURED_LOCALES.map((locale) => catalogIdentity(appRoot, locale));

      mockedMkdtemp.mockClear();
      expect(
        compileI18nCatalogs(appRoot),
        'every build, typecheck and test tier calls the compile, so a run with nothing to do must not touch a catalog',
      ).toEqual([]);
      expect(
        mockedMkdtemp,
        'a run the stamp covers must not compile at all, or every tier pays for a lingui compile',
      ).not.toHaveBeenCalled();
      rmSync(join(appRoot, 'node_modules', '.cache', 'ok-i18n-catalogs.json'));
      expect(
        compileI18nCatalogs(appRoot),
        'a lost stamp, as after a fresh install, must still leave byte-identical catalogs alone, or a running dev server reloads every connected browser',
      ).toEqual([]);

      const configPath = join(appRoot, 'lingui.config.ts');
      writeFileSync(configPath, `${readFileSync(configPath, 'utf-8')}\n`, 'utf-8');
      mockedMkdtemp.mockClear();
      expect(compileI18nCatalogs(appRoot)).toEqual([]);
      expect(
        mockedMkdtemp,
        'a config change can change every catalog, so a stamp that ignores the config serves output the config no longer produces',
      ).toHaveBeenCalledTimes(1);

      const after = CONFIGURED_LOCALES.map((locale) => catalogIdentity(appRoot, locale));
      expect(after).toEqual(before);
    });
  });

  test('editing one translation rewrites only that locale', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = compiledApp(fixtureRoot);
      const identity = (locale: string) => catalogIdentity(appRoot, locale);
      const siblings = CONFIGURED_LOCALES.filter((locale) => locale !== EDITED_LOCALE);
      const siblingsBefore = siblings.map(identity);
      const editedBefore = identity(EDITED_LOCALE);

      editOneTranslation(appRoot, EDITED_LOCALE);

      expect(
        compileI18nCatalogs(appRoot),
        'a stamp that survived a .po edit would serve the old translation; a compile that rewrites sibling locales bumps files nothing changed',
      ).toEqual([EDITED_LOCALE]);
      expect(readFileSync(compiledPath(appRoot, EDITED_LOCALE), 'utf-8')).toContain(
        PROBE_TRANSLATION,
      );
      expect(
        siblings.map(identity),
        'a sibling catalog whose bytes did not change must keep its inode and mtime, or a running Vite dev server reloads every connected browser',
      ).toEqual(siblingsBefore);
      expect(
        identity(EDITED_LOCALE)[0],
        'the edited catalog must arrive by rename, which gives it a new inode; an in-place write lets a concurrent reader see it half-written',
      ).not.toBe(editedBefore[0]);
    });
  });

  test('a deleted and a hand-edited compiled catalog are both written again', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = compiledApp(fixtureRoot);
      const compiled = compiledBytes(appRoot);

      rmSync(compiledPath(appRoot, UNCOMPILED_LOCALE));
      writeFileSync(compiledPath(appRoot, EDITED_LOCALE), '{"messages":{}}', 'utf-8');

      expect(compileI18nCatalogs(appRoot).sort()).toEqual(
        [EDITED_LOCALE, UNCOMPILED_LOCALE].sort(),
      );
      expect(compiledBytes(appRoot)).toEqual(compiled);
    });
  });

  test('a source catalog no configured locale compiles fails, naming the locale and the config, and changes no catalog', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = compiledApp(fixtureRoot);
      const before = compiledBytes(appRoot);
      editOneTranslation(appRoot, EDITED_LOCALE);
      const orphanDir = join(appRoot, 'src', 'locales', UNCONFIGURED_LOCALE);
      mkdirSync(orphanDir, { recursive: true });
      copyFileSync(
        join(appRoot, 'src', 'locales', UNCOMPILED_LOCALE, 'messages.po'),
        join(orphanDir, 'messages.po'),
      );

      const raised = raiseFrom(() => compileI18nCatalogs(appRoot));

      expect(
        raised,
        'a translated catalog nothing compiles is a language a user can never get, and passing over it silently hides that',
      ).toBeInstanceOf(Error);
      expect((raised as Error).message).toContain(UNCONFIGURED_LOCALE);
      expect((raised as Error).message).toContain('does not list the locale');
      expect((raised as Error).message).toContain('lingui.config.ts');
      expect(
        compiledBytes(appRoot),
        'lingui had already compiled the edited locale when the orphan was found, so a compile that publishes before it validates leaves a mix of two compiles',
      ).toEqual(before);
    });
  });

  test('a compile that fails leaves the compiled catalogs as they were', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = compiledApp(fixtureRoot);
      const before = compiledBytes(appRoot);
      editOneTranslation(appRoot, EDITED_LOCALE);
      const configPath = join(appRoot, 'lingui.config.ts');
      writeFileSync(
        configPath,
        `${readFileSync(configPath, 'utf-8')}\nexport const broken = ;\n`,
        'utf-8',
      );

      const raised = raiseFrom(() => compileI18nCatalogs(appRoot));

      expect(raised).toBeInstanceOf(Error);
      expect((raised as Error).message).toContain('could not compile the i18n catalogs');
      expect(
        compiledBytes(appRoot),
        'a failed compile that already replaced some catalogs leaves the app serving a mix of two compiles',
      ).toEqual(before);
    });
  });

  test('concurrent cold runs never expose a half-written catalog', async () => {
    await withTempDir(TEMP_DIR_PREFIX, async (fixtureRoot) => {
      const appRoot = buildAppPackageFixture(join(fixtureRoot, 'shared'));

      const expected = compiledBytes(compiledTemplate);
      for (const bytes of expected.values()) JSON.parse(bytes);
      const unreadable = new Set<string>();
      const seen = new Set<string>();
      let witnessed = false;
      function sample() {
        let read = false;
        for (const [locale, bytes] of expected) {
          try {
            if (readFileSync(compiledPath(appRoot, locale), 'utf-8') !== bytes) {
              unreadable.add(locale);
            }
            seen.add(locale);
            read = true;
          } catch (error) {
            if (
              !seen.has(locale) &&
              error instanceof Error &&
              'code' in error &&
              error.code === 'ENOENT'
            )
              continue;
            unreadable.add(`${locale}: ${String(error)}`);
          }
        }
        return read;
      }
      let settled = false;
      const runs = Promise.allSettled(
        Array.from({ length: CONCURRENT_RUNS }, () =>
          compileInChild(appRoot, () => {
            if (sample()) witnessed = true;
          }),
        ),
      ).finally(() => {
        settled = true;
      });
      while (!settled) {
        sample();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      for (const run of await runs) if (run.status === 'rejected') throw run.reason;

      expect(witnessed, 'read a catalog while its publisher was still compiling').toBe(true);
      expect(
        [...unreadable],
        'the build, typecheck and every test tier compile concurrently under one task runner, so any reader that can catch a catalog mid-write fails at random',
      ).toEqual([]);
      expect(compiledBytes(appRoot)).toEqual(expected);
    });
  });
});
