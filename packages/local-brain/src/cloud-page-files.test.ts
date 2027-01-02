import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { pageFileReader } from './cloud-page-files.ts';

const beforeListing = vi.hoisted(() => vi.fn(async () => {}));
const lstatSpy = vi.hoisted(() => vi.fn());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      lstatSpy(args[0]);
      return actual.lstat(...args);
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      await beforeListing();
      return actual.readdir(...args);
    },
  };
});

test.skipIf(process.platform === 'win32')(
  'a pipe that takes the place of a page after its file was looked at is no empty page',
  async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-page-files-')));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const file = join(folder, 'a.md');
    await writeFile(file, '# A\n');
    beforeListing.mockImplementationOnce(async () => {
      await rm(file);
      execFileSync('mkfifo', [file]);
    });
    const read = pageFileReader(folder, new Map([['a', 'a.md']]));
    const { observation, bytes } = await read({
      document: {
        docId: 'a',
        path: storedDocumentPath('a.md'),
        parentFolderId: null,
        epoch: 'e',
        projectId: 'p',
        updatedAt: 0,
      },
      source: '# A\n',
    });
    expect(beforeListing).toHaveBeenCalledOnce();
    expect(observation.onDisk).toEqual({ kind: 'other' });
    expect(bytes).toBeUndefined();
  },
);

test.skipIf(process.platform === 'win32')(
  'inspects each ordinary leaf with a single lstat while still catching leaf and ancestor symlinks',
  async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-page-files-lstat-')));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    await writeFile(join(folder, 'root.md'), '# Root\n');
    await mkdir(join(folder, 'nested'), { recursive: true });
    await writeFile(join(folder, 'nested', 'child.md'), '# Child\n');
    await symlink(join(folder, 'root.md'), join(folder, 'link.md'));
    await symlink(join(folder, 'nested'), join(folder, 'linked'));

    const page = (docId: string, relPath: string, source: string) => ({
      document: {
        docId,
        path: storedDocumentPath(relPath),
        parentFolderId: null,
        epoch: 'e',
        projectId: 'p',
        updatedAt: 0,
      },
      source,
    });
    const read = pageFileReader(
      folder,
      new Map([
        ['root', 'root.md'],
        ['child', 'nested/child.md'],
        ['link', 'link.md'],
        ['linked', 'linked/child.md'],
      ]),
    );

    lstatSpy.mockClear();
    expect((await read(page('root', 'root.md', '# Root\n'))).observation.onDisk).toEqual({
      kind: 'file',
      content: 'same',
    });
    expect(lstatSpy).toHaveBeenCalledTimes(1);

    lstatSpy.mockClear();
    expect((await read(page('child', 'nested/child.md', '# Child\n'))).observation.onDisk).toEqual({
      kind: 'file',
      content: 'same',
    });
    expect(lstatSpy).toHaveBeenCalledTimes(2);

    expect((await read(page('link', 'link.md', '# Root\n'))).observation.onDisk).toEqual({
      kind: 'symlink',
    });
    expect((await read(page('linked', 'linked/child.md', '# Child\n'))).observation.onDisk).toEqual(
      {
        kind: 'symlink',
      },
    );
  },
);
