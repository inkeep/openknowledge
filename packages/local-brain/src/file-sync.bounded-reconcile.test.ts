import { execFileSync } from 'node:child_process';
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { CustodyStore } from '@inkeep/openknowledge-daemon';
import { type ResidentRetirementBlock, stageFileContent } from '@inkeep/openknowledge-server';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  forgetNativeSubscriptions,
  latestNativeSubscriptionOn,
  nativeSubscriptionCount,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalFileSyncClosedError, type LocalFileSyncPass } from './file-sync.ts';
import { OutsideWrites } from './outside-writes.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const attribution = { actor: 'user', session: 'editor', summary: undefined };

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

const busy = vi.hoisted(() => ({
  paths: new Set<string>(),
  afterLanding: new Map<string, () => Promise<void>>(),
  code: 'EBUSY',
  message: 'resource busy or locked',
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const refuse = (from: string, to: string): void => {
    if (!busy.paths.has(from) && !busy.paths.has(to)) return;
    throw Object.assign(new Error(`${busy.code}: ${busy.message}, rename '${from}' -> '${to}'`), {
      code: busy.code,
      syscall: 'rename',
    });
  };
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      refuse(from, to);
      await server.tracedRename(from, to, publish);
      await busy.afterLanding.get(to)?.();
    },
    tracedExchange: async (from: string, to: string, exchange: () => Promise<boolean>) => {
      refuse(from, to);
      const swapped = await server.tracedExchange(from, to, exchange);
      if (swapped) await busy.afterLanding.get(to)?.();
      return swapped;
    },
    tracedMkdir: async (path: string, options?: Parameters<typeof server.tracedMkdir>[1]) => {
      if (busy.paths.has(path))
        throw Object.assign(new Error(`${busy.code}: ${busy.message}, mkdir '${path}'`), {
          code: busy.code,
          syscall: 'mkdir',
        });
      return server.tracedMkdir(path, options);
    },
  };
});

const SETTLED_LONG_AGO_MS = 3_600_000;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!(await condition())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function git(folder: string, ...args: string[]): void {
  execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
    {
      cwd: folder,
      stdio: 'pipe',
      timeout: 60_000,
      killSignal: 'SIGKILL',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

function initRepository(folder: string): void {
  git(folder, 'init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  git(folder, 'add', '.');
  git(folder, 'commit', '-q', '-m', 'base');
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function openRig(
  options: {
    readonly files?: Readonly<Record<string, string | Uint8Array>>;
    readonly git?: true;
    readonly controlSleep?: true;
    readonly dateAt?: (folder: string) => Promise<number>;
  } = {},
) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-bounded-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  for (const [relPath, content] of Object.entries(options.files ?? { 'note.md': '# Before\n' }))
    await writeFile(join(folder, relPath), content);
  if (options.git === true) initRepository(folder);
  const now = options.dateAt ? await options.dateAt(folder) : Date.now() + SETTLED_LONG_AGO_MS;
  vi.useFakeTimers({
    toFake: options.controlSleep
      ? ['setInterval', 'clearInterval', 'Date', 'setTimeout', 'clearTimeout']
      : ['setInterval', 'clearInterval', 'Date'],
    fakeNodeBuiltins: options.controlSleep === true,
    now,
  });
  const clock = createManualClock();
  const restoreClock = installWatcherClock(clock);
  const errors: unknown[] = [];
  const passes: LocalFileSyncPass[] = [];
  const passStarts: number[] = [];
  let passMs = 0;
  let fencedPassMs = 0;
  let walking = false;
  let failures = 0;
  let blocked: readonly ResidentRetirementBlock[] = [];
  let runtime: Awaited<ReturnType<typeof openLocalBrainRuntime>> | undefined;
  onTestFinished(async () => {
    try {
      await runtime?.close();
    } finally {
      restoreClock();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
  const open = () =>
    openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(root, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => errors.push(error),
      gitSettleMs: 0,
      onFileSyncPass: (pass) => {
        passes.push(pass);
      },
      retirePendingResidents: async () => {
        passStarts.push(clock.now());
        walking = true;
        clock.advance(passMs);
        if (failures > 0) {
          failures -= 1;
          throw new Error('Resident retirement failed');
        }
        return { retired: [], blocked: [] };
      },
      pendingResidentRetirements: () => {
        if (!walking) clock.advance(fencedPassMs);
        walking = false;
        return { retired: [], blocked };
      },
    });
  runtime = await open();
  let active = runtime;
  return {
    folder,
    errors,
    passes,
    passStarts,
    get files() {
      return active.files;
    },
    async reopen(): Promise<void> {
      await active.close();
      runtime = await open();
      active = runtime;
    },
    git: (...args: string[]) => git(folder, ...args),
    async renameAsset(fromPath: string, toPath: string): Promise<boolean> {
      const renamed = await active.storage.docRegistry.renameAssetRecord?.({
        fromPath,
        toPath,
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      });
      return renamed?.ok === true;
    },
    pendingWakeups: () => clock.pendingTimers(),
    get storage() {
      return active.storage;
    },
    async recordProjectionConflict(name: DocumentPath): Promise<void> {
      const docId = active.storage.docRegistry.idForPath(name);
      const binding = (
        await active.project.db.query<{ generation: string; binding_epoch: number }>(
          'SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ?',
          [active.project.bindingId],
        )
      ).rows[0];
      if (docId === undefined || binding === undefined) throw new Error(`${name} is not bound`);
      await active.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).recordConflict(
          {
            workspaceId: `${active.project.bindingId}:${binding.generation}:${binding.binding_epoch}`,
            docId,
          },
          {
            reason: 'disk-changed-before-publication',
            base: '# Note\n',
            ours: '# Saved outside\n',
            theirs: '# Edited in the app\n',
          },
        ),
      );
    },
    async writeThroughApp(documentName: DocumentPath, content: string): Promise<void> {
      const document = new Y.Doc();
      type LoadPayload = Parameters<
        NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
      >[0];
      await active.storage.collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName,
      } as unknown as LoadPayload);
      try {
        await active.storage.collaborationPersistence.captureAgentWrite?.({
          document,
          origin: { source: 'agent', agentId: 'bounded-reconcile' },
          documentName,
          attribution: { actor: 'agent-bounded-reconcile', session: 'test', summary: undefined },
          mutate: (doc) => {
            const text = doc.getText('source');
            text.delete(0, text.length);
            text.insert(0, content);
          },
        });
      } finally {
        document.destroy();
      }
    },
    advance(ms: number): void {
      clock.advance(ms);
      vi.advanceTimersByTime(ms);
    },
    setClockBack: (ms: number): void => clock.setBack(ms),
    settle: () =>
      active.files.forgetDisplacedVersionsForTest(storedDocumentPath('__no-such-document__.md')),
    head: (name: DocumentPath) => active.storage.collaborationPersistence.readStoredHead(name),
    passesTake(ms: number): void {
      passMs = ms;
    },
    fencedPassesTake(ms: number): void {
      fencedPassMs = ms;
    },
    failNextPasses(count: number): void {
      failures = count;
    },
    blockRetirements(blocks: readonly ResidentRetirementBlock[]): void {
      blocked = blocks;
    },
    async expectNextPassAfter(delayMs: number, expected: readonly number[]): Promise<void> {
      clock.advance(delayMs - 1);
      vi.advanceTimersByTime(delayMs - 1);
      await active.files.forgetDisplacedVersionsForTest(
        storedDocumentPath('__no-such-document__.md'),
      );
      expect(passStarts).toEqual(expected.slice(0, -1));
      clock.advance(1);
      vi.advanceTimersByTime(1);
      await active.files.forgetDisplacedVersionsForTest(
        storedDocumentPath('__no-such-document__.md'),
      );
      expect(passStarts).toEqual(expected);
    },
    expectNextPassIn(delayMs: number): Promise<void> {
      return this.expectNextPassAfter(delayMs, [...passStarts, clock.now() + delayMs]);
    },
  };
}

test('an outside write whose native event is dropped is applied by the safety pass at its bound and not before the floor', async () => {
  const rig = await openRig();
  const [started] = rig.passStarts;
  await writeFile(join(rig.folder, 'note.md'), '# After a dropped event\n');

  rig.advance(4_999);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Before\n',
  });

  rig.advance(1);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# After a dropped event\n',
  });
  expect(rig.passStarts).toEqual([started, started + 5_000]);
  expect(rig.errors).toEqual([]);
});

