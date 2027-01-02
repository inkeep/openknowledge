import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock, systemWatcherClock } from '../../server/src/watcher-clock.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const reads = vi.hoisted(() => ({
  pages: [] as string[],
  opened: undefined as (() => void | Promise<void>) | undefined,
  begun: undefined as (() => void) | undefined,
}));
const drive = vi.hoisted(() => ({ keepsChangeTimes: true, onlineOnly: new Set<string>() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (path: string, ...rest: never[]) => {
      const file = await actual.open(path, ...rest);
      if (!String(path).endsWith('.md')) return file;
      reads.pages.push(String(path));
      await reads.opened?.();
      const readFile = file.readFile.bind(file);
      file.readFile = ((...options: never[]) => {
        reads.begun?.();
        return readFile(...options);
      }) as typeof file.readFile;
      return file;
    }) as typeof actual.open,
  };
});

vi.mock('./change-times.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./change-times.ts')>()),
  diskKeepsChangeTimes: async () => drive.keepsChangeTimes,
}));

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-native-config')>()),
  isDatalessFile: (path: string) => drive.onlineOnly.has(path),
}));

const CHECK_AFTER_OPENING_MS = 1_000;
const LONG_AFTER_THE_WRITES_MS = 3_600_000;
const QUIET_BUT_TOO_FRESH_TO_RECORD_MS = 1_900;
const WHOLE_SECONDS = 1_700_000_000;

beforeEach(() => {
  reads.pages.length = 0;
  reads.opened = undefined;
  reads.begun = undefined;
  drive.keepsChangeTimes = true;
  drive.onlineOnly.clear();
});

