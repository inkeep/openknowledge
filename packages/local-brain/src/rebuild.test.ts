import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importProgressPath } from '@inkeep/openknowledge-core/brain-discovery';
import { Trash } from '@inkeep/openknowledge-daemon';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { preSquashLedger } from '@inkeep/openknowledge-sqlite-storage/db/pre-squash-ledger';
import { replayDocState } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { initTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { hasBirthTimeSample } from './file-birth.test-helper.ts';
import { useEarlierFolderLocator } from './in-folder-locator.test-helper.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';

const publication = vi.hoisted(() => ({ before: undefined as ((to: string) => void) | undefined }));

vi.mock('@inkeep/openknowledge-native-config', async (load) => {
  const actual = await load<typeof import('@inkeep/openknowledge-native-config')>();
  return {
    ...actual,
    publishFile: (...args: Parameters<typeof actual.publishFile>) => {
      publication.before?.(args[1]);
      actual.publishFile(...args);
    },
  };
});

vi.mock('@inkeep/openknowledge-sqlite-storage/db/migrations.generated', () => ({
  migrations: [{ hash: 'squashed', folderMillis: 2000000000000, sql: [] }],
}));

vi.mock('@inkeep/openknowledge-sqlite-storage/db/migrations-checkpoint.generated', async (load) => {
  const { migrationsCheckpoint } =
    await load<
      typeof import('@inkeep/openknowledge-sqlite-storage/db/migrations-checkpoint.generated')
    >();
  return {
    migrationsCheckpoint: {
      statements: [
        ...migrationsCheckpoint.statements,
        'DELETE FROM __drizzle_migrations',
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('squashed', 2000000000000)",
      ],
    },
  };
});

let folder: string;
let stateRoot: string;
let brain: OpenLocalBrain;
const open = async (progress?: Parameters<typeof openLocalBrain>[0]['onImportProgress']) => {
  brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    ...(progress && { onImportProgress: progress }),
  });
  return brain;
};

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-rebuild-folder-')));
  stateRoot = await realpath(await mkdtemp(join(tmpdir(), 'ok-rebuild-state-')));
  await writeFile(join(folder, 'note.md'), '# Disk\r\n');
});

