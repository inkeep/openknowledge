import { createHash } from 'node:crypto';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { ONE_NAME_DISK } from './one-name-disk.test-helper.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const lookedAt = vi.hoisted(() => new Map<string, () => Promise<unknown>>());

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const { onOneNameDisk } = await import('./one-name-disk.test-helper.ts');
  const disk = process.platform === 'linux' ? onOneNameDisk(fs) : fs;
  const lstat = async (path: string, ...rest: never[]) => {
    const found = await (disk.lstat as (path: string, ...rest: never[]) => Promise<unknown>)(
      path,
      ...rest,
    );
    const then = lookedAt.get(path);
    lookedAt.delete(path);
    await then?.();
    return found;
  };
  return { ...disk, lstat };
});

const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  lookedAt.clear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  Object.assign(ONE_NAME_DISK, { folder: undefined, keepsFirstName: false });
});

async function brainWith(picture: string) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-one-name-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  const page = `# Page\n\n![](${picture})\n`;
  await mkdir(dirname(join(folder, picture)), { recursive: true });
  await writeFile(join(folder, 'page.md'), page);
  await writeFile(join(folder, picture), PICTURE);
  ONE_NAME_DISK.folder = folder;
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  const { storage } = runtime;
  const registry = storage.docRegistry;
  let followsFolder = true;
  const pass = async () => {
    if (followsFolder) await runtime.files.reconcile();
    await runtime.assets.reconcile();
  };
  await pass();
  return {
    folder,
    page,
    registry,
    id: registry.resolveAssetPath(picture)?.assetId,
    passes: async (count = 3) => {
      for (let checked = 0; checked < count; checked += 1) await pass();
    },
    findsNewFileAfterCommit: async () => {
      await writeFile(join(folder, 'other.pdf'), PICTURE);
      await runtime.assets.reconcile(() => false, 'commits');
      return registry.resolveAssetPath('other.pdf') !== undefined;
    },
    onlyChecksWhenAsked: async () => {
      followsFolder = false;
      await runtime.files.close();
    },
    renameInApp: (toPath: string) =>
      registry.renameAssetRecord?.({ fromPath: picture, toPath, attribution }),
    replaceWithItsCopy: () =>
      registry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(plan.reason);
          await storage.transactCanonical((tx) => plan.sql(tx as never));
          plan.settle();
        },
        {
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [],
          createdFolders: [],
          createdDocs: [],
          deletedAssets: [picture],
          createdAssets: [{ from: picture, to: picture }],
          attribution,
        },
      ),
    pictures: async (folderPath = '.') =>
      (await readdir(join(folder, folderPath))).filter((name) => name.endsWith('.png')).sort(),
  };
}

test.each([
  { also: 'nothing else', linked: undefined },
  { also: 'a second name that somebody gave the file', linked: 'copy.png' },
])(
  'a picture renamed in the app by letter case only stands under its new name, beside $also',
  async ({ linked }) => {
    const brain = await brainWith('photo.png');
    if (linked !== undefined)
      await link(join(brain.folder, 'photo.png'), join(brain.folder, linked));

    expect((await brain.renameInApp('Photo.png'))?.ok).toBe(true);
    await brain.passes();

    expect(await brain.pictures()).toEqual(['Photo.png', ...(linked ? [linked] : [])]);
    expect(await readFile(join(brain.folder, 'Photo.png'))).toEqual(PICTURE);
    expect(brain.registry.resolveAssetPath('Photo.png')?.assetId).toBe(brain.id);
  },
);

test.each([
  ['decomposed', 'Bild-\u00fc.png', 'Bild-u\u0308.png'],
  ['composed', 'Bild-u\u0308.png', 'Bild-\u00fc.png'],
])(
  'a picture whose file another program renames to the %s form of its accent keeps its file, its place and its link, and later checks have nothing to write or look for',
  async (_, before, after) => {
    const brain = await brainWith(before);
    await rename(join(brain.folder, before), join(brain.folder, after));

    await brain.passes();

    const name = process.platform === 'win32' ? before : after;
    expect(await brain.pictures()).toEqual([name]);
    expect(await readFile(join(brain.folder, name))).toEqual(PICTURE);
    expect(brain.registry.resolveAssetPath(before)?.assetId).toBe(brain.id);
    expect(await readFile(join(brain.folder, 'page.md'), 'utf8')).toBe(brain.page);
    const commits = vi.spyOn(brain.registry, 'runExecCommit');
    await brain.passes();
    expect(commits).not.toHaveBeenCalled();

    await brain.onlyChecksWhenAsked();
    expect(await brain.findsNewFileAfterCommit()).toBe(false);
    await brain.passes();
    expect(brain.registry.resolveAssetPath('other.pdf')).toBeDefined();
  },
);