test('after a watcher error the sync subscribes again, applies the write made in the gap and takes later events', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  const failure = new Error('Native watcher unavailable');
  const passesBeforeError = rig.passes.length;
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }], failure);
  await writeFile(note, '# Written in the gap\n');

  rig.advance(0);
  await until(async () => nativeSubscriptionCount(rig.folder) === 2, 'the sync to subscribe again');
  await until(
    async () => rig.passes.length > passesBeforeError,
    'the pass that follows the new subscription',
  );
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Written in the gap\n',
  });

  await writeFile(note, '# Delivered after the new subscription\n');
  await latestNativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Delivered after the new subscription\n',
  });
  expect(rig.errors).toEqual([failure]);
});

test('a pass fenced by a held index.lock runs within one poll after the lock goes, with no worktree event', async () => {
  const rig = await openRig({ git: true });
  const note = join(rig.folder, 'note.md');
  const lock = join(rig.folder, '.git', GIT_INDEX_LOCK);
  await writeFile(lock, '');
  await writeFile(note, '# Written during a checkout\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  const fencedPasses = rig.passes.length;

  rig.advance(250);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  await rm(lock);
  rig.advance(249);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Before\n',
  });

  rig.advance(1);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Written during a checkout\n',
  });
  expect(rig.pendingWakeups()).toBe(1);
  expect(rig.errors).toEqual([]);
});

test('an app write projected while an index.lock is held stays off disk until the lock goes', async () => {
  const rig = await openRig({ git: true });
  const note = join(rig.folder, 'note.md');
  const lock = join(rig.folder, '.git', GIT_INDEX_LOCK);
  await writeFile(lock, '');
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Typed during a checkout\n');

  const fenced = await rig.files.project();

  expect(fenced.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  expect(await readFile(note, 'utf8')).toBe('# Before\n');

  await rm(lock);
  await rig.files.project();
  expect(await readFile(note, 'utf8')).toBe('# Typed during a checkout\n');
  expect(rig.errors).toEqual([]);
});

test('after a full pass fails, projecting committed changes runs a full pass again', async () => {
  const rig = await openRig();
  rig.failNextPasses(1);
  await expect(rig.files.reconcile()).rejects.toThrow('Resident retirement failed');
  const passesAfterFailure = rig.passes.length;

  await rig.files.project();

  expect(rig.passes).toHaveLength(passesAfterFailure + 1);
  expect(rig.errors).toEqual([]);
});

test('a pass fenced by an unfinished merge runs within one poll after the merge ends, though HEAD never changes', async () => {
  const rig = await openRig({ git: true });
  const note = join(rig.folder, 'note.md');
  const head = join(rig.folder, '.git', 'HEAD');
  const merging = join(rig.folder, '.git', 'MERGE_HEAD');
  const headBefore = await readFile(head, 'utf8');
  await writeFile(merging, `${'1'.repeat(40)}\n`);
  await writeFile(note, '# Resolved during a merge\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain('MERGE_HEAD');
  const fencedPasses = rig.passes.length;

  await rm(merging);
  rig.advance(249);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  rig.advance(1);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Resolved during a merge\n',
  });
  expect(await readFile(head, 'utf8')).toBe(headBefore);
  expect(rig.errors).toEqual([]);
});

test('a pass fenced by a malformed HEAD runs within one poll after a branch switch rewrites HEAD, with no operation marker', async () => {
  const rig = await openRig({ git: true });
  rig.git('branch', 'side');
  const note = join(rig.folder, 'note.md');
  const head = join(rig.folder, '.git', 'HEAD');
  const lockedHead = await readFile(head, 'utf8');
  await writeFile(head, 'not a ref\n');
  await writeFile(note, '# Written while HEAD was malformed\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toEqual(['unreadable@.:metadata-malformed']);
  const fencedPasses = rig.passes.length;

  rig.advance(250);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  await writeFile(head, lockedHead);
  rig.advance(249);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  rig.advance(1);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses + 1);
  expect(rig.passes.at(-1)?.fenced).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Written while HEAD was malformed\n',
  });
  expect(rig.errors).toEqual([]);
});

test('a sync fenced on every pass keeps one fence poll and one retry armed, and quiescing clears both', async () => {
  const rig = await openRig({ git: true });
  rig.fencedPassesTake(2_000);
  const note = join(rig.folder, 'note.md');
  await writeFile(join(rig.folder, '.git', GIT_INDEX_LOCK), '');
  await writeFile(note, '# Written during a checkout\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  expect(rig.pendingWakeups()).toBe(2);
  const fencedPasses = rig.passes.length;

  rig.advance(250);
  await rig.settle();
  expect(rig.pendingWakeups()).toBe(2);
  rig.advance(4_749);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);
  rig.advance(1);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses + 1);
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  expect(rig.pendingWakeups()).toBe(2);

  await rig.files.quiesce();

  expect(rig.pendingWakeups()).toBe(0);
});

test('a pass that throws is retried after one second, then after five, ahead of the safety pass', async () => {
  const rig = await openRig();
  rig.passesTake(2_000);
  rig.advance(5_000);
  await rig.settle();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Applied once the store recovers\n');
  rig.failNextPasses(2);
  rig.files.nudge();
  await rig.settle();
  expect(rig.errors).toHaveLength(1);

  rig.advance(999);
  await rig.settle();
  expect(rig.errors).toHaveLength(1);
  rig.advance(1);
  await rig.settle();
  expect(rig.errors).toHaveLength(2);

  rig.advance(4_999);
  await rig.settle();
  expect(rig.errors).toHaveLength(2);
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Before\n',
  });
  rig.advance(1);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Applied once the store recovers\n',
  });
  expect(rig.errors).toEqual([
    expect.objectContaining({ message: 'Resident retirement failed' }),
    expect.objectContaining({ message: 'Resident retirement failed' }),
  ]);
});

test('a second save that no event reports is taken in two seconds after the first, without a full pass', async () => {
  const rig = await openRig();
  await rig.settle();
  const passesBefore = rig.passes.length;
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# First save\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    content: '# First save\n',
  });

  await writeFile(note, '# Other save\n');
  rig.advance(2_000);
  await rig.settle();

  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    content: '# Other save\n',
  });
  expect(rig.passes).toHaveLength(passesBefore);
  expect(rig.errors).toEqual([]);
});

test('a slow writer keeps its file through a pause in which somebody types on the emptied page', async () => {
  const base = '# Page\n\nFirst.\n\nLast.\n';
  const rig = await openRig({ files: { 'note.md': base }, dateAt: async () => Date.now() });
  const name = storedDocumentPath('note.md');
  const path = join(rig.folder, name);
  const writer = await open(path, 'w');
  onTestFinished(() => writer.close());
  expect((await writer.stat()).size).toBe(0);
  rig.files.nudge();
  await rig.settle();
  expect(await rig.head(name)).toMatchObject({ ok: true, content: '' });
  await rig.writeThroughApp(name, 'Typed.\n');
  rig.advance(3_000);
  await rig.files.project();
  expect((await writer.stat()).nlink).toBe(1);
  const first = base.replace('First.', 'First, outside.');
  await writer.writeFile(first);
  rig.files.nudge();
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(first);
  rig.advance(3_000);
  await rig.files.project();
  await writer.writeFile('\nMore output.\n');
  await writer.close();
  rig.files.nudge();
  await rig.settle();
  const output = `${first}\nMore output.\n`;
  expect(await readFile(path, 'utf8')).toBe(output);
  rig.advance(10_000);
  await rig.settle();
  const joined = await readFile(path, 'utf8');
  expect(joined).toBe(`Typed.\n\n${output}`);
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(rig.errors).toEqual([]);
});

