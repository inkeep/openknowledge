import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  type AssetHold,
  type HoldReason,
  pathFold,
  type RelPath,
  type Sha256Hex,
  sha256Bytes,
} from './asset-model.ts';
import { CustodyIntegrityError } from './custody-errors.ts';
import { fileIdOf } from './file-id.ts';
import { createFolderRouter, createFolderScope } from './folder-scope.ts';
import { type ListDir, walkFolder } from './folder-walk.ts';
import { LOCAL_ONLY_FILE, readLocalOnlyFiles, writeLocalOnlyFiles } from './local-only-files.ts';

let root: string;
let folder: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-local-only-'));
  folder = join(root, 'folder');
  stateDir = join(root, 'state');
  mkdirSync(join(folder, 'media'), { recursive: true });
  mkdirSync(stateDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function hold(
  relPath: string,
  reason: HoldReason,
  fingerprint: AssetHold['fingerprint'],
): AssetHold {
  return {
    subject: { kind: 'path', fold: pathFold(relPath) },
    relPath: relPath as RelPath,
    reason,
    fingerprint,
    firstSeenMs: 0,
  };
}

test('an older binding covers a warning only for the exact file the move kept local', () => {
  const bytes = new TextEncoder().encode('text pretending to be a picture');
  writeFileSync(join(folder, 'media/fake.png'), bytes);
  writeFileSync(join(folder, 'media/empty.png'), '');
  const empty = statSync(join(folder, 'media/empty.png'), { bigint: true });
  writeFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    JSON.stringify({
      version: 1,
      files: [
        { relPath: 'media/fake.png', size: bytes.length, mtimeMs: 1, sha256: sha256Bytes(bytes) },
        { relPath: 'media/empty.png', size: 0, mtimeMs: statMtimeMs(empty), sha256: null },
      ],
    }),
  );
  const localOnly = readLocalOnlyFiles(stateDir);
  expect(
    localOnly.covers(
      hold('media/fake.png', 'unsupported-file', { kind: 'bytes', sha256: sha256Bytes(bytes) }),
    ),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/fake.png', 'unsupported-file', {
        kind: 'bytes',
        sha256: 'f'.repeat(64) as Sha256Hex,
      }),
    ),
  ).toBe(false);
  expect(
    localOnly.covers(
      hold('media/empty.png', 'empty-file', {
        kind: 'stat',
        hints: { ino: fileIdOf(empty), size: 0, mtimeMs: statMtimeMs(empty) },
      }),
    ),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/empty.png', 'empty-file', {
        kind: 'stat',
        hints: { ino: fileIdOf(empty), size: 0, mtimeMs: statMtimeMs(empty) + 1 },
      }),
    ),
  ).toBe(false);
  expect(
    localOnly.covers(
      hold('media/fake.png', 'permission', { kind: 'bytes', sha256: sha256Bytes(bytes) }),
    ),
  ).toBe(false);
});

test('an older binding excludes the path of an oversized file independently of its fingerprint', () => {
  const sha256 = sha256Bytes(new TextEncoder().encode('original'));
  writeFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    JSON.stringify({
      version: 1,
      files: [{ relPath: 'media/Big.zip', size: 20 * 1024 * 1024 + 1, mtimeMs: 1, sha256 }],
      kept: ['media/other.png'],
    }),
  );
  const localOnly = readLocalOnlyFiles(stateDir);
  expect(localOnly.keeps('media/big.zip')).toBe(true);
  expect(localOnly.keeps('media/other.png')).toBe(true);
  expect(localOnly.keeps('other/Big.zip')).toBe(false);
  expect(
    localOnly.covers(hold('media/Big.zip', 'unsupported-file', { kind: 'bytes', sha256 })),
  ).toBe(true);
  expect(
    localOnly.covers(
      hold('media/Big.zip', 'too-large', { kind: 'bytes', sha256: 'e'.repeat(64) as Sha256Hex }),
    ),
  ).toBe(false);
});

test('an attachment the user kept on this computer is kept by path, whatever its contents', () => {
  writeFileSync(join(folder, 'media/caf\u00e9.png'), 'first');
  writeLocalOnlyFiles(stateDir, ['media/Caf\u00e9.png'], []);
  writeFileSync(join(folder, 'media/caf\u00e9.png'), 'edited later');
  const localOnly = readLocalOnlyFiles(stateDir);

  expect(localOnly.keeps('media/Caf\u00e9.png')).toBe(true);
  expect(localOnly.keeps('media/caf\u00e9.png')).toBe(true);
  expect(localOnly.keeps('media/cafe\u0301.png')).toBe(true);
  expect(localOnly.keeps('media/other.png')).toBe(false);
  expect(localOnly.keeps('caf\u00e9.png')).toBe(false);
});

