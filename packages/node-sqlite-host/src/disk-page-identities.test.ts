import * as fsPromises from 'node:fs/promises';
import {
  appendFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createDiskPageIdentityReader } from './disk-page-identities.ts';

vi.mock('node:fs/promises', { spy: true });

const online = new Set<string>();

vi.mock('../../native-config/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native-config/index.js')>()),
  isDatalessFile: (path: string) => online.has(path),
}));

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ok-disk-page-identities-'));
});

afterEach(async () => {
  online.clear();
  vi.clearAllMocks();
  await rm(dir, { recursive: true, force: true });
});

test('each page is titled, given an icon and sized from its file on disk, by its name when it declares no title, and a missing file is left out', async () => {
  await mkdir(join(dir, 'notes'));
  await writeFile(join(dir, 'notes', 'heading.md'), '# From The Heading\n\nBody.\n');
  await writeFile(
    join(dir, 'front.mdx'),
    '---\ntitle: From Frontmatter\nicon: lucide:book\n---\n\n# Ignored\n',
  );
  await writeFile(join(dir, 'plain.md'), 'No heading here.\n');
  const registered = new Set(['notes/heading.md', 'front.mdx', 'plain.md', 'gone.md']);
  const read = createDiskPageIdentityReader(dir, (path) =>
    registered.has(path) ? path : undefined,
  );

  const identities = await read([
    storedDocumentPath('notes/heading.md'),
    storedDocumentPath('front.mdx'),
    storedDocumentPath('plain.md'),
    storedDocumentPath('gone.md'),
    storedDocumentPath('unregistered.md'),
  ]);

  expect(Object.fromEntries(identities)).toEqual({
    'notes/heading.md': { title: 'From The Heading', size: 26 },
    'front.mdx': { title: 'From Frontmatter', icon: 'lucide:book', size: 61 },
    'plain.md': { title: 'plain', size: 17 },
  });
});

test('an unchanged file is not read again, and a title changed on disk is picked up', async () => {
  const path = join(dir, 'page.md');
  await writeFile(path, '# First\n');
  const read = createDiskPageIdentityReader(dir, () => 'page.md');
  const opens = vi.mocked(fsPromises.open);

  expect(
    (
      await read([storedDocumentPath('page.md')]).then((found) =>
        found.get(storedDocumentPath('page.md')),
      )
    )?.title,
  ).toBe('First');
  expect(
    (
      await read([storedDocumentPath('page.md')]).then((found) =>
        found.get(storedDocumentPath('page.md')),
      )
    )?.title,
  ).toBe('First');
  expect(opens).toHaveBeenCalledTimes(1);

  await writeFile(path, '# Second Title\n');
  const later = new Date(Date.now() + 5_000);
  await utimes(path, later, later);

  expect(
    (
      await read([storedDocumentPath('page.md')]).then((found) =>
        found.get(storedDocumentPath('page.md')),
      )
    )?.title,
  ).toBe('Second Title');
  expect(opens).toHaveBeenCalledTimes(2);
});

test('an oversized page appended to during the read keeps its sampled title, icon and size', async ({
  onTestFinished,
}) => {
  const path = join(dir, 'page.md');
  const original = '---\ntitle: Growing page\nicon: lucide:book\n---\n\n'.padEnd(
    DOCUMENT_OPEN_BYTE_LIMIT + 1,
    'a',
  );
  const appended = '\nAppended note 📝\n';
  await writeFile(path, original);
  const { open } = await vi.importActual<typeof fsPromises>('node:fs/promises');
  const opens = vi.mocked(fsPromises.open);
  onTestFinished(() => {
    opens.mockReset();
  });
  opens.mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const nativeStat = handle.stat.bind(handle);
    const stats = vi.spyOn(handle, 'stat');
    onTestFinished(() => {
      stats.mockRestore();
    });
    stats.mockImplementationOnce(async (options) => {
      const beforeAppend = await nativeStat(options);
      await appendFile(path, appended);
      return beforeAppend;
    });
    return handle;
  });

  const read = createDiskPageIdentityReader(dir, () => 'page.md');
  const identity = (await read([storedDocumentPath('page.md')])).get(storedDocumentPath('page.md'));
  const size = Buffer.byteLength(original) + Buffer.byteLength(appended);
  expect((await stat(path)).size).toBe(size);
  expect(identity).toMatchObject({ title: 'Growing page', icon: 'lucide:book', size });
});