test('an emptied page shows blank at once, and only what is typed then is left in it, though its file is touched meanwhile', async () => {
  const name = storedDocumentPath('note.md');
  const rig = await openRig({ dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  expect(await readFile(path, 'utf8')).toBe('# Before\n');
  await writeFile(path, '');
  rig.files.nudge();
  await rig.settle();
  expect(await rig.head(name)).toMatchObject({ ok: true, content: '' });
  await rig.writeThroughApp(name, 'Typed.\n');
  rig.advance(900);
  await utimes(path, 1, 1);
  rig.files.nudge();
  await rig.settle();
  expect(await rig.head(name)).toMatchObject({ ok: true, content: 'Typed.\n' });
  rig.advance(9_999);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe('');
  rig.advance(1);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe('Typed.\n');
  expect(await rig.head(name)).toMatchObject({ ok: true, content: 'Typed.\n' });
  expect(rig.errors).toEqual([]);
});

test.each([
  { wait: 500, gap: 3_000, pieces: 2 },
  { wait: 3_000, gap: 1_000, pieces: 2 },
  { wait: 3_000, gap: 11_000, pieces: 2 },
  { wait: 12_000, gap: 12_000, pieces: 2 },
  { wait: 20_000, gap: 3_000, pieces: 2 },
  { wait: 500, gap: 0, pieces: 1 },
  { wait: 3_000, gap: 0, pieces: 1 },
  { wait: 20_000, gap: 0, pieces: 1 },
])(
  'a command that writes its earlier output again $wait ms after emptying the file, in $pieces pieces $gap ms apart, is taken whole',
  async ({ wait, gap, pieces }) => {
    const name = storedDocumentPath('note.md');
    const output = '# Report\n\nAll well.\n\nNothing open.\n';
    const rig = await openRig({ files: { 'note.md': output }, dateAt: async () => Date.now() });
    const path = join(rig.folder, name);
    const pass = async () => {
      rig.files.nudge();
      await rig.settle();
    };
    await rig.writeThroughApp(name, output.replace('All well.', 'All well, says Ada.'));
    await rig.files.project();
    expect(await readFile(path, 'utf8')).toContain('says Ada');
    const writer = await open(path, 'w');
    onTestFinished(() => writer.close());
    await pass();
    rig.advance(wait);
    await rig.settle();
    await pass();
    const length = Math.ceil(output.length / pieces);
    for (let start = 0; start < output.length; start += length) {
      await writer.writeFile(output.slice(start, start + length));
      await readsInsideRacyWindow(path);
      await pass();
      rig.advance(gap);
      await rig.settle();
      await pass();
    }
    rig.advance(10_000);
    await rig.settle();
    expect(await readFile(path, 'utf8')).toBe(output);
    expect(await rig.head(name)).toMatchObject({ ok: true, content: output });
    expect(rig.errors).toEqual([]);
  },
);

const oneParagraph = '# Page\n\nFirst.\n';
const twoParagraphs = '# Page\n\nFirst.\n\nSecond.\n';

test.each([
  { when: 'the file was only touched', first: twoParagraphs, saved: [oneParagraph] },
  {
    when: 'a still older one was undone',
    first: oneParagraph,
    saved: [twoParagraphs, '# Page\n\nFirst.\n\nSecond, revised.\n'],
  },
])('an older version put back in place after $when is undone', async ({ first, saved }) => {
  const name = storedDocumentPath('note.md');
  const rig = await openRig({ files: { 'note.md': first }, dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  for (const text of saved) {
    await rig.writeThroughApp(name, text);
    await rig.files.project();
    expect(await readFile(path, 'utf8')).toBe(text);
  }
  for (const text of [oneParagraph, twoParagraphs]) {
    await writeFile(path, text);
    await readsInsideRacyWindow(path);
    rig.files.nudge();
    await rig.settle();
  }
  rig.advance(10_000);
  await rig.settle();
  const latest = saved.at(-1);
  expect(await rig.head(name)).toMatchObject({ ok: true, content: latest });
  expect(await readFile(path, 'utf8')).toBe(latest);
  expect(rig.errors).toEqual([]);
});

test('an outside writer can start with the exact saved text and append after a page edit', async () => {
  const name = storedDocumentPath('note.md');
  const rig = await openRig({
    files: { 'note.md': '# Initial\n' },
    dateAt: async () => Date.now(),
  });
  const path = join(rig.folder, name);
  const base = '# Page\n\nFirst.\n\nLast.\n';
  await rig.writeThroughApp(name, base);
  await rig.files.project();
  expect(await readFile(path, 'utf8')).toBe(base);
  const writer = await open(path, 'w');
  onTestFinished(() => writer.close());
  await writer.writeFile(base);
  await writer.utimes(1, 1);
  await rig.writeThroughApp(name, base.replace('First.', 'First, typed.'));
  await rig.files.project();
  rig.advance(1_000);
  await writer.writeFile('\nProgram output.\n');
  await writer.close();
  expect(await readFile(path, 'utf8')).toBe(`${base}\nProgram output.\n`);
  rig.files.nudge();
  await rig.settle();
  rig.advance(2_000);
  await rig.settle();
  const joined = '# Page\n\nFirst, typed.\n\nLast.\n\nProgram output.\n';
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(await readFile(path, 'utf8')).toBe(joined);
  expect(rig.errors).toEqual([]);
});

test.each([
  { state: 'finishes empty', output: '' },
  { state: 'clears a page the host filled', output: '', filled: true },
  { state: 'writes later', output: 'Program one.\n\nProgram two.\n' },
])('an agent appends to the cleared page while its writer $state', async ({ output, filled }) => {
  const name = storedDocumentPath('note.md');
  const base = 'Return the rental car.\n';
  const rig = await openRig({
    files: { 'note.md': filled ? '' : base },
    dateAt: async () => Date.now(),
  });
  const path = join(rig.folder, name);
  if (filled) {
    await rig.writeThroughApp(name, base);
    await rig.files.project();
    expect(await readFile(path, 'utf8')).toBe(base);
  }
  const writer = await open(path, 'w');
  onTestFinished(() => writer.close());
  rig.files.nudge();
  await rig.settle();
  expect(await rig.head(name)).toMatchObject({ ok: true, content: filled ? base : '' });
  await rig.files.takeInBeforeAgentWrite(name, 2_000);
  expect(await rig.head(name)).toMatchObject({ ok: true, content: '' });
  const appended = 'Pick up the key.\n';
  await rig.writeThroughApp(name, appended);
  expect(await rig.files.settleAfterAgentWrite(name, { intake: true, budgetMs: 5_000 })).toEqual({
    saved: false,
    reason: 'writing',
  });
  expect(await readFile(path, 'utf8')).toBe('');
  rig.advance(3_000);
  await writer.writeFile(output);
  await writer.close();
  rig.files.nudge();
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(output);
  rig.advance(10_000);
  await rig.settle();
  const saved = await readFile(path, 'utf8');
  if (output === '') expect(saved).toBe(appended);
  else {
    expect(saved.split('Pick up the key.')).toHaveLength(2);
    expect(saved.split('Program one.')).toHaveLength(2);
    expect(saved.split('Program two.')).toHaveLength(2);
    expect(saved.indexOf('Program one.')).toBeLessThan(saved.indexOf('Program two.'));
    expect(saved).not.toContain('rental car');
  }
  expect(await rig.head(name)).toMatchObject({ ok: true, content: saved });
  await rig.reopen();
  expect(await rig.head(name)).toMatchObject({ ok: true, content: saved });
  expect(await readFile(path, 'utf8')).toBe(saved);
  expect(rig.errors).toEqual([]);
});

test('an agent edit during an empty write stays on the page with an honest save receipt', async () => {
  const base = '# Note\n\nFirst.\n\nLast.\n';
  const rig = await openRig({
    files: { 'note.md': base, 'other.md': '# Other\n' },
    dateAt: async () => Date.now(),
  });
  const name = storedDocumentPath('note.md');
  const path = join(rig.folder, name);
  expect(await rig.files.takeInBeforeAgentWrite(name, 2_000)).toEqual({ kind: 'none' });
  await writeFile(path, '');
  expect(await rig.files.recheckDocuments([name])).toEqual({ checked: 1, found: 1 });
  await rig.writeThroughApp(name, 'Agent.\n');
  expect(await rig.files.settleAfterAgentWrite(name, { intake: true, budgetMs: 60_000 })).toEqual({
    saved: false,
    reason: 'writing',
  });
  await rig.writeThroughApp(storedDocumentPath('other.md'), '# Other edit\n');
  await rig.files.project();
  expect(await readFile(join(rig.folder, 'other.md'), 'utf8')).toBe('# Other edit\n');
  expect(await rig.head(name)).toMatchObject({ ok: true, content: 'Agent.\n' });
  expect(await readFile(path, 'utf8')).toBe('');
  rig.advance(900);
  const output = base.replace('First.', 'First, outside.');
  await writeFile(path, output);
  rig.files.nudge();
  await rig.settle();
  rig.advance(10_000);
  await rig.settle();
  const joined = `Agent.\n\n${output}`;
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(await readFile(path, 'utf8')).toBe(joined);
  expect(rig.errors).toEqual([]);
});

test('repeated in-place saves cannot postpone a typed edit beyond a minute', async () => {
  const name = storedDocumentPath('note.md');
  const base = '# Page\n\nFirst.\n\nLast.\n';
  const rig = await openRig({ files: { 'note.md': base }, dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  for (const text of ['', base]) {
    await writeFile(path, text);
    await readsInsideRacyWindow(path);
    rig.files.nudge();
    await rig.settle();
  }
  await rig.writeThroughApp(name, base.replace('Last.', 'Last, typed.'));
  await rig.files.project();
  for (let i = 1; i <= 7; i++) {
    const outside = base.replace('First.', `First, save ${i}.`);
    await writeFile(path, outside);
    await readsInsideRacyWindow(path);
    rig.advance(8_500);
    await rig.settle();
    expect(await readFile(path, 'utf8')).toBe(outside);
    expect(await rig.head(name)).toMatchObject({
      ok: true,
      content: outside.replace('Last.', 'Last, typed.'),
    });
  }
  const final = base.replace('First.', 'First, final.');
  await writeFile(path, final);
  await readsInsideRacyWindow(path);
  rig.advance(501);
  await rig.settle();
  const joined = final.replace('Last.', 'Last, typed.');
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(await readFile(path, 'utf8')).toBe(joined);
  expect(rig.errors).toEqual([]);
});

test('undoing a waiting edit gives the next edit its own minute without ending the writer’s quiet period', async () => {
  const { rig, path, first } = await pageHeldForWriter();
  const name = storedDocumentPath('note.md');
  await rig.files.project();
  for (let i = 1; i <= 7; i++) {
    rig.advance(8_500);
    await rig.settle();
    await writeFile(path, first.replace('First.', `Run ${i}.`));
    rig.files.nudge();
    await rig.settle();
  }
  const latest = first.replace('First.', 'Run 7.');
  await rig.writeThroughApp(name, latest);
  const pass = await rig.files.reconcileUnlessRefused(() => undefined);
  expect(pass).toMatchObject({ pass: { projection: { settled: 1 } } });
  rig.advance(501);
  await rig.settle();
  const edit = latest.replace('Page', 'Typed');
  await rig.writeThroughApp(name, edit);
  await rig.files.project();
  expect(await readFile(path, 'utf8')).toBe(latest);
  rig.advance(10_000);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(edit);
});

test('a writer that saves the text of a waiting edit gives the next edit its own minute while the pass still runs', async () => {
  const { rig, path, first } = await pageHeldForWriter();
  const name = storedDocumentPath('note.md');
  await rig.files.project();
  for (let i = 1; i <= 7; i++) {
    rig.advance(8_500);
    await rig.settle();
    await writeFile(path, first.replace('First.', `Run ${i}.`));
    rig.files.nudge();
    await rig.settle();
  }
  const page = `${first.replace('First.', 'Run 7.')}\nTyped.\n`;
  expect(await rig.head(name)).toMatchObject({ ok: true, content: page });
  await writeFile(path, page);
  const edit = page.replace('Page', 'Typed');
  for (const file of ['z-1.md', 'z-2.md', 'z-3.md', 'z-4.md'])
    await writeFile(join(rig.folder, file), `# ${file}\n`);
  const seen: Record<string, string> = {};
  const admit = LocalProjector.prototype.admitPublicationDestination;
  const admission = vi
    .spyOn(LocalProjector.prototype, 'admitPublicationDestination')
    .mockImplementation(async function (this: LocalProjector, file, owner) {
      seen[file.relPath] = await readFile(path, 'utf8');
      if (file.relPath === 'z-2.md') {
        await rig.writeThroughApp(name, edit);
        rig.advance(501);
      } else rig.advance(250);
      return admit.call(this, file, owner);
    });
  onTestFinished(() => admission.mockRestore());

  await rig.files.reconcileUnlessRefused(() => undefined);

  expect(seen).toEqual({ 'z-1.md': page, 'z-2.md': page, 'z-3.md': page, 'z-4.md': page });
  expect(await readFile(path, 'utf8')).toBe(page);
  rig.advance(10_000);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(edit);
  expect(rig.errors).toEqual([]);
});

test('another page saves without a full walk while a writer holds an empty or a partial file', async () => {
  const base = '# Page\n\nFirst.\n\nLast.\n';
  const rig = await openRig({
    files: { 'note.md': base, 'other.md': '# Other\n' },
    dateAt: async () => Date.now(),
  });
  const name = storedDocumentPath('note.md');
  const other = storedDocumentPath('other.md');
  const path = join(rig.folder, name);
  for (const [index, outside] of ['', '# Page\n\nFirst, out'].entries()) {
    await writeFile(path, outside);
    rig.files.nudge();
    await rig.settle();
    if (index === 0) {
      await rig.writeThroughApp(name, base.replace('Last.', 'Last, typed.'));
      await rig.files.project();
    }
    const before = rig.passStarts.length;
    const edit = `# Other ${index}\n`;
    await rig.writeThroughApp(other, edit);
    await rig.files.project();
    expect(await readFile(join(rig.folder, other), 'utf8')).toBe(edit);
    expect(await readFile(path, 'utf8')).toBe(outside);
    expect(rig.passStarts).toHaveLength(before);
  }
  expect(rig.errors).toEqual([]);
});

test.each([
  { page: 'that was already empty', file: 'note.md', before: '', first: '', quiet: 10_000 },
  {
    page: 'the command created empty',
    file: 'new.md',
    before: undefined,
    first: '',
    quiet: 10_000,
  },
  {
    page: 'the command created with its first lines',
    file: 'new.md',
    before: undefined,
    first: '# Page\n\nFirst.\n',
    quiet: 2_000,
  },
  {
    page: 'cut short before anyone saw it empty',
    file: 'note.md',
    before: '# Page\n\nFirst.\n\nLast.\n',
    first: '# Page\n\nFirst.\n',
    quiet: 10_000,
  },
])(
  'a page $page waits $quiet ms for the rest of a command output',
  async ({ file, before, first, quiet }) => {
    const rig = await openRig({
      files: { 'other.md': '# Other\n', ...(before === undefined ? {} : { [file]: before }) },
      dateAt: async () => Date.now(),
    });
    const name = storedDocumentPath(file);
    const path = join(rig.folder, file);
    const writer = await open(path, 'w');
    onTestFinished(() => writer.close());
    await writer.writeFile(first);
    rig.files.nudge();
    await rig.settle();
    expect(await rig.head(name)).toMatchObject({ ok: true, content: first });
    await rig.writeThroughApp(name, `${first}\nTyped.\n`);
    rig.advance(quiet - 500);
    await rig.files.project();
    expect(await readFile(path, 'utf8')).toBe(first);
    await writer.writeFile('\nProgram output.\n');
    await writer.close();
    expect(await readFile(path, 'utf8')).toBe(`${first}\nProgram output.\n`);
    rig.files.nudge();
    await rig.settle();
    rig.advance(quiet);
    await rig.settle();
    const saved = await readFile(path, 'utf8');
    expect(saved).toContain('Typed.');
    expect(saved).toContain('Program output.');
    expect(await rig.head(name)).toMatchObject({ ok: true, content: saved });
    expect(rig.errors).toEqual([]);
  },
);

test.each(['in the app', 'on disk'])(
  'a page renamed %s while a command writes it keeps the later output',
  async (where) => {
    const base = '# Page\n\nFirst.\n\nLast.\n';
    const rig = await openRig({
      files: { 'note.md': base },
      dateAt: async () => Date.now(),
      controlSleep: true,
    });
    const name = storedDocumentPath('note.md');
    const renamed = storedDocumentPath('renamed.md');
    const path = join(rig.folder, name);
    const target = join(rig.folder, renamed);
    const writer = await open(path, 'w');
    onTestFinished(() => writer.close());
    const first = base.replace('First.', 'First, outside.');
    await writer.writeFile(first);
    rig.files.nudge();
    await rig.settle();
    expect(await rig.head(name)).toMatchObject({ ok: true, content: first });
    if (where === 'on disk') {
      await rename(path, target);
      rig.files.nudge();
      await rig.settle();
    } else
      expect(
        await rig.storage.docRegistry.rename({
          scope: 'doc',
          from: name,
          to: renamed,
          attribution,
        }),
      ).toMatchObject({ ok: true });
    await rig.writeThroughApp(renamed, first.replace('Last.', 'Last, typed.'));
    rig.advance(1_000);
    const projected = rig.files.project();
    await rig.settle();
    await writer.writeFile('\nMore output.\n');
    await writer.close();
    rig.files.nudge();
    await rig.settle();
    rig.advance(2_000);
    await projected;
    await rig.settle();
    const joined = '# Page\n\nFirst, outside.\n\nLast, typed.\n\nMore output.\n';
    expect(await readFile(target, 'utf8')).toBe(joined);
    expect(await rig.head(renamed)).toMatchObject({ ok: true, content: joined });
    expect(await exists(path)).toBe(false);
    expect(rig.errors).toEqual([]);
  },
);

test('a save that misses the one-minute limit does not wait another minute', async () => {
  const name = storedDocumentPath('note.md');
  const base = '# Page\n\nFirst.\n\nLast.\n';
  const rig = await openRig({ files: { 'note.md': base }, dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  const writeOutside = async (text: string) => {
    await writeFile(path, base.replace('First.', text));
    await readsInsideRacyWindow(path);
  };
  for (const text of ['', base]) {
    await writeFile(path, text);
    await readsInsideRacyWindow(path);
    rig.files.nudge();
    await rig.settle();
  }
  await rig.writeThroughApp(name, base.replace('Last.', 'Last, typed.'));
  await rig.files.project();
  for (let i = 1; i <= 7; i++) {
    await writeOutside(`First, save ${i}.`);
    rig.advance(8_500);
    await rig.settle();
  }
  onTestFinished(() => {
    busy.paths.delete(path);
  });
  busy.paths.add(path);
  rig.advance(501);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(base.replace('First.', 'First, save 7.'));
  busy.paths.delete(path);
  await writeOutside('First, final.');
  rig.files.nudge();
  await rig.settle();
  const joined = base.replace('First.', 'First, final.').replace('Last.', 'Last, typed.');
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(await readFile(path, 'utf8')).toBe(joined);
  expect(rig.errors).toEqual([]);
});

test('a program that writes again after its ten seconds have ended holds a typed edit back for two, not for ten', async () => {
  const name = storedDocumentPath('note.md');
  const rig = await openRig({ dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  const writeOutside = async (text: string) => {
    await writeFile(path, text);
    await readsInsideRacyWindow(path);
    rig.files.nudge();
    await rig.settle();
  };
  await writeOutside('');
  for (const ms of [2_000, 5_000, 4_000]) {
    rig.advance(ms);
    await rig.settle();
  }
  const output = '# Output\n\nDone.\n';
  await writeOutside(output);
  const typed = output.replace('Done.', 'Done, typed.');
  await rig.writeThroughApp(name, typed);
  await rig.files.project();
  rig.advance(1_999);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(output);
  rig.advance(1);
  await rig.settle();
  expect(await readFile(path, 'utf8')).toBe(typed);
  expect(rig.errors).toEqual([]);
});

test('an empty file stays with its writer past the save deadline, even when emptied again before an agent save', async () => {
  const name = storedDocumentPath('note.md');
  const rig = await openRig({ files: { 'note.md': '' }, dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  const writer = await open(path, 'w');
  onTestFinished(() => writer.close());
  const start = Math.ceil(Date.now() / 1_000);
  for (let i = 0; i <= 7; i++) {
    await writer.truncate(0);
    await writer.utimes(start + i, start + i);
    rig.files.nudge();
    await rig.settle();
    if (i === 0) {
      await rig.writeThroughApp(name, 'Typed.\n');
      await rig.files.project();
    }
    rig.advance(i === 7 ? 501 : 8_500);
    await rig.settle();
  }
  expect(await rig.head(name)).toMatchObject({ ok: true, content: 'Typed.\n' });
  expect(await readFile(path, 'utf8')).toBe('');
  await writer.truncate(0);
  await writer.utimes(start + 8, start + 8);
  expect(await rig.files.settleAfterAgentWrite(name, { intake: false, budgetMs: 5_000 })).toEqual({
    saved: false,
    reason: 'writing',
  });
  await writer.writeFile('Output.\n');
  await writer.close();
  rig.files.nudge();
  await rig.settle();
  const saved = await readFile(path, 'utf8');
  expect(saved).toContain('Typed.');
  expect(saved).toContain('Output.');
  expect(await rig.head(name)).toMatchObject({ ok: true, content: saved });
});

test('a page a program rewrites for more than a minute shows each state of its file and still waits for its output', async () => {
  const name = storedDocumentPath('note.md');
  const base = '# Page\n\nFirst.\n\nLast.\n';
  const rig = await openRig({ files: { 'note.md': base }, dateAt: async () => Date.now() });
  const path = join(rig.folder, name);
  const writeOutside = async (text: string) => {
    await writeFile(path, text);
    await readsInsideRacyWindow(path);
    rig.files.nudge();
    await rig.settle();
  };
  for (let i = 0; i <= 8; i++) {
    await writeOutside('');
    expect(await rig.head(name)).toMatchObject({ ok: true, content: '' });
    rig.advance(501);
    await rig.settle();
    const shown = base.replace('First.', `First, run ${i}.`);
    await writeOutside(shown);
    rig.advance(7_999);
    await rig.settle();
    expect(await rig.head(name)).toMatchObject({ ok: true, content: shown });
  }
  await writeOutside('');
  const final = base.replace('First.', 'First, final.');
  await writeOutside(final);
  await rig.writeThroughApp(name, final.replace('Last.', 'Last, typed.'));
  await rig.files.project();
  expect(await readFile(path, 'utf8')).toBe(final);
  rig.advance(10_000);
  await rig.settle();
  const joined = final.replace('Last.', 'Last, typed.');
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(await readFile(path, 'utf8')).toBe(joined);
  expect(rig.errors).toEqual([]);
});

test.each([
  ['before', 'renamed.md'],
  ['after', 'renamed.md'],
  ['before', 'renamed.txt'],
  ['after', 'renamed.txt'],
])(
  'a page renamed on disk while a command holds it empty keeps the output and what is typed (%s the first scan, %s)',
  async (when, destination) => {
    const base = '# Page\n\nFirst.\n\nLast.\n';
    const note = storedDocumentPath('note.md');
    const rig = await openRig();
    await rig.writeThroughApp(note, base);
    await rig.files.project();
    expect(await readFile(join(rig.folder, note), 'utf8')).toBe(base);
    vi.setSystemTime(vi.getRealSystemTime());
    const renamed = storedDocumentPath(destination);
    const target = join(rig.folder, renamed);
    const writer = await open(join(rig.folder, note), 'w');
    onTestFinished(() => writer.close());
    if (when === 'after') {
      rig.files.nudge();
      await rig.settle();
    }
    await rename(join(rig.folder, note), target);
    rig.files.nudge();
    await rig.settle();
    expect(await rig.head(renamed)).toMatchObject({ ok: true, content: '' });
    await rig.writeThroughApp(renamed, 'Typed.\n');
    rig.advance(3_000);
    await rig.files.project();
    expect((await writer.stat()).nlink).toBe(1);
    expect(await readFile(target, 'utf8')).toBe('');
    const output = base.replace('First.', 'First, outside.');
    await writer.writeFile(output);
    rig.files.nudge();
    await rig.settle();
    await rig.files.project();
    expect(await readFile(target, 'utf8')).toBe(output);
    await writer.writeFile('\nAdded later.\n');
    await writer.close();
    rig.files.nudge();
    await rig.settle();
    rig.advance(10_000);
    await rig.settle();
    const joined = await readFile(target, 'utf8');
    const typed = destination.endsWith('.md') ? 'Typed.\n\n' : 'Typed.\n';
    expect(joined).toBe(`${typed}${output}\nAdded later.\n`);
    expect(await rig.head(renamed)).toMatchObject({ ok: true, content: joined });
    expect(rig.errors).toEqual([]);
  },
);

test.each(['before the first scan', 'after the first scan', 'three seconds later'])(
  'an empty file staged under a new name %s stays empty after the writer wait',
  async (when) => {
    const rig = await openRig({ files: { 'note.md': '' }, git: true });
    vi.setSystemTime(vi.getRealSystemTime());
    const note = storedDocumentPath('note.md');
    const renamed = storedDocumentPath('renamed.md');
    const source = join(rig.folder, note);
    const target = join(rig.folder, renamed);
    const text = 'Written in the app.\n';
    await rig.writeThroughApp(note, text);
    await rig.files.project();
    expect(await readFile(source, 'utf8')).toBe(text);

    await writeFile(source, '');
    await rename(source, target);
    if (when !== 'before the first scan') {
      rig.files.nudge();
      await rig.settle();
    }
    if (when === 'three seconds later') {
      rig.advance(3_000);
      await rig.settle();
    }
    rig.git('add', '-A');
    rig.files.nudge();
    await rig.settle();
    expect(await rig.head(renamed)).toMatchObject({
      ok: true,
      content: when === 'before the first scan' ? '' : text,
    });
    rig.advance(10_000);
    await rig.settle();
    expect(await rig.head(renamed)).toMatchObject({ ok: true, content: '' });
    expect(await readFile(target, 'utf8')).toBe('');
    expect(rig.errors).toEqual([]);
  },
);

test('renaming a page in the app moves a file written a moment ago before the rename is reported done', async () => {
  const rig = await openRig({ dateAt: async () => Date.now(), controlSleep: true });
  let name = storedDocumentPath('note.md');
  for (const target of ['renamed.md', 'again.md']) {
    const renamed = storedDocumentPath(target);
    const text = `# Written outside to ${name}\n`;
    await writeFile(join(rig.folder, name), text);
    rig.files.nudge();
    await rig.settle();
    expect(
      await rig.storage.docRegistry.rename({ scope: 'doc', from: name, to: renamed, attribution }),
    ).toMatchObject({ ok: true });
    const projected = rig.files.project();
    const finished = await Promise.race([
      projected.then(() => true),
      rig.settle().then(() => false),
    ]);
    rig.advance(2_000);
    await projected;
    expect(finished).toBe(false);
    expect(await exists(join(rig.folder, name))).toBe(false);
    expect(await readFile(join(rig.folder, renamed), 'utf8')).toBe(text);
    name = renamed;
  }
});

test.each([
  { left: 2_000, setBack: 0, clock: 'keeps its time' },
  { left: 1, setBack: 0, clock: 'keeps its time' },
  { left: 2_000, setBack: 3_600_000, clock: 'is set back an hour' },
])(
  'a rename with $left ms left, whose timer ends a millisecond early while the computer clock $clock, is reported done once its file has moved',
  async ({ left, setBack }) => {
    const rig = await openRig({ dateAt: async () => Date.now(), controlSleep: true });
    const name = storedDocumentPath('note.md');
    const renamed = storedDocumentPath('renamed.md');
    const text = '# Written outside\n';
    await writeFile(join(rig.folder, name), text);
    rig.files.nudge();
    await rig.settle();
    rig.advance(2_000 - left);
    expect(
      await rig.storage.docRegistry.rename({ scope: 'doc', from: name, to: renamed, attribution }),
    ).toMatchObject({ ok: true });
    const projected = rig.files.project();
    await rig.settle();
    rig.setClockBack(setBack);
    rig.advance(left - 1);
    vi.advanceTimersByTime(1);
    await rig.settle();
    const finished = await Promise.race([
      projected.then(() => true),
      rig.settle().then(() => false),
    ]);
    rig.advance(1);
    await projected;
    expect(finished).toBe(false);
    expect(await exists(join(rig.folder, name))).toBe(false);
    expect(await readFile(join(rig.folder, renamed), 'utf8')).toBe(text);
  },
);

test('a rename cancelled during a write waits again when the same name is requested', async () => {
  const rig = await openRig({ dateAt: async () => Date.now(), controlSleep: true });
  const name = storedDocumentPath('note.md');
  const next = storedDocumentPath('renamed.md');
  const path = join(rig.folder, name);
  const move = async (from: DocumentPath, to: DocumentPath) => {
    expect(
      await rig.storage.docRegistry.rename({ scope: 'doc', from, to, attribution }),
    ).toMatchObject({ ok: true });
  };
  const rewrite = async (text: string) => {
    await writeFile(path, text);
    rig.files.nudge();
    await rig.settle();
  };
  await rewrite('# First\n');
  await move(name, next);
  const first = rig.files.project();
  await rig.settle();
  rig.advance(1_000);
  await rewrite('# Second\n');
  rig.advance(1_000);
  await first;
  expect(await readFile(path, 'utf8')).toBe('# Second\n');
  await move(next, name);
  await rig.files.project();
  await move(name, next);
  const second = rig.files.project();
  const finished = await Promise.race([second.then(() => true), rig.settle().then(() => false)]);
  rig.advance(1_000);
  await second;
  expect(finished).toBe(false);
  expect(await exists(path)).toBe(false);
  expect(await readFile(join(rig.folder, next), 'utf8')).toBe('# Second\n');
});

test.each(['before', 'after'])(
  'a rename already made on disk does not delay an edit made %s the move',
  async (when) => {
    const rig = await openRig({ dateAt: async () => Date.now(), controlSleep: true });
    const name = storedDocumentPath('renamed.md');
    const path = join(rig.folder, name);
    const text = '# Written outside\n';
    await writeFile(join(rig.folder, 'note.md'), text);
    rig.files.nudge();
    await rig.settle();
    if (when === 'before') {
      await rig.writeThroughApp(storedDocumentPath('note.md'), '# Typed\n');
      await rig.files.project();
    }
    await rename(join(rig.folder, 'note.md'), path);
    rig.files.nudge();
    await rig.settle();
    expect(await rig.head(name)).toMatchObject({
      ok: true,
      content: when === 'before' ? '# Typed\n' : text,
    });
    if (when === 'after') await rig.writeThroughApp(name, '# Typed\n');
    const projected = rig.files.project();
    const finished = await Promise.race([
      projected.then(() => true),
      rig.settle().then(() => false),
    ]);
    rig.advance(2_000);
    await projected;
    expect(finished).toBe(true);
    await rig.settle();
    expect(await readFile(path, 'utf8')).toBe('# Typed\n');
  },
);

async function pageHeldForWriter() {
  const base = '# Page\n\nFirst.\n\nLast.\n';
  const rig = await openRig({ files: { 'note.md': base }, dateAt: async () => Date.now() });
  const name = storedDocumentPath('note.md');
  const path = join(rig.folder, name);
  const first = '# Page\n\nFirst.\n';
  await writeFile(path, first);
  rig.files.nudge();
  await rig.settle();
  await rig.writeThroughApp(name, `${first}\nTyped.\n`);
  return { rig, path, first };
}

test('opening a page created on disk does not wait for a command writing another page', async () => {
  const { rig, path, first } = await pageHeldForWriter();
  const opened = storedDocumentPath('opened.md');
  await writeFile(join(rig.folder, opened), '# Opened\n');
  const before = rig.passStarts.length;
  await rig.files.admitFromDisk(opened);
  expect(await rig.head(opened)).toMatchObject({ ok: true, content: '# Opened\n' });
  expect(rig.passStarts).toHaveLength(before + 1);
  expect(await readFile(path, 'utf8')).toBe(first);
});

test('stopping file sync ends a pass that waits for a command', async () => {
  const { rig, path, first } = await pageHeldForWriter();
  const wait = vi.spyOn(OutsideWrites.prototype, 'delayFor').mockReturnValue(3_600_000);
  onTestFinished(() => wait.mockRestore());
  const before = rig.passStarts.length;
  const pass = rig.files.reconcile().then(
    () => 'finished',
    (error: unknown) => error,
  );
  await until(async () => rig.passStarts.length > before, 'the pass that finds the page held');
  await rig.settle();
  await rig.files.quiesce();
  expect(await Promise.race([pass, sleep(5_000, 'still waiting', { ref: false })])).toBeInstanceOf(
    LocalFileSyncClosedError,
  );
  expect(await readFile(path, 'utf8')).toBe(first);
});

test('a writer opening the just-published page before its save is recorded keeps the file', async () => {
  const rig = await openRig({
    files: { 'note.md': '# Page\n\nFirst.\n\nLast.\n' },
    dateAt: async () => Date.now(),
  });
  const name = storedDocumentPath('note.md');
  const path = join(rig.folder, name);
  const page = '# Page\n\nFirst.\n\nLast, typed.\n';
  let writer: Awaited<ReturnType<typeof open>> | undefined;
  let landed: string | undefined;
  onTestFinished(async () => {
    busy.afterLanding.delete(path);
    await writer?.close();
  });
  busy.afterLanding.set(path, async () => {
    busy.afterLanding.delete(path);
    landed = await readFile(path, 'utf8');
    writer = await open(path, 'w');
  });
  await rig.writeThroughApp(name, page);
  await rig.files.project();
  expect(landed).toBe(page);
  if (!writer) throw new Error('The writer never opened the new file');
  expect((await writer.stat()).size).toBe(0);
  rig.files.nudge();
  await rig.settle();
  await rig.writeThroughApp(name, 'Typed later.\n');
  rig.advance(3_000);
  await rig.files.project();
  const output = page.replace('First.', 'First, outside.');
  await writer.writeFile(output);
  await writer.close();
  expect(await readFile(path, 'utf8')).toBe(output);
  rig.files.nudge();
  await rig.settle();
  rig.advance(10_000);
  await rig.settle();
  const joined = await readFile(path, 'utf8');
  expect(joined).toBe(`Typed later.\n\n${output}`);
  expect(await rig.head(name)).toMatchObject({ ok: true, content: joined });
  expect(rig.errors).toEqual([]);
});

test('a same-size edit inside the racy-mtime window, with no event, is applied by the follow-up two seconds later', async () => {
  const rig = await openRig({
    files: { 'note.md': '# Racy A\n' },
    dateAt: async (folder) => {
      const written = await stat(join(folder, 'note.md'));
      return Math.ceil(Math.max(written.mtimeMs, written.ctimeMs)) + 500;
    },
  });
  const note = join(rig.folder, 'note.md');
  const read = await stat(note);
  await writeFile(note, '# Racy B\n');
  await utimes(note, read.atime, read.mtime);

  rig.advance(1_999);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Racy A\n',
  });

  rig.advance(1);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Racy B\n',
  });
  expect(rig.errors).toEqual([]);
});

test('a pass that leaves a page it could not write runs again on the failed-pass cadence rather than the safety delay, the page lands then, and a later failure starts the cadence over', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  rig.passesTake(2_000);
  onTestFinished(() => busy.paths.clear());
  busy.paths.add(note);
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Saved by the app\n');
  await until(
    async () => rig.passes.some((pass) => pass.projection.failedPublications !== undefined),
    'the pass the app write sets off',
  );
  await rig.settle();

  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);
  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);
  await rig.expectNextPassIn(5_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);

  busy.paths.clear();
  await rig.expectNextPassIn(5_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toBeUndefined();
  expect(await readFile(note, 'utf8')).toBe('# Saved by the app\n');
  await rig.expectNextPassIn(30_000);

  busy.paths.add(note);
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Saved again\n');
  await until(
    async () => rig.passes.at(-1)?.projection.failedPublications !== undefined,
    'the pass the second app write sets off',
  );
  await rig.settle();
  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);
  expect(rig.errors).toEqual([]);
});

test('a pass that leaves a page held until its path changes on disk does not run again on the failed-pass cadence', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  rig.passesTake(2_000);
  onTestFinished(() => {
    busy.paths.clear();
    Object.assign(busy, { code: 'EBUSY', message: 'resource busy or locked' });
  });
  Object.assign(busy, { code: 'EISDIR', message: 'illegal operation on a directory' });
  busy.paths.add(note);
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Saved by the app\n');
  await until(
    async () => rig.passes.some((pass) => pass.projection.failedPublications !== undefined),
    'the pass the app write sets off',
  );
  await rig.settle();

  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({
      relPath: 'note.md',
      code: 'EISDIR',
      needs: { kind: 'folder-at-path' },
    }),
  ]);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

test('a pass that leaves a folder held until its path changes on disk does not run again on the failed-pass cadence', async () => {
  const rig = await openRig();
  const sub = join(rig.folder, 'sub');
  rig.passesTake(2_000);
  onTestFinished(() => {
    busy.paths.clear();
    Object.assign(busy, { code: 'EBUSY', message: 'resource busy or locked' });
  });
  Object.assign(busy, { code: 'ENOTDIR', message: 'not a directory' });
  busy.paths.add(sub);
  await rig.storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) throw new Error(`Folder creation admission refused: ${plan.reason}`);
      await rig.storage.transactCanonical((tx) => plan.sql(tx as never));
      plan.settle();
    },
    {
      origin: 'exec',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      renamedFolders: [],
      createdFolders: ['sub'],
      createdDocs: [],
      createdAssets: [],
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    },
  );
  await rig.files.reconcile();

  expect(rig.passes.at(-1)?.projection.heldFolders).toEqual([
    expect.objectContaining({
      relPath: 'sub',
      reason: 'publication-failed',
      failure: expect.objectContaining({ code: 'ENOTDIR', needs: { kind: 'file-in-path' } }),
    }),
  ]);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

async function readsInsideRacyWindow(path: string): Promise<void> {
  const written = await stat(path);
  vi.setSystemTime(Math.ceil(Math.max(written.mtimeMs, written.ctimeMs)) + 500);
}

test('a page the app just wrote, read by a pass inside the racy-mtime window, waits for the safety pass rather than the follow-up', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Typed in the app\n');
  await until(
    async () => (await readFile(note, 'utf8')) === '# Typed in the app\n',
    'the app write on disk',
  );
  await rig.settle();
  await readsInsideRacyWindow(note);

  await rig.files.reconcile();

  await rig.expectNextPassIn(5_000);
  expect(await readFile(note, 'utf8')).toBe('# Typed in the app\n');
  expect(rig.errors).toEqual([]);
});

test('an outside save read by a pass inside the racy-mtime window, with no event, gets one follow-up two seconds later and then waits for the safety pass', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Saved outside\n');
  await readsInsideRacyWindow(note);

  await rig.files.reconcile();

  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Saved outside\n',
  });
  await rig.expectNextPassIn(2_000);
  await rig.expectNextPassIn(5_000);
  expect(rig.errors).toEqual([]);
});