async function brainWith(files: Readonly<Record<string, string>>) {
  const clock = createManualClock();
  onTestFinished(installWatcherClock(clock));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-reopen-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(folder, name), text);
    await utimes(join(folder, name), WHOLE_SECONDS, WHOLE_SECONDS);
  }
  let runtime: Awaited<ReturnType<typeof openLocalBrainRuntime>> | undefined;
  onTestFinished(async () => {
    try {
      await runtime?.close();
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
  const pagesRead = () => [...new Set(reads.pages.map((path) => basename(path)))].sort();
  return {
    path: (name: string) => join(folder, name),
    pagesRead,
    checkReusedFiles: () => clock.advance(CHECK_AFTER_OPENING_MS),
    async open({ publishes = true } = {}): Promise<string[]> {
      reads.pages.length = 0;
      runtime = await openLocalBrainRuntime({
        folder,
        projectDir: folder,
        stateRoot: join(root, 'state'),
        resident: async () => undefined,
        invalidateResident: async () => undefined,
        holdPublication: () => !publishes,
        onError: (error) => {
          throw error;
        },
      });
      return pagesRead();
    },
    stateDirectory: () => runtime?.project.stateDirectory ?? '',
    passAgain: () => runtime?.files.reconcile(),
    async close(): Promise<void> {
      await runtime?.close();
      runtime = undefined;
    },
    async textOf(name: string): Promise<string | undefined> {
      const head = await runtime?.storage.collaborationPersistence.readStoredHead(
        storedDocumentPath(name),
      );
      return head?.ok ? head.content : undefined;
    },
    async writeInApp(name: string, text: string): Promise<void> {
      assert.isDefined(runtime);
      const persistence = runtime.storage.collaborationPersistence;
      const documentName = storedDocumentPath(name);
      const document = new Y.Doc();
      type LoadPayload = Parameters<NonNullable<typeof persistence.extension.onLoadDocument>>[0];
      await persistence.extension.onLoadDocument?.({
        document,
        documentName,
      } as unknown as LoadPayload);
      await persistence.captureAgentWrite?.({
        document,
        origin: { source: 'agent', agentId: 'writer' },
        documentName,
        attribution: { actor: 'agent-writer', session: 'test', summary: undefined },
        mutate: (doc) => {
          const source = doc.getText('source');
          source.delete(0, source.length);
          source.insert(0, text);
        },
      });
      document.destroy();
    },
    async recorded(name: string) {
      assert.isDefined(runtime);
      const { rows } = await runtime.project.db.query<{ file: string }>(
        `SELECT CAST(p.payload AS TEXT) AS file FROM pending_op p JOIN doc_mapping m
          ON m.workspace_id = p.workspace_id AND m.doc_id = p.doc_id
          WHERE m.rel_path = ? AND p.op_id = 'ok:acknowledged-file:v1'`,
        [name],
      );
      const { fileIdentity, mtimeNs, contentHash } = JSON.parse(rows[0]?.file ?? '{}');
      return { fileIdentity, mtimeNs, reusable: contentHash !== undefined };
    },
    waitUntilSaved: () => runtime?.files.quiesce(),
    async onDisk(name: string) {
      const { dev, ino, mtimeNs } = await stat(join(folder, name), { bigint: true });
      return { fileIdentity: `${dev}:${ino}`, mtimeNs: `${mtimeNs}` };
    },
    holds: (name: string) =>
      runtime?.storage.docRegistry.idForPath(storedDocumentPath(name)) !== undefined,
  };
}

function clockStandsAt(now: number): void {
  vi.useFakeTimers({ toFake: ['Date'], now });
}

async function hiddenFromSizeAndTime(path: string, change: () => Promise<void>) {
  const before = await stat(path, { bigint: true });
  await change();
  await utimes(path, WHOLE_SECONDS, WHOLE_SECONDS);
  const after = await stat(path, { bigint: true });
  expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
  return { sameFile: after.ino === before.ino };
}

test('a brain opened again reads only the pages whose files changed while it was closed', async () => {
  const brain = await brainWith({
    'same.md': '# Same\n',
    'edited.md': '# Before\n',
    'replaced.md': '# Before\n',
    'restored.md': '# Before\n',
    'mode.md': '# Mode\n',
    'gone.md': '# Gone\n',
  });
  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  await brain.open();
  await brain.close();

  expect(
    await hiddenFromSizeAndTime(brain.path('edited.md'), () =>
      writeFile(brain.path('edited.md'), '# Edited\n'),
    ),
  ).toEqual({ sameFile: true });
  expect(
    await hiddenFromSizeAndTime(brain.path('replaced.md'), async () => {
      await writeFile(brain.path('incoming.tmp'), '# Copied\n');
      await rename(brain.path('incoming.tmp'), brain.path('replaced.md'));
    }),
  ).toEqual({ sameFile: false });
  await writeFile(brain.path('restored.md'), '# Longer than before\n');
  await writeFile(brain.path('restored.md'), '# Before\n');
  await chmod(brain.path('mode.md'), 0o600);
  await rm(brain.path('gone.md'));
  await writeFile(brain.path('new.md'), '# New\n');

  expect(await brain.open()).toEqual([
    'edited.md',
    'mode.md',
    'new.md',
    'replaced.md',
    'restored.md',
  ]);
  expect(await brain.textOf('same.md')).toBe('# Same\n');
  expect(await brain.textOf('edited.md')).toBe('# Edited\n');
  expect(await brain.textOf('replaced.md')).toBe('# Copied\n');
  expect(await brain.textOf('restored.md')).toBe('# Before\n');
  expect(await brain.textOf('new.md')).toBe('# New\n');
  expect(brain.holds('gone.md')).toBe(false);

  await brain.passAgain();
  await brain.close();
  expect(await brain.open()).toEqual([]);
  expect(await brain.textOf('edited.md')).toBe('# Edited\n');
});

async function brainWithUndatedEdits(edits: Readonly<Record<string, string>>) {
  const brain = await brainWith(
    Object.fromEntries(Object.keys(edits).map((name) => [name, 'Monday.\n\nMorning.\n'])),
  );
  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  await brain.open();
  const database = join(brain.stateDirectory(), 'project.sqlite');
  await brain.close();

  using earlier = new DatabaseSync(database);
  const recordTime = earlier.prepare(`UPDATE pending_op
    SET payload = CAST(json_set(CAST(payload AS TEXT), '$.ctimeNs', ?) AS BLOB)
    WHERE op_id = 'ok:acknowledged-file:v1'
      AND json_extract(CAST(payload AS TEXT), '$.fileIdentity') = ?`);
  for (const [name, text] of Object.entries(edits)) {
    const path = brain.path(name);
    await hiddenFromSizeAndTime(path, () => writeFile(path, text));
    const { dev, ino, ctimeNs } = await stat(path, { bigint: true });
    expect(recordTime.run(String(ctimeNs), `${dev}:${ino}`).changes).toBe(1);
  }
  return brain;
}

test('a page in a newly arrived folder tree picks up later edits without a scheduled scan', async () => {
  const brain = await brainWith({});
  const incoming = brain.path('../incoming');
  await mkdir(join(incoming, 'week', 'monday'), { recursive: true });
  await writeFile(join(incoming, 'week', 'monday', 'plan.md'), 'Morning.\n');
  await brain.open();
  await rename(incoming, brain.path('notes'));
  const page = 'notes/week/monday/plan.md';
  await expect.poll(() => brain.textOf(page), { timeout: 10_000 }).toBe('Morning.\n');

  await writeFile(brain.path(page), 'Afternoon.\n');
  await expect.poll(() => brain.textOf(page), { timeout: 10_000 }).toBe('Afternoon.\n');

  const call = 'notes/week/monday/calls/anna.md';
  await mkdir(brain.path('notes/week/monday/calls'));
  await writeFile(brain.path(call), 'Planned.\n');
  await expect.poll(() => brain.textOf(call), { timeout: 10_000 }).toBe('Planned.\n');

  await writeFile(brain.path(call), 'Done.\n');
  await expect.poll(() => brain.textOf(call), { timeout: 10_000 }).toBe('Done.\n');
});

test('after opening, a page picks up a file edit that left size and times unchanged', async () => {
  const brain = await brainWithUndatedEdits({ 'note.md': 'Friday.\n\nMorning.\n' });
  expect(await brain.open()).toEqual([]);
  brain.checkReusedFiles();
  await expect
    .poll(() => brain.textOf('note.md'), { timeout: 10_000 })
    .toBe('Friday.\n\nMorning.\n');
});

test('after opening, a page keeps its words when its file holds NUL bytes where they stood', async () => {
  const brain = await brainWithUndatedEdits({
    'cut.md': 'Monday.\n\n\0\0\0\0\0\0\0\0\0',
    'later.md': 'Friday.\n\nMorning.\n',
  });
  expect(await brain.open()).toEqual([]);
  brain.checkReusedFiles();
  await expect
    .poll(() => brain.textOf('later.md'), { timeout: 10_000 })
    .toBe('Friday.\n\nMorning.\n');
  expect(await brain.textOf('cut.md')).toBe('Monday.\n\nMorning.\n');
});

test('a page edited while its file is checked after opening keeps both edits', async () => {
  const brain = await brainWithUndatedEdits({ 'note.md': 'Friday.\n\nMorning.\n' });
  const checking = Promise.withResolvers<void>();
  const typed = Promise.withResolvers<void>();
  onTestFinished(() => typed.resolve());
  expect(await brain.open({ publishes: false })).toEqual([]);
  reads.opened = () => {
    checking.resolve();
    return typed.promise;
  };
  brain.checkReusedFiles();
  await checking.promise;
  await brain.writeInApp('note.md', 'Monday.\n\nEvening.\n');
  typed.resolve();

  await expect
    .poll(() => brain.textOf('note.md'), { timeout: 10_000 })
    .toBe('Friday.\n\nEvening.\n');
});

test('a page that is only online by the time files are checked after opening is not read', async () => {
  const brain = await brainWith({ 'away.md': '# Away\n', 'here.md': '# Here\n' });
  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  await brain.open();
  await brain.close();
  expect(await brain.open()).toEqual([]);

  drive.onlineOnly.add(brain.path('away.md'));
  brain.checkReusedFiles();
  await expect.poll(brain.pagesRead, { timeout: 10_000 }).toEqual(['here.md']);
});

test('a page whose reading began within two seconds of its save is read when the brain opens again', async () => {
  const brain = await brainWith({ 'note.md': '# Before\n' });
  const saved = Number((await stat(brain.path('note.md'))).ctimeMs);
  clockStandsAt(saved + 1_000);
  reads.opened = () => clockStandsAt(saved + 1_000);
  reads.begun = () => clockStandsAt(saved + LONG_AFTER_THE_WRITES_MS);
  await brain.open();
  await brain.close();

  expect(await brain.open()).toEqual(['note.md']);
});

test.for([
  ['it was read on that drive before', false],
  ['its pages were recorded on a drive that shows every edit', true],
] as const)(
  'every page is read again on a drive that may hide an edit, when %s',
  async ([_, keptBefore]) => {
    const brain = await brainWith({ 'a.md': '# A\n', 'b.md': '# B\n' });
    drive.keepsChangeTimes = keptBefore;
    clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
    await brain.open();
    await brain.close();

    drive.keepsChangeTimes = false;
    expect(await brain.open()).toEqual(['a.md', 'b.md']);
  },
);

test('a page read while the brain is open is recorded without waiting for the brain to close', async () => {
  const brain = await brainWith({ 'note.md': '# Before\n' });
  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  const recordsWhatIsOnDisk = () =>
    vi.waitFor(
      async () =>
        expect(await brain.recorded('note.md')).toEqual({
          ...(await brain.onDisk('note.md')),
          reusable: true,
        }),
      { timeout: 10_000 },
    );
  await brain.open();
  await recordsWhatIsOnDisk();

  await writeFile(brain.path('note.md'), '# Edited\n');
  await brain.passAgain();
  await brain.passAgain();

  await recordsWhatIsOnDisk();
});

test('a merge that a stop kept from its file records the file it wrote, not the one it replaced', async () => {
  const brain = await brainWith({ 'note.md': 'First.\n\nSecond.\n' });
  onTestFinished(installWatcherClock(systemWatcherClock));
  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  await brain.open({ publishes: false });
  await brain.writeInApp('note.md', 'First in the app.\n\nSecond.\n');
  await writeFile(brain.path('note.md'), 'First.\n\nSecond outside.\n');
  clockStandsAt((await stat(brain.path('note.md'))).ctimeMs + QUIET_BUT_TOO_FRESH_TO_RECORD_MS);
  await brain.passAgain();
  expect(await brain.textOf('note.md')).toBe('First in the app.\n\nSecond outside.\n');
  await brain.close();
  expect(await readFile(brain.path('note.md'), 'utf8')).toBe('First.\n\nSecond outside.\n');

  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  await brain.open();
  await brain.waitUntilSaved();
  expect(await readFile(brain.path('note.md'), 'utf8')).toBe(
    'First in the app.\n\nSecond outside.\n',
  );
  expect(await brain.recorded('note.md')).toMatchObject(await brain.onDisk('note.md'));
});

test.skipIf(process.platform === 'win32').for([
  ['reads only the changed page of the same volume', '', ['edited.md']],
  [
    'reads every page of another volume',
    ", root_birth_ns = '1', root_volume_uuid = 'another'",
    ['edited.md', 'same.md'],
  ],
  [
    'reads every page of a volume whose identity was not recorded',
    ', root_birth_ns = NULL, root_volume_uuid = NULL',
    ['edited.md', 'same.md'],
  ],
] as const)('a brain opened under a new device number %s', async ([_, recordedVolume, read]) => {
  const brain = await brainWith({ 'same.md': '# Same\n', 'edited.md': '# Before\n' });
  clockStandsAt(Date.now() + LONG_AFTER_THE_WRITES_MS);
  await brain.open();
  const database = join(brain.stateDirectory(), 'project.sqlite');
  await brain.close();
  const earlier = new DatabaseSync(database);
  const onDeviceOne = (identity: string) => `'1' || substr(${identity}, instr(${identity}, ':'))`;
  const recordedFile = "CAST(payload AS TEXT) ->> 'fileIdentity'";
  earlier.exec(`UPDATE local_import_manifests SET root_device = '1'${recordedVolume};
    UPDATE doc_mapping SET file_identity = ${onDeviceOne('file_identity')};
    UPDATE pending_op SET payload = CAST(json_patch(CAST(payload AS TEXT),
      json_object('fileIdentity', ${onDeviceOne(`(${recordedFile})`)})) AS BLOB);`);
  earlier.close();
  await hiddenFromSizeAndTime(brain.path('edited.md'), () =>
    writeFile(brain.path('edited.md'), '# Edited\n'),
  );

  expect(await brain.open()).toEqual(read);
  expect(await brain.textOf('same.md')).toBe('# Same\n');
  expect(await brain.textOf('edited.md')).toBe('# Edited\n');
});
