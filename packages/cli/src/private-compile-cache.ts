import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { homedir as userHome } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';

const ROOT_UID = 0;
const STICKY = 0o1000;
const WRITABLE_BY_OTHERS = 0o022;
const OPEN_TO_OTHERS = 0o077;
const PRODUCT_DIRNAME = 'openknowledge';
const COMPILE_CACHE_DIRNAME = 'node-compile-cache';

interface PrivateCompileCacheOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: () => string;
  readonly getuid?: () => number;
  readonly lstat?: (path: string) => Stats;
  readonly enable?: (directory?: string) => unknown;
}

export interface CompileCacheLocation {
  readonly cacheHome: string;
  readonly productDir: string;
  readonly compileCacheDir: string;
}

interface PathOps {
  readonly isAbsolute: (path: string) => boolean;
  readonly join: (...paths: string[]) => string;
  readonly resolve: (...paths: string[]) => string;
}

function resolveCacheHome(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homedir: () => string,
  pathApi: PathOps,
): string | undefined {
  if (platform === 'win32') return undefined;
  if (platform === 'darwin') {
    const home = homedir();
    return pathApi.isAbsolute(home) ? pathApi.join(home, 'Library', 'Caches') : undefined;
  }
  const xdg = env.XDG_CACHE_HOME;
  const cacheHome =
    xdg && pathApi.isAbsolute(xdg) ? pathApi.resolve(xdg) : pathApi.join(homedir(), '.cache');
  return pathApi.isAbsolute(cacheHome) ? cacheHome : undefined;
}

export function compileCacheLocation({
  platform = process.platform,
  env = process.env,
  homedir = userHome,
}: Pick<PrivateCompileCacheOptions, 'platform' | 'env' | 'homedir'> = {}):
  | CompileCacheLocation
  | undefined {
  const cacheHome = resolveCacheHome(platform, env, homedir, posix);
  if (cacheHome === undefined) return undefined;
  const productDir = posix.join(cacheHome, PRODUCT_DIRNAME);
  return {
    cacheHome,
    productDir,
    compileCacheDir: posix.join(productDir, COMPILE_CACHE_DIRNAME),
  };
}

function createFolder(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}

function withAncestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...withAncestors(parent)];
}

function onlyTrustedAccountsCanReplaceEntries(stat: Stats, uid: number | undefined): boolean {
  if (stat.uid !== uid && stat.uid !== ROOT_UID) return false;
  if (stat.isSymbolicLink()) return true;
  return (stat.mode & WRITABLE_BY_OTHERS) === 0 || (stat.mode & STICKY) !== 0;
}

function hasPrivateTempDir({
  env = process.env,
  getuid = process.getuid,
  lstat = lstatSync,
}: PrivateCompileCacheOptions): boolean {
  const raw = env.TMPDIR || env.TMP || env.TEMP;
  if (!raw || !isAbsolute(raw)) return false;
  const uid = getuid?.();
  if (uid === undefined) return false;
  try {
    const tempDir = resolve(raw);
    const realTemp = realpathSync(tempDir);
    const ancestors = new Set([...withAncestors(tempDir), ...withAncestors(realTemp)]);
    for (const path of ancestors) {
      if (!onlyTrustedAccountsCanReplaceEntries(lstat(path), uid)) return false;
    }
    const stat = lstat(realTemp);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & OPEN_TO_OTHERS) === 0;
  } catch {
    return false;
  }
}

function privateCacheFolder({
  platform = process.platform,
  env = process.env,
  homedir = userHome,
  getuid = process.getuid,
  lstat = lstatSync,
}: PrivateCompileCacheOptions): string | undefined {
  const uid = getuid?.();
  const ensureOwnFolder = (path: string, forbiddenMode: number): boolean => {
    createFolder(path);
    const stat = lstat(path);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & forbiddenMode) === 0;
  };
  try {
    const cacheHome = resolveCacheHome(platform, env, homedir, {
      isAbsolute,
      join,
      resolve,
    });
    if (cacheHome === undefined) return undefined;
    const parent = dirname(cacheHome);
    const realParent = realpathSync(parent);
    const ancestors = new Set([...withAncestors(parent), ...withAncestors(realParent)]);
    for (const path of ancestors)
      if (!onlyTrustedAccountsCanReplaceEntries(lstat(path), uid)) return undefined;
    const base = join(realParent, basename(cacheHome));
    const product = join(base, PRODUCT_DIRNAME);
    const compileCache = join(product, COMPILE_CACHE_DIRNAME);
    const usable =
      ensureOwnFolder(base, WRITABLE_BY_OTHERS) &&
      ensureOwnFolder(product, WRITABLE_BY_OTHERS) &&
      ensureOwnFolder(compileCache, OPEN_TO_OTHERS);
    return usable ? compileCache : undefined;
  } catch {
    return undefined;
  }
}

export function enablePrivateCompileCache(options: PrivateCompileCacheOptions = {}): void {
  const { platform = process.platform, env = process.env, enable = enableCompileCache } = options;
  if (env.NODE_DISABLE_COMPILE_CACHE) return;
  if (
    env.NODE_COMPILE_CACHE?.trim() ||
    platform === 'win32' ||
    (platform === 'darwin' && hasPrivateTempDir(options))
  ) {
    enable();
    return;
  }
  const folder = privateCacheFolder(options);
  if (folder) enable(folder);
}