test('new pages that arrive one after another share one follow-up two seconds after the last', async () => {
  const rig = await openRig({ dateAt: async () => Date.now(), controlSleep: true });
  const [opened] = rig.passStarts;
  for (const name of ['one.md', 'two.md', 'three.md', 'four.md']) {
    rig.advance(900);
    await rig.settle();
    const path = join(rig.folder, name);
    await writeFile(path, `# ${name}\n`);
    await readsInsideRacyWindow(path);
    await rig.files.reconcile();
  }

  expect(rig.passStarts).toEqual([0, 900, 1_800, 2_700, 3_600].map((after) => opened + after));
  await rig.expectNextPassIn(2_000);
  await rig.expectNextPassIn(5_000);
  expect(rig.errors).toEqual([]);
});

test('a pass that starts before the racy-read follow-up is due and ends after it still leaves the follow-up to run', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Saved outside\n');
  await readsInsideRacyWindow(note);
  await rig.files.reconcile();
  const [readAt] = rig.passStarts.slice(-1);
  rig.advance(500);
  rig.passesTake(1_600);

  await rig.files.reconcile();
  rig.passesTake(0);
  rig.advance(0);
  await rig.settle();

  expect(rig.passStarts.slice(-3)).toEqual([readAt, readAt + 500, readAt + 2_100]);
  expect(rig.errors).toEqual([]);
});

