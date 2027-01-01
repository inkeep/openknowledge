import {
  chmod,
  lstat,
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
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { NativeBindingChoice } from './cloud-database.ts';
import { brainDatabasePath, deletedBrainCopiesDirectory } from './state-root.ts';
import { saveWaitingPages, type WaitingPagesSave } from './waiting-page-copies.ts';
import { damageStoredPage, TYPED, typeWhileTheFolderWaits } from './waiting-pages.test-helper.ts';

const NEW_YEAR = new Date(2027, 0, 1, 12);

let base: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-waiting-copies-')));
  stateRoot = join(base, 'state');
  await mkdir(stateRoot);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function folderWith(pages: Readonly<Record<string, string>>): Promise<string> {
  const folder = join(base, 'Notes');
  for (const [page, text] of Object.entries(pages)) {
    await mkdir(dirname(join(folder, page)), { recursive: true });
    await writeFile(join(folder, page), text);
  }
  return folder;
}

async function filesIn(folder: string, prefix = ''): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of await readdir(folder)) {
    const path = join(folder, name);
    const relPath = `${prefix}${name}`;
    if ((await lstat(path)).isDirectory()) Object.assign(found, await filesIn(path, `${relPath}/`));
    else found[relPath] = await readFile(path, 'utf8');
  }
  return found;
}

const copiesAt = (name: string) => join(deletedBrainCopiesDirectory(stateRoot), name);

test('pages whose latest text the folder never got are saved under their own names in a folder named after the brain and the day', async () => {
  const folder = await folderWith({
    'Plans/Meeting.md': '# Meeting\n',
    'done.md': '# Done\n',
    'untouched.md': '# Untouched\n',
  });
  const brainId = await typeWhileTheFolderWaits(
    { folder, stateRoot },
    { waiting: ['Plans/Meeting.md'], written: ['done.md'] },
  );
  expect(await readFile(join(folder, 'done.md'), 'utf8')).toBe(`# Done\n${TYPED}`);

  const saved = await saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR });

  const copies = copiesAt('Notes 2027-01-01');
  expect(saved).toEqual({ kind: 'checked', saved: { folder: copies, pages: 1 }, unread: null });
  expect(await filesIn(copies)).toEqual({ 'Plans/Meeting.md': `# Meeting\n${TYPED}` });
  expect(await readFile(join(folder, 'Plans/Meeting.md'), 'utf8')).toBe('# Meeting\n');
});

test('a waiting page whose file already holds its text is not copied, and nothing is made when no page is left', async () => {
  const folder = await folderWith({ 'page.md': '# Page\n' });
  const brainId = await typeWhileTheFolderWaits({ folder, stateRoot }, { waiting: ['page.md'] });
  await writeFile(join(folder, 'page.md'), `# Page\n${TYPED}`);

  expect(await saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR })).toEqual({
    kind: 'checked',
    saved: null,
    unread: null,
  });
  expect(await readdir(stateRoot)).not.toContain('edit-backups');
});

test.skipIf(process.platform === 'win32')(
  'copies never replace earlier ones, and names this disk refuses are changed until they fit',
  async () => {
    const pages = ['What?.md', 'What*.md'];
    const folder = await folderWith({ 'What?.md': '# Question\n', 'What*.md': '# Star\n' });
    const brainId = await typeWhileTheFolderWaits({ folder, stateRoot }, { waiting: pages });
    const save = () => saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR, nameRules: 'windows' });

    for (const [saved, name] of [
      [await save(), 'Notes 2027-01-01'],
      [await save(), 'Notes 2027-01-01 2'],
    ] as const) {
      if (saved.kind !== 'checked' || saved.saved === null) throw new Error('Nothing was saved');
      expect(basename(saved.saved.folder)).toBe(name);
      expect(saved.saved.pages).toBe(2);
      expect(await filesIn(saved.saved.folder)).toEqual({
        'What_.md': `# Star\n${TYPED}`,
        'What_ 2.md': `# Question\n${TYPED}`,
      });
    }
  },
);

