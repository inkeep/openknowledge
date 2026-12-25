import { chmodSync, existsSync, lstatSync, renameSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { publicationArtifactPrefix } from '../../daemon/src/publication-artifact.test-helper.ts';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import type { PublicationPath } from './publication-path.test-helper.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const userDeletion = vi.hoisted(() => ({
  armed: undefined as
    | {
        readonly file: string;
        readonly when:
          | 'writing'
          | 'renaming'
          | 'landed'
          | 'swapping'
          | 'swapped'
          | 'linking'
          | 'linked'
          | 'clearing';
        readonly movesTo?: string;
      }
    | {
        readonly file: string;
        readonly when: 'reading';
        readonly movesTo: string;
        landed: boolean;
        readsToGo: number;
      }
    | undefined,
  path: 'platform' as PublicationPath,
}));

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

function takeAway(path: string): void {
  const movesTo = userDeletion.armed?.movesTo;
  userDeletion.armed = undefined;
  if (movesTo === undefined) rmSync(path);
  else renameSync(path, join(dirname(path), movesTo));
}

function landedAt(path: string): void {
  const armed = userDeletion.armed;
  if (armed?.when === 'reading' && basename(path) === armed.file) armed.landed = true;
}

function moveSeenByTheOpenRead(path: string, movesTo: string): void {
  const changedAt = (file: string) => lstatSync(file, { bigint: true }).ctimeNs;
  const landed = changedAt(path);
  const moved = join(dirname(path), movesTo);
  takeAway(path);
  const deadline = Date.now() + 5_000;
  while (changedAt(moved) === landed) {
    if (Date.now() > deadline) throw new Error(`${moved} kept the change time it landed with`);
    chmodSync(moved, 0o644);
  }
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof fs.open = async (...args) => {
    const handle = await fs.open(...args);
    const path = String(args[0]);
    const armed = userDeletion.armed;
    if (armed?.when === 'reading' && armed.landed && basename(path) === armed.file) {
      armed.readsToGo -= 1;
      if (armed.readsToGo === 0) moveSeenByTheOpenRead(path, armed.movesTo);
    }
    return handle;
  };
  return { ...fs, default: { ...fs, open }, open };
});

vi.mock('@inkeep/openknowledge-daemon', async (importOriginal) => {
  const { forcingPublicationPath } = await import('./publication-path.test-helper.ts');
  return forcingPublicationPath(
    await importOriginal<typeof import('@inkeep/openknowledge-daemon')>(),
    () => userDeletion.path,
  );
});

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedWriteFile: async (...args: Parameters<typeof server.tracedWriteFile>) => {
      await server.tracedWriteFile(...args);
      const [path] = args;
      const armed = userDeletion.armed;
      if (
        armed?.when === 'writing' &&
        basename(path).startsWith(publicationArtifactPrefix(armed.file, 'draft'))
      ) {
        takeAway(join(dirname(path), armed.file));
      }
    },
    tracedRename: async (...args: Parameters<typeof server.tracedRename>) => {
      const [from, to] = args;
      if (userDeletion.armed?.when === 'renaming' && basename(from) === userDeletion.armed.file) {
        takeAway(from);
      }
      await server.tracedRename(...args);
      landedAt(to);
      if (userDeletion.armed?.when === 'landed' && basename(to) === userDeletion.armed.file) {
        takeAway(to);
      }
    },
    tracedRm: async (...args: Parameters<typeof server.tracedRm>) => {
      const path = String(args[0]);
      const armed = userDeletion.armed;
      if (
        armed?.when === 'clearing' &&
        basename(path).startsWith(publicationArtifactPrefix(armed.file, 'capture'))
      )
        takeAway(join(dirname(path), armed.file));
      return server.tracedRm(...args);
    },
    tracedLink: async (...args: Parameters<typeof server.tracedLink>) => {
      const [existing] = args;
      if (
        userDeletion.armed?.when === 'linking' &&
        basename(existing) === userDeletion.armed.file
      ) {
        takeAway(existing);
      }
      await server.tracedLink(...args);
      if (userDeletion.armed?.when === 'linked' && basename(existing) === userDeletion.armed.file) {
        takeAway(existing);
      }
    },
    tracedExchange: async (...args: Parameters<typeof server.tracedExchange>) => {
      const [, to] = args;
      if (userDeletion.armed?.when === 'swapping' && basename(to) === userDeletion.armed.file) {
        takeAway(to);
      }
      const swapped = await server.tracedExchange(...args);
      landedAt(to);
      if (userDeletion.armed?.when === 'swapped' && basename(to) === userDeletion.armed.file) {
        takeAway(to);
      }
      return swapped;
    },
  };
});