test('an outside save taken in inside the racy-mtime window keeps its follow-up when another pass reads it again first', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Saved outside\n');
  await readsInsideRacyWindow(note);
  await rig.files.reconcile();
  rig.advance(500);

  await rig.files.reconcile();

  await rig.expectNextPassIn(1_500);
  expect(rig.errors).toEqual([]);
});

test('a quiet folder is walked only by safety passes, twenty times the last pass apart and clamped to 5 to 30 seconds', async () => {
  const rig = await openRig({ files: { 'a.md': '# A\n', 'b.md': '# B\n' } });
  const [started] = rig.passStarts;

  rig.passesTake(400);
  await rig.expectNextPassAfter(5_000, [started, started + 5_000]);
  rig.passesTake(2_000);
  await rig.expectNextPassAfter(8_000, [started, started + 5_000, started + 13_400]);
  rig.passesTake(0);
  await rig.expectNextPassAfter(30_000, [
    started,
    started + 5_000,
    started + 13_400,
    started + 45_400,
  ]);
  expect(rig.errors).toEqual([]);
});

test('a blocked resident retirement is retried every five seconds until it clears, while a quiet folder waits thirty', async () => {
  const rig = await openRig();
  const [started] = rig.passStarts;
  rig.passesTake(2_000);
  rig.blockRetirements([
    {
      name: 'note',
      docId: 'note-doc',
      epoch: 'epoch',
      removal: undefined,
      reason: 'deferred',
      attempts: 1,
      faults: 0,
      failed: false,
    },
  ]);

  await rig.expectNextPassAfter(5_000, [started, started + 5_000]);
  await rig.expectNextPassAfter(5_000, [started, started + 5_000, started + 12_000]);
  rig.blockRetirements([]);
  await rig.expectNextPassAfter(5_000, [
    started,
    started + 5_000,
    started + 12_000,
    started + 19_000,
  ]);
  await rig.expectNextPassAfter(30_000, [
    started,
    started + 5_000,
    started + 12_000,
    started + 19_000,
    started + 51_000,
  ]);
  expect(rig.errors).toEqual([]);
});

