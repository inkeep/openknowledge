import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { link, open, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATOMIC_TEMP_PATH_RE, type AtomicWriteFsAdapter } from '@inkeep/openknowledge-core/server';
import type { FSWatcher } from 'chokidar';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { bindGuardedDoc } from './doc-connection.ts';
import { WriteEscapeError } from './folder-escape.ts';
import {
  type FolderEvent,
  type FolderWatcherHandle,
  startFolderWatcherWithBackend,
} from './folder-watcher.ts';
import { nameRouter } from './lane.ts';
import { daemonFsAdapter, Materializer, type PublicationFsAdapter } from './materializer.ts';

const scripted = vi.hoisted(() => ({ active: false, watcher: null as FSWatcher | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    link: vi.fn(fs.link),
    open: vi.fn(fs.open),
    writeFile: vi.fn(fs.writeFile),
  };
});

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (paths, options) => {
    if (!scripted.active) return actual.watch(paths, options);
    scripted.watcher = new actual.FSWatcher(options);
    return scripted.watcher;
  };
  return { ...actual, watch };
});

const KEY: DocKey = { workspaceId: 'ws-1', docId: 'doc-1' };
const HOLDBACK_MS = 100;

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs)
      throw new Error('waitFor: condition not met within timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function watcherSink() {
  const observed: string[] = [];
  const observations: FolderEvent[] = [];
  const touched: string[] = [];
  const decided = new Set<string>();
  const onBatch = (batch: readonly FolderEvent[]): void => {
    for (const event of batch) {
      if (event.kind !== 'add' && event.kind !== 'change') continue;
      observed.push(event.relPath);
      observations.push(event);
    }
  };
  const onAssetTouch = (relPaths: readonly string[]): void => {
    touched.push(...relPaths);
  };
  const onDecision = (_decision: string, _kind: string, absPath: string): void => {
    decided.add(absPath);
  };
  return { observed, observations, touched, decided, onBatch, onAssetTouch, onDecision };
}

type WatcherSink = ReturnType<typeof watcherSink>;

async function startScriptedWatcher(folder: string, sink: WatcherSink) {
  scripted.active = true;
  const started = startFolderWatcherWithBackend(
    {
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onBatch: sink.onBatch,
      onAssetTouch: sink.onAssetTouch,
      onDecision: sink.onDecision,
    },
    { kind: 'chokidar' },
  );
  scripted.active = false;
  const watcher = scripted.watcher;
  scripted.watcher = null;
  if (watcher === null) throw new Error('the watcher was not created through chokidar');
  watcher.emit('ready');
  return { handle: await started, watcher };
}

function reportingFs(watcher: FSWatcher, sink: WatcherSink): PublicationFsAdapter {
  const { publish } = daemonFsAdapter;
  if (publish === undefined) throw new Error('the daemon adapter has no publish step');
  const reportCreated = async (path: string): Promise<void> => {
    watcher.emit('add', path);
    if (ATOMIC_TEMP_PATH_RE.test(path)) await waitFor(() => sink.decided.has(path));
  };
  return {
    writeFile: async (path, content, opts) => {
      await daemonFsAdapter.writeFile(path, content, opts);
      await reportCreated(path);
    },
    rename: async (from, to) => {
      const replacing = existsSync(to);
      await daemonFsAdapter.rename(from, to);
      if (replacing) watcher.emit('change', to);
      else await reportCreated(to);
      watcher.emit('unlink', from);
    },
    publish: async (from, to) => {
      await publish(from, to);
      await reportCreated(to);
      watcher.emit('unlink', from);
    },
  };
}

