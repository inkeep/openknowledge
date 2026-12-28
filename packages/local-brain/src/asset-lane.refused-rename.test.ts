import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { LocalFileSync } from './file-sync.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_B = Buffer.concat([PNG_A, Buffer.from('a different picture')]);

async function folderBrain(files: Readonly<Record<string, Uint8Array>>) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-asset-refused-rename-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'page.md'), '# Page\n');
  for (const [name, bytes] of Object.entries(files)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), bytes);
  }
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  onTestFinished(() => runtime.close());
  await runtime.files.close();
  const sync = new LocalFileSync({
    db: runtime.project.db,
    storage: runtime.storage,
    root: await identifyRoot(folder),
    filter: runtime.project.intakeFilter,
    bindingId: runtime.project.bindingId,
    reconcileAssets: (skip) => runtime.assets.reconcile(skip),
    projector: new LocalProjector({
      db: runtime.project.db,
      bindingId: runtime.project.bindingId,
      folder,
      transactCanonical: runtime.storage.transactCanonical,
      assets: runtime.assets,
    }),
    publishResident: async () => undefined,
  });
  onTestFinished(() => sync.close());
  await sync.reconcile();
  const registry = runtime.storage.docRegistry;
  const bytesAt = async (name: string) =>
    existsSync(join(folder, name)) ? await readFile(join(folder, name)) : null;
  return {
    folder,
    sync,
    hashAt: (name: string) => registry.resolveAssetPath(name)?.sha256,
    idAt: (name: string) => registry.resolveAssetPath(name)?.assetId,
    bytesAt,
    pass: () => runtime.assets.reconcile(),
    renameOnDisk: (from: string, to: string) => rename(join(folder, from), join(folder, to)),
    renameInApp: async (fromPath: string, toPath: string) => {
      const renamed = await registry.renameAssetRecord?.({ fromPath, toPath, attribution });
      expect(renamed).toMatchObject({ ok: true });
    },
  };
}

test('an attachment renamed on disk to a name another one just took in the app keeps its identity and takes the name once it is free', async () => {
  const brain = await folderBrain({ 'a.png': PNG_A, 'b.png': PNG_B });
  const a = brain.idAt('a.png');
  const b = brain.idAt('b.png');
  expect([typeof a, typeof b]).toEqual(['string', 'string']);

  await brain.renameOnDisk('a.png', 'taken.png');
  await brain.renameInApp('b.png', 'taken.png');

  for (let pass = 0; pass < 2; pass++) {
    await brain.pass();
    expect({ 'a.png': brain.idAt('a.png'), 'taken.png': brain.idAt('taken.png') }).toEqual({
      'a.png': a,
      'taken.png': b,
    });
    expect(await brain.bytesAt('a.png')).toBeNull();
    expect(await brain.bytesAt('taken.png')).toEqual(PNG_A);
    expect(await brain.bytesAt('b.png')).toEqual(PNG_B);
  }

  await brain.renameInApp('taken.png', 'free.png');
  await brain.pass();
  await brain.pass();

  expect({ 'taken.png': brain.idAt('taken.png'), 'free.png': brain.idAt('free.png') }).toEqual({
    'taken.png': a,
    'free.png': b,
  });
  expect(await brain.bytesAt('taken.png')).toEqual(PNG_A);
  expect(await brain.bytesAt('free.png')).toEqual(PNG_B);
  expect([await brain.bytesAt('a.png'), await brain.bytesAt('b.png')]).toEqual([null, null]);
});

test('an attachment renamed on disk to a page name, which no rename may give it, is taken in as a new one at once and waits for nothing', async () => {
  const brain = await folderBrain({ 'a.png': PNG_A });
  const a = brain.idAt('a.png');
  expect(a).toEqual(expect.any(String));

  await brain.renameOnDisk('a.png', 'a.md');
  await brain.pass();

  expect(brain.idAt('a.png')).toBeUndefined();
  expect(brain.idAt('a.md')).toEqual(expect.any(String));
  expect(brain.idAt('a.md')).not.toBe(a);
  expect(await brain.bytesAt('a.png')).toBeNull();
  expect(await brain.bytesAt('a.md')).toEqual(PNG_A);
});

test('a waiting attachment keeps its identity when its old folder disappears', async () => {
  const brain = await folderBrain({ 'old/a.png': PNG_A, 'b.png': PNG_B });
  const a = brain.idAt('old/a.png');
  expect(a).toEqual(expect.any(String));
  await brain.renameOnDisk('old/a.png', 'taken.png');
  await brain.renameInApp('b.png', 'taken.png');
  await brain.pass();
  await rm(join(brain.folder, 'old'), { recursive: true });
  expect(await brain.sync.unsettledReason()).toBeUndefined();
  expect(brain.idAt('old/a.png')).toBe(a);

  await brain.renameInApp('taken.png', 'free.png');
  await brain.sync.reconcile();
  expect(brain.idAt('taken.png')).toBe(a);
  expect(await brain.bytesAt('free.png')).toEqual(PNG_B);
});

