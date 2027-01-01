import { randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  constants,
  lstatSync,
  readlinkSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import {
  mkdir,
  copyFile as nodeCopyFile,
  rename as nodeRename,
  writeFile as nodeWriteFile,
  rm,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { isErrno } from './errno.ts';
import { isWithinFolder, WriteEscapeError } from './folder-escape.ts';

export interface TrashFsAdapter {
  mkdir(dir: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  rm(path: string): Promise<void>;
}

const defaultTrashFs: TrashFsAdapter = {
  mkdir: (dir) =>
    mkdir(dir, { recursive: true, mode: cloudStateDirectoryMode(dir) }).then(() => undefined),
  rename: (from, to) => nodeRename(from, to),
  copyFile: (from, to) => nodeCopyFile(from, to, constants.COPYFILE_EXCL),
  writeFile: (path, content) => nodeWriteFile(path, content, 'utf-8'),
  rm: (path) => rm(path, { force: true }),
};

export function syncTrashDir(stateDir: string): string {
  return join(stateDir, 'trash');
}

export function trashStamp(at: Date = new Date()): string {
  return at.toISOString().replace(/[:.]/g, '-');
}

export class FileChangedWhileMovedError extends Error {
  constructor(path: string) {
    super(`'${path}' changed while it was copied to another drive, so it was left in place`);
    this.name = 'FileChangedWhileMovedError';
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs
  );
}

function copySymlink(source: string, destination: string): void {
  const linkTarget = readlinkSync(source, 'buffer');
  const target =
    process.platform === 'win32' ? statSync(source, { throwIfNoEntry: false }) : undefined;
  try {
    symlinkSync(linkTarget, destination, target?.isDirectory() ? 'dir' : 'file');
  } catch (err) {
    const mayBeJunction =
      isAbsolute(linkTarget.toString()) && (target === undefined || target.isDirectory());
    if (!mayBeJunction || !(isErrno(err, 'EPERM') || isErrno(err, 'EACCES'))) throw err;
    symlinkSync(linkTarget, destination, 'junction');
  }
}

export interface TrashConfig {
  readonly boundFolder: string;
  readonly trashDir: string;
  readonly fsAdapter?: TrashFsAdapter;
  readonly beforeRemoval?: (relPath: string) => void;
}

export class Trash {
  readonly #boundFolder: string;
  readonly #trashDir: string;
  readonly #fs: TrashFsAdapter;
  readonly #beforeRemoval: TrashConfig['beforeRemoval'];

  constructor(config: TrashConfig) {
    this.#boundFolder = config.boundFolder;
    this.#trashDir = config.trashDir;
    this.#fs = config.fsAdapter ?? defaultTrashFs;
    this.#beforeRemoval = config.beforeRemoval;
  }

  async recover(relPath: string, absPath: string, assertAdmitted?: () => void): Promise<string> {
    if (!isWithinFolder(absPath, this.#boundFolder)) {
      throw new WriteEscapeError(relPath, 'path-traversal');
    }
    const dest = join(this.#trashDir, randomUUID(), relPath);
    assertAdmitted?.();
    await this.#fs.mkdir(dirname(dest));
    this.#beforeRemoval?.(relPath);
    assertAdmitted?.();
    if (await this.#renamed(absPath, dest)) return dest;
    assertAdmitted?.();
    const before = lstatSync(absPath, { bigint: true });
    await this.#copy(absPath, dest);
    assertAdmitted?.();
    const after = lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
    if (after === undefined) return dest;
    if (!sameFile(before, after)) {
      await this.#fs.rm(dest);
      throw new FileChangedWhileMovedError(absPath);
    }
    unlinkSync(absPath);
    return dest;
  }

  async restore(relPath: string, trashed: string): Promise<void> {
    const absPath = join(this.#boundFolder, relPath);
    if (!isWithinFolder(absPath, this.#boundFolder)) {
      throw new WriteEscapeError(relPath, 'path-traversal');
    }
    if (await this.#renamed(trashed, absPath)) return;
    await this.#copy(trashed, absPath);
    await this.#fs.rm(trashed);
  }

  async #renamed(from: string, to: string): Promise<boolean> {
    try {
      await this.#fs.rename(from, to);
      return true;
    } catch (err) {
      if (isErrno(err, 'EXDEV')) return false;
      throw err;
    }
  }

  async #copy(from: string, to: string): Promise<void> {
    if (lstatSync(from).isSymbolicLink()) copySymlink(from, to);
    else await this.#fs.copyFile(from, to);
  }

  preserveBytes(relPath: string, prefix: string, bytes: Uint8Array): Promise<string> {
    return this.#preserveContent(relPath, prefix, bytes);
  }

  preserveText(relPath: string, prefix: string, content: string): Promise<string> {
    return this.#preserveContent(relPath, prefix, content);
  }

  async #preserveContent(
    relPath: string,
    prefix: string,
    content: string | Uint8Array,
  ): Promise<string> {
    const dest = join(this.#trashDir, prefix, relPath);
    await this.#fs.mkdir(dirname(dest));
    await this.#fs.writeFile(dest, content);
    return dest;
  }
}
