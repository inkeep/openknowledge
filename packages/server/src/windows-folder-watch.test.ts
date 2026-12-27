import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AsyncSubscription, Event } from '@parcel/watcher';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { FOLDER_GONE_NOTICE, RESCAN_NOTICES } from './parcel-recovery.ts';
import { subscribe } from './windows-folder-watch.ts';

interface NodeWatch {
  readonly folder: string;
  readonly options: unknown;
  closed: boolean;
  send(event: 'rename' | 'change', filename: string | null): void;
  fail(error: Error): void;
}

const node = vi.hoisted(() => ({ watches: [] as NodeWatch[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    watch: (folder: string, options: unknown, listener: NodeWatch['send']) => {
      const emitter = new EventEmitter();
      const state: NodeWatch = {
        folder,
        options,
        closed: false,
        send: listener,
        fail: (error) => emitter.emit('error', error),
      };
      node.watches.push(state);
      return Object.assign(emitter, {
        close() {
          state.closed = true;
          queueMicrotask(() => emitter.emit('close'));
        },
      });
    },
  };
});

const BATCH_LIMIT_MS = 500;
const NOTICES_APART_MS = 5_000;

let folder: string;
let delivered: Array<{ error: string | null; events: Event[] }>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  node.watches.length = 0;
  delivered = [];
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-windows-folder-watch-')));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true });
});

async function watching(ignore?: string[]): Promise<{
  readonly watch: NodeWatch;
  readonly subscription: AsyncSubscription;
}> {
  const subscription = await subscribe(
    folder,
    (error, events) => delivered.push({ error: error?.message ?? null, events }),
    ignore === undefined ? undefined : { ignore },
  );
  onTestFinished(() => subscription.unsubscribe());
  const watch = node.watches.at(-1);
  if (watch === undefined) throw new Error('Node was not asked to watch');
  return { watch, subscription };
}

const isRescanNotice = (message: string | null) => message !== null && RESCAN_NOTICES.has(message);

test('one recursive watch on the folder reports each changed name once, as created, updated or deleted by what is on disk', async () => {
  const { watch } = await watching();
  expect(watch).toMatchObject({ folder, options: { recursive: true } });
  mkdirSync(join(folder, 'notes'));
  writeFileSync(join(folder, 'notes', 'new.md'), 'new');
  writeFileSync(join(folder, 'edited.md'), 'edited');

  watch.send('rename', join('notes', 'new.md'));
  watch.send('change', join('notes', 'new.md'));
  watch.send('change', 'notes');
  watch.send('change', 'edited.md');
  watch.send('change', 'edited.md');
  watch.send('rename', 'removed.md');
  expect(delivered).toEqual([]);
  vi.advanceTimersByTime(BATCH_LIMIT_MS);

  expect(delivered).toEqual([
    {
      error: null,
      events: [
        { type: 'create', path: join(folder, 'notes', 'new.md') },
        { type: 'update', path: join(folder, 'edited.md') },
        { type: 'delete', path: join(folder, 'removed.md') },
      ],
    },
  ]);
});

test('changes that never pause are still delivered while they go on', async () => {
  const { watch } = await watching();
  writeFileSync(join(folder, 'busy.md'), 'busy');

  for (let elapsed = 0; elapsed < 2 * BATCH_LIMIT_MS; elapsed += 10) {
    watch.send('change', 'busy.md');
    vi.advanceTimersByTime(10);
  }

  expect(delivered.length).toBeGreaterThan(0);
});

test('a change that arrives after its batch was due is delivered without a warning from Node', async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['performance'] });
  const warnings: string[] = [];
  const collect = (warning: Error) => warnings.push(warning.name);
  process.on('warning', collect);
  onTestFinished(() => {
    process.off('warning', collect);
  });
  const { watch } = await watching();

  watch.send('rename', 'first.md');
  vi.advanceTimersByTime(BATCH_LIMIT_MS + 1);
  watch.send('rename', 'late.md');

  await vi.waitFor(() =>
    expect(delivered).toEqual([
      {
        error: null,
        events: [
          { type: 'delete', path: join(folder, 'first.md') },
          { type: 'delete', path: join(folder, 'late.md') },
        ],
      },
    ]),
  );
  expect(warnings).toEqual([]);
});

test('a name changed only in letter case is reported as the old spelling deleted and the new one created', async () => {
  const { watch } = await watching();
  writeFileSync(join(folder, 'page.md'), 'page');
  writeFileSync(join(folder, 'PAGE.md'), 'page');

  watch.send('rename', 'page.md');
  watch.send('rename', 'PAGE.md');
  vi.advanceTimersByTime(BATCH_LIMIT_MS);

  expect(delivered).toEqual([
    {
      error: null,
      events: [
        { type: 'delete', path: join(folder, 'page.md') },
        { type: 'create', path: join(folder, 'PAGE.md') },
      ],
    },
  ]);
});