test('an edit to a waiting picture does not replace the picture that still has its own file', async () => {
  const brain = await folderBrain({ 'a.png': PNG_A, 'b.png': PNG_B });
  const original = brain.hashAt('b.png');
  expect(original).toEqual(expect.any(String));
  await brain.renameOnDisk('a.png', 'taken.png');
  await brain.renameInApp('b.png', 'taken.png');
  await brain.pass();
  const edited = Buffer.concat([PNG_A, Buffer.from('edited')]);
  await writeFile(join(brain.folder, 'taken.png'), edited);
  await brain.pass();
  expect(brain.hashAt('taken.png')).toBe(original);
  expect(brain.idAt('a.png')).toEqual(expect.any(String));

  await brain.renameInApp('taken.png', 'free.png');
  await brain.pass();
  expect(await brain.bytesAt('free.png')).toEqual(PNG_B);
  expect(await brain.bytesAt('taken.png')).toEqual(edited);
});

test('renaming a waiting attachment in the app moves its file to the chosen name', async () => {
  const brain = await folderBrain({ 'a.png': PNG_A, 'b.png': PNG_B });
  const a = brain.idAt('a.png');
  await brain.renameOnDisk('a.png', 'taken.png');
  await brain.renameInApp('b.png', 'taken.png');
  await brain.pass();
  await brain.renameInApp('a.png', 'chosen.png');
  await brain.pass();
  await brain.pass();
  expect(brain.idAt('chosen.png')).toBe(a);
  expect(await brain.bytesAt('chosen.png')).toEqual(PNG_A);
  expect(await brain.bytesAt('taken.png')).toEqual(PNG_B);
});

test.each(['a.png', 'z.png'])(
  'a waiting picture cannot take another attachment moved to its former name %s',
  async (old) => {
    const other = Buffer.concat([PNG_A, Buffer.from('another picture')]);
    const brain = await folderBrain({ [old]: PNG_A, 'b.png': PNG_B, 'c.png': other });
    const waiting = brain.idAt(old);
    const c = brain.idAt('c.png');
    await brain.renameOnDisk(old, 'taken.png');
    await brain.renameInApp('b.png', 'taken.png');
    await brain.pass();
    await brain.renameInApp(old, 'chosen.png');
    await brain.renameInApp('c.png', old);

    await brain.pass();
    await brain.pass();

    expect(brain.idAt(old)).toBe(c);
    expect(await brain.bytesAt(old)).toEqual(other);
    expect(brain.idAt('chosen.png')).toBe(waiting);
    expect(await brain.bytesAt('chosen.png')).toEqual(PNG_A);
    expect(await brain.bytesAt('taken.png')).toEqual(PNG_B);
  },
);

test('a rename in the app does not take the file out of a folder that a link now stands for', async () => {
  const brain = await folderBrain({ 'old/a.png': PNG_A });
  await brain.renameInApp('old/a.png', 'chosen.png');
  const outside = join(dirname(brain.folder), 'outside');
  await rename(join(brain.folder, 'old'), outside);
  await symlink(outside, join(brain.folder, 'old'));

  await brain.pass();
  await brain.pass();

  expect(await readFile(join(outside, 'a.png'))).toEqual(PNG_A);
  expect(await brain.bytesAt('chosen.png')).toBeNull();
});

test('a picture renamed in the app is found where it was moved when a link stands at its old name', async () => {
  const brain = await folderBrain({ 'a.png': PNG_A });
  const a = brain.idAt('a.png');
  expect(a).toEqual(expect.any(String));
  await brain.renameInApp('a.png', 'chosen.png');
  await brain.renameOnDisk('a.png', 'moved.png');
  await symlink(join(brain.folder, 'page.md'), join(brain.folder, 'a.png'));

  await brain.pass();
  await brain.pass();

  expect(brain.idAt('moved.png')).toBe(a);
  expect(await brain.bytesAt('moved.png')).toEqual(PNG_A);
});

test('checking a missing attachment folder leaves attachments in a replaced folder alone', async () => {
  const brain = await folderBrain({ 'gone/a.png': PNG_A, 'keep/b.png': PNG_B });
  const b = brain.idAt('keep/b.png');
  expect(b).toEqual(expect.any(String));
  await rm(join(brain.folder, 'gone'), { recursive: true });
  await brain.renameOnDisk('keep', 'away');
  await mkdir(join(brain.folder, 'keep'));
  await rm(join(brain.folder, 'away/b.png'));

  const pass = await brain.sync.reconcile();

  expect(pass.projection.heldFolders).toContainEqual(
    expect.objectContaining({ relPath: 'keep', reason: 'folder-replaced' }),
  );
  expect(brain.idAt('keep/b.png')).toBe(b);
});