test('an app asset rename stays off the folder while a branch switch pauses sync, and syncs within a second of the locked branch returning with no folder event', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n', 'pic.png': PNG }, git: true });
  rig.git('branch', 'side');
  expect(await rig.renameAsset('pic.png', 'moved.png')).toBe(true);
  rig.git('checkout', '-q', 'side');
  rig.passesTake(2_000);
  await rig.files.reconcile();
  expect(rig.passes.at(-1)?.fenced?.reasons).toEqual([
    'mismatch@.:refs/heads/main:refs/heads/side',
  ]);
  expect(await exists(join(rig.folder, 'pic.png'))).toBe(true);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(false);

  rig.advance(5_000);
  await rig.settle();
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(false);

  rig.git('checkout', '-q', 'main');
  const before = rig.passStarts.length;
  rig.advance(1_000);
  await rig.settle();
  expect(rig.passStarts.length).toBeGreaterThan(before);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(true);
  expect(await exists(join(rig.folder, 'pic.png'))).toBe(false);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

function duringNextPass(rig: Awaited<ReturnType<typeof openRig>>, act: () => Promise<void>): void {
  const drain = LocalProjector.prototype.drain;
  const passesBefore = rig.passStarts.length;
  let acted = false;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
    this: LocalProjector,
    options,
  ) {
    if (!acted && rig.passStarts.length > passesBefore) {
      acted = true;
      await act();
    }
    return drain.call(this, options);
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
}

test('app asset renames held by a branch switch stay paused after a reopen, and sync within a second of the locked branch returning', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n', 'pic.png': PNG }, git: true });
  rig.git('branch', 'side');
  expect(await rig.renameAsset('pic.png', 'moved.png')).toBe(true);
  rig.git('checkout', '-q', 'side');
  rig.passesTake(2_000);
  await rig.files.reconcile();

  const passesBeforeReopen = rig.passes.length;
  await rig.reopen();
  expect(rig.passes.length).toBeGreaterThan(passesBeforeReopen);
  expect(rig.passes.at(-1)?.fenced?.reasons).toEqual([
    'mismatch@.:refs/heads/main:refs/heads/side',
  ]);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(false);

  rig.git('checkout', '-q', 'main');
  const before = rig.passStarts.length;
  rig.advance(1_000);
  await rig.settle();
  expect(rig.passStarts.length).toBeGreaterThan(before);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(true);
  expect(rig.errors).toEqual([]);
});