test('an empty list written before kept attachments existed keeps nothing', () => {
  writeFileSync(join(stateDir, LOCAL_ONLY_FILE), JSON.stringify({ version: 1, files: [] }));
  expect(readLocalOnlyFiles(stateDir).keeps('media/a.png')).toBe(false);
});

test('a missing list covers nothing, and a damaged one is never taken for an empty one', () => {
  const list = readLocalOnlyFiles(stateDir);
  const stat = { kind: 'stat', hints: { ino: '1', size: 1, mtimeMs: 1 } } as const;
  expect(list.covers(hold('media/a.zip', 'too-large', stat))).toBe(false);
  expect(list.keeps('media/a.zip')).toBe(false);
  for (const damaged of [
    '{ not json',
    '',
    'null',
    '{}',
    '{"version":1,"kept":"media/a.zip"}',
    '{"version":1,"ignoreFiles":[{"directory":"media"}]}',
  ]) {
    writeFileSync(join(stateDir, LOCAL_ONLY_FILE), damaged);
    expect(() => readLocalOnlyFiles(stateDir)).toThrow(CustodyIntegrityError);
  }
});

test('folder rules survive a restart until the last match leaves or a new ignore file takes over', async () => {
  writeLocalOnlyFiles(stateDir, ['media/kept.png'], []);
  const rule = join(folder, 'media/.gitignore');
  const match = join(folder, 'media/empty');
  mkdirSync(join(folder, 'media/.git'));
  mkdirSync(match);
  writeFileSync(rule, 'empty/\n*.log\n!important.log\n');
  const save = () => readLocalOnlyFiles(stateDir).retainIgnoreFile(folder, 'media/.gitignore');
  const open = () => {
    const localOnly = readLocalOnlyFiles(stateDir);
    return createFolderScope(folder, localOnly.keeps, undefined, undefined, { localOnly });
  };
  const scan = async () => {
    const scope = open();
    await walkFolder(folder, createFolderRouter(folder, scope), scope);
  };
  save();
  expect(open().isDirExcluded('media/empty')).toBe(true);
  rmSync(rule);
  await scan();
  expect(open().isIgnoredByRules('media/next.log', 'file')).toBe(true);
  expect(open().isIgnoredByRules('media/important.log', 'file')).toBe(false);
  expect(open().isIgnoredByRules('next.log', 'file')).toBe(false);
  writeFileSync(join(folder, '.gitignore'), 'media/\n');
  await scan();
  rmSync(join(folder, '.gitignore'));
  expect(open().isDirExcluded('media/empty')).toBe(true);
  rmSync(match, { recursive: true });
  await scan();
  expect(open().isIgnoredByRules('media/next.log', 'file')).toBe(false);
  writeFileSync(rule, '*.log\n');
  writeFileSync(join(folder, 'media/first.log'), 'one');
  save();
  rmSync(rule);
  await scan();
  expect(open().isIgnoredByRules('media/next.log', 'file')).toBe(true);
  writeFileSync(rule, '*.tmp\n');
  await scan();
  rmSync(rule);
  expect(open().isIgnoredByRules('media/next.log', 'file')).toBe(false);
  expect(readLocalOnlyFiles(stateDir).keeps('media/kept.png')).toBe(true);
});

test('folder rules hold for a copy put in the place of the folder, and end once the folder is gone', async () => {
  const rule = join(folder, 'media/.gitignore');
  writeFileSync(rule, '*.pdf\n');
  writeFileSync(join(folder, 'media/first.pdf'), 'one');
  const localOnly = readLocalOnlyFiles(stateDir);
  localOnly.retainIgnoreFile(folder, 'media/.gitignore');
  rmSync(rule);
  const scope = createFolderScope(folder, localOnly.keeps, undefined, undefined, { localOnly });
  const scan = () => walkFolder(folder, createFolderRouter(folder, scope), scope);
  cpSync(join(folder, 'media'), join(root, 'copy'), { recursive: true });
  rmSync(join(folder, 'media'), { recursive: true });
  renameSync(join(root, 'copy'), join(folder, 'media'));
  await scan();
  expect(scope.isIgnoredByRules('media/next.pdf', 'file')).toBe(true);

  rmSync(join(folder, 'media'), { recursive: true });
  await scan();
  mkdirSync(join(folder, 'media'));
  expect(scope.isIgnoredByRules('media/next.pdf', 'file')).toBe(false);
});