afterEach(async () => {
  publication.before = undefined;
  brain?.close();
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function beforeSquash() {
  const old = await open();
  await old.db.transaction((tx) => {
    tx.query('DELETE FROM __drizzle_migrations');
    for (const [createdAt, hash] of preSquashLedger)
      tx.query('INSERT INTO __drizzle_migrations (hash,created_at) VALUES (?,?)', [
        hash,
        createdAt,
      ]);
  });
  const {
    rows: [{ doc_id }],
  } = await old.db.query<{ doc_id: string }>('SELECT doc_id FROM docs');
  old.close();
  const backups = join(stateRoot, 'backups', old.projectId);
  return { old, backups, doc_id };
}

test('rebuilds a retired ledger once, keeping the original identity, storage and unsynced page', async () => {
  await writeFile(join(folder, 'unsynced.md'), 'Missing on disk');
  const { old, backups } = await beforeSquash();
  await rm(join(folder, 'unsynced.md'));
  await mkdir(join(old.stateDirectory, 'assets'));
  await writeFile(join(old.stateDirectory, 'assets', 'data'), 'associated');
  const rebuilt = await open();
  expect(rebuilt.projectId).toBe(old.projectId);
  expect(rebuilt.generation).toBe(old.generation);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Disk\r\n');
  const { rows } = await rebuilt.db.query('SELECT doc_id FROM docs');
  expect(rows).toHaveLength(1);
  const directories = await readdir(backups);
  expect(directories).toHaveLength(1);
  const backup = join(backups, directories[0]);
  expect(rebuilt.rebuildBackup).toBe(backup);
  expect(rebuilt.rebuiltOnThisOpen).toBe(true);
  expect(await readFile(join(backup, 'assets', 'data'), 'utf8')).toBe('associated');
  expect(JSON.parse(await readFile(join(backup, 'manifest.json'), 'utf8'))).toMatchObject({
    formatVersion: 1,
    brainId: old.projectId,
    generation: old.generation,
    sourceFolder: folder,
    reason: 'migration-squash',
    timestamp: expect.any(String),
    appVersion: expect.any(String),
    schemaVersion: preSquashLedger.at(-1)?.[0],
  });
  const saved = openNodeSqliteDb(join(backup, 'project.sqlite'), { fileMustExist: true });
  try {
    expect((await saved.query('SELECT doc_id FROM docs')).rows).toHaveLength(2);
    const {
      rows: [unsynced],
    } = await saved.query<{ doc_id: string; current_epoch: string }>(
      "SELECT doc_id, current_epoch FROM docs WHERE name = 'unsynced.md'",
    );
    expect(unsynced).toBeDefined();
    const page = new Y.Doc();
    onTestFinished(() => page.destroy());
    await replayDocState(saved, page, parseDocId(unsynced.doc_id), unsynced.current_epoch);
    expect(page.getText('source').toString()).toBe('Missing on disk');
  } finally {
    saved.close();
  }
  rebuilt.close();
  const again = await open();
  expect((await again.db.query('SELECT doc_id FROM docs')).rows).toEqual(rows);
  expect(again.rebuildBackup).toBe(backup);
  expect(again.rebuiltOnThisOpen).toBeUndefined();
  expect(await readdir(backups)).toEqual(directories);
});

test('a new database and a normal search upgrade preserve the original page without backups', async () => {
  const fresh = await open();
  const page = await fresh.db.query('SELECT doc_id FROM docs');
  await fresh.db.query("UPDATE brains SET name='Unpublished name'");
  await fresh.db.query('DELETE FROM __local_search_migrations WHERE created_at = 1796933390413');
  fresh.close();
  const normal = await open();
  expect(await normal.db.query('SELECT doc_id FROM docs')).toEqual(page);
  expect(
    (
      await normal.db.query(
        'SELECT hash FROM __local_search_migrations WHERE created_at = 1796933390413',
      )
    ).rows,
  ).toHaveLength(1);
  expect((await normal.readDetails()).name).toBe('Unpublished name');
  await expect(readdir(join(stateRoot, 'backups'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('an unknown ledger is refused without a backup or replacement', async () => {
  const fresh = await open();
  await fresh.db.query("UPDATE __drizzle_migrations SET hash = 'unexpected'");
  fresh.close();
  await expect(open()).rejects.toMatchObject({ name: 'UnsupportedMigrationHistoryError' });
  await expect(readdir(join(stateRoot, 'backups'))).rejects.toMatchObject({ code: 'ENOENT' });
  const db = openNodeSqliteDb(fresh.db.file, { fileMustExist: true });
  try {
    expect((await db.query('SELECT hash FROM __drizzle_migrations')).rows).toEqual([
      { hash: 'unexpected' },
    ]);
  } finally {
    db.close();
  }
});

test('preserves a corrupt database and offers separate recovery without replacing it', async () => {
  const current = await open();
  current.close();
  const bytes = Buffer.alloc(4096, 42);
  await writeFile(current.db.file, bytes);
  await expect(open()).rejects.toMatchObject({
    code: 'brain-database-damaged',
    message: expect.stringMatching(/Recovery is not guaranteed.*new folder/),
  });
  const directory = join(stateRoot, 'backups', current.projectId);
  const [stamp] = await readdir(directory);
  expect(await readFile(join(directory, stamp, 'project.sqlite'))).toEqual(bytes);
  expect(await readFile(current.db.file)).toEqual(bytes);
  await expect(open()).rejects.toThrow(/Recovery is not guaranteed/);
  expect(await readdir(directory)).toEqual([stamp]);
  expect(JSON.parse(await readFile(join(directory, stamp, 'manifest.json'), 'utf8'))).toMatchObject(
    { reason: 'corruption', brainId: current.projectId },
  );
});

test('reports damage even if the backup fails and leaves the damaged database available for retry', async () => {
  const current = await open();
  current.close();
  const bytes = Buffer.alloc(4096, 42);
  await writeFile(current.db.file, bytes);
  const occupied = join(stateRoot, 'backups');
  await writeFile(occupied, 'occupied');
  await expect(open()).rejects.toMatchObject({
    code: 'brain-database-damaged',
    message: expect.stringMatching(
      /could not save a backup.*backups is a symbolic link or is not a folder.*Replace it with a real folder/,
    ),
  });
  expect(await readFile(current.db.file)).toEqual(bytes);
  await rm(occupied);
  await expect(open()).rejects.toThrow('kept a copy');
});

const pageOf = async (db: OpenLocalBrain['db'], name: string) => {
  const {
    rows: [{ page_size }],
  } = await db.query<{ page_size: number }>('PRAGMA page_size');
  const {
    rows: [{ rootpage }],
  } = await db.query<{ rootpage: number }>('SELECT rootpage FROM sqlite_master WHERE name = ?', [
    name,
  ]);
  return (rootpage - 1) * page_size;
};

test.each([
  {
    damage: 'a table the open reads after the migrations',
    prepare: async () => (await open()).close(),
    target: 'doc_mapping',
  },
  {
    damage: 'an index only the integrity check reads',
    prepare: beforeSquash,
    target: 'damaged_value',
  },
])(
  'keeps the database and its WAL as found when $damage is damaged',
  async ({ prepare, target }) => {
    await prepare();
    const { file } = brain.db;
    const db = openNodeSqliteDb(file, { fileMustExist: true });
    await db.query('CREATE TABLE damaged (value TEXT)');
    await db.query('CREATE UNIQUE INDEX damaged_value ON damaged (value)');
    await db.query("INSERT INTO damaged VALUES ('kept')");
    const offset = await pageOf(db, target);
    await db.query('PRAGMA wal_checkpoint(TRUNCATE)');
    await db.query("UPDATE brains SET description = 'Only in the WAL'");
    const main = await readFile(file);
    const wal = await readFile(`${file}-wal`);
    db.close();
    main[offset] = target === 'doc_mapping' ? 0xff : 0x0a;
    if (target === 'damaged_value') main.writeUInt16BE(0, offset + 3);
    await writeFile(file, main);
    await writeFile(`${file}-wal`, wal);

    await expect(open()).rejects.toMatchObject({
      code: 'brain-database-damaged',
      message: expect.stringMatching(/Recovery is not guaranteed/),
    });

    const backups = join(stateRoot, 'backups', brain.projectId);
    const [stamp] = await readdir(backups);
    expect(await readFile(join(backups, stamp, 'project.sqlite'))).toEqual(main);
    expect(await readFile(join(backups, stamp, 'project.sqlite-wal'))).toEqual(wal);
    expect(JSON.parse(await readFile(join(backups, stamp, 'manifest.json'), 'utf8'))).toMatchObject(
      {
        reason: 'corruption',
      },
    );
  },
);

test('defers a rebuild on the wrong branch and during a Git operation', async () => {
  initTestGitRepository(folder);
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  execFileSync('git', ['checkout', '-q', '-b', 'elsewhere'], { cwd: folder });
  await expect(open()).rejects.toMatchObject({ code: 'folder-sync-paused' });
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: folder });
  await writeFile(join(folder, '.git', 'MERGE_HEAD'), `${'0'.repeat(40)}\n`);
  await expect(open()).rejects.toMatchObject({ code: 'folder-sync-paused' });
  expect(await readFile(old.db.file)).toEqual(before);
  await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('refuses an empty import and retries safely after the files return', async () => {
  const { old } = await beforeSquash();
  await rm(join(folder, 'note.md'));
  await expect(open()).rejects.toThrow(/No pages/);
  await writeFile(join(folder, 'note.md'), 'Returned');
  expect((await open()).projectId).toBe(old.projectId);
});

test('a failed backup leaves the original database in place', async () => {
  const { old } = await beforeSquash();
  const before = await readFile(old.db.file);
  await writeFile(join(stateRoot, 'backups'), 'occupied');
  await expect(open()).rejects.toMatchObject({ code: 'unsafe-brain-metadata' });
  expect(await readFile(old.db.file)).toEqual(before);
  expect(await readFile(join(stateRoot, 'backups'), 'utf8')).toBe('occupied');
  await rm(join(stateRoot, 'backups'));
  expect((await open()).projectId).toBe(old.projectId);
});

test('rebuilds a brain whose sync-trash holds recovered links while still refusing links elsewhere in brain storage', async () => {
  const { old, backups } = await beforeSquash();
  await mkdir(join(folder, 'docs'));
  await writeFile(join(folder, 'docs', 'guide.md'), '# Guide\n');
  const trash = new Trash({
    boundFolder: folder,
    trashDir: join(old.stateDirectory, 'sync-trash'),
  });
  const recovered: Array<{ readonly rel: string; readonly target: string }> = [];
  for (const [name, target, type] of [
    ['dir-link', 'docs', 'dir'],
    ['file-link', 'note.md', 'file'],
    ['dangling-link', 'not-yet', 'file'],
  ] as const) {
    const abs = join(folder, name);
    await symlink(target, abs, type);
    const trashed = await trash.recover(name, abs);
    recovered.push({ rel: relative(old.stateDirectory, trashed), target });
  }

  const rebuilt = await open();
  expect(rebuilt.rebuiltOnThisOpen).toBe(true);
  const [stamp] = await readdir(backups);
  expect(stamp).toBeDefined();
  for (const { rel, target } of recovered) {
    const backedUp = join(backups, String(stamp), rel);
    expect(lstatSync(backedUp).isSymbolicLink()).toBe(true);
    expect(readlinkSync(backedUp)).toBe(target);
  }
  rebuilt.close();

  const second = await beforeSquash();
  await mkdir(join(second.old.stateDirectory, 'other', 'sync-trash'), { recursive: true });
  await symlink(folder, join(second.old.stateDirectory, 'other', 'sync-trash', 'link'), 'junction');
  await expect(open()).rejects.toThrow(/is a link or a special file/);
  await rm(join(second.old.stateDirectory, 'other'), { recursive: true, force: true });
});

test.each(['verifying', 'activating'])(
  'a stop while %s leaves the original and the verified backup readable through retry',
  async (phase) => {
    const { old, backups, doc_id } = await beforeSquash();
    await expect(
      open((progress) => {
        if (progress.phase === phase) throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    const [stamp] = await readdir(backups);
    const file = join(backups, stamp, 'project.sqlite');
    expect(await readdir(join(backups, stamp))).not.toContain('project.sqlite-shm');
    const saved = await readFile(file);
    expect(await readFile(old.db.file)).toEqual(saved);
    const retry = await open();
    expect(await readdir(backups)).toEqual([stamp]);
    const db = openNodeSqliteDb(file, { fileMustExist: true });
    try {
      expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([{ doc_id }]);
    } finally {
      db.close();
    }
    expect(await readFile(file)).toEqual(saved);
    expect(retry.projectId).toBe(old.projectId);
    expect((await retry.db.query('SELECT doc_id FROM docs')).rows).not.toEqual([{ doc_id }]);
  },
);

test('an unavailable folder keeps its backup and database untouched until it comes back', async () => {
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  const moved = join(stateRoot, 'elsewhere');
  await rename(folder, moved);
  await expect(open()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(old.db.file)).toEqual(before);
  await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
  await rename(moved, folder);
  expect((await open()).projectId).toBe(old.projectId);
});

const cannotDeny = process.platform === 'win32' || process.getuid?.() === 0;

test.skipIf(cannotDeny).each([
  {
    what: 'a page cannot be read',
    files: ['shut.md', 'other.md'],
    unread: 'shut.md',
    page: 'shut.md',
  },
  {
    what: 'a page is in a closed folder',
    files: ['shut/in.md', 'other.md'],
    unread: 'shut',
    page: 'shut/in.md',
  },
  {
    what: 'a page is in a folder that may be entered but not listed',
    files: ['shut/in.md', 'other.md'],
    unread: 'shut',
    mode: 0o311,
    page: 'shut/in.md',
  },
  {
    what: 'a page got a new name under which it cannot be read',
    files: ['old.md', 'other.md'],
    renamed: ['old.md', 'new.md'],
    unread: 'new.md',
    page: 'old.md',
  },
  {
    what: 'a page was moved into a closed folder and a link stands at its old name',
    files: ['old.md', 'other.md'],
    renamed: ['old.md', 'shut/old.md'],
    linked: true,
    unread: 'shut',
    page: 'old.md',
  },
  {
    what: 'every page is in a closed folder',
    files: ['shut/in.md'],
    unread: 'shut',
    page: 'shut/in.md',
  },
  {
    what: 'the only page is a text file that cannot be read',
    files: ['notes.txt'],
    unread: 'notes.txt',
    page: 'notes.txt',
  },
])(
  'a rebuild waits when $what, names the page and what cannot be read, and keeps the old brain until it can',
  async ({ files, renamed: [from, to] = [], linked, unread, mode = 0o000, page }) => {
    await rm(join(folder, 'note.md'));
    for (const file of files) {
      await mkdir(dirname(join(folder, file)), { recursive: true });
      await writeFile(join(folder, file), `# ${file}\n`);
    }
    const { old } = await beforeSquash();
    const before = await readFile(old.db.file);
    if (from !== undefined && to !== undefined) {
      await mkdir(dirname(join(folder, to)), { recursive: true });
      await rename(join(folder, from), join(folder, to));
      if (linked) await symlink(join(folder, to), join(folder, from));
    }
    await chmod(join(folder, unread), mode);
    try {
      await expect(open()).rejects.toMatchObject({
        code: 'brain-rebuild-deferred',
        message: `OpenKnowledge did not rebuild the brain. A rebuild would drop ${page}, which may be in something OpenKnowledge cannot read. Make ${unread} readable. Then open the folder again. Your files and the existing brain are unchanged.`,
      });
      expect(await readFile(old.db.file)).toEqual(before);
    } finally {
      await chmod(join(folder, unread), 0o700);
    }
    const rebuilt = await open();
    expect(rebuilt.projectId).toBe(old.projectId);
    expect((await rebuilt.db.query('SELECT 1 FROM docs')).rows).toHaveLength(files.length);
  },
);

test.skipIf(process.platform !== 'linux')(
  'a rebuild that waits asks to make readable only what can be, and says what is wrong with the rest',
  async () => {
    for (const name of ['gone.md', 'piped.md']) await writeFile(join(folder, name), '# Page\n');
    await beforeSquash();
    for (const name of ['gone.md', 'piped.md']) await rm(join(folder, name));
    execFileSync('mkfifo', [join(folder, 'piped.md')]);
    const oldEncoding = Buffer.concat([
      Buffer.from(`${folder}/`),
      Buffer.from('caf\xe9', 'latin1'),
    ]);
    await mkdir(oldEncoding);
    await writeFile(join(folder, 'huge.md'), '');
    await truncate(join(folder, 'huge.md'), 2 ** 31);
    await expect(open()).rejects.toThrow(
      'A rebuild would drop gone.md and piped.md, which may be in something OpenKnowledge cannot read. Fix caf\uFFFD (its name cannot be decoded), huge.md (too large), and piped.md (not a normal file). Then open the folder again.',
    );
  },
);

test.skipIf(cannotDeny)(
  'a closed folder holds up no rebuild for a page that is in the trash, or whose file is there and left out on purpose',
  async () => {
    const leftOut = ['gone.md', 'excluded.md', 'private/in.md', 'linked.md'];
    await mkdir(join(folder, 'private'));
    for (const name of leftOut) await writeFile(join(folder, name), '# Page\n');
    const { old } = await beforeSquash();
    await writeFile(join(folder, '.gitignore'), 'excluded.md\nprivate/\n');
    await chmod(join(folder, 'private'), 0o000);
    await link(join(folder, 'linked.md'), join(stateRoot, 'linked.md'));
    const trashing = openNodeSqliteDb(old.db.file, { fileMustExist: true });
    await trashing.query("UPDATE docs SET deleted_at = 1 WHERE name = 'gone.md'");
    trashing.close();
    await rm(join(folder, 'gone.md'));
    await mkdir(join(folder, 'lost+found'), { mode: 0o000 });
    try {
      const rebuilt = await open();
      expect(rebuilt.projectId).toBe(old.projectId);
      expect((await rebuilt.db.query('SELECT name FROM docs ORDER BY name')).rows).toEqual([
        { name: '.gitignore' },
        { name: 'note.md' },
      ]);
    } finally {
      for (const name of ['lost+found', 'private']) await chmod(join(folder, name), 0o700);
    }
  },
);

test('a Git operation starting before publication keeps the old brain and allows retry', async () => {
  initTestGitRepository(folder);
  const { old, backups } = await beforeSquash();
  const marker = join(folder, '.git', 'MERGE_HEAD');
  await expect(
    open((progress) => {
      if (progress.phase === 'activating') writeFileSync(marker, '0'.repeat(40));
    }),
  ).rejects.toMatchObject({ code: 'folder-sync-paused' });
  const [first] = await readdir(backups);
  const saved = await readFile(join(backups, first, 'project.sqlite'));
  expect(await readFile(old.db.file)).toEqual(saved);
  await rm(marker);
  const retry = await open();
  expect(retry.projectId).toBe(old.projectId);
  expect(await readFile(join(backups, first, 'project.sqlite'))).toEqual(saved);
  expect(await readdir(backups)).toEqual([first]);
});

test('a process that stopped just before the switch leaves one backup and nothing behind after retry', async ({
  onTestFinished,
}) => {
  const { old } = await beforeSquash();
  const stopped = `${stateRoot}-stopped`;
  onTestFinished(() => rm(stopped, { recursive: true, force: true }));
  publication.before = (to) => {
    if (to === old.db.file) cpSync(stateRoot, stopped, { recursive: true });
  };
  (await open()).close();
  publication.before = undefined;
  const brains = join(stopped, 'brains');
  const left = async () =>
    (await readdir(brains, { recursive: true })).filter((path) => path.includes('.rebuild'));
  expect(await left()).not.toEqual([]);
  const backups = join(stopped, 'backups', old.projectId);
  const [stamp] = await readdir(backups);

  brain = await openLocalBrain({ projectDir: folder, folder, stateRoot: stopped });

  expect(brain.rebuildBackup).toBe(join(backups, stamp));
  expect(await readdir(backups)).toEqual([stamp]);
  expect(await left()).toEqual([]);
});

test('an edit made after a stopped rebuild goes into a second backup', async () => {
  const { old, backups } = await beforeSquash();
  await expect(
    open((progress) => {
      if (progress.phase === 'verifying') throw new Error('interrupted');
    }),
  ).rejects.toThrow('interrupted');
  const [first] = await readdir(backups);
  const saved = await readFile(join(backups, first, 'project.sqlite'));
  const edited = openNodeSqliteDb(old.db.file, { fileMustExist: true });
  await edited.query("UPDATE brains SET description = 'Edited after the stop'");
  edited.close();

  const retry = await open();

  expect(await readFile(join(backups, first, 'project.sqlite'))).toEqual(saved);
  expect(await readdir(backups)).toHaveLength(2);
  const second = openNodeSqliteDb(join(retry.rebuildBackup ?? '', 'project.sqlite'), {
    fileMustExist: true,
  });
  try {
    expect((await second.query('SELECT description FROM brains')).rows).toEqual([
      { description: 'Edited after the stop' },
    ]);
  } finally {
    second.close();
  }
});

test('a copy that fails partway leaves no backup, and the next open makes a complete one', async () => {
  const { old, backups } = await beforeSquash();
  const link = join(old.stateDirectory, 'unsupported');
  await symlink(folder, link, 'junction');

  await expect(open()).rejects.toMatchObject({
    code: 'brain-rebuild-deferred',
    message: expect.stringContaining(link),
  });

  expect(await readdir(backups)).toEqual([]);
  await rm(link);
  expect((await open()).projectId).toBe(old.projectId);
  expect(await readdir(backups)).toHaveLength(1);
});

test('reports progress before the backup starts, and the progress record stays out of it', async () => {
  const { old, backups } = await beforeSquash();
  const record = importProgressPath(old.stateDirectory);
  const startedBeforeBackup: boolean[] = [];
  const openReporting = (stopAt?: string) =>
    openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot,
      onImportStart: () => mkdirSync(dirname(record), { recursive: true }),
      onImportProgress: (progress) => {
        startedBeforeBackup.push(!existsSync(backups));
        writeFileSync(record, JSON.stringify(progress));
        if (progress.phase === stopAt) throw new Error('interrupted');
      },
    });

  await expect(openReporting('verifying')).rejects.toThrow('interrupted');

  expect(startedBeforeBackup[0]).toBe(true);
  const [stamp] = await readdir(backups);
  expect(await readdir(join(backups, stamp))).not.toContain('local');
  brain = await openReporting();
  expect(brain.rebuildBackup).toBe(join(backups, stamp));
});

test.skipIf(process.platform === 'linux' && !hasBirthTimeSample())(
  'rebuilds a brain whose folder was moved since it was last open',
  async () => {
    const { old, backups } = await beforeSquash();
    const moved = `${folder}-moved`;
    await useEarlierFolderLocator(folder);
    await rename(folder, moved);
    folder = moved;

    const rebuilt = await open();

    expect(rebuilt.projectId).toBe(old.projectId);
    expect(rebuilt.folder).toBe(moved);
    expect(await readdir(backups)).toHaveLength(1);
  },
);

test('refuses to rebuild a brain from a copy of its folder', async () => {
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  const original = folder;
  await useEarlierFolderLocator(original);
  folder = `${original}-copy`;
  await cp(original, folder, { recursive: true });
  try {
    await expect(open()).rejects.toMatchObject({
      code: 'brain-rebuild-deferred',
      message: expect.stringContaining(original),
    });
    expect(await readFile(old.db.file)).toEqual(before);
    await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(folder, { recursive: true, force: true });
    folder = original;
  }
});

test('refuses to rebuild a Git folder whose brain never recorded a branch', async () => {
  initTestGitRepository(folder);
  const { old, backups } = await beforeSquash();
  const db = openNodeSqliteDb(old.db.file, { fileMustExist: true });
  await db.query('DELETE FROM local_branch_locks');
  db.close();
  const before = await readFile(old.db.file);

  await expect(open()).rejects.toMatchObject({ code: 'brain-rebuild-deferred' });

  expect(await readFile(old.db.file)).toEqual(before);
  await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a database another program is writing defers the rebuild without a backup', async () => {
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  const holder = openNodeSqliteDb(old.db.file, { fileMustExist: true });
  try {
    await holder.query('BEGIN IMMEDIATE');
    await expect(open()).rejects.toMatchObject({
      code: 'brain-rebuild-deferred',
      message: expect.stringContaining('using the brain database'),
    });
    expect(await readFile(old.db.file)).toEqual(before);
    await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    holder.close();
  }
  expect((await open()).projectId).toBe(old.projectId);
});

test('a folder removed while the rebuild reads the files does not fail the open', async () => {
  for (let index = 1; index < 32; index++)
    await writeFile(join(folder, `page-${index}.md`), `# Page ${index}\n`);
  await mkdir(join(folder, 'z'));
  await writeFile(join(folder, 'z', 'last.md'), '# Last\n');
  await beforeSquash();

  const rebuilt = await open((progress) => {
    if (progress.phase === 'importing') rmSync(join(folder, 'z'), { recursive: true, force: true });
  });

  const { rows } = await rebuilt.db.query('SELECT doc_id FROM docs WHERE deleted_at IS NULL');
  expect(rows).toHaveLength(32);
  expect(rebuilt.rebuildBackup).toBeDefined();
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder the cleanup cannot remove does not hide why the rebuild stopped',
  async () => {
    initTestGitRepository(folder);
    const { old } = await beforeSquash();
    const marker = join(folder, '.git', 'MERGE_HEAD');
    const brains = dirname(old.stateDirectory);
    try {
      await expect(
        open((progress) => {
          if (progress.phase !== 'activating') return;
          writeFileSync(marker, '0'.repeat(40));
          chmodSync(brains, 0o500);
        }),
      ).rejects.toMatchObject({ code: 'folder-sync-paused' });
    } finally {
      chmodSync(brains, 0o700);
    }
    await rm(marker);
    expect((await open()).projectId).toBe(old.projectId);
  },
);

test('a second connection committing to the original database during activation defers rebuild and keeps the later commit', async () => {
  const { old, backups } = await beforeSquash();
  const dbPath = join(old.stateDirectory, 'project.sqlite');
  {
    using writer = new DatabaseSync(dbPath);
    writer.exec("UPDATE brains SET description = 'before'");
  }
  let activated = 0;
  await expect(
    open((progress) => {
      if (progress.phase !== 'activating') return;
      activated += 1;
      using writer = new DatabaseSync(dbPath);
      const result = writer.prepare("UPDATE brains SET description = 'after'").run();
      expect(result.changes).toBe(1);
    }),
  ).rejects.toThrow('database changed during the rebuild');

  expect(activated).toBe(1);
  const [stamp] = await readdir(backups);
  expect(stamp).toBeDefined();
  const readDescription = (file: string) => {
    using reader = new DatabaseSync(file, { readOnly: true });
    return reader.prepare('SELECT description FROM brains').get()?.description;
  };
  expect(readDescription(join(backups, stamp ?? '', 'project.sqlite'))).toBe('before');
  expect(readDescription(dbPath)).toBe('after');
});
