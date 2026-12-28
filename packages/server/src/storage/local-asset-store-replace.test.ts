import { createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { LocalAssetStore, type LocalAssetStoreOptions } from './local-asset-store.ts';

const staging = vi.hoisted(() => ({ afterCopy: undefined as (() => void) | undefined }));

vi.mock('../fs-traced.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-traced.ts')>();
  return {
    ...actual,
    tracedCopyFile: async (...args: Parameters<typeof actual.tracedCopyFile>) => {
      await actual.tracedCopyFile(...args);
      staging.afterCopy?.();
    },
  };
});

const ORIGINAL = Buffer.from('original bytes');
const REPLACEMENT = Buffer.from('replacement bytes');
const OUTSIDE = 'outside bytes!';
const LONG_AGO = new Date('2025-01-01T00:00:00Z');

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function folderWithAFile(options: Pick<LocalAssetStoreOptions, 'preserveFileMetadata'> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-replace-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const contentDir = join(root, 'content');
  const uploadStagingDir = join(root, 'staging');
  mkdirSync(contentDir);
  mkdirSync(uploadStagingDir);
  const target = join(contentDir, 'tool.sh');
  writeFileSync(target, ORIGINAL);
  const staged = join(uploadStagingDir, 'upload-staged');
  writeFileSync(staged, REPLACEMENT);
  const store = new LocalAssetStore({ contentDir, uploadStagingDir, ...options });
  const replace = (expectedSha256: string) =>
    store.replace(
      'tool.sh',
      {
        kind: 'restartable',
        byteLength: REPLACEMENT.byteLength,
        contentType: 'application/octet-stream',
        sha256: sha256(REPLACEMENT),
        tempPath: staged,
        openStream: () => new Blob([Uint8Array.from(REPLACEMENT)]).stream(),
      },
      expectedSha256,
    );
  return { contentDir, target, replace };
}

test('replacing a file that no longer holds the expected bytes keeps it and leaves no copy beside it', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  writeFileSync(target, 'edited outside');

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(readFileSync(target, 'utf8')).toBe('edited outside');
  expect(readdirSync(contentDir)).toEqual(['tool.sh']);
});

test('replacing a deleted file answers changed instead of creating it again', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  rmSync(target);

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(readdirSync(contentDir)).toEqual([]);
});

test('an edit that lands while the replacement is being copied is kept', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  onTestFinished(() => {
    staging.afterCopy = undefined;
  });
  staging.afterCopy = () => writeFileSync(target, 'edited outside');

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(readFileSync(target, 'utf8')).toBe('edited outside');
  expect(readdirSync(contentDir)).toEqual(['tool.sh']);
});

test.each([
  { way: 'into the same file', save: writeFileSync },
  {
    way: 'as a new file',
    save: (path: string, text: string) => {
      writeFileSync(`${path}.newer`, text);
      renameSync(`${path}.newer`, path);
    },
  },
])(
  'a version of the same size that another program saves $way while its marks are copied is kept on a Mac',
  async ({ save }) => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    onTestFinished(() => platform.mockRestore());
    const { contentDir, target, replace } = folderWithAFile({
      preserveFileMetadata: (source) => save(source, OUTSIDE),
    });
    utimesSync(target, LONG_AGO, LONG_AGO);

    expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
    expect(readFileSync(target, 'utf8')).toBe(OUTSIDE);
    expect(readdirSync(contentDir)).toEqual(['tool.sh']);
  },
);

test('replacing a file a folder of the same name took the place of answers changed', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  rmSync(target);
  mkdirSync(target);

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(statSync(target).isDirectory()).toBe(true);
  expect(readdirSync(contentDir)).toEqual(['tool.sh']);
});

test.skipIf(process.platform === 'win32').for([
  { label: '0600', mode: 0o600 },
  { label: '0640', mode: 0o640 },
  { label: '0755', mode: 0o755 },
])('a replaced file with mode $label keeps it', async ({ mode }) => {
  const { target, replace } = folderWithAFile();
  chmodSync(target, mode);

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: true });
  expect(readFileSync(target)).toEqual(REPLACEMENT);
  expect(statSync(target).mode & 0o777).toBe(mode);
});

test.skipIf(process.platform === 'win32').for([
  { label: '0640', mode: 0o640, savedLabel: '0600', savedMode: 0o600 },
  { label: '0664', mode: 0o664, savedLabel: '0644', savedMode: 0o644 },
])(
  'a replaced file with mode $label that belongs to another group is saved with mode $savedLabel, so the group of the new file gets only the access everyone else had',
  async ({ mode, savedMode }, { skip }) => {
    const { target, replace } = folderWithAFile();
    const { uid, gid } = statSync(target);
    const otherGroup = process.getgroups?.().find((group) => group !== gid);
    if (otherGroup !== undefined) chownSync(target, uid, otherGroup);
    skip(statSync(target).gid === gid, 'no file here can be given to another group');
    chmodSync(target, mode);

    expect(await replace(sha256(ORIGINAL))).toEqual({ ok: true });
    expect(readFileSync(target)).toEqual(REPLACEMENT);
    expect(statSync(target).gid).toBe(gid);
    expect(statSync(target).mode & 0o777).toBe(savedMode);
  },
);