test('folder rules end only when a whole scan has seen their folder, and a failed clean-up keeps them', async () => {
  mkdirSync(join(folder, 'media/docs'));
  mkdirSync(join(folder, 'other'));
  const rule = join(folder, 'media/docs/.gitignore');
  writeFileSync(rule, '*.log\n');
  const localOnly = readLocalOnlyFiles(stateDir);
  localOnly.retainIgnoreFile(folder, 'media/docs/.gitignore');
  rmSync(rule);
  const scope = createFolderScope(folder, localOnly.keeps, undefined, undefined, { localOnly });
  const holds = () => scope.isIgnoredByRules('media/docs/next.log', 'file');
  const walk = (listDir?: ListDir, from?: string) =>
    walkFolder(folder, createFolderRouter(folder, scope), scope, listDir, from);

  await walk(undefined, join(folder, 'other'));
  expect(holds()).toBe(true);
  await walk(async (dir) => {
    if (dir === join(folder, 'other')) throw new Error('the folder could not be listed');
    return readdirSync(dir, { withFileTypes: true });
  });
  expect(holds()).toBe(true);
  writeFileSync(join(folder, '.gitignore'), 'media/\n');
  await walk();
  rmSync(join(folder, '.gitignore'));
  expect(holds()).toBe(true);
  const project = join(folder, 'media/docs/own');
  mkdirSync(join(project, '.openknowledge'), { recursive: true });
  writeFileSync(join(project, '.openknowledge/config.yml'), '');
  await walk();
  expect(holds()).toBe(true);
  rmSync(project, { recursive: true });

  const list = join(stateDir, LOCAL_ONLY_FILE);
  rmSync(list);
  mkdirSync(list);
  expect((await walk()).folders).toContain('media/docs');
  expect(holds()).toBe(true);
  rmdirSync(list);
  await walk();
  expect(holds()).toBe(false);
});

test('a folder called .gitignore neither ends kept rules nor stops a scan, and has none to keep', async () => {
  const rule = join(folder, 'media/.gitignore');
  writeFileSync(rule, '*.log\n');
  writeFileSync(join(folder, 'media/first.log'), 'one');
  const localOnly = readLocalOnlyFiles(stateDir);
  localOnly.retainIgnoreFile(folder, 'media/.gitignore');
  rmSync(rule);
  const scope = createFolderScope(folder, localOnly.keeps, undefined, undefined, { localOnly });
  mkdirSync(rule);
  localOnly.retainIgnoreFile(folder, 'media/.gitignore');
  const walked = await walkFolder(folder, createFolderRouter(folder, scope), scope);
  expect(walked.unlisted).toEqual([]);
  rmdirSync(rule);
  expect(scope.isIgnoredByRules('media/next.log', 'file')).toBe(true);
});

test('rules of the ignore file at the top hold while anything below matches, and end after that', async () => {
  const rule = join(folder, '.gitignore');
  const match = join(folder, 'media/first.log');
  writeFileSync(rule, '*.log\n');
  writeFileSync(match, 'one');
  readLocalOnlyFiles(stateDir).retainIgnoreFile(folder, '.gitignore');
  rmSync(rule);
  const localOnly = readLocalOnlyFiles(stateDir);
  const scope = createFolderScope(folder, localOnly.keeps, undefined, undefined, { localOnly });
  const scan = () => walkFolder(folder, createFolderRouter(folder, scope), scope);
  await scan();
  expect(scope.isIgnoredByRules('media/next.log', 'file')).toBe(true);
  rmSync(match);
  await scan();
  expect(scope.isIgnoredByRules('media/next.log', 'file')).toBe(false);
});

test('what a rule leaves out is remembered beside the retained rules, also when it could not be saved at first', () => {
  const file = join(stateDir, LOCAL_ONLY_FILE);
  const page = 'media/private.md';
  writeFileSync(join(folder, 'media/.gitignore'), '*.log\n');
  const localOnly = readLocalOnlyFiles(stateDir);
  const saved = () => {
    const read = readLocalOnlyFiles(stateDir);
    return { leftOut: read.leftOut(page), rules: read.ignoreFile(folder, join(folder, 'media')) };
  };

  mkdirSync(file);
  localOnly.noteLeftOut([page]);
  expect(localOnly.leftOut(page)).toBe(true);
  rmdirSync(file);
  localOnly.noteLeftOut([page]);
  expect(saved()).toMatchObject({ leftOut: true });
  localOnly.retainIgnoreFile(folder, 'media/.gitignore');
  expect(saved()).toEqual({ leftOut: true, rules: '*.log\n' });

  localOnly.noteLeftOut([]);
  expect(saved()).toEqual({ leftOut: false, rules: '*.log\n' });
});
