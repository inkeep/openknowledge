import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { scanFolderForCloud } from './cloud-scan.ts';

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-scan-empty-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')(
  'the move lists the names it leaves on this computer, and only those, before uploading anything',
  async () => {
    const leftOut = ['..md', 'a\\b.md', 'a\\b.png', 'bell\u0007.md'];
    for (const name of leftOut) await writeFile(join(folder, name), 'x');
    await mkdir(join(folder, 'bad\u0007'));
    await writeFile(join(folder, 'bad\u0007/nested.md'), 'x');
    await mkdir(join(folder, 'empty\\'));
    const pages = ['A: b.md', 'CON.md', 'What is X?.md'];
    const files = ['CON.png', 'image.png.', 'notes.txt ', 'page.md.'];
    for (const name of [...pages, ...files]) await writeFile(join(folder, name), 'x');
    for (const name of ['Clients/Acme Inc.', 'Vol. 2.', 'drafts '])
      await mkdir(join(folder, name), { recursive: true });
    await writeFile(join(folder, 'Clients/Acme Inc./notes.md'), 'x');
    await writeFile(join(folder, 'Vol. 2./cover.png'), 'x');
    await mkdir(join(folder, 'docs'));
    await writeFile(join(folder, 'docs/plan .md'), 'x');
    await writeFile(join(folder, 'docs/v1..2.png'), 'x');
    await writeFile(join(folder, '.gitignore'), 'ignored*.md\n');
    await writeFile(join(folder, 'ignored\u0007.md'), 'x');

    const scan = await scanFolderForCloud(folder, {
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
      projectDir: folder,
    });

    expect(scan.unstorableNames).toEqual(
      [...leftOut, 'bad\u0007', 'bad\u0007/nested.md', 'empty\\'].sort(),
    );
    expect(scan.documents).toEqual(
      ['.gitignore', ...pages, 'Clients/Acme Inc./notes.md', 'docs/plan .md'].sort(),
    );
    expect(scan.attachments.map(({ relPath }) => relPath)).toEqual(
      [...files, 'Vol. 2./cover.png', 'docs/v1..2.png'].sort(),
    );
  },
);

test('the conversion scan carries empty and non-empty text files as documents and other files as attachments', async () => {
  await mkdir(join(folder, 'nested'));
  await writeFile(join(folder, 'notes.md'), '# Notes\n');
  await writeFile(join(folder, 'blank.md'), '');
  await writeFile(join(folder, 'empty.txt'), '');
  await writeFile(join(folder, 'nested/other.txt'), '');
  await writeFile(join(folder, 'one.txt'), 'x');
  await writeFile(join(folder, '__init__.py'), '');
  await writeFile(join(folder, '.gitkeep'), '');

  const scan = await scanFolderForCloud(folder, {
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    projectDir: folder,
  });

  expect({
    documents: scan.documents,
    attachments: scan.attachments,
    staysLocal: [...scan.tooLarge, ...scan.unstorableNames, ...scan.secrets],
  }).toEqual({
    documents: ['__init__.py', 'blank.md', 'empty.txt', 'nested/other.txt', 'notes.md', 'one.txt'],
    attachments: [{ relPath: '.gitkeep', size: 0 }],
    staysLocal: [],
  });
});