const swapping = process.platform !== 'win32';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
const errors: unknown[] = [];

beforeEach(async () => {
  forgetNativeSubscriptions();
  folder = await mkdtemp(join(tmpdir(), 'ok-local-publication-race-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-local-publication-race-state-'));
  errors.length = 0;
  userDeletion.armed = undefined;
  userDeletion.path = 'platform';
  await writeFile(join(folder, 'note.md'), 'seen by the user');
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      errors.push(error);
    },
  });
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function writeThroughApp(active: LocalBrainRuntime, content: string): Promise<void> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName: storedDocumentPath('note.md'),
  } as unknown as LoadPayload);
  try {
    await active.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'publication-race' },
      documentName: storedDocumentPath('note.md'),
      attribution: { actor: 'agent-publication-race', session: 'race', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.delete(0, text.length);
        text.insert(0, content);
      },
    });
  } finally {
    document.destroy();
  }
}

async function conflictReasons(active: LocalBrainRuntime): Promise<string[]> {
  return (
    await active.project.db.query<{ reason: string }>('SELECT reason FROM conflict_record')
  ).rows.map((row) => row.reason);
}

async function comesBackWithTheWrite(
  when: 'writing' | 'renaming' | 'swapping' | 'linking' | 'linked',
  path: PublicationPath,
  returns: 'on-the-next-pass' | 'at-once' = 'on-the-next-pass',
): Promise<void> {
  if (!runtime) throw new Error('runtime did not open');
  userDeletion.path = path;
  const id = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  expect(id).toBeDefined();
  userDeletion.armed = { file: 'note.md', when };
  await writeThroughApp(runtime, 'written by the app');
  await runtime.files.reconcile();
  expect(userDeletion.armed).toBeUndefined();
  expect(existsSync(join(folder, 'note.md'))).toBe(returns === 'at-once');

  expect(await runtime.files.reconcile()).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('written by the app');
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(id);
  expect(await runtime.files.reconcile()).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('written by the app');
  expect(await conflictReasons(runtime)).toEqual([]);
  expect(errors).toEqual([]);
}

