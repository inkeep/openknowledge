import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { folderModeDeniesWrites } from '../../../test-support/capabilities.test-helper.ts';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { compileCacheLocation, enablePrivateCompileCache } from './private-compile-cache.ts';

const PRODUCT_FOLDER = '.cache/openknowledge';
const COMPILE_CACHE = '.cache/openknowledge/node-compile-cache';
const OWN_FOLDERS = ['.cache', PRODUCT_FOLDER, COMPILE_CACHE];
const DARWIN_COMPILE_CACHE = 'Library/Caches/openknowledge/node-compile-cache';

const makeTempDir = createTempDirFactory(afterEach);
let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(makeTempDir('ok-compile-cache-'));
  home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
});

function enableCalls(options: Parameters<typeof enablePrivateCompileCache>[0] = {}) {
  const enable = vi.fn<(directory?: string) => void>();
  enablePrivateCompileCache({
    platform: 'linux',
    env: {},
    homedir: () => home,
    enable,
    ...options,
  });
  return enable.mock.calls;
}

function permissions(path: string): number {
  return lstatSync(path).mode & 0o777;
}

function ownedBySomeoneElse(foreign: string) {
  return (path: string) => {
    const stat = lstatSync(path);
    if (path === foreign) stat.uid += 1;
    return stat;
  };
}