test.each([
  { edited: 'after a check', checked: true },
  { edited: 'before the next check', checked: false },
])(
  'a picture that a copy of itself replaces while its file has the other form of its accent takes in an edit of the file made $edited',
  async ({ checked }) => {
    const [before, after] = ['Bild-\u00fc.png', 'Bild-u\u0308.png'];
    const brain = await brainWith(before);
    await rename(join(brain.folder, before), join(brain.folder, after));
    await brain.passes();
    await brain.onlyChecksWhenAsked();
    const [name = '', ...others] = await brain.pictures();
    expect(others).toEqual([]);

    await brain.replaceWithItsCopy();
    if (checked) {
      await brain.passes();
      expect(await brain.findsNewFileAfterCommit()).toBe(false);
    }
    expect(await brain.pictures()).toEqual([name]);
    expect(await readFile(join(brain.folder, name))).toEqual(PICTURE);
    const edited = Buffer.concat([PICTURE, Buffer.from('edited')]);
    await writeFile(join(brain.folder, name), edited);
    await brain.passes();

    const replacement = brain.registry.resolveAssetPath(before);
    expect(replacement?.assetId).not.toBe(brain.id);
    expect(replacement?.byteLength).toBe(edited.byteLength);
    expect(await readFile(join(brain.folder, name))).toEqual(edited);
  },
);

test('a picture that another program gives the other form of its accent and edits is in the app with its new content after one check', async () => {
  const [before, after] = ['Bild-\u00fc.png', 'Bild-u\u0308.png'];
  const brain = await brainWith(before);
  await brain.onlyChecksWhenAsked();
  const edited = Buffer.concat([PICTURE, Buffer.from('edited')]);
  await rename(join(brain.folder, before), join(brain.folder, after));
  await writeFile(join(brain.folder, after), edited);

  await brain.passes(1);

  const [name = '', ...others] = await brain.pictures();
  expect(others).toEqual([]);
  expect(brain.registry.resolveAssetPath(name)?.byteLength).toBe(edited.byteLength);
  expect(await readFile(join(brain.folder, name))).toEqual(edited);
});

test.skipIf(process.platform === 'darwin').each([
  { beside: 'a second hard link of it', content: undefined },
  { beside: 'a different picture', content: Buffer.concat([PICTURE, Buffer.from('different')]) },
])(
  'a picture keeps its file and its content when another program puts $beside under the other form of its accent, where the two forms are two files',
  async ({ content }) => {
    const [own, other] = ['Bild-\u00fc.png', 'Bild-u\u0308.png'];
    const brain = await brainWith(own);
    ONE_NAME_DISK.folder = undefined;
    if (content === undefined) await link(join(brain.folder, own), join(brain.folder, other));
    else await writeFile(join(brain.folder, other), content);

    await brain.passes();

    expect(await brain.pictures()).toEqual([other, own]);
    expect(await readFile(join(brain.folder, own))).toEqual(PICTURE);
    expect(await readFile(join(brain.folder, other))).toEqual(content ?? PICTURE);
    expect(brain.registry.resolveAssetId(brain.id ?? '')).toMatchObject({
      path: own,
      sha256: createHash('sha256').update(PICTURE).digest('hex'),
    });
  },
);

test('a picture in a folder whose name takes the other form of its accent keeps its file', async () => {
  const brain = await brainWith('\u00dcbersicht/plan.png');
  await rename(join(brain.folder, '\u00dcbersicht'), join(brain.folder, 'U\u0308bersicht'));

  await brain.passes();

  const [name = ''] = (await readdir(brain.folder)).filter((entry) => entry.endsWith('bersicht'));
  expect(await brain.pictures(name)).toEqual(['plan.png']);
});

test.runIf(process.platform === 'linux')(
  'a picture on a disk whose rename keeps the old letter case stays under its old name, on the disk and in the app',
  async () => {
    const brain = await brainWith('photo.png');
    ONE_NAME_DISK.keepsFirstName = true;

    expect((await brain.renameInApp('Photo.png'))?.ok).toBe(true);
    await brain.passes();

    expect(await brain.pictures()).toEqual(['photo.png']);
    expect(await readFile(join(brain.folder, 'photo.png'))).toEqual(PICTURE);
    expect(brain.registry.resolveAssetId(brain.id ?? '')?.path).toBe('photo.png');
    const commits = vi.spyOn(brain.registry, 'runExecCommit');
    await brain.passes();
    expect(commits).not.toHaveBeenCalled();
  },
);

test('a move that stopped with the picture under both names ends with the new one', async () => {
  const brain = await brainWith('old.png');
  await brain.onlyChecksWhenAsked();
  expect((await brain.renameInApp('new.png'))?.ok).toBe(true);
  await link(join(brain.folder, 'old.png'), join(brain.folder, 'new.png'));

  await brain.passes();

  expect(await brain.pictures()).toEqual(['new.png']);
  expect(await readFile(join(brain.folder, 'new.png'))).toEqual(PICTURE);
});

test('a picture whose second name goes while the first is about to be removed keeps the first', async () => {
  const brain = await brainWith('old.png');
  await brain.onlyChecksWhenAsked();
  expect((await brain.renameInApp('new.png'))?.ok).toBe(true);
  const [old, renamed] = [join(brain.folder, 'old.png'), join(brain.folder, 'new.png')];
  await link(old, renamed);
  lookedAt.set(old, async () => {
    lookedAt.set(old, () => rm(renamed));
  });

  await brain.passes();

  expect(lookedAt.size).toBe(0);
  const [name = '', ...others] = await brain.pictures();
  expect(others).toEqual([]);
  expect(await readFile(join(brain.folder, name))).toEqual(PICTURE);
});
