import {
  chmodSync,
  chownSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { daemonFsAdapter, Materializer, type MaterializerConfig } from './materializer.ts';

const key: DocKey = { workspaceId: 'mode-workspace', docId: 'scripts/run' };
const encoder = new TextEncoder();

function snapshot(source: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, source);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

const permissions = (path: string) => statSync(path).mode & 0o7777;

describe('the mode of a file the daemon publishes', () => {
  let folder: string;
  let target: string;
  let custody: CustodyStore;
  let umask: number;

  const materializer = (config: Partial<MaterializerConfig> = {}) =>
    new Materializer({ boundFolder: folder, custody, ...config });

  const input = (content: string, seq: number, accounted: string | null, executable?: boolean) => ({
    key,
    relPath: 'scripts/run.md',
    absPath: target,
    content,
    replicaUpdate: snapshot(content),
    seq,
    accountedBytes: accounted === null ? null : encoder.encode(accounted),
    ...(executable === undefined ? {} : { executable }),
  });

  beforeEach(() => {
    umask = process.umask(0o077);
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publication-mode-')));
    target = join(folder, 'scripts', 'run.md');
    custody = CustodyStore.open(join(folder, 'custody.sqlite'));
  });

  afterEach(() => {
    process.umask(umask);
    custody.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test('a file the cloud marks executable is created executable for its owner only under umask 077, and the result reports the bit', async () => {
    const result = await materializer().materialize(input('#!/bin/sh\necho hi\n', 1, null, true));

    expect(result).toMatchObject({ kind: 'settled', executable: true });
    expect(permissions(target) & 0o077).toBe(0);
    expect(permissions(target)).toBe(0o700);
    expect(readFileSync(target, 'utf8')).toBe('#!/bin/sh\necho hi\n');
  });

  test('a file the cloud marks executable is created 0755 under umask 022', async () => {
    process.umask(0o022);
    const result = await materializer().materialize(input('#!/bin/sh\necho hi\n', 1, null, true));

    expect(result).toMatchObject({ kind: 'settled', executable: true });
    expect(permissions(target)).toBe(0o755);
  });

  test('a file the cloud does not mark executable is created without an execute bit', async () => {
    const result = await materializer().materialize(input('plain\n', 1, null, false));

    expect(result).toMatchObject({ kind: 'settled', executable: false });
    expect(permissions(target) & 0o111).toBe(0);
  });

  test.skipIf(process.platform === 'win32').for([
    { label: '022', mask: 0o022, savedLabel: '0644', mode: 0o644 },
    { label: '027', mask: 0o027, savedLabel: '0640', mode: 0o640 },
  ])('under umask $label, a new page has mode $savedLabel', async ({ mask, mode }) => {
    process.umask(mask);
    const result = await materializer().materialize(input('plain\n', 1, null, false));

    expect(result.kind).toBe('settled');
    expect(permissions(target)).toBe(mode);
  });

  test.each([
    ['0755', 0o755],
    ['0640', 0o640],
    ['0600', 0o600],
    ['0700', 0o700],
  ] as const)(
    'a cloud edit to a file at %s keeps its mode and reports no bit of its own',
    async (_label, mode) => {
      await materializer().materialize(input('one\n', 1, null, false));
      chmodSync(target, mode);

      const result = await materializer().materialize(input('two\n', 2, 'one\n', false));

      expect(result.kind).toBe('settled');
      expect(result).not.toHaveProperty('executable');
      expect(readFileSync(target, 'utf8')).toBe('two\n');
      expect(permissions(target)).toBe(mode);
    },
  );

  test.skipIf(process.platform === 'win32').for([
    { label: '0640', mode: 0o640, savedLabel: '0600', savedMode: 0o600 },
    { label: '0664', mode: 0o664, savedLabel: '0644', savedMode: 0o644 },
  ])(
    'a cloud edit to a file at $label that belongs to another group leaves it at $savedLabel, so the group of the new file gets only the access everyone else had',
    async ({ mode, savedMode }, { skip }) => {
      await materializer().materialize(input('one\n', 1, null, false));
      const { uid, gid } = statSync(target);
      const otherGroup = process.getgroups?.().find((group) => group !== gid);
      if (otherGroup !== undefined) chownSync(target, uid, otherGroup);
      skip(statSync(target).gid === gid, 'no file here can be given to another group');
      chmodSync(target, mode);

      const result = await materializer().materialize(input('two\n', 2, 'one\n', false));

      expect(result.kind).toBe('settled');
      expect(readFileSync(target, 'utf8')).toBe('two\n');
      expect(statSync(target).gid).toBe(gid);
      expect(permissions(target)).toBe(savedMode);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'only the owner can read the copy of a cloud edit that waits beside the file it replaces',
    async () => {
      process.umask(0o022);
      await materializer().materialize(input('one\n', 1, null, false));
      chmodSync(target, 0o600);
      const waiting: number[] = [];
      const observing = materializer({
        fsAdapter: {
          ...daemonFsAdapter,
          writeFile: async (path, content, options) => {
            await daemonFsAdapter.writeFile(path, content, options);
            const folderOfPage = dirname(target);
            for (const name of readdirSync(folderOfPage))
              if (name !== 'run.md') waiting.push(permissions(join(folderOfPage, name)));
          },
        },
      });

      await observing.materialize(input('two\n', 2, 'one\n', false));

      expect(waiting).toEqual([0o600]);
      expect(readFileSync(target, 'utf8')).toBe('two\n');
      expect(permissions(target)).toBe(0o600);
    },
  );

  test('on Windows a publication changes no mode and reports no bit', async () => {
    const windows = materializer({ platform: 'win32' });
    const created = await windows.materialize(input('one\n', 1, null, true));
    expect(created).not.toHaveProperty('executable');
    expect(permissions(target) & 0o111).toBe(0);

    chmodSync(target, 0o755);
    const edited = await windows.materialize(input('two\n', 2, 'one\n', true));
    expect(edited).not.toHaveProperty('executable');
    expect(permissions(target)).toBe(0o600);
  });

  test('a crash after the file is published keeps the bit in the publication record for recovery', async () => {
    const crashing = materializer({
      fsAdapter: {
        ...daemonFsAdapter,
        sync: async () => {
          throw new Error('Synthetic crash after publication');
        },
      },
    });
    await expect(crashing.materialize(input('#!/bin/sh\n', 1, null, true))).rejects.toThrow(
      'Synthetic crash after publication',
    );
    expect(custody.readPublication(key)).toMatchObject({ phase: 'published', executable: true });
    custody.close();
    custody = CustodyStore.open(join(folder, 'custody.sqlite'));

    const recovered = await materializer().recover(key);

    expect(recovered).toMatchObject({ kind: 'recovered', state: 'published', executable: true });
    expect(permissions(target)).toBe(0o700);
  });
});
