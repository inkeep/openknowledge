import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { PathAdmission, RelPath } from './asset-model.ts';
import { withDatabase } from './custody-fixtures.test-helper.ts';
import { CustodyStore } from './custody-store.ts';
import { FolderSyncOperationFailedError } from './failure-classes.ts';
import { type CloudFolder, FolderLifecycle } from './folder-lifecycle.ts';
import { createFolderScope, type RefreshableFolderScope } from './folder-scope.ts';
import type {
  FolderCreateOutcome,
  FolderDeleteOutcome,
  MirroredFolder,
} from './folder-sync/folder-operations.ts';
import { walkFolder } from './folder-walk.ts';
import { nameRouter } from './lane.ts';
import { createDaemonLogger } from './logger.ts';

const WORKSPACE = 'ws';
const silent = createDaemonLogger('folder-lifecycle-test', { level: 'silent' });

const forbidden = () =>
  new FolderSyncOperationFailedError('no edit access', {
    kind: 'forbidden',
    requiresEditAccess: true,
    onlyWorkspaceReadOnly: false,
  });

describe('which folders a computer makes and removes in the cloud', () => {
  let base: string;
  let root: string;
  let custody: CustodyStore;
  let lifecycle: FolderLifecycle;
  let cloud: Map<string, string>;
  let offered: Set<string>;
  let scope: RefreshableFolderScope;
  let now: number;
  let nextId: number;
  let created: string[][];
  let deleted: string[][];
  let replaced: string[][];
  let rootIntact: boolean;
  let admission: (relPath: string) => PathAdmission['kind'];
  let createAnswer: (path: string) => FolderCreateOutcome;
  let deleteAnswer: (folder: MirroredFolder) => FolderDeleteOutcome;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ok-folder-lifecycle-'));
    root = join(base, 'root');
    mkdirSync(root);
    custody = CustodyStore.open(join(base, 'custody.db'), { logger: silent });
    custody
      .safetyFor(WORKSPACE)
      .create({ serverUrl: 'https://cloud.test', workspaceId: WORKSPACE, principalId: null });
    cloud = new Map();
    offered = new Set(['folder_create', 'folder_delete']);
    scope = createFolderScope(root, undefined, silent);
    now = 0;
    nextId = 0;
    created = [];
    deleted = [];
    replaced = [];
    rootIntact = true;
    admission = (relPath) => scope.dirAdmission(relPath).kind;
    createAnswer = (path) => {
      const folderId = `made-${++nextId}`;
      cloud.set(path, folderId);
      return { kind: 'present', folderId };
    };
    deleteAnswer = ({ path }) => {
      cloud.delete(path);
      return { kind: 'gone' };
    };
    lifecycle = open();
  });

  afterEach(() => {
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  function open(): FolderLifecycle {
    return new FolderLifecycle({
      root,
      workspaceId: WORKSPACE,
      custody,
      operations: {
        offers: (kind) => offered.has(kind),
        create: async (paths) => {
          created.push([...paths]);
          return new Map(paths.map((path) => [path, createAnswer(path)]));
        },
        delete: async (folders) => {
          deleted.push(folders.map(({ path }) => path));
          return new Map(folders.map((folder) => [folder.path, deleteAnswer(folder)]));
        },
      },
      admission: (relPath) => admission(relPath),
      rootIntact: () => rootIntact,
      replaced: (relPaths) => replaced.push([...relPaths]),
      open: () => true,
      now: () => now,
      logger: silent,
    });
  }

  const local = (...paths: string[]) => {
    for (const path of paths) mkdirSync(join(root, path), { recursive: true });
  };
  const remove = (path: string) => rmSync(join(root, path), { recursive: true });

  async function pass(folders?: readonly CloudFolder[]) {
    const walk = await walkFolder(root, nameRouter, scope);
    lifecycle.noteWalk(walk, null);
    const listed = folders ?? [...cloud].map(([path, id]) => ({ path, id }));
    return lifecycle.reconcile(
      listed,
      new Set(listed.map(({ path }) => path.normalize('NFC').toLowerCase())),
    );
  }

  const records = () =>
    Object.fromEntries(
      custody.folders.list(WORKSPACE).map(({ relPath, folderId }) => [relPath, folderId]),
    );

  const syncsFile = (relPath: string) =>
    custody.assets.settle(WORKSPACE, {
      assetId: `asset-${relPath}` as never,
      relPath: relPath as RelPath,
      sha256: 'ab'.repeat(32) as never,
      byteLength: 1,
      hints: null,
    });

  test('empty folders go up parents first, once, with system files not counting as content', async () => {
    local('a/b/c', 'plain');
    writeFileSync(join(root, 'plain/.DS_Store'), '');
    await pass();
    expect(created).toHaveLength(1);
    expect([...(created[0] ?? [])].sort()).toEqual(['a', 'a/b', 'a/b/c', 'plain']);
    expect(created[0]?.indexOf('a')).toBeLessThan(created[0]?.indexOf('a/b') ?? -1);
    expect(created[0]?.indexOf('a/b')).toBeLessThan(created[0]?.indexOf('a/b/c') ?? -1);

    await pass();
    expect(created).toHaveLength(1);
    expect(records()).toEqual(Object.fromEntries(cloud));
  });

  test('an ignored folder, app and Git state, a folder holding only a file and a folder inside a linked folder stay off the cloud', async () => {
    writeFileSync(join(root, '.gitignore'), 'secret/\n');
    local('secret/inner', 'holds-file', 'holds-excluded/node_modules');
    local('.openknowledge/local', 'notes/.openknowledge/templates', '.git/refs');
    writeFileSync(join(root, 'notes/page.md'), '# Page\n');
    writeFileSync(join(root, 'holds-file/notes.log'), 'kept local');
    mkdirSync(join(base, 'elsewhere/inner'), { recursive: true });
    symlinkSync(join(base, 'elsewhere'), join(root, 'linked'));
    await pass();
    expect(created).toEqual([]);
  });

  test('a removed folder goes deepest first, and one still on disk stays however empty it is', async () => {
    cloud = new Map([
      ['work', 'w'],
      ['work/sub', 's'],
      ['kept', 'k'],
    ]);
    local('work/sub', 'kept');
    await pass();
    remove('work');
    await pass();
    expect(deleted).toEqual([['work/sub', 'work']]);
    expect([...cloud.keys()]).toEqual(['kept']);
    expect(records()).toEqual({ kept: 'k' });
  });

  test('a removed folder waits until nothing synced is left under it', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    syncsFile('work/photo.png');
    await pass();
    remove('work');
    await pass();
    expect(deleted).toEqual([]);
    expect(lifecycle.unsettled()).toBe(false);

    custody.assets.forget(WORKSPACE, 'asset-work/photo.png' as never);
    expect(lifecycle.unsettled()).toBe(true);
    await lifecycle.reconcile([{ path: 'work', id: 'w' }], new Set(['work']));
    expect(deleted).toEqual([['work']]);
  });

  test('a cloud folder this computer never held is not removed for being absent', async () => {
    cloud = new Map([['cloud-only', 'c']]);
    await pass();
    lifecycle.touched('cloud-only');
    await pass();
    expect(deleted).toEqual([]);
    expect(records()).toEqual({});
  });

  test('a folder deleted and made again in the cloud is a new folder and stays', async () => {
    cloud = new Map([['work', 'first']]);
    local('work');
    await pass();
    remove('work');
    cloud.set('work', 'second');
    await pass();
    expect(deleted).toEqual([]);
    expect(records()).toEqual({});
  });

  test('a folder deleted in the cloud is not uploaded again from the empty folder left on disk', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    cloud.clear();
    await pass();
    lifecycle = open();
    await pass();
    expect(created).toEqual([]);
    expect(records()).toEqual({ work: null });

    remove('work');
    await pass();
    local('work');
    await pass();
    expect(created).toEqual([['work']]);
  });

  test('a folder sync made for a download is never taken for one the user made', async () => {
    local('arriving');
    lifecycle.making('arriving');
    await pass();
    expect(created).toEqual([]);

    await pass([{ path: 'arriving', id: 'a' }]);
    expect(records()).toEqual({ arriving: 'a' });
  });

  test('a folder sync itself removed does not take its cloud folder with it', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    lifecycle.removing('work');
    remove('work');
    await pass();
    expect(deleted).toEqual([]);
    expect(cloud.has('work')).toBe(true);
  });

  test('folders missing when changes are rejected or a folder is restored stay in the cloud', async () => {
    cloud = new Map([
      ['work', 'w'],
      ['here', 'h'],
    ]);
    local('work', 'here');
    await pass();
    remove('work');
    lifecycle.forgetMissing();
    await pass();
    expect(deleted).toEqual([]);
    expect(records()).toEqual({ here: 'h' });
  });

  test('a cloud folder that turned out to hold something is left alone for good', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    remove('work');
    deleteAnswer = () => ({ kind: 'kept', reason: 'folder_not_empty' });
    await pass();
    await pass();
    expect(deleted).toEqual([['work']]);
    expect(cloud.has('work')).toBe(true);
  });

  test('a removal the cloud could not decide yet is tried again', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    remove('work');
    const settle = deleteAnswer;
    deleteAnswer = () => ({ kind: 'waiting' });
    await pass();
    deleteAnswer = settle;
    await pass();
    expect(deleted).toEqual([['work'], ['work']]);
    expect(cloud.size).toBe(0);
  });

  test('a removed folder that is now excluded keeps its cloud copy', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    remove('work');
    writeFileSync(join(root, '.gitignore'), 'work/\n');
    await pass();
    expect(deleted).toEqual([]);
    expect(records()).toEqual({});
  });

  const respell = (from: string, to: string) => {
    renameSync(join(root, from), join(root, 'interim'));
    renameSync(join(root, 'interim'), join(root, to));
  };

  test('correcting the capitals of a synced folder that holds nothing replaces it in the cloud', async () => {
    cloud = new Map([
      ['docs', 'd'],
      ['docs/sub', 's'],
    ]);
    local('docs/sub');
    await pass();
    respell('docs', 'Docs');
    await pass();
    expect(deleted).toEqual([['docs/sub', 'docs']]);
    expect(created).toEqual([['Docs', 'Docs/sub']]);
    await pass();
    expect({ created: created.length, deleted: deleted.length }).toEqual({
      created: 1,
      deleted: 1,
    });
    expect(records()).toEqual(Object.fromEntries(cloud));
  });

  test.each([
    ['a new page', () => writeFileSync(join(root, 'Docs/new.md'), '# New')],
    [
      'only ignored files',
      () => {
        writeFileSync(join(root, '.gitignore'), '*.tmp\n');
        writeFileSync(join(root, 'Docs/scratch.tmp'), '');
      },
    ],
    [
      'only a link that cannot sync',
      () => {
        mkdirSync(join(base, 'elsewhere'));
        symlinkSync(join(base, 'elsewhere'), join(root, 'Docs/note.md'), 'junction');
      },
    ],
  ])(
    'correcting the capitals of a folder holding %s puts it back under the new name, even after a failed try',
    async (_holding, fill) => {
      cloud = new Map([['docs', 'd']]);
      local('docs');
      await pass();
      respell('docs', 'Docs');
      fill();
      scope = createFolderScope(root, undefined, silent);
      const answer = createAnswer;
      createAnswer = () => {
        throw new Error('the connection dropped');
      };
      await expect(pass()).rejects.toThrow('the connection dropped');
      expect({ deleted, replaced }).toEqual({ deleted: [['docs']], replaced: [['docs']] });
      expect(lifecycle.unsettled()).toBe(true);

      createAnswer = answer;
      await pass();
      await pass();
      expect(records()).toEqual({ Docs: cloud.get('Docs') });
      expect({ created, deleted }).toEqual({
        created: [['Docs'], ['Docs']],
        deleted: [['docs']],
      });
    },
  );

  test.each([
    ['arrives before the next listing', true],
    ['has not arrived by the next listing', false],
  ])(
    'a folder whose removal went through comes back under its corrected name when the lost answer %s',
    async (_when, recovered) => {
      cloud = new Map([['docs', 'd']]);
      local('docs');
      await pass();
      respell('docs', 'Docs');
      writeFileSync(join(root, 'Docs/new.md'), '# New');
      deleteAnswer = ({ path }) => {
        cloud.delete(path);
        if (recovered) custody.folders.forget(WORKSPACE, path);
        throw new Error('the answer was lost');
      };
      await expect(pass()).rejects.toThrow('the answer was lost');
      expect(replaced).toEqual([]);
      await pass();
      expect({ created, replaced }).toEqual({ created: [['Docs']], replaced: [['docs']] });
    },
  );

  test('files refused under the old capitals are offered again once a page has made the folder under the new ones', async () => {
    cloud = new Map([['docs', 'd']]);
    local('docs');
    await pass();
    respell('docs', 'Docs');
    deleteAnswer = ({ path }) => {
      cloud = new Map([['Docs', 'page-made']]);
      custody.folders.forget(WORKSPACE, path);
      custody.folders.mirror(WORKSPACE, 'Docs', 'page-made');
      throw new Error('the answer was lost');
    };
    await expect(pass()).rejects.toThrow('the answer was lost');
    await pass();
    expect({ created, replaced }).toEqual({ created: [], replaced: [['docs']] });
  });

  test.each([
    [
      'a synced folder that is ignored now',
      () => {
        writeFileSync(join(root, '.gitignore'), 'sub/\n');
      },
    ],
    ['folders the cloud cannot be sent', () => offered.delete('folder_create')],
  ])(
    'correcting the capitals of a folder holding %s removes nothing, because it could not come back',
    async (_holding, change) => {
      cloud = new Map([
        ['docs', 'd'],
        ['docs/sub', 's'],
      ]);
      local('docs/sub');
      await pass();
      respell('docs', 'Docs');
      change();
      scope = createFolderScope(root, undefined, silent);
      await pass();
      await pass();
      expect({ deleted, replaced }).toEqual({ deleted: [], replaced: [] });
    },
  );

  test('a letter case change is followed for a name whose folded form changes when folded again', async () => {
    cloud = new Map([['J\u030Cir', 'j']]);
    local('J\u030Cir');
    await pass();
    respell('J\u030Cir', 'J\u030CIR');
    await pass();
    expect(deleted).toEqual([['J\u030Cir']]);
  });

  test('correcting the capitals leaves a cloud folder alone while the cloud holds anything in it', async () => {
    const holding = (extra: CloudFolder[], names: string[]) =>
      lifecycle.reconcile([{ path: 'docs', id: 'd' }, ...extra], new Set(['docs', ...names]));
    cloud = new Map([['docs', 'd']]);
    local('docs');
    await pass();
    respell('docs', 'Docs');
    lifecycle.noteWalk(await walkFolder(root, nameRouter, scope), null);
    await holding([], ['docs/theirs.md']);
    await holding([{ path: 'docs/cloud only', id: 'c' }], ['docs/cloud only']);
    expect(lifecycle.unsettled()).toBe(false);
    expect({ created, deleted }).toEqual({ created: [], deleted: [] });

    deleteAnswer = () => ({ kind: 'kept', reason: 'folder_not_empty' });
    await holding([], []);
    await pass();
    await pass();
    expect({ created, deleted, replaced }).toEqual({
      created: [],
      deleted: [['docs']],
      replaced: [],
    });
  });

  test('a folder two computers spell with different capitals is not replaced back and forth', async () => {
    cloud = new Map([['docs', 'd']]);
    local('Docs');
    await pass();
    await pass();
    cloud = new Map([['DOCS', 'theirs']]);
    await pass();
    await pass();
    expect({ created, deleted }).toEqual({ created: [], deleted: [] });
    remove('Docs');
    await pass();
    expect(deleted).toEqual([['DOCS']]);
  });

  test('a folder whose capitals a teammate changed in the cloud keeps the name they gave it', async () => {
    cloud = new Map([['docs', 'd']]);
    local('docs');
    await pass();
    cloud = new Map([['Docs', 'd']]);
    await pass();
    expect({ created, deleted }).toEqual({ created: [], deleted: [] });
  });

  test('a new folder inside a synced one goes up under the cloud spelling of its parent', async () => {
    cloud = new Map([['Café', 'c']]);
    local('Cafe\u0301/new');
    await pass();
    expect(created).toEqual([['Café/new']]);
    expect(deleted).toEqual([]);
  });

  test('empty folders already on disk when this version first runs stay local, and later ones sync', async () => {
    withDatabase(join(base, 'custody.db'), (db) =>
      db.exec('UPDATE binding_safety SET folder_baseline_owed = 1'),
    );
    lifecycle = open();
    local('old', 'nest/old');
    cloud = new Map([['synced', 's']]);
    local('synced');
    await pass();
    expect(created).toEqual([]);
    expect(records()).toEqual({ old: null, nest: null, 'nest/old': null, synced: 's' });

    local('new');
    remove('nest/old');
    await pass();
    expect(created).toEqual([['new']]);
    remove('synced');
    await pass();
    expect(deleted).toEqual([['synced']]);
  });

  test('an unread parent keeps an unsurveyed child pending without holding back new siblings', async () => {
    local('parent/child/old');
    withDatabase(join(base, 'custody.db'), (db) =>
      db.exec('UPDATE binding_safety SET folder_baseline_owed = 1'),
    );
    lifecycle = open();
    for (const blocked of ['parent/child', 'parent']) {
      const walk = await walkFolder(root, nameRouter, scope, async (dir) => {
        if (dir === join(root, blocked))
          throw Object.assign(new Error('refused'), { code: 'EACCES' });
        return readdir(dir, { withFileTypes: true });
      });
      lifecycle.noteWalk(walk, null);
      await lifecycle.reconcile([], new Set());
    }
    expect(custody.safetyFor(WORKSPACE).folderBaselineOwed()).toBe(true);

    local('parent/new');
    await pass();
    expect(created).toEqual([['parent', 'parent/new']]);
    expect(records()).toMatchObject({ 'parent/child': null, 'parent/child/old': null });
    expect(custody.safetyFor(WORKSPACE).folderBaselineOwed()).toBe(false);
  });

  test('a folder that cannot be read holds back only the empty folders inside it', async () => {
    local('old', 'locked/inside');
    withDatabase(join(base, 'custody.db'), (db) =>
      db.exec('UPDATE binding_safety SET folder_baseline_owed = 1'),
    );
    const locked = join(root, 'locked');
    const refuse = async (dir: string) => {
      if (dir === locked) throw Object.assign(new Error('refused'), { code: 'EACCES' });
      return readdir(dir, { withFileTypes: true });
    };
    const lockedPass = async () => {
      lifecycle.noteWalk(await walkFolder(root, nameRouter, scope, refuse), null);
      await lifecycle.reconcile(
        [...cloud].map(([path, id]) => ({ path, id })),
        new Set(cloud.keys()),
      );
    };
    await lockedPass();
    expect(records()).toEqual({ old: null });
    local('new');
    await lockedPass();
    expect(created).toEqual([['new']]);

    lifecycle.noteWalk(await walkFolder(root, nameRouter, scope, undefined, locked), 'locked');
    expect(lifecycle.unsettled()).toBe(false);
    await pass();
    expect(created).toEqual([['new']]);
    expect(records()).toMatchObject({ locked: null, 'locked/inside': null });

    local('locked/later');
    await pass();
    expect(created).toEqual([['new'], ['locked', 'locked/later']]);
  });

  test('a folder kept local that is deleted and made again is a new folder, however soon it is made', async () => {
    cloud = new Map([['work', 'w']]);
    local('work', 'plain');
    await pass();
    cloud = new Map([['plain', 'p']]);
    await pass();
    expect(records()).toEqual({ work: null, plain: 'p' });

    remove('work');
    lifecycle.touched('work');
    local('work');
    await pass();
    expect(created).toEqual([['plain'], ['work']]);
  });

  test('a folder kept local stays local while the whole folder is moved away and back', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    cloud = new Map();
    await pass();
    renameSync(root, join(base, 'away'));
    lifecycle.touched('work');
    lifecycle.noteWalk(await walkFolder(root, nameRouter, scope), null);
    mkdirSync(root);
    rootIntact = false;
    lifecycle.touched('work');
    lifecycle.noteWalk(await walkFolder(root, nameRouter, scope), null);
    rmSync(root, { recursive: true });
    renameSync(join(base, 'away'), root);
    rootIntact = true;
    await pass();
    expect(created).toEqual([]);
  });

  test('a cloud folder reached on this computer only through a link, or under an excluded spelling, is never held here', async () => {
    mkdirSync(join(base, 'elsewhere/reports'), { recursive: true });
    symlinkSync(join(base, 'elsewhere'), join(root, 'archive'), 'junction');
    local('dist');
    admission = (relPath) => (relPath === 'dist' ? 'excluded' : 'admitted');
    cloud = new Map([
      ['archive', 'a'],
      ['archive/reports', 'r'],
      ['Dist', 'd'],
    ]);
    await pass();
    expect(records()).toEqual({});
  });

  test('a folder learned from an upload after the listing was read keeps its cloud ID', async () => {
    local('work', 'left');
    lifecycle.listing();
    custody.folders.mirror(WORKSPACE, 'work', 'w');
    custody.folders.mirror(WORKSPACE, 'left', 'l');
    remove('left');
    await lifecycle.reconcile([], new Set());
    expect(records()).toEqual({ work: 'w', left: 'l' });

    lifecycle.listing();
    await lifecycle.reconcile([], new Set());
    expect(records()).toEqual({ work: null });
  });

  test('an ID learned while a pass is running is not overwritten by it', async () => {
    const names = Array.from({ length: 70 }, (_, index) => `f${index}`);
    local(...names);
    for (const name of names) custody.folders.mirror(WORKSPACE, name, `old-${name}`);
    const passing = lifecycle.reconcile([], new Set());
    custody.folders.mirror(WORKSPACE, 'f69', 'learned');
    await passing;
    expect(records()).toMatchObject({ f0: null, f69: 'learned' });

    cloud = new Map([['f69', 'learned']]);
    remove('f69');
    deleteAnswer = ({ path }) => {
      custody.folders.mirror(WORKSPACE, path, 'newer');
      return { kind: 'kept', reason: 'replaced' };
    };
    await pass();
    expect(records()).toMatchObject({ f69: 'newer' });
  });

  test('a removed folder waits while the ignore rules cannot be read', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    remove('work');
    const readable = admission;
    admission = () => 'unavailable';
    await pass();
    expect({ deleted, records: records() }).toEqual({ deleted: [], records: { work: 'w' } });
    admission = readable;
    await pass();
    expect(deleted).toEqual([['work']]);
  });

  test('a synced folder replaced by a file of the same name leaves the cloud', async () => {
    cloud = new Map([['notes', 'n']]);
    local('notes');
    await pass();
    remove('notes');
    writeFileSync(join(root, 'notes'), 'now a file');
    await pass();
    expect(deleted).toEqual([['notes']]);
  });

  test('a cloud that does not offer folder creation is sent none, and is sent them once it does', async () => {
    offered.delete('folder_create');
    local('new');
    await pass();
    expect(lifecycle.unsettled()).toBe(false);
    expect(created).toEqual([]);
    offered.add('folder_create');
    await pass();
    expect(created).toEqual([['new']]);
  });

  test('a refused folder waits before it is sent again', async () => {
    local('bad', 'good');
    const answer = createAnswer;
    createAnswer = (path) =>
      path === 'bad' ? { kind: 'refused', reason: 'invalid_name' } : answer(path);
    await pass();
    await pass();
    expect(created).toHaveLength(1);
    expect([...cloud.keys()]).toEqual(['good']);
    now += 60_000;
    await pass();
    expect(created[1]).toEqual(['bad']);
  });

  test('a refusal waits once for a nested folder, however many of its parents are refused with it', async () => {
    local('a/b/c/d/e');
    createAnswer = () => ({ kind: 'refused', reason: 'occupied' });
    await pass();
    now += 60_000;
    await pass();
    expect(created).toHaveLength(2);
  });

  test('an account without edit access leaves cloud folders alone and does not keep asking', async () => {
    cloud = new Map([['work', 'w']]);
    local('work');
    await pass();
    remove('work');
    local('new');
    deleteAnswer = () => {
      throw forbidden();
    };
    createAnswer = () => {
      throw forbidden();
    };
    await pass();
    await pass();
    expect({ created, deleted }).toEqual({ created: [['new']], deleted: [['work']] });
    expect([...cloud.keys()]).toEqual(['work']);
  });

  test('a large removal is sent in parts, children always before their parents', async () => {
    local('big');
    cloud.set('big', 'b');
    for (let index = 0; index < 250; index += 1) {
      local(`big/${index}`);
      cloud.set(`big/${index}`, `b${index}`);
    }
    await pass();
    remove('big');
    expect(await pass()).toBe(true);
    expect(deleted[0]).toHaveLength(200);
    expect(deleted[0]).not.toContain('big');
    expect(await pass()).toBe(false);
    expect(deleted[1]?.at(-1)).toBe('big');
    expect(cloud.size).toBe(0);
  });
});