describe('Materializer', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-mat-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-mat-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('writes the content to disk atomically via the daemon adapter', async () => {
    const m = new Materializer({ boundFolder: folder, custody });
    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: '# Title\n\nBody\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });
    expect(readFileSync(join(folder, 'note.md'), 'utf-8')).toBe('# Title\n\nBody\n');
    expect(readdirSync(folder)).toEqual(['note.md']);
  });

  test.skipIf(process.platform === 'win32').each(['collision', 'flush', 'fallback'])(
    'a download retries a vanished occupant and records success only after directory sync (%s)',
    async (failure) => {
      const relPath = 'fresh.md';
      const absPath = join(folder, relPath);
      const materializer = new Materializer({ boundFolder: folder, custody });
      const input = {
        key: KEY,
        relPath,
        absPath,
        content: 'body',
        replicaUpdate: bytes(1),
        seq: 1,
        accountedBytes: null,
        cleanIncoming: true,
      };
      vi.mocked(link).mockClear();
      if (failure === 'collision') {
        vi.mocked(link).mockRejectedValueOnce(
          Object.assign(new Error('already gone'), { code: 'EEXIST' }),
        );
        expect(await materializer.materialize(input)).toMatchObject({ kind: 'settled' });
        expect(link).toHaveBeenCalledTimes(2);
        expect(readFileSync(absPath, 'utf8')).toBe('body');
        return;
      }
      using _publish = vi.spyOn(daemonFsAdapter, 'publish');
      if (failure === 'fallback') {
        vi.mocked(link).mockRejectedValueOnce(
          Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }),
        );
        _publish.mockImplementationOnce(async (from, to) => {
          renameSync(from, to);
          throw new Error('parent sync failed');
        });
      }
      const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        const handle = await native.open(path, flags, mode);
        if (path === folder && existsSync(absPath))
          vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('cannot sync folder'));
        return handle;
      });
      try {
        await expect(materializer.materialize(input)).rejects.toThrow('cannot sync folder');
      } finally {
        vi.mocked(open).mockReset();
      }
      expect(custody.readPublication(KEY)?.publicationSucceeded).toBe(false);
      if (failure === 'fallback') {
        expect(_publish).toHaveBeenCalledOnce();
        expect(await materializer.recover(KEY)).toMatchObject({
          kind: 'recovered',
          state: 'published',
        });
        expect(custody.readPublication(KEY)?.publicationSucceeded).toBe(true);
        return;
      }
      rmSync(absPath);
      expect(await materializer.recover(KEY)).toMatchObject({
        kind: 'recovered',
        state: 'untouched',
      });
    },
  );

  test('a new download journals its staged file and leaves a late occupant intact', async () => {
    const relPath = 'nested/note.md';
    const absPath = join(folder, relPath);
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      onStaged: (_, file) => {
        expect(custody.readPublication(KEY)?.stagedIdentity).toBe(file.fileIdentity);
        expect(existsSync(absPath)).toBe(false);
        writeFileSync(absPath, 'mine');
        return undefined;
      },
    });
    const result = await materializer.materialize({
      key: KEY,
      relPath,
      absPath,
      content: 'theirs',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
      cleanIncoming: true,
    });
    expect(result.kind).toBe('held');
    expect(readFileSync(absPath, 'utf8')).toBe('mine');
    expect(custody.readBase(KEY)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')(
    'landing a download keeps no extra copies of its page',
    async () => {
      const materializer = new Materializer({ boundFolder: folder, custody });
      const content = 'x'.repeat(256 * 1024);
      const pages = Array.from({ length: 32 }, (_, index) => `page-${index}.md`);
      const before = process.memoryUsage().arrayBuffers;
      for (const relPath of pages)
        await materializer.materialize({
          key: { ...KEY, docId: relPath },
          relPath,
          absPath: join(folder, relPath),
          content,
          replicaUpdate: bytes(1),
          seq: 1,
          accountedBytes: null,
          cleanIncoming: true,
        });
      const copies =
        (process.memoryUsage().arrayBuffers - before) / (pages.length * content.length);
      expect(copies).toBeLessThan(2);
      for (const relPath of pages) {
        expect(readFileSync(join(folder, relPath), 'utf8')).toBe(content);
        expect(
          new TextDecoder().decode(custody.readBase({ ...KEY, docId: relPath })?.baseBytes),
        ).toBe(content);
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'an edit to a visible download stays ahead of the Cloud baseline',
    async () => {
      const relPath = 'note.md';
      const absPath = join(folder, relPath);
      const reportedSizes: number[] = [];
      const materializer = new Materializer({
        boundFolder: folder,
        custody,
        onReplaced: (_absPath, placed) => reportedSizes.push(placed.size),
      });
      const read = custody.readPublication.bind(custody);
      let edited = false;
      const spy = vi.spyOn(custody, 'readPublication').mockImplementation((key) => {
        if (!edited && existsSync(absPath)) {
          edited = true;
          writeFileSync(absPath, 'my edit');
        }
        return read(key);
      });
      try {
        const result = await materializer.materialize({
          key: KEY,
          relPath,
          absPath,
          content: 'from cloud',
          replicaUpdate: bytes(1),
          seq: 1,
          accountedBytes: null,
          cleanIncoming: true,
        });
        expect(result.kind).toBe('settled');
        expect(result).toMatchObject({
          kind: 'settled',
          file: { bytes: new TextEncoder().encode('from cloud') },
        });
        expect(reportedSizes).toEqual(['from cloud'.length]);
        expect(readFileSync(absPath, 'utf8')).toBe('my edit');
        expect(new TextDecoder().decode(custody.readBase(KEY)?.baseBytes)).toBe('from cloud');
      } finally {
        spy.mockRestore();
      }
    },
  );

  test
    .skipIf(process.platform === 'win32')
    .each([
      'delete',
      'delete before a refused commit',
      'edit before a refused commit',
      'save before a refused commit',
      'delete before a failed final read',
    ])('a visible download retains publication history on %s', async (action) => {
    const deletes = action.startsWith('delete');
    const relPath = 'visible.md';
    const absPath = join(folder, relPath);
    const materializer = new Materializer({ boundFolder: folder, custody });
    const read = custody.readPublication.bind(custody);
    const input = {
      key: KEY,
      relPath,
      absPath,
      content: 'from cloud',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
      cleanIncoming: true,
    };
    let deleted = false;
    using _read = vi.spyOn(custody, 'readPublication').mockImplementation((key) => {
      if (action === 'delete' && !deleted && existsSync(absPath)) {
        deleted = true;
        rmSync(absPath);
      }
      return read(key);
    });
    const complete = vi.spyOn(custody, 'completeDownload');
    const failure = action.endsWith('read') ? 'read failed' : 'commit refused';
    if (failure === 'read failed') {
      const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      let flushed = false;
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        if (flushed && path === absPath) {
          rmSync(absPath);
          throw Object.assign(new Error('read failed'), { code: 'EIO' });
        }
        flushed ||= path === folder && existsSync(absPath);
        return native.open(path, flags, mode);
      });
    } else if (action !== 'delete')
      complete.mockImplementation(async () => {
        if (action === 'delete before a refused commit') rmSync(absPath);
        else if (action === 'edit before a refused commit') writeFileSync(absPath, 'edit');
        else {
          writeFileSync(`${absPath}.saving`, 'edit');
          renameSync(`${absPath}.saving`, absPath);
        }
        throw new Error('commit refused');
      });
    try {
      if (action !== 'delete')
        await expect(materializer.materialize(input)).rejects.toThrow(failure);
      else
        expect(await materializer.materialize(input)).toMatchObject({
          kind: 'held',
          local: null,
        });
    } finally {
      complete.mockRestore();
      vi.mocked(open).mockReset();
    }
    const result = await new Materializer({ boundFolder: folder, custody }).recover(KEY);
    expect(result).toMatchObject({
      kind: 'held',
      reason: 'destination-recreated',
      local: deletes ? null : new TextEncoder().encode('edit'),
    });
    expect(custody.readPublication(KEY)?.publicationSucceeded).toBe(true);
    expect(custody.readBase(KEY)).toBeNull();
    if (deletes) expect(existsSync(absPath)).toBe(false);
    else expect(readFileSync(absPath, 'utf8')).toBe('edit');
  });

  test.skipIf(process.platform === 'win32')(
    'downloads landing together share folder flushes that began after their own stage write and their own link',
    async ({ task }) => {
      const endsAt = performance.now() + task.timeout - 2_000;
      const remaining = () => ({ timeout: endsAt - performance.now() });
      const materializer = new Materializer({ boundFolder: folder, custody });
      const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const pages = Array.from({ length: 12 }, (_, index) => `page-${index}.md`);
      const events: string[] = [];
      let syncs = 0;
      let pagesAtLink = 0;
      const everyPageAtLink = Promise.withResolvers<void>();
      let syncsAfterLink = 0;
      const stageOf = new Map<string, string>();
      vi.mocked(writeFile).mockImplementation(async (path, content, options) => {
        await native.writeFile(path, content, options);
        const page = Buffer.from(content as Uint8Array).toString();
        stageOf.set(String(path), page);
        expect(options).toMatchObject({ flush: false });
        expect(Number((options as { flag: number }).flag) & constants.O_SYNC).toBe(
          constants.O_SYNC,
        );
        events.push(`wrote ${page}`);
      });
      vi.mocked(link).mockImplementation(async (from, to) => {
        pagesAtLink += 1;
        if (pagesAtLink === pages.length) everyPageAtLink.resolve();
        await everyPageAtLink.promise;
        await native.link(from, to);
        events.push(`linked ${stageOf.get(String(from))}`);
      });
      const stage = custody.stageDownload.bind(custody);
      using _stage = vi.spyOn(custody, 'stageDownload').mockImplementation((key, record) => {
        events.push(`staged ${record.relPath}`);
        return stage(key, record);
      });
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        const handle = await native.open(path, flags, mode);
        if (path !== folder) return handle;
        const id = ++syncs;
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          events.push(`began ${id}`);
          if (id === 1)
            await vi.waitFor(() => expect(stageOf.size).toBe(pages.length), remaining());
          if (pagesAtLink === pages.length && ++syncsAfterLink === 1)
            await vi.waitFor(
              () => expect([...stageOf.keys()].filter((path) => existsSync(path))).toEqual([]),
              remaining(),
            );
          await sync();
          events.push(`synced ${id}`);
        });
        return handle;
      });
      try {
        await Promise.all(
          pages.map((relPath) =>
            materializer.materialize({
              key: { ...KEY, docId: relPath },
              relPath,
              absPath: join(folder, relPath),
              content: relPath,
              replicaUpdate: bytes(1),
              seq: 1,
              accountedBytes: null,
              cleanIncoming: true,
              settleMapping: () => events.push(`settled ${relPath}`),
            }),
          ),
        );
      } finally {
        vi.mocked(writeFile).mockReset();
        vi.mocked(open).mockReset();
        vi.mocked(link).mockReset();
      }
      const flushedBetween = (after: string, before: string): boolean => {
        const [from, to] = [events.indexOf(after), events.indexOf(before)];
        expect(from).toBeGreaterThanOrEqual(0);
        return events.slice(from, to).some((event, index, between) => {
          const [step, id] = event.split(' ');
          return step === 'synced' && between.slice(0, index).includes(`began ${id}`);
        });
      };
      for (const page of pages) {
        expect(flushedBetween(`wrote ${page}`, `staged ${page}`)).toBe(true);
        expect(flushedBetween(`linked ${page}`, `settled ${page}`)).toBe(true);
      }
      const beforeLinks = events.slice(
        0,
        events.findIndex((event) => event.startsWith('linked')),
      );
      expect(beforeLinks.filter((event) => event.startsWith('began')).length).toBeLessThanOrEqual(
        2,
      );
      expect(syncsAfterLink).toBeLessThan(pages.length);
    },
    20_000,
  );

  test.skipIf(process.platform === 'win32')(
    'a nested download is recorded only after every folder down to it is flushed',
    async () => {
      const relPath = 'one/two/note.md';
      const absPath = join(folder, relPath);
      const materializer = new Materializer({ boundFolder: folder, custody });
      const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const flushed: string[] = [];
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        const handle = await native.open(path, flags, mode);
        const sync = handle.sync.bind(handle);
        const linked = existsSync(absPath);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          await sync();
          if (linked) flushed.push(String(path));
        });
        return handle;
      });
      let flushedBeforeSettling: string[] = [];
      try {
        const result = await materializer.materialize({
          key: KEY,
          relPath,
          absPath,
          content: 'body',
          replicaUpdate: bytes(1),
          seq: 1,
          accountedBytes: null,
          cleanIncoming: true,
          settleMapping: () => {
            flushedBeforeSettling = [...flushed];
          },
        });
        expect(result.kind).toBe('settled');
      } finally {
        vi.mocked(open).mockReset();
      }
      expect(custody.readPublication(KEY)).toBeNull();
      expect(custody.readBase(KEY)?.baseBytes).toEqual(new TextEncoder().encode('body'));
      expect(flushedBeforeSettling).toEqual(
        expect.arrayContaining([folder, join(folder, 'one'), join(folder, 'one/two')]),
      );
    },
  );

  test('reports each replaced path and its file as placed, so a recheck can tell a later edit', async () => {
    const replaced: unknown[] = [];
    const m = new Materializer({
      boundFolder: folder,
      custody,
      onReplaced: (absPath, { fileIdentity, size, mtimeNs, ctimeNs }) =>
        replaced.push({ absPath, fileIdentity, size, mtimeNs, ctimeNs }),
    });
    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: 'body\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });
    const placed = lstatSync(join(folder, 'note.md'), { bigint: true });
    expect(replaced).toEqual([
      {
        absPath: join(folder, 'note.md'),
        fileIdentity: `${placed.dev}:${placed.ino}`,
        size: 5,
        mtimeNs: String(placed.mtimeNs),
        ctimeNs: String(placed.ctimeNs),
      },
    ]);
  });

  test('records the replica before the rename, and base only after the file', async () => {
    const order: string[] = [];
    let atRename: { replicaSeq: number | null; baseSeq: number | null } | undefined;
    const spy: AtomicWriteFsAdapter = {
      writeFile: async (path, content, opts) => {
        order.push('writeFile');
        await daemonFsAdapter.writeFile(path, content, opts);
      },
      rename: async (from, to) => {
        order.push('rename');
        atRename = {
          replicaSeq: custody.readReplica(KEY)?.seq ?? null,
          baseSeq: custody.readBase(KEY)?.seq ?? null,
        };
        await daemonFsAdapter.rename(from, to);
      },
    };
    const body = 'hello from the server\n';
    const m = new Materializer({ boundFolder: folder, custody, fsAdapter: spy });

    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: body,
      replicaUpdate: bytes(1, 2, 3),
      seq: 1,
      accountedBytes: null,
    });

    expect(order).toEqual(['writeFile', 'rename']);
    expect(atRename?.replicaSeq).toBe(1);
    expect(atRename?.baseSeq).toBeNull();
    expect(custody.readBase(KEY)?.seq).toBe(1);
    expect(custody.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('materializes into a nested subfolder that does not yet exist', async () => {
    const m = new Materializer({ boundFolder: folder, custody });
    await m.materialize({
      key: KEY,
      relPath: 'sub/deep/note.md',
      absPath: join(folder, 'sub/deep/note.md'),
      content: 'nested\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });
    expect(readFileSync(join(folder, 'sub/deep/note.md'), 'utf-8')).toBe('nested\n');
  });
});

describe('publication observation over a live watcher', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;
  const handles: FolderWatcherHandle[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-echo-mat-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-echo-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(async () => {
    scripted.active = false;
    scripted.watcher = null;
    for (const handle of handles) await handle.close();
    handles.length = 0;
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('a materialized write is read by the watcher without exposing temporary files', async () => {
    const sink = watcherSink();
    const { observed, observations, touched } = sink;
    const { handle, watcher } = await startScriptedWatcher(folder, sink);
    handles.push(handle);
    const m = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: reportingFs(watcher, sink),
    });

    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: 'materialized body\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });

    await waitFor(() => observed.includes('note.md'));
    expect(observed.some((p) => p.includes('.tmp.'))).toBe(false);
    expect(touched.some((p) => p.includes('.tmp.'))).toBe(false);
    expect(observations).toContainEqual(
      expect.objectContaining({ relPath: 'note.md', content: 'materialized body\n' }),
    );
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('materialized body\n');
  });

  test('a genuine external edit is read with its current bytes', async () => {
    const m = new Materializer({ boundFolder: folder, custody });
    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: 'agreed body\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });

    const sink = watcherSink();
    const { observed, observations } = sink;
    const { handle, watcher } = await startScriptedWatcher(folder, sink);
    handles.push(handle);

    const edited = join(folder, 'note.md');
    const fd = openSync(edited, 'w');
    watcher.emit('change', edited);
    writeSync(fd, 'a human hand edit\n');
    closeSync(fd);
    watcher.emit('change', edited);
    await waitFor(() => observed.includes('note.md'));
    expect(observations).toContainEqual(
      expect.objectContaining({ relPath: 'note.md', content: 'a human hand edit\n' }),
    );
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('a human hand edit\n');
  });
});

describe('full server-to-disk materialization', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await createTestServer();
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await server.cleanup();
  });

  test('server content reaches a distinct bound folder and is read by the watcher', async () => {
    const boundFolder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-bound-')));
    const dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-bound-db-'));
    expect(boundFolder).not.toBe(server.contentDir);

    const documentPath = `daemon-${crypto.randomUUID()}.md`;
    writeFileSync(
      join(server.contentDir, documentPath),
      '# Server Doc\n\nauthored on the server\n',
      'utf-8',
    );
    await awaitFileWatcherIndexed(server, documentPath);
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    const custody = CustodyStore.open(join(dbDir, 'custody.db'));
    const key: DocKey = { workspaceId: 'ws-harness', docId: documentPath };
    const sink = watcherSink();
    const { observed, observations, touched } = sink;
    const { handle: watcher, watcher: native } = await startScriptedWatcher(boundFolder, sink);
    const materializer = new Materializer({
      boundFolder,
      custody,
      fsAdapter: reportingFs(native, sink),
    });

    try {
      const relPath = documentPath;
      expect(conn.readSource()).toBe('# Server Doc\n\nauthored on the server\n');
      await materializer.materialize({
        key,
        relPath,
        absPath: join(boundFolder, relPath),
        content: conn.readSource(),
        replicaUpdate: conn.snapshot(),
        seq: 1,
        accountedBytes: null,
      });

      await waitFor(() => observed.includes(relPath));
      expect(observations).toContainEqual(
        expect.objectContaining({ relPath, content: '# Server Doc\n\nauthored on the server\n' }),
      );
      expect(readFileSync(join(boundFolder, relPath), 'utf8')).toBe(
        '# Server Doc\n\nauthored on the server\n',
      );
      expect(observed.some((path) => path.includes('.tmp.'))).toBe(false);
      expect(touched.some((path) => path.includes('.tmp.'))).toBe(false);
    } finally {
      await watcher.close();
      conn.destroy();
      custody.close();
      rmSync(boundFolder, { recursive: true, force: true });
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});

describe('Materializer containment invariant', () => {
  let root: string;
  let folder: string;
  let outside: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-mat-sym-')));
    folder = join(root, 'content');
    outside = join(root, 'outside');
    mkdirSync(folder, { recursive: true });
    mkdirSync(outside, { recursive: true });
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-mat-sym-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('an absPath outside the bound folder is refused before any custody phase', async () => {
    const escaped = join(outside, 'note.md');
    await expect(
      new Materializer({ boundFolder: folder, custody }).materialize({
        key: KEY,
        relPath: 'note.md',
        absPath: escaped,
        content: 'PAYLOAD',
        replicaUpdate: bytes(1, 2, 3),
        seq: 1,
        accountedBytes: null,
      }),
    ).rejects.toBeInstanceOf(WriteEscapeError);

    expect(readdirSync(outside)).toEqual([]);
    expect(custody.readReplica(KEY)).toBeNull();
  });
});
