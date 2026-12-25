import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  folderStatKind,
  isBundleDirectory,
  type OpenBoundFolderDeps,
  openBoundFolder,
} from './open-folder.ts';

function deps(overrides: Partial<OpenBoundFolderDeps> = {}): OpenBoundFolderDeps & {
  openPath: ReturnType<typeof vi.fn>;
} {
  const openPath = vi.fn(async (_folder: string) => '');
  const base: OpenBoundFolderDeps = {
    statKind: () => 'directory',
    realpath: (folder: string) => folder,
    openPath,
  };
  return { ...base, ...overrides } as OpenBoundFolderDeps & {
    openPath: ReturnType<typeof vi.fn>;
  };
}

describe('openBoundFolder', () => {
  test('an unbound brain never reaches the OS', async () => {
    const d = deps();
    await expect(openBoundFolder(null, d)).resolves.toEqual({ ok: false, reason: 'not-bound' });
    await expect(openBoundFolder('', d)).resolves.toEqual({ ok: false, reason: 'not-bound' });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a folder that is gone is reported, not opened', async () => {
    const d = deps({ statKind: () => 'missing' });
    await expect(openBoundFolder('/gone', d)).resolves.toEqual({
      ok: false,
      reason: 'folder-missing',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a symlink at the bound path is refused rather than followed', async () => {
    const d = deps({ statKind: () => 'symlink' });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a file where a directory was bound is refused', async () => {
    const d = deps({ statKind: () => 'other' });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toMatchObject({ ok: false });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a macOS bundle directory is refused', async () => {
    const d = deps({ platform: 'darwin' });
    await expect(openBoundFolder('/Applications/Some.app', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a path that no longer canonicalizes to itself is refused', async () => {
    const d = deps({ realpath: () => '/somewhere/else' });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a path whose realpath throws is reported as missing', async () => {
    const d = deps({
      realpath: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'folder-missing',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('an admitted canonical directory is handed to the OS verbatim', async () => {
    const d = deps();
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({ ok: true });
    expect(d.openPath).toHaveBeenCalledWith('/Users/me/Notes');
  });

  test('an OS refusal string becomes an error result', async () => {
    const d = deps({ openPath: vi.fn(async () => 'No application knows how to open this') });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
  });
});

const BUNDLE_EXTENSIONS = [
  'action',
  'app',
  'appex',
  'bundle',
  'component',
  'framework',
  'kext',
  'mdimporter',
  'mpkg',
  'osax',
  'pkg',
  'plugin',
  'prefPane',
  'qlgenerator',
  'saver',
  'scptd',
  'service',
  'sparsebundle',
  'systemextension',
  'wdgt',
  'workflow',
  'xpc',
];

describe('isBundleDirectory', () => {
  test.each(BUNDLE_EXTENSIONS)('a folder named like a .%s package is one, in any case', (ext) => {
    expect(isBundleDirectory(`/Users/me/Documents/Team.${ext}`, 'darwin')).toBe(true);
    expect(isBundleDirectory(`/Users/me/Documents/Team.${ext.toUpperCase()}`, 'darwin')).toBe(true);
    expect(isBundleDirectory(`/Users/me/Documents/Team.${ext}/`, 'darwin')).toBe(true);
  });

  test.each(BUNDLE_EXTENSIONS)('a folder inside a .%s package is refused with it', (ext) => {
    expect(isBundleDirectory(`/Users/me/Team.${ext}/Contents/Notes`, 'darwin')).toBe(true);
  });

  test.each([
    '/Users/me/apple',
    '/Users/me/app',
    '/Users/me/Team.apps',
    '/Users/me/app.notes',
    '/Users/me/Release v1.2',
    '/Users/me/site.com',
    '/Users/me/Next.js',
    '/Users/me/.config/Notes',
  ])('%s is an ordinary folder', (folder) => {
    expect(isBundleDirectory(folder, 'darwin')).toBe(false);
  });
});

test.each([
  '/Users/me/Team.prefPane',
  '/Users/me/Team.workflow/Notes',
  '/Users/me/Team.PKG',
  '/Users/me/notes.service',
  '/Users/me/editor.plugin/Notes',
])('Open Folder never hands %s to the OS on a Mac', async (folder) => {
  const d = deps({ platform: 'darwin' });
  await expect(openBoundFolder(folder, d)).resolves.toEqual({ ok: false, reason: 'error' });
  expect(d.openPath).not.toHaveBeenCalled();
});

test.each([
  { platform: 'linux', folder: '/home/me/notes.service' },
  { platform: 'linux', folder: '/home/me/editor.plugin/Notes' },
  { platform: 'win32', folder: 'C:\\Users\\me\\notes.service' },
  { platform: 'win32', folder: 'C:\\Users\\me\\editor.plugin\\Notes' },
] as const)(
  'Open Folder opens $folder on $platform, where that name is an ordinary folder',
  async ({ platform, folder }) => {
    const d = deps({ platform });
    await expect(openBoundFolder(folder, d)).resolves.toEqual({ ok: true });
    expect(d.openPath).toHaveBeenCalledWith(folder);
  },
);

describe('folderStatKind', () => {
  test('separates a directory, a file, a symlink and a missing path', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-open-folder-'));
    try {
      const dir = join(root, 'notes');
      mkdirSync(dir);
      const file = join(root, 'note.md');
      writeFileSync(file, '# hi\n');
      const link = join(root, 'link');
      symlinkSync(dir, link);

      expect(folderStatKind(dir)).toBe('directory');
      expect(folderStatKind(file)).toBe('other');
      expect(folderStatKind(link)).toBe('symlink');
      expect(folderStatKind(join(root, 'missing'))).toBe('missing');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
