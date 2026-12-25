import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { pageFileReader } from './cloud-page-files.ts';

const beforeListing = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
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
