import { lstatSync } from 'node:fs';
import type { CloudFolderOpenResult } from '@inkeep/openknowledge-core/desktop-bridge';

export type FolderStatKind = 'directory' | 'symlink' | 'other' | 'missing';

export interface OpenBoundFolderDeps {
  readonly statKind: (folder: string) => FolderStatKind;
  readonly realpath: (folder: string) => string;
  readonly openPath: (folder: string) => Promise<string>;
  readonly platform?: NodeJS.Platform;
}

export function folderStatKind(folder: string): FolderStatKind {
  try {
    const stat = lstatSync(folder);
    if (stat.isSymbolicLink()) return 'symlink';
    return stat.isDirectory() ? 'directory' : 'other';
  } catch {
    return 'missing';
  }
}

const BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'action',
  'app',
  'appex',
  'bundle',
  'component',
  'dext',
  'framework',
  'help',
  'ibplugin',
  'inputplugin',
  'kext',
  'mdimporter',
  'menu',
  'mpkg',
  'nib',
  'osax',
  'pkg',
  'plugin',
  'prefpane',
  'qlgenerator',
  'saver',
  'scptd',
  'service',
  'sparsebundle',
  'systemextension',
  'wdgt',
  'workflow',
  'x11app',
  'xpc',
]);

function isNamedLikeBundle(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot !== -1 && BUNDLE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export function isBundleDirectory(folder: string, platform: NodeJS.Platform): boolean {
  return platform === 'darwin' && folder.split('/').some(isNamedLikeBundle);
}

export async function openBoundFolder(
  folder: string | null,
  deps: OpenBoundFolderDeps,
): Promise<CloudFolderOpenResult> {
  if (folder === null || folder.length === 0) return { ok: false, reason: 'not-bound' };
  const kind = deps.statKind(folder);
  if (kind === 'missing') return { ok: false, reason: 'folder-missing' };
  if (kind !== 'directory') return { ok: false, reason: 'error' };
  if (isBundleDirectory(folder, deps.platform ?? process.platform))
    return { ok: false, reason: 'error' };
  let canonical: string;
  try {
    canonical = deps.realpath(folder);
  } catch {
    return { ok: false, reason: 'folder-missing' };
  }
  if (canonical !== folder) return { ok: false, reason: 'error' };
  // STOP: second sanctioned `shell.openPath` call site beside `openAssetSafely` (asset-allowlist.ts) — the argument is the persisted binding's canonical folder, admitted above as a real directory that is its own realpath and not a macOS bundle, never a renderer-supplied path.
  const osError = await deps.openPath(folder);
  return osError.length === 0 ? { ok: true } : { ok: false, reason: 'error' };
}