describe('where Node chooses the compile cache folder', () => {
  test('win32 keeps its per-user temporary folder', () => {
    expect(enableCalls({ platform: 'win32' })).toEqual([[]]);
    expect(readdirSync(home)).toEqual([]);
  });

  test('an explicit NODE_COMPILE_CACHE is left to Node', () => {
    expect(enableCalls({ env: { NODE_COMPILE_CACHE: join(root, 'chosen') } })).toEqual([[]]);
    expect(readdirSync(home)).toEqual([]);
  });

  test.for([{}, { NODE_COMPILE_CACHE: '/chosen' }])(
    'NODE_DISABLE_COMPILE_CACHE turns the cache off with %o',
    (env) => {
      expect(enableCalls({ env: { ...env, NODE_DISABLE_COMPILE_CACHE: '1' } })).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
    },
  );

  test('compileCacheLocation resolves the owned cache folder per platform', () => {
    expect(compileCacheLocation({ platform: 'linux', homedir: () => '/home/x', env: {} })).toEqual({
      cacheHome: '/home/x/.cache',
      productDir: '/home/x/.cache/openknowledge',
      compileCacheDir: '/home/x/.cache/openknowledge/node-compile-cache',
    });
    expect(
      compileCacheLocation({
        platform: 'linux',
        homedir: () => '/home/x',
        env: { XDG_CACHE_HOME: '/xdg/cache/' },
      }),
    ).toEqual({
      cacheHome: '/xdg/cache',
      productDir: '/xdg/cache/openknowledge',
      compileCacheDir: '/xdg/cache/openknowledge/node-compile-cache',
    });
    expect(
      compileCacheLocation({
        platform: 'linux',
        homedir: () => '/home/x',
        env: { XDG_CACHE_HOME: 'relative/cache' },
      })?.compileCacheDir,
    ).toBe('/home/x/.cache/openknowledge/node-compile-cache');
    expect(
      compileCacheLocation({ platform: 'darwin', homedir: () => '/Users/x', env: {} }),
    ).toEqual({
      cacheHome: '/Users/x/Library/Caches',
      productDir: '/Users/x/Library/Caches/openknowledge',
      compileCacheDir: '/Users/x/Library/Caches/openknowledge/node-compile-cache',
    });
    expect(
      compileCacheLocation({ platform: 'win32', homedir: () => 'C:\\Users\\x', env: {} }),
    ).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('the private folder on macOS', () => {
  test('keeps a private owner-only TMPDIR', () => {
    const privateTmp = join(root, 'private-tmp');
    mkdirSync(privateTmp, { mode: 0o700 });
    expect(enableCalls({ platform: 'darwin', env: { TMPDIR: `${privateTmp}/` } })).toEqual([[]]);
    expect(readdirSync(home)).toEqual([]);
  });

  test('uses Library/Caches when TMPDIR is unset', () => {
    mkdirSync(join(home, 'Library', 'Caches'), { recursive: true, mode: 0o700 });
    expect(enableCalls({ platform: 'darwin', env: {} })).toEqual([
      [join(home, DARWIN_COMPILE_CACHE)],
    ]);
    expect(permissions(join(home, DARWIN_COMPILE_CACHE))).toBe(0o700);
  });

  test('uses Library/Caches when TMPDIR is whitespace or has stray spaces', () => {
    mkdirSync(join(home, 'Library', 'Caches'), { recursive: true, mode: 0o700 });
    const privateTmp = join(root, 'private-tmp');
    mkdirSync(privateTmp, { mode: 0o700 });
    expect(enableCalls({ platform: 'darwin', env: { TMPDIR: ' ', TMP: privateTmp } })).toEqual([
      [join(home, DARWIN_COMPILE_CACHE)],
    ]);
    expect(enableCalls({ platform: 'darwin', env: { TMPDIR: `${privateTmp} ` } })).toEqual([
      [join(home, DARWIN_COMPILE_CACHE)],
    ]);
  });

  test('uses Library/Caches when a private TMPDIR sits inside a world-writable folder', () => {
    mkdirSync(join(home, 'Library', 'Caches'), { recursive: true, mode: 0o700 });
    const sharedParent = join(root, 'shared-parent');
    const nestedTmp = join(sharedParent, 'private-tmp');
    mkdirSync(nestedTmp, { recursive: true, mode: 0o700 });
    chmodSync(sharedParent, 0o777);
    expect(enableCalls({ platform: 'darwin', env: { TMPDIR: nestedTmp } })).toEqual([
      [join(home, DARWIN_COMPILE_CACHE)],
    ]);
  });

  test('uses Library/Caches when TMPDIR is shared or owned by another account', () => {
    mkdirSync(join(home, 'Library', 'Caches'), { recursive: true, mode: 0o700 });
    const sharedTmp = join(root, 'shared-tmp');
    mkdirSync(sharedTmp);
    chmodSync(sharedTmp, 0o1777);
    expect(enableCalls({ platform: 'darwin', env: { TMPDIR: sharedTmp } })).toEqual([
      [join(home, DARWIN_COMPILE_CACHE)],
    ]);

    const otherTmp = join(root, 'other-tmp');
    mkdirSync(otherTmp, { mode: 0o700 });
    expect(
      enableCalls({
        platform: 'darwin',
        env: { TMPDIR: otherTmp },
        lstat: ownedBySomeoneElse(otherTmp),
      }),
    ).toEqual([[join(home, DARWIN_COMPILE_CACHE)]]);
  });
});

describe.skipIf(process.platform === 'win32')('the private folder on Linux', () => {
  test.for([
    { name: 'the home folder', env: {}, cacheHome: 'home/.cache' },
    { name: 'XDG_CACHE_HOME', env: { XDG_CACHE_HOME: 'xdg' }, cacheHome: 'xdg' },
    { name: 'XDG_CACHE_HOME with a slash', env: { XDG_CACHE_HOME: 'xdg/' }, cacheHome: 'xdg' },
  ])('is created for its owner only under $name', ({ env, cacheHome }) => {
    const absolute = Object.fromEntries(
      Object.entries(env).map(([name, folder]) => [name, `${root}/${folder}`]),
    );
    const hostUmask = process.umask(0o022);
    onTestFinished(() => void process.umask(hostUmask));
    const product = join(root, cacheHome, 'openknowledge');
    const cache = join(product, 'node-compile-cache');
    expect(enableCalls({ env: absolute })).toEqual([[cache]]);
    expect([join(root, cacheHome), product, cache].map(permissions)).toEqual([0o700, 0o700, 0o700]);
  });

  test('a relative XDG_CACHE_HOME is ignored in favor of the home folder', () => {
    expect(enableCalls({ env: { XDG_CACHE_HOME: 'relative/cache' } })).toEqual([
      [join(home, COMPILE_CACHE)],
    ]);
    expect(existsSync('relative')).toBe(false);
  });

  test('is reused by later starts, inside folders others can read', () => {
    expect(enableCalls()).toEqual([[join(home, COMPILE_CACHE)]]);
    for (const folder of [home, join(home, '.cache'), join(home, PRODUCT_FOLDER)])
      chmodSync(folder, 0o755);
    expect(enableCalls()).toEqual([[join(home, COMPILE_CACHE)]]);
  });

  test.for(OWN_FOLDERS)('is refused when %s is a symbolic link', (folder) => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { mode: '0700' });
    mkdirSync(join(home, folder, '..'), { recursive: true, mode: '0700' });
    symlinkSync(elsewhere, join(home, folder));
    expect(enableCalls()).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test('is refused when a private file has its name', () => {
    mkdirSync(join(home, PRODUCT_FOLDER), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, COMPILE_CACHE), '', { mode: 0o600 });
    expect(enableCalls()).toEqual([]);
  });

  test.for(['..', '.', ...OWN_FOLDERS])(
    'is refused when %s belongs to another account',
    (folder) => {
      expect(enableCalls()).toEqual([[join(home, COMPILE_CACHE)]]);
      expect(enableCalls({ lstat: ownedBySomeoneElse(join(home, folder)) })).toEqual([]);
    },
  );

  test('is refused when the account does not own the folders', () => {
    const uid = lstatSync(home).uid;
    expect(enableCalls({ getuid: () => uid })).toEqual([[join(home, COMPILE_CACHE)]]);
    expect(enableCalls({ getuid: () => uid + 1 })).toEqual([]);
  });

  test.for([
    { folder: COMPILE_CACHE, mode: '0755' },
    { folder: COMPILE_CACHE, mode: '0750' },
    { folder: COMPILE_CACHE, mode: '0777' },
    { folder: PRODUCT_FOLDER, mode: '0775' },
    { folder: PRODUCT_FOLDER, mode: '0757' },
    { folder: '.cache', mode: '0775' },
    { folder: '.cache', mode: '0757' },
    { folder: '.', mode: '0775' },
    { folder: '.', mode: '0757' },
  ])('is refused when $folder has mode $mode', ({ folder, mode }) => {
    expect(enableCalls()).toEqual([[join(home, COMPILE_CACHE)]]);
    chmodSync(join(home, folder), Number.parseInt(mode, 8));
    expect(enableCalls()).toEqual([]);
  });

  test('is allowed under a shared folder only when its sticky bit protects other entries', () => {
    const shared = join(root, 'shared');
    const cacheHome = join(shared, 'cache');
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    const env = { XDG_CACHE_HOME: cacheHome };
    expect(enableCalls({ env })).toEqual([]);
    expect(readdirSync(shared)).toEqual([]);
    chmodSync(shared, 0o1777);
    expect(enableCalls({ env })).toEqual([[join(cacheHome, 'openknowledge/node-compile-cache')]]);
  });

  test('resolves a linked home folder, unless another account owns the link', () => {
    const link = join(root, 'linked-home');
    symlinkSync(home, link);
    const homedir = () => link;
    expect(enableCalls({ homedir, lstat: ownedBySomeoneElse(link) })).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    expect(enableCalls({ homedir })).toEqual([[join(home, COMPILE_CACHE)]]);
  });

  test('checks the folders a linked home folder leads to', () => {
    const shared = join(root, 'shared');
    mkdirSync(join(shared, 'home'), { recursive: true, mode: 0o700 });
    chmodSync(shared, 0o777);
    const link = join(root, 'linked-home');
    symlinkSync(join(shared, 'home'), link);
    expect(enableCalls({ homedir: () => link })).toEqual([]);
    expect(readdirSync(join(shared, 'home'))).toEqual([]);
  });

  test.for([
    { name: 'has no parent folder', cacheHome: 'missing/cache' },
    { name: 'is inside a file', cacheHome: 'file/cache' },
    { name: 'is a file', cacheHome: 'file' },
  ])('is skipped when XDG_CACHE_HOME $name', ({ cacheHome }) => {
    writeFileSync(join(root, 'file'), '');
    expect(enableCalls({ env: { XDG_CACHE_HOME: join(root, cacheHome) } })).toEqual([]);
    expect(readdirSync(root).sort()).toEqual(['file', 'home']);
    expect(readdirSync(home)).toEqual([]);
  });

  test.skipIf(!folderModeDeniesWrites())('is skipped when the home folder is read-only', () => {
    chmodSync(home, 0o500);
    expect(enableCalls()).toEqual([]);
  });

  test.for(['', 'relative/home'])('is skipped when the home folder is "%s"', (folder) => {
    expect(enableCalls({ homedir: () => folder })).toEqual([]);
    expect(
      enableCalls({ homedir: () => folder, env: { XDG_CACHE_HOME: 'relative/cache' } }),
    ).toEqual([]);
    expect(existsSync('relative')).toBe(false);
  });
});
