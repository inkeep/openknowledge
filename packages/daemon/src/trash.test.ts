import nodeFs, {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import nodeFsPromises, * as fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { WriteEscapeError } from './folder-escape.ts';
import { FileChangedWhileMovedError, Trash, type TrashFsAdapter } from './trash.ts';

describe('Trash', () => {
  let root: string;
  let boundFolder: string;
  let trashDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-daemon-trash-'));
    boundFolder = join(root, 'content');
    trashDir = join(root, 'state', 'trash');
    mkdirSync(boundFolder, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('recovers a file into the trash with its content and removes the original', async () => {
    writeFileSync(join(boundFolder, 'note.md'), 'keep me');
    const trash = new Trash({ boundFolder, trashDir });

    const dest = await trash.recover('note.md', join(boundFolder, 'note.md'));

    expect(existsSync(join(boundFolder, 'note.md'))).toBe(false);
    expect(readFileSync(dest, 'utf8')).toBe('keep me');
    expect(dest.startsWith(trashDir)).toBe(true);
    expect(dest.startsWith(boundFolder)).toBe(false);
  });

  test('preserves the original relative path so a nested file stays findable', async () => {
    mkdirSync(join(boundFolder, 'sub'), { recursive: true });
    writeFileSync(join(boundFolder, 'sub', 'deep.md'), 'nested');
    const trash = new Trash({ boundFolder, trashDir });

    const dest = await trash.recover('sub/deep.md', join(boundFolder, 'sub/deep.md'));

    expect(dest.endsWith(join('sub', 'deep.md'))).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('nested');
  });

  test('preserved bytes land in the trash exactly as read, even when they are not UTF-8', async () => {
    const bytes = Uint8Array.from([0x23, 0x20, 0xff, 0xfe, 0x00, 0x80, 0x0a]);
    const trash = new Trash({ boundFolder, trashDir });

    const dest = await trash.preserveBytes('sub/note.md', 'repair/stamp', bytes);

    expect(dest).toBe(join(trashDir, 'repair/stamp', 'sub/note.md'));
    expect(readFileSync(dest).equals(Buffer.from(bytes))).toBe(true);
  });

  test('repeated recovery of the same path never clobbers an earlier copy', async () => {
    const trash = new Trash({ boundFolder, trashDir });
    writeFileSync(join(boundFolder, 'note.md'), 'first');
    const firstDest = await trash.recover('note.md', join(boundFolder, 'note.md'));
    writeFileSync(join(boundFolder, 'note.md'), 'second');
    const secondDest = await trash.recover('note.md', join(boundFolder, 'note.md'));

    expect(firstDest).not.toBe(secondDest);
    expect(readFileSync(firstDest, 'utf8')).toBe('first');
    expect(readFileSync(secondDest, 'utf8')).toBe('second');
  });

  test('a cross-device trash falls back to copy-then-remove and still recovers content', async () => {
    const exdevAdapter: TrashFsAdapter = {
      mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
      rename: async () => {
        const err: NodeJS.ErrnoException = new Error('cross-device link');
        err.code = 'EXDEV';
        throw err;
      },
      copyFile: (from, to) => fsp.copyFile(from, to),
      writeFile: (path, content) => fsp.writeFile(path, content, 'utf-8'),
      rm: (path) => fsp.rm(path, { force: true }),
    };
    writeFileSync(join(boundFolder, 'note.md'), 'survive the seam');
    const trash = new Trash({ boundFolder, trashDir, fsAdapter: exdevAdapter });

    const dest = await trash.recover('note.md', join(boundFolder, 'note.md'));

    expect(readFileSync(dest, 'utf8')).toBe('survive the seam');
    expect(existsSync(join(boundFolder, 'note.md'))).toBe(false);
  });

  test('a file put back from a cross-device trash is copied into the folder and leaves the trash', async () => {
    const trash = new Trash({
      boundFolder,
      trashDir,
      fsAdapter: {
        mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
        rename: () =>
          Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
        copyFile: (from, to) => fsp.copyFile(from, to),
        writeFile: (path, content) => fsp.writeFile(path, content),
        rm: (path) => fsp.rm(path),
      },
    });
    writeFileSync(join(boundFolder, 'note.md'), 'come back');
    const trashed = await trash.recover('note.md', join(boundFolder, 'note.md'));

    await trash.restore('note.md', trashed);

    expect(readFileSync(join(boundFolder, 'note.md'), 'utf8')).toBe('come back');
    expect(existsSync(trashed)).toBe(false);
  });

  test('a refusal that arrives while the trash folder is made leaves the file in place', async () => {
    const source = join(boundFolder, 'note.md');
    const refusal = new Error('Synthetic pause');
    let denied = false;
    let renames = 0;
    writeFileSync(source, 'keep me');
    const trash = new Trash({
      boundFolder,
      trashDir,
      fsAdapter: {
        mkdir: async (dir) => {
          await fsp.mkdir(dir, { recursive: true });
          denied = true;
        },
        rename: async (from, to) => {
          renames++;
          await fsp.rename(from, to);
        },
        copyFile: (from, to) => fsp.copyFile(from, to),
        writeFile: (path, content) => fsp.writeFile(path, content),
        rm: (path) => fsp.rm(path),
      },
    });
    await expect(
      trash.recover('note.md', source, () => {
        if (denied) throw refusal;
      }),
    ).rejects.toBe(refusal);
    expect(renames).toBe(0);
    expect(readFileSync(source, 'utf8')).toBe('keep me');
  });

  test.each(['before copy', 'after copy'] as const)(
    'cross-device recovery preserves excluded bytes %s',
    async (timing) => {
      const source = join(boundFolder, 'note.md');
      const text = 'SYNTHETIC-EXCLUDED-TRASH-CONTENT';
      const refusal = new Error('Synthetic path exclusion');
      let denied = false;
      let copiedTo: string | undefined;
      let removals = 0;
      writeFileSync(source, text);
      const trash = new Trash({
        boundFolder,
        trashDir,
        fsAdapter: {
          mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
          rename: async () => {
            if (timing === 'before copy') denied = true;
            throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
          },
          copyFile: async (from, to) => {
            await fsp.copyFile(from, to);
            copiedTo = to;
            denied = true;
          },
          writeFile: (path, content) => fsp.writeFile(path, content),
          rm: async (path) => {
            removals++;
            await fsp.rm(path);
          },
        },
      });
      await expect(
        trash.recover('note.md', source, () => {
          if (denied) throw refusal;
        }),
      ).rejects.toBe(refusal);
      expect(readFileSync(source, 'utf8')).toBe(text);
      expect(removals).toBe(0);
      if (timing === 'before copy') expect(copiedTo).toBeUndefined();
      else {
        expect(copiedTo).toBeDefined();
        if (copiedTo === undefined) throw new Error('The forwarded copy did not complete');
        expect(readFileSync(copiedTo, 'utf8')).toBe(text);
      }
    },
  );

  function otherDrive(overrides: Partial<TrashFsAdapter> = {}): TrashFsAdapter {
    return {
      mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
      rename: () =>
        Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
      copyFile: (from, to) => fsp.copyFile(from, to),
      writeFile: (path, content) => fsp.writeFile(path, content),
      rm: (path) => fsp.rm(path, { force: true }),
      ...overrides,
    };
  }

  test.each([
    [
      'replaces a file',
      (source: string, text: string) => {
        writeFileSync(`${source}.save`, text);
        renameSync(`${source}.save`, source);
      },
    ],
    ['rewrites a file in place at the same length', writeFileSync],
  ] as const)(
    'a save that %s during a cross-device recovery stays in the folder and drops the stale trash copy',
    async (_kind, save) => {
      const source = join(boundFolder, 'note.md');
      let copiedTo: string | undefined;
      writeFileSync(source, 'agreed text');
      utimesSync(source, 1_000_000_000, 1_000_000_000);
      const trash = new Trash({
        boundFolder,
        trashDir,
        fsAdapter: otherDrive({
          copyFile: async (from, to) => {
            await fsp.copyFile(from, to);
            copiedTo = to;
            save(source, 'edited text');
          },
        }),
      });

      await expect(trash.recover('note.md', source)).rejects.toBeInstanceOf(
        FileChangedWhileMovedError,
      );
      expect(readFileSync(source, 'utf8')).toBe('edited text');
      expect(copiedTo).toBeDefined();
      if (copiedTo === undefined) throw new Error('expected copy destination');
      expect(existsSync(copiedTo)).toBe(false);
    },
  );

  test('a file removed while it is copied to another drive is recovered from its copy', async () => {
    const source = join(boundFolder, 'note.md');
    writeFileSync(source, 'agreed text');
    const trash = new Trash({
      boundFolder,
      trashDir,
      fsAdapter: otherDrive({
        copyFile: async (from, to) => {
          await fsp.copyFile(from, to);
          unlinkSync(source);
        },
      }),
    });

    const trashed = await trash.recover('note.md', source);

    expect(readFileSync(trashed, 'utf8')).toBe('agreed text');
    expect(existsSync(source)).toBe(false);
  });

  test.each([
    ['is removed', unlinkSync],
    ['is touched', (trashed: string) => utimesSync(trashed, 1_000_000_000, 1_000_000_000)],
  ] as const)(
    'a file put back from another drive stays in the folder when its trash entry %s during the copy',
    async (_kind, disturb) => {
      const trashed = join(trashDir, 'batch', 'photo.png');
      mkdirSync(join(trashDir, 'batch'), { recursive: true });
      writeFileSync(trashed, 'the only copy');
      const trash = new Trash({
        boundFolder,
        trashDir,
        fsAdapter: otherDrive({
          copyFile: async (from, to) => {
            await fsp.copyFile(from, to);
            disturb(trashed);
          },
        }),
      });

      await trash.restore('photo.png', trashed);

      expect(readFileSync(join(boundFolder, 'photo.png'), 'utf8')).toBe('the only copy');
      expect(existsSync(trashed)).toBe(false);
    },
  );

  test('a file put back from another drive does not replace one that appeared at its path', async () => {
    const trashed = join(trashDir, 'batch', 'note.md');
    const destination = join(boundFolder, 'note.md');
    mkdirSync(join(trashDir, 'batch'), { recursive: true });
    writeFileSync(trashed, 'removed text');
    const rename = vi.spyOn(nodeFsPromises, 'rename').mockImplementationOnce(async () => {
      writeFileSync(destination, 'newer text');
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    });
    syncBuiltinESMExports();
    onTestFinished(() => {
      rename.mockRestore();
      syncBuiltinESMExports();
    });

    await expect(
      new Trash({ boundFolder, trashDir }).restore('note.md', trashed),
    ).rejects.toMatchObject({ code: 'EEXIST' });

    expect(readFileSync(destination, 'utf8')).toBe('newer text');
    expect(readFileSync(trashed, 'utf8')).toBe('removed text');
  });

  test.each(['an existing', 'a missing'] as const)(
    'a link to %s folder is moved as a junction when Windows refuses symlinks',
    async (kind) => {
      const target = join(boundFolder, 'docs');
      const source = join(boundFolder, 'alias');
      if (kind === 'an existing') mkdirSync(target);
      symlinkSync(target, source, 'junction');
      const linkText = readlinkSync(source);
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const nativeSymlink = nodeFs.symlinkSync;
      const symlink = vi
        .spyOn(nodeFs, 'symlinkSync')
        .mockImplementation((linkTarget, path, type) => {
          if (type !== 'junction')
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          nativeSymlink(linkTarget, path, type);
        });
      syncBuiltinESMExports();
      onTestFinished(() => {
        platform.mockRestore();
        symlink.mockRestore();
        syncBuiltinESMExports();
      });

      const trashed = await new Trash({
        boundFolder,
        trashDir,
        fsAdapter: otherDrive(),
      }).recover('alias', source);

      expect(readlinkSync(trashed)).toBe(linkText);
      expect(lstatSync(source, { throwIfNoEntry: false })).toBeUndefined();
    },
  );

  test.runIf(process.platform === 'linux')(
    'a link whose target is not UTF-8 keeps its exact target across drives',
    async () => {
      const target = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
      const source = join(boundFolder, 'alias');
      symlinkSync(target, source);

      const trashed = await new Trash({
        boundFolder,
        trashDir,
        fsAdapter: otherDrive(),
      }).recover('alias', source);

      expect(readlinkSync(trashed, 'buffer').equals(target)).toBe(true);
    },
  );

  test.each([
    [
      'a file',
      'target.md',
      (folder: string) => {
        writeFileSync(join(folder, 'target.md'), 'target body');
      },
    ],
    [
      'a folder',
      'docs',
      (folder: string) => {
        mkdirSync(join(folder, 'docs'), { recursive: true });
        writeFileSync(join(folder, 'docs', 'inside.md'), 'keep me');
      },
    ],
    ['a missing target', 'missing-target', () => {}],
  ] as const)(
    'a cross-device move keeps a link to %s as a link on recovery and restore',
    async (_kind, target, setup) => {
      setup(boundFolder);
      const source = join(boundFolder, 'alias');
      symlinkSync(target, source);
      const trash = new Trash({
        boundFolder,
        trashDir,
        fsAdapter: otherDrive({
          copyFile: () => Promise.reject(new Error('copyFile must not follow a link')),
        }),
      });

      const trashed = await trash.recover('alias', source);

      expect(lstatSync(source, { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(trashed).isSymbolicLink()).toBe(true);
      expect(readlinkSync(trashed)).toBe(target);

      await trash.restore('alias', trashed);

      expect(lstatSync(trashed, { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(source).isSymbolicLink()).toBe(true);
      expect(readlinkSync(source)).toBe(target);
      if (target === 'docs')
        expect(readFileSync(join(boundFolder, 'docs', 'inside.md'), 'utf8')).toBe('keep me');
    },
  );

  test('a link retargeted during a cross-device move stays in place and drops the stale trash link', async () => {
    const source = join(boundFolder, 'alias');
    symlinkSync('old-target', source);
    lutimesSync(source, 1_000_000_000, 1_000_000_000);
    let retargeted = false;
    const trash = new Trash({
      boundFolder,
      trashDir,
      fsAdapter: otherDrive({
        copyFile: () => Promise.reject(new Error('copyFile must not follow a link')),
      }),
    });

    await expect(
      trash.recover('alias', source, () => {
        if (retargeted || !existsSync(trashDir)) return;
        const [batch] = readdirSync(trashDir);
        if (
          batch !== undefined &&
          lstatSync(join(trashDir, batch, 'alias'), { throwIfNoEntry: false }) !== undefined
        ) {
          retargeted = true;
          unlinkSync(source);
          symlinkSync('new-target', source);
        }
      }),
    ).rejects.toBeInstanceOf(FileChangedWhileMovedError);
    expect(retargeted).toBe(true);
    expect(readlinkSync(source)).toBe('new-target');
    const [batch] = readdirSync(trashDir);
    expect(batch).toBeDefined();
    expect(
      lstatSync(join(trashDir, String(batch), 'alias'), { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  test('a non-EXDEV rename failure is not swallowed', async () => {
    const failingAdapter: TrashFsAdapter = {
      mkdir: (dir) => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
      rename: async () => {
        const err: NodeJS.ErrnoException = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
      copyFile: () => Promise.reject(new Error('copyFile should not run for a non-EXDEV failure')),
      writeFile: () => Promise.reject(new Error('writeFile should not run for a rename failure')),
      rm: () => Promise.reject(new Error('rm should not run for a non-EXDEV failure')),
    };
    writeFileSync(join(boundFolder, 'note.md'), 'x');
    const trash = new Trash({ boundFolder, trashDir, fsAdapter: failingAdapter });

    await expect(trash.recover('note.md', join(boundFolder, 'note.md'))).rejects.toThrow(
      'permission denied',
    );
  });
});

describe('Trash containment invariant', () => {
  let root: string;
  let boundFolder: string;
  let outside: string;
  let trashDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-daemon-trash-sym-'));
    boundFolder = join(root, 'content');
    outside = join(root, 'outside');
    trashDir = join(root, 'state', 'trash');
    mkdirSync(boundFolder, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a source outside the bound folder is refused before anything is moved', async () => {
    writeFileSync(join(outside, 'precious.md'), 'USER FILE OUTSIDE THE FOLDER');
    const trash = new Trash({ boundFolder, trashDir });

    await expect(trash.recover('precious.md', join(outside, 'precious.md'))).rejects.toBeInstanceOf(
      WriteEscapeError,
    );

    expect(readFileSync(join(outside, 'precious.md'), 'utf8')).toBe('USER FILE OUTSIDE THE FOLDER');
    expect(existsSync(trashDir)).toBe(false);
  });

  test('a put-back to a path outside the bound folder is refused before anything is moved', async () => {
    mkdirSync(trashDir, { recursive: true });
    writeFileSync(join(trashDir, 'kept.md'), 'TRASHED');
    const trash = new Trash({ boundFolder, trashDir });

    await expect(
      trash.restore('../outside/kept.md', join(trashDir, 'kept.md')),
    ).rejects.toBeInstanceOf(WriteEscapeError);

    expect(readFileSync(join(trashDir, 'kept.md'), 'utf8')).toBe('TRASHED');
    expect(existsSync(join(outside, 'kept.md'))).toBe(false);
  });

  test('an ordinary nested file under a real directory still recovers', async () => {
    mkdirSync(join(boundFolder, 'sub'), { recursive: true });
    writeFileSync(join(boundFolder, 'sub', 'note.md'), 'keep me');
    const dest = await new Trash({ boundFolder, trashDir }).recover(
      'sub/note.md',
      join(boundFolder, 'sub', 'note.md'),
    );
    expect(readFileSync(dest, 'utf8')).toBe('keep me');
    expect(readdirSync(join(boundFolder, 'sub'))).toEqual([]);
  });
});