test('a page held while a second hard link to it sits outside the folder waits like a quiet folder, and syncs within a second of that link going, with no folder event', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n' } });
  const note = join(rig.folder, 'note.md');
  const outside = join(rig.folder, '..', 'outside.md');
  rig.passesTake(2_000);
  await link(note, outside);
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.heldNames).toEqual([
    { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
  ]);

  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)?.heldNames).toEqual([
    { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
  ]);

  await rm(outside);
  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.heldNames).toBeUndefined();
  expect(rig.passes.at(-1)?.held).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n',
  });
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

function saveOutsideOnceDuringProjection(path: string): void {
  const readSnapshot = LocalProjectionJournal.readSnapshot;
  let saved = false;
  vi.spyOn(LocalProjectionJournal, 'readSnapshot').mockImplementation(async (db, ticket) => {
    if (ticket.relPath === 'note.md' && !saved) {
      saved = true;
      await writeFile(path, '# Saved outside during projection\n');
    }
    return readSnapshot.call(LocalProjectionJournal, db, ticket);
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
}

test('a projection conflict met by an outside save is taken in by one full pass at once, with no folder event, and keeps both versions', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n' } });
  const note = join(rig.folder, 'note.md');
  rig.passesTake(2_000);
  saveOutsideOnceDuringProjection(note);
  const passesBefore = rig.passes.length;
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Edited in the app\n');
  await until(async () => {
    const text = await readFile(note, 'utf8');
    return (
      text.includes('# Saved outside during projection') && text.includes('# Edited in the app')
    );
  }, 'both versions on disk');
  await rig.settle();

  expect(rig.passes.slice(passesBefore).map((pass) => pass.projection.conflicts)).toEqual([[]]);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

test('a projection conflict still standing after its re-check waits like a quiet folder', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n' } });
  rig.passesTake(2_000);
  await rig.recordProjectionConflict(storedDocumentPath('note.md'));
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Edited in the app\n');
  await until(
    async () => rig.passes.at(-1)?.projection.conflicts.length === 1,
    'the pass whose projection finds the conflict',
  );
  await rig.settle();

  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.projection.conflicts).toHaveLength(1);
  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)?.projection.conflicts).toHaveLength(1);
  expect(rig.errors).toEqual([]);
});