test('an ignored folder and what is in it are left out, and a name that only starts like it is not', async () => {
  const { watch } = await watching(['node_modules']);
  mkdirSync(join(folder, 'node_modules'));
  writeFileSync(join(folder, 'node_modules', 'index.js'), 'ignored');
  writeFileSync(join(folder, 'node_modules.md'), 'a page');

  watch.send('rename', 'node_modules');
  watch.send('rename', join('node_modules', 'index.js'));
  watch.send('rename', 'node_modules.md');
  vi.advanceTimersByTime(BATCH_LIMIT_MS);

  expect(delivered).toEqual([
    { error: null, events: [{ type: 'create', path: join(folder, 'node_modules.md') }] },
  ]);
});

test('names Node lost ask for a rescan at once, and further losses ask for only one more within five seconds', async () => {
  const { watch } = await watching();

  watch.send('change', null);
  vi.advanceTimersByTime(BATCH_LIMIT_MS);
  expect(delivered.map(({ error }) => isRescanNotice(error))).toEqual([true]);

  for (let elapsed = BATCH_LIMIT_MS; elapsed < NOTICES_APART_MS - BATCH_LIMIT_MS; elapsed += 100) {
    watch.send('change', null);
    vi.advanceTimersByTime(100);
  }
  expect(delivered).toHaveLength(1);

  vi.advanceTimersByTime(NOTICES_APART_MS);
  expect(delivered.map(({ error }) => isRescanNotice(error))).toEqual([true, true]);
});

test('names seen while a rescan request waits are delivered without waiting for it', async () => {
  const { watch } = await watching();
  watch.send('change', null);
  vi.advanceTimersByTime(BATCH_LIMIT_MS);
  writeFileSync(join(folder, 'page.md'), 'page');

  watch.send('change', null);
  watch.send('rename', 'page.md');
  vi.advanceTimersByTime(BATCH_LIMIT_MS);

  expect(delivered.at(-1)).toEqual({
    error: null,
    events: [{ type: 'create', path: join(folder, 'page.md') }],
  });
});

test.each([
  ['Node names the watched folder itself', (watch: NodeWatch) => watch.send('rename', folder)],
  [
    'the watch fails while the folder is not there',
    (watch: NodeWatch) => {
      rmSync(folder, { recursive: true });
      watch.fail(new Error('EPERM: operation not permitted, watch'));
    },
  ],
])(
  'when %s, it reports the folder gone once, after the changes before it, and nothing later',
  async (_, goes) => {
    const { watch } = await watching();
    watch.send('rename', 'removed.md');

    goes(watch);
    watch.send('change', null);
    watch.send('rename', 'late.md');
    vi.advanceTimersByTime(NOTICES_APART_MS);

    expect(delivered).toEqual([
      { error: null, events: [{ type: 'delete', path: join(folder, 'removed.md') }] },
      { error: FOLDER_GONE_NOTICE, events: [{ type: 'delete', path: folder }] },
    ]);
  },
);

test('names lost while a rescan request waits still ask for that rescan when the folder goes', async () => {
  const { watch } = await watching();
  watch.send('change', null);
  vi.advanceTimersByTime(BATCH_LIMIT_MS);
  watch.send('change', null);
  vi.advanceTimersByTime(BATCH_LIMIT_MS);
  expect(delivered).toHaveLength(1);

  watch.send('rename', folder);

  expect(delivered.map(({ error }) => error)).toEqual([
    expect.toSatisfy(isRescanNotice),
    expect.toSatisfy(isRescanNotice),
    FOLDER_GONE_NOTICE,
  ]);
});

test('a watch that fails while the folder is still there reports that error, and nothing later', async () => {
  const { watch } = await watching();

  watch.fail(new Error('EIO: i/o error, watch'));
  watch.send('rename', 'late.md');
  vi.advanceTimersByTime(NOTICES_APART_MS);

  expect(delivered).toEqual([{ error: 'EIO: i/o error, watch', events: [] }]);
});

test('unsubscribing closes the watch and drops what was still waiting', async () => {
  const { watch, subscription } = await watching();
  watch.send('change', null);
  vi.advanceTimersByTime(BATCH_LIMIT_MS);
  watch.send('change', null);
  watch.send('rename', 'removed.md');

  await subscription.unsubscribe();
  vi.advanceTimersByTime(NOTICES_APART_MS);

  expect(watch.closed).toBe(true);
  expect(delivered).toHaveLength(1);
});
