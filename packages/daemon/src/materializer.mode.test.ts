import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  closeSync,
  fchmodSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  macFileMetadata,
  markMacFile,
} from '../../../test-support/mac-file-metadata.test-helper.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import {
  daemonFsAdapter,
  Materializer,
  type MaterializerConfig,
  type PublicationFsAdapter,
} from './materializer.ts';
import { createNativeExchange } from './publication-exchange.ts';
import { createLinkReplace } from './publication-link-replace.ts';

const metadata = vi.hoisted((): { copy: (() => void) | undefined | null } => ({ copy: null }));

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const native = await importOriginal<typeof import('@inkeep/openknowledge-native-config')>();
  return {
    ...native,
    get copyFileMetadata() {
      return metadata.copy === null ? native.copyFileMetadata : metadata.copy;
    },
  };
});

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
    new Materializer({ boundFolder: folder, custody, acceptReadOnly: true, ...config });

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

  test.runIf(process.platform === 'darwin').for([
    { way: 'in two steps', adapter: daemonFsAdapter },
    {
      way: 'by link and rename',
      adapter: { ...daemonFsAdapter, linkReplace: createLinkReplace() },
    },
    { way: 'by swap', adapter: { ...daemonFsAdapter, exchange: createNativeExchange() } },
  ])(
    'a cloud edit published $way keeps Finder metadata, the ACL and creation date',
    async ({ adapter }) => {
      const writer = materializer({ fsAdapter: adapter, acceptReadOnly: false });
      await writer.materialize(input('one', 1, null));
      const swap = adapter.exchange && vi.spyOn(adapter.exchange, 'swap');
      const replace = adapter.linkReplace && vi.spyOn(adapter.linkReplace, 'replace');
      markMacFile(target);
      execFileSync('/bin/chmod', ['+a', 'everyone deny write', target]);
      const before = macFileMetadata(target);
      expect((await writer.materialize(input('two', 2, 'one'))).kind).toBe('settled');
      expect(readFileSync(target, 'utf8')).toBe('two');
      expect(macFileMetadata(target)).toEqual(before);
      if (swap) expect(swap).toHaveResolvedWith(true);
      if (replace) expect(replace).toHaveResolvedWith(true);
    },
  );

  test.for(['missing', 'refused'])(
    'a $0 metadata operation warns once and never holds back a save',
    async (failure) => {
      const warn = vi.fn();
      const writer = materializer({ platform: 'darwin', logger: { warn } });
      const attempt = vi.fn(() => {
        throw new Error('Metadata refused');
      });
      metadata.copy = failure === 'missing' ? undefined : attempt;
      try {
        await writer.materialize(input('one', 1, null));
        expect(warn).not.toHaveBeenCalled();
        expect(attempt).not.toHaveBeenCalled();
        expect((await writer.materialize(input('two', 2, 'one'))).kind).toBe('settled');
        expect((await writer.materialize(input('three', 3, 'two'))).kind).toBe('settled');
        expect(readFileSync(target, 'utf8')).toBe('three');
        rmSync(target);
        expect((await writer.materialize(input('restored', 4, null))).kind).toBe('settled');
        expect((await writer.materialize(input('conflict', 5, 'stale'))).kind).toBe('held');
        expect(warn).toHaveBeenCalledTimes(1);
        if (failure === 'refused') expect(attempt).toHaveBeenCalledTimes(2);
      } finally {
        metadata.copy = null;
      }
    },
  );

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

  test.runIf(process.platform !== 'win32')(
    'a cloud edit on a Mac can replace a read-only page and keep it read-only',
    async () => {
      const writer = materializer({ platform: 'darwin' });
      await writer.materialize(input('one\n', 1, null));
      chmodSync(target, 0o444);
      await writer.materialize(input('two\n', 2, 'one\n'));
      expect(readFileSync(target, 'utf8')).toBe('two\n');
      expect(permissions(target)).toBe(0o444);
    },
  );

  test.each([
    ['0755', 0o755],
    ['0640', 0o640],
    ['0600', 0o600],
    ['0700', 0o700],
    ['0444', 0o444],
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

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a two-step save that requires write access refuses a read-only page',
    async () => {
      await materializer().materialize(input('one\n', 1, null));
      chmodSync(target, 0o444);

      await expect(
        materializer({ acceptReadOnly: false, fsAdapter: daemonFsAdapter }).materialize(
          input('two\n', 2, 'one\n'),
        ),
      ).rejects.toThrow(/permission denied/i);
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a save that stopped at its last step ends after a restart also when its page is write-protected',
    async () => {
      await materializer().materialize(input('one\n', 1, null));
      const stopped = new Error('Stopped at the last flush');
      const sync = async () => {
        throw stopped;
      };
      await expect(
        materializer({ fsAdapter: { ...daemonFsAdapter, sync } }).materialize(
          input('two\n', 2, 'one\n'),
        ),
      ).rejects.toBe(stopped);
      chmodSync(target, 0o444);

      const restarted = materializer({ acceptReadOnly: false });
      const recovered = await restarted.materialize(input('two\n', 3, 'one\n'));

      if (recovered.kind !== 'recovered' || recovered.file === null)
        throw new Error('Expected the page of the stopped save');
      expect(
        await restarted.retirePublication(key, {
          publicationId: recovered.publicationId,
          versions: [recovered.file.bytes],
          destination: recovered.file,
        }),
      ).toBeNull();
      expect(readFileSync(target, 'utf8')).toBe('two\n');
    },
  );

  test.skipIf(process.platform === 'win32').for([
    { label: '0640', mode: 0o640, savedLabel: '0600', savedMode: 0o600 },
    { label: '0664', mode: 0o664, savedLabel: '0644', savedMode: 0o644 },
    { label: '0754', mode: 0o754, savedLabel: '0744', savedMode: 0o744 },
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

  test.skipIf(process.platform === 'win32').for<{
    readonly way: string;
    readonly adapter: (late: () => void) => PublicationFsAdapter;
  }>([
    {
      way: 'in two steps',
      adapter: (late) => ({
        ...daemonFsAdapter,
        publish: async (from, to, acceptReadOnly) => {
          await daemonFsAdapter.publish?.(from, to, acceptReadOnly);
          if (to === target) late();
        },
      }),
    },
    {
      way: 'by a hard link and one rename',
      adapter: (late) => {
        const linkReplace = createLinkReplace();
        return {
          ...daemonFsAdapter,
          linkReplace: {
            ...linkReplace,
            replace: (from, to, owned, beforeRename) => {
              late();
              return linkReplace.replace(from, to, owned, beforeRename);
            },
          },
        };
      },
    },
    {
      way: 'by a swap',
      adapter: (late) => {
        const exchange = createNativeExchange({ platform: 'darwin' });
        return {
          ...daemonFsAdapter,
          exchange: {
            ...exchange,
            swap: (from, to, purpose) => {
              late();
              return exchange.swap(from, to, purpose);
            },
          },
        };
      },
    },
  ])(
    'a file whose permissions change while it is replaced $way keeps the latest ones',
    async ({ adapter }) => {
      await materializer().materialize(input('text 1', 1, null, false));
      const changes: { mode: number; change: (held: number) => void }[] = [
        { mode: 0o700, change: (held) => fchmodSync(held, 0o700) },
        { mode: 0o600, change: (held) => fchmodSync(held, 0o600) },
        { mode: 0o444, change: (held) => fchmodSync(held, 0o444) },
        {
          mode: 0o600,
          change: (held) => {
            fchmodSync(held, 0o664);
            chmodSync(target, 0o600);
          },
        },
      ];
      for (const [index, { mode, change }] of changes.entries()) {
        chmodSync(target, 0o644);
        const held = openSync(target, 'r');
        try {
          const result = await materializer({
            acceptReadOnly: false,
            fsAdapter: adapter(() => change(held)),
          }).materialize(input(`text ${index + 2}`, index + 2, `text ${index + 1}`, false));

          expect(result.kind).toBe('settled');
          expect(readFileSync(target, 'utf8')).toBe(`text ${index + 2}`);
          expect(permissions(target)).toBe(mode);
        } finally {
          closeSync(held);
        }
      }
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