test('a file at the path of an unwritten app page waits like a quiet folder while the page keeps that name, and is taken in shortly after the page is renamed in the app', async () => {
  const rig = await openRig({ files: { 'b.md': '# B\n' } });
  const created = join(rig.folder, 'new.md');
  rig.passesTake(2_000);
  await writeFile(created, '# Created outside\n');
  expect(
    await rig.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, '# Typed in the app\n'),
    ),
  ).toMatchObject({ ok: true });
  const typed = rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  await nativeSubscriptionOn(rig.folder).deliver([{ path: created, type: 'create' }]);
  await rig.settle();
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  expect(
    await rig.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('new.md'),
      to: storedDocumentPath('typed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await rig.expectNextPassIn(250);
  expect(rig.passes.at(-1)?.namespaceChanges).toEqual([]);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('typed.md'))).toBe(typed);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).not.toBe(typed);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).toBeDefined();
  expect(await readFile(created, 'utf8')).toBe('# Created outside\n');
  expect(rig.errors).toEqual([]);
});

test('a page renamed in the app while a pass is under way still lets the file at its old name in shortly after that pass', async () => {
  const rig = await openRig({ files: { 'b.md': '# B\n' } });
  const created = join(rig.folder, 'new.md');
  rig.passesTake(2_000);
  await writeFile(created, '# Created outside\n');
  expect(
    await rig.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, '# Typed in the app\n'),
    ),
  ).toMatchObject({ ok: true });
  const typed = rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  await nativeSubscriptionOn(rig.folder).deliver([{ path: created, type: 'create' }]);
  await rig.settle();
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  duringNextPass(rig, async () => {
    expect(
      await rig.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('new.md'),
        to: storedDocumentPath('typed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
  });
  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('typed.md'))).toBe(typed);

  await rig.expectNextPassIn(250);
  expect(rig.passes.at(-1)?.namespaceChanges).toEqual([]);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).not.toBe(typed);
  expect(await readFile(created, 'utf8')).toBe('# Created outside\n');
  expect(rig.errors).toEqual([]);
});

test('a folder whose only hold is a page rewritten as invalid UTF-8 is walked only by safety passes', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n', 'latin.md': '# Cafe\n' } });
  const [started] = rig.passStarts;
  const latin = join(rig.folder, 'latin.md');
  await writeFile(latin, Uint8Array.from([0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a]));
  await nativeSubscriptionOn(rig.folder).deliver([{ path: latin, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.unreadable).toEqual(['latin.md']);
  rig.passesTake(2_000);

  await rig.expectNextPassAfter(5_000, [started, started, started + 5_000]);
  await rig.expectNextPassAfter(30_000, [started, started, started + 5_000, started + 37_000]);
  expect(rig.passes.at(-1)?.unreadable).toEqual(['latin.md']);
  expect(rig.errors).toEqual([]);
});