test('two listings of many oversized pages keep at most 16 of them open at once and size every one', async ({
  onTestFinished,
}) => {
  const size = DOCUMENT_OPEN_BYTE_LIMIT + 1;
  const names = Array.from({ length: 80 }, (_, i) => storedDocumentPath(`${i}.md`));
  await Promise.all(names.map((name) => writeFile(join(dir, name), 'a'.repeat(size))));
  const { open } = await vi.importActual<typeof fsPromises>('node:fs/promises');
  const opens = vi.mocked(fsPromises.open);
  onTestFinished(() => {
    opens.mockReset();
  });
  let held = 0;
  let mostHeld = 0;
  opens.mockImplementation(async (...args) => {
    held += 1;
    mostHeld = Math.max(mostHeld, held);
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'close').mockImplementation(async () => {
      await close();
      held -= 1;
    });
    return handle;
  });
  const read = createDiskPageIdentityReader(dir, (path) => path);

  const listings = await Promise.all([read(names.slice(0, 40)), read(names.slice(40))]);

  expect(listings.flatMap((found) => [...found.values()].map((page) => page.size))).toEqual(
    names.map(() => size),
  );
  expect(mostHeld).toBeGreaterThan(1);
  expect(mostHeld).toBeLessThanOrEqual(16);
});

test('an oversized page whose read hangs, and one whose read fails, hold up no other oversized page', async ({
  onTestFinished,
}) => {
  const size = DOCUMENT_OPEN_BYTE_LIMIT + 1;
  const names = Array.from({ length: 40 }, (_, i) => storedDocumentPath(`${i}.md`));
  await Promise.all(names.map((name) => writeFile(join(dir, name), 'a'.repeat(size))));
  const { open } = await vi.importActual<typeof fsPromises>('node:fs/promises');
  const opens = vi.mocked(fsPromises.open);
  const slowDrive = Promise.withResolvers<void>();
  onTestFinished(() => {
    slowDrive.resolve();
    opens.mockReset();
  });
  opens.mockImplementationOnce(async (...args) => {
    await slowDrive.promise;
    return open(...args);
  });
  const read = createDiskPageIdentityReader(dir, (path) => path);
  const hanging = read(names.slice(0, 1));
  await vi.waitFor(() => expect(opens).toHaveBeenCalledTimes(1));

  opens.mockRejectedValueOnce(Object.assign(new Error('the read failed'), { code: 'EIO' }));
  expect((await read(names.slice(1, 2))).size).toBe(0);
  const others = await read(names.slice(2));

  expect([...others.values()].map((page) => page.size)).toEqual(names.slice(2).map(() => size));
  slowDrive.resolve();
  expect((await hanging).get(names[0])?.size).toBe(size);
});

test('a file replaced by one of the same size with its modification time kept is read again', async () => {
  const path = join(dir, 'page.md');
  const keptSeconds = 1_700_000_000;
  await writeFile(path, '# Alpha\n');
  await utimes(path, keptSeconds, keptSeconds);
  const read = createDiskPageIdentityReader(dir, () => 'page.md');
  expect(
    (await read([storedDocumentPath('page.md')])).get(storedDocumentPath('page.md'))?.title,
  ).toBe('Alpha');
  const replacement = join(dir, 'replacement.md');
  await writeFile(replacement, '# Gamma\n');
  await utimes(replacement, keptSeconds, keptSeconds);
  const [before, after] = await Promise.all([
    stat(path, { bigint: true }),
    stat(replacement, { bigint: true }),
  ]);
  expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
  await rename(replacement, path);

  expect(
    (await read([storedDocumentPath('page.md')])).get(storedDocumentPath('page.md'))?.title,
  ).toBe('Gamma');
});

test('a read that fails is tried again on the next listing', async () => {
  await writeFile(join(dir, 'page.md'), '# Retried\n');
  const read = createDiskPageIdentityReader(dir, () => 'page.md');
  vi.mocked(fsPromises.open).mockRejectedValueOnce(
    Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
  );

  expect(await read([storedDocumentPath('page.md')])).toEqual(new Map());
  expect(
    (await read([storedDocumentPath('page.md')])).get(storedDocumentPath('page.md'))?.title,
  ).toBe('Retried');
});

test('a page whose file is only online is not opened, and gets its title once the file is here', async () => {
  const page = storedDocumentPath('page.md');
  const path = join(dir, 'page.md');
  await writeFile(path, '# Arrived\n');
  online.add(path);
  const read = createDiskPageIdentityReader(dir, () => 'page.md');

  expect(await read([page])).toEqual(new Map());
  expect(vi.mocked(fsPromises.open)).not.toHaveBeenCalled();

  online.delete(path);
  expect((await read([page])).get(page)?.title).toBe('Arrived');
});

test.skipIf(process.platform === 'win32')(
  'a page whose path is a symlink is not followed',
  async () => {
    await writeFile(join(dir, 'outside.md'), '# Outside The Folder\n');
    await symlink(join(dir, 'outside.md'), join(dir, 'linked.md'));
    const read = createDiskPageIdentityReader(dir, () => 'linked.md');

    expect(await read([storedDocumentPath('linked.md')])).toEqual(new Map());
    expect(vi.mocked(fsPromises.open)).not.toHaveBeenCalled();
  },
);
