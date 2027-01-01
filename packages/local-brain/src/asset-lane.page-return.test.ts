import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalAssetLane } from './asset-lane.ts';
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

const LATIN1 = Buffer.from('Caf\xe9 au lait\n', 'latin1');
const POLL = { timeout: 15_000, interval: 25 };

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function watchedFolder() {
  forgetNativeSubscriptions();
  onTestFinished(installWatcherClock(createManualClock()));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-page-return-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.close();
  forgetNativeSubscriptions();
  let files: LocalFileSync | undefined;
  const assets = new LocalAssetLane({
    bindingId: runtime.project.bindingId,
    root: folder,
    storage: runtime.storage,
    filter: runtime.project.intakeFilter,
    requestPass: () => files?.nudge(),
  });
  const sync = new LocalFileSync({
    db: runtime.project.db,
    storage: runtime.storage,
    root: await identifyRoot(folder),
    filter: runtime.project.intakeFilter,
    bindingId: runtime.project.bindingId,
    projector: new LocalProjector({
      db: runtime.project.db,
      bindingId: runtime.project.bindingId,
      folder,
      transactCanonical: runtime.storage.transactCanonical,
      assets,
    }),
    publishResident: async () => undefined,
    invalidateResident: async () => undefined,
  });
  files = sync;
  cleanups.push(() => sync.close());
  await sync.start(() => undefined, { safetyFloorMs: 3_600_000 });
  const registry = runtime.storage.docRegistry;
  return {
    folder,
    deliver: (type: 'create' | 'update', name: string) =>
      nativeSubscriptionOn(folder).deliver([{ path: join(folder, name), type }]),
    asset: (path: string) => registry.resolveAssetPath(path)?.assetId,
    page: (relPath: string, documentPath: DocumentPath) => {
      const docId = registry.idForPath(documentPath);
      return docId !== undefined && registry.pathForId(docId) === relPath;
    },
  };
}

test.each([
  { name: 'notes.md', held: LATIN1, text: '# Notes\n' },
  { name: 'list.txt', held: Buffer.from([0, 1]), text: '' },
])(
  '$name, which the asset lane holds, is a page after the first file pass that reads it as text',
  async ({ name, held, text }) => {
    forgetNativeSubscriptions();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-page-return-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const folder = join(root, 'content');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'a.md'), '# A\n');
    await writeFile(join(folder, name), held);
    const runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(root, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: () => undefined,
    });
    cleanups.push(() => runtime.close());
    const registry = runtime.storage.docRegistry;
    await runtime.files.reconcile();
    await runtime.assets.reconcile();
    expect(registry.resolveAssetPath(name)).toBeDefined();

    await writeFile(join(folder, name), text);
    expect((await runtime.files.reconcile()).conflicts).toEqual([]);

    expect(
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath(name)),
    ).toMatchObject({
      ok: true,
      content: text,
    });
    expect(registry.resolveAssetPath(name)).toBeUndefined();
    expect(await readFile(join(folder, name), 'utf8')).toBe(text);
  },
);

test('a file that was an asset becomes a page on its own once its bytes are UTF-8 again', async () => {
  const f = await watchedFolder();

  await writeFile(join(f.folder, 'notes.md'), LATIN1);
  await f.deliver('create', 'notes.md');
  await expect.poll(() => f.asset('notes.md'), POLL).toBeDefined();
  expect(f.page('notes.md', storedDocumentPath('notes.md'))).toBe(false);

  await writeFile(join(f.folder, 'notes.md'), '# Notes\n');
  await f.deliver('update', 'notes.md');
  await expect.poll(() => f.page('notes.md', storedDocumentPath('notes.md')), POLL).toBe(true);
  expect(f.asset('notes.md')).toBeUndefined();
  expect(await readFile(join(f.folder, 'notes.md'), 'utf8')).toBe('# Notes\n');
});