test.each([
  ['is damaged', (database: string) => writeFile(database, 'This is not a database.')],
  ['is gone', (database: string) => rm(database)],
])('a brain whose database %s is reported as unread, and nothing is made', async (_, harm) => {
  const folder = await folderWith({ 'page.md': '# Page\n' });
  const brainId = await typeWhileTheFolderWaits({ folder, stateRoot }, { waiting: ['page.md'] });
  await harm(brainDatabasePath(stateRoot, brainId));

  expect(await saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR })).toEqual({
    kind: 'checked',
    saved: null,
    unread: expect.stringContaining('database'),
  });
  expect(await readdir(stateRoot)).not.toContain('edit-backups');
});

type Save = (binding?: NativeBindingChoice) => Promise<WaitingPagesSave>;

const ACCESS_CAN_BE_REFUSED = process.platform !== 'win32' && process.getuid?.() !== 0;

test.each([
  {
    hindrance: 'its file cannot be opened',
    detail: 'unable to open database file',
    async hindered(database: string, save: Save) {
      await rename(database, `${database}-aside`);
      await mkdir(database);
      const answer = await save();
      await rm(database, { recursive: true });
      await rename(`${database}-aside`, database);
      return answer;
    },
  },
  {
    hindrance: 'the SQLite engine is missing',
    detail: 'could not load its SQLite engine',
    hindered: (_database: string, save: Save) =>
      save({ nativeBindingRoot: join(base, 'no-engine') }),
  },
  ...(ACCESS_CAN_BE_REFUSED
    ? [
        {
          hindrance: 'its folder refuses access',
          detail: 'EACCES',
          async hindered(database: string, save: Save) {
            await chmod(dirname(database), 0o600);
            const answer = await save();
            await chmod(dirname(database), 0o700);
            return answer;
          },
        },
      ]
    : []),
])(
  'the waiting pages of a sound database are not given up while $hindrance',
  async ({ detail, hindered }) => {
    const folder = await folderWith({ 'page.md': '# Page\n' });
    const brainId = await typeWhileTheFolderWaits({ folder, stateRoot }, { waiting: ['page.md'] });
    const save: Save = (binding) =>
      saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR, ...binding });

    expect(await hindered(brainDatabasePath(stateRoot, brainId), save)).toEqual({
      kind: 'not-saved',
      detail: expect.stringContaining(detail),
    });
    expect(await save()).toMatchObject({ kind: 'checked', saved: { pages: 1 }, unread: null });
  },
);

test('a page whose stored text is damaged is reported as unread, and the other waiting pages are still saved', async () => {
  const folder = await folderWith({ 'damaged.md': '# Damaged\n', 'sound.md': '# Sound\n' });
  const brainId = await typeWhileTheFolderWaits(
    { folder, stateRoot },
    { waiting: ['damaged.md', 'sound.md'] },
  );
  await damageStoredPage({ brainId, stateRoot }, 'damaged.md');

  expect(await saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR })).toEqual({
    kind: 'checked',
    saved: { folder: copiesAt('Notes 2027-01-01'), pages: 1 },
    unread: expect.any(String),
  });
  expect(await filesIn(copiesAt('Notes 2027-01-01'))).toEqual({ 'sound.md': `# Sound\n${TYPED}` });
});

test.skipIf(process.platform === 'win32')(
  'a copy that cannot be written is reported, and the copies made before it are taken back',
  async () => {
    const folder = await folderWith({ 'What?.md': '# What\n', 'What_.md/Answer.md': '# Answer\n' });
    const brainId = await typeWhileTheFolderWaits(
      { folder, stateRoot },
      { waiting: ['What?.md', 'What_.md/Answer.md'] },
    );

    expect(
      await saveWaitingPages({ brainId, stateRoot, at: NEW_YEAR, nameRules: 'windows' }),
    ).toEqual({ kind: 'not-saved', detail: expect.stringMatching(/EEXIST|ENOTDIR/) });
    expect(await readdir(deletedBrainCopiesDirectory(stateRoot))).toEqual([]);
  },
);
