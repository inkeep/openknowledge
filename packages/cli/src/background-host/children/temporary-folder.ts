import { realpathSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export interface TemporaryFolderSystem {
  readonly platform: NodeJS.Platform;
  readonly userHomes: readonly string[];
  readonly temporaryRoots: readonly string[];
  readonly isDirectory: (path: string) => boolean;
}

export interface TemporaryRootSources {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tmpdir: string;
  readonly realpath?: (path: string) => string;
}

const MACOS_USER_TEMPORARY = /^(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/T(?=\/|$)/;

const pathsFor = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);

function realpathOrNull(realpath: (path: string) => string, path: string): string | null {
  try {
    return realpath(path);
  } catch {
    return null;
  }
}

export function pathSpellings(
  path: string,
  platform: NodeJS.Platform,
  realpath: (path: string) => string = realpathSync.native,
): string[] {
  const resolved = pathsFor(platform).resolve(path);
  const real = realpathOrNull(realpath, resolved);
  return real === null || real === resolved ? [resolved] : [resolved, real];
}

export function isDirectoryNow(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function temporaryRootsOf(sources: TemporaryRootSources): string[] {
  const paths = pathsFor(sources.platform);
  const { env } = sources;
  const named =
    sources.platform === 'win32'
      ? [
          sources.tmpdir,
          env.TEMP,
          env.TMP,
          env.SystemRoot === undefined ? undefined : paths.join(env.SystemRoot, 'Temp'),
        ]
      : [sources.tmpdir, env.TMPDIR, '/tmp', '/var/tmp'];
  const roots = new Set<string>();
  for (const candidate of named) {
    if (candidate === undefined || candidate === '' || !paths.isAbsolute(candidate)) continue;
    for (const root of pathSpellings(candidate, sources.platform, sources.realpath)) {
      if (paths.parse(root).root !== root) roots.add(root);
    }
  }
  return [...roots];
}

export function isInTemporaryFolder(folder: string, system: TemporaryFolderSystem): boolean {
  const paths = pathsFor(system.platform);
  const inside = (parent: string, child: string) => {
    const relative = paths.relative(parent, child);
    return (
      relative === '' ||
      (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative))
    );
  };
  const target = paths.resolve(folder);
  const userTemporary =
    system.platform === 'darwin' ? MACOS_USER_TEMPORARY.exec(target)?.[0] : undefined;
  const roots =
    userTemporary === undefined ? system.temporaryRoots : [...system.temporaryRoots, userTemporary];
  const root = roots.find(
    (candidate) => paths.relative(candidate, target) !== '' && inside(candidate, target),
  );
  if (root === undefined) return false;
  const inSandboxHome = system.userHomes.some(
    (home) => inside(home, target) && roots.some((candidate) => inside(candidate, home)),
  );
  return !inSandboxHome && system.isDirectory(root);
}