async function staysDeleted(when: 'landed' | 'swapped', path: PublicationPath): Promise<void> {
  if (!runtime) throw new Error('runtime did not open');
  userDeletion.path = path;
  userDeletion.armed = { file: 'note.md', when };
  await writeThroughApp(runtime, 'written by the app');
  await runtime.files.reconcile();
  expect(userDeletion.armed).toBeUndefined();
  expect(existsSync(join(folder, 'note.md'))).toBe(false);

  expect(await runtime.files.reconcile()).toMatchObject({
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(existsSync(join(folder, 'note.md'))).toBe(false);
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(await conflictReasons(runtime)).toEqual([]);
  expect(errors).toEqual([]);
}

async function openPageWithALinkToIt(active: LocalBrainRuntime): Promise<string | undefined> {
  await writeFile(join(folder, 'index.md'), 'Read [the page](./note.md).\n');
  await active.files.reconcile();
  const id = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  expect(id).toBeDefined();
  return id;
}

async function followsTheMove(
  active: LocalBrainRuntime,
  id: string | undefined,
  content: string,
): Promise<void> {
  expect(userDeletion.armed).toBeUndefined();
  expect(existsSync(join(folder, 'note.md'))).toBe(false);

  await active.files.reconcile();
  expect({
    pageAtTheOldName: active.storage.docRegistry.idForPath(storedDocumentPath('note.md')),
    pageAtTheNewName: active.storage.docRegistry.idForPath(storedDocumentPath('moved.md')),
    oldFileBack: existsSync(join(folder, 'note.md')),
    movedFile: await readFile(join(folder, 'moved.md'), 'utf8'),
    linkInAnotherPage: await readFile(join(folder, 'index.md'), 'utf8'),
  }).toEqual({
    pageAtTheOldName: undefined,
    pageAtTheNewName: id,
    oldFileBack: false,
    movedFile: content,
    linkInAnotherPage: 'Read [the page](./moved.md).\n',
  });
  expect(await conflictReasons(active)).toEqual([]);
  expect(errors).toEqual([]);
}

async function keepsItsPage(
  when: 'landed' | 'clearing' | 'swapped',
  path: PublicationPath,
): Promise<void> {
  if (!runtime) throw new Error('runtime did not open');
  const id = await openPageWithALinkToIt(runtime);
  userDeletion.path = path;
  userDeletion.armed = { file: 'note.md', when, movesTo: 'moved.md' };
  await writeThroughApp(runtime, 'written by the app');
  await runtime.files.reconcile();
  await followsTheMove(runtime, id, 'written by the app');
}

async function keepsItsPageWhicheverReadTheMoveInterrupts(path: PublicationPath): Promise<void> {
  if (!runtime) throw new Error('runtime did not open');
  const id = await openPageWithALinkToIt(runtime);
  userDeletion.path = path;
  let interrupted = 0;
  for (;;) {
    const content = `written by the app before move ${interrupted + 1}`;
    userDeletion.armed = {
      file: 'note.md',
      when: 'reading',
      movesTo: 'moved.md',
      landed: false,
      readsToGo: interrupted + 1,
    };
    await writeThroughApp(runtime, content);
    await runtime.files.reconcile();
    if (userDeletion.armed !== undefined) break;
    interrupted += 1;
    await followsTheMove(runtime, id, content);
    renameSync(join(folder, 'moved.md'), join(folder, 'note.md'));
    await runtime.files.reconcile();
  }
  expect(userDeletion.armed).toMatchObject({ landed: true });
  expect(interrupted).toBeGreaterThan(0);
}

test.each([
  ['while an app write is written beside it', 'writing', 'platform'],
  ['as an app write is renamed over it', 'renaming', 'two-step'],
] as const)(
  'a file deleted %s comes back with the write it never showed and records no conflict',
  async (_, when, path) => comesBackWithTheWrite(when, path),
);

test('a file deleted right after an app write lands stays deleted and its document is removed', () =>
  staysDeleted('landed', 'two-step'));

test('a file moved right after an app write lands keeps its page and the links to it', () =>
  keepsItsPage('landed', 'two-step'));

test('a file moved while the app clears up after its write keeps its page and the links to it', () =>
  keepsItsPage('clearing', 'two-step'));

test('a file moved during any read the app makes of it after a write keeps its page and the links to it', () =>
  keepsItsPageWhicheverReadTheMoveInterrupts('two-step'));

describe('the same deletions when the app write replaces the file through a hard link', () => {
  test('a file deleted just before the link comes back with the write it never showed and records no conflict', () =>
    comesBackWithTheWrite('linking', 'link'));

  test('a file deleted between the link and the rename is replaced by the write at once and records no conflict', () =>
    comesBackWithTheWrite('linked', 'link', 'at-once'));

  test('a file deleted right after the rename lands stays deleted and its document is removed', () =>
    staysDeleted('landed', 'link'));

  test('a file moved right after the rename lands keeps its page and the links to it', () =>
    keepsItsPage('landed', 'link'));

  test('a file moved during any read the app makes of it after the rename keeps its page and the links to it', () =>
    keepsItsPageWhicheverReadTheMoveInterrupts('link'));
});

describe.runIf(swapping)('the same deletions when the app write is swapped into place', () => {
  test('a file deleted just before the swap comes back with the write it never showed and records no conflict', () =>
    comesBackWithTheWrite('swapping', 'exchange'));

  test('a file deleted right after the swap stays deleted and its document is removed', () =>
    staysDeleted('swapped', 'exchange'));

  test('a file moved right after the swap keeps its page and the links to it', () =>
    keepsItsPage('swapped', 'exchange'));

  test('a file moved during any read the app makes of it after the swap keeps its page and the links to it', () =>
    keepsItsPageWhicheverReadTheMoveInterrupts('exchange'));
});
