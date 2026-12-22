import type { CloudFolderStuckDoc } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import type { DaemonEvent } from './events.ts';
import { FirstTransfer, type TransferFiles } from './first-transfer.ts';

function files(documents: readonly string[], assets: readonly string[] = []): TransferFiles {
  return { documents, assets };
}

const always = () => true;

function acked(relPath: string): DaemonEvent {
  return { kind: 'acked', documentPath: relPath, relPath };
}

function stuck(relPath: string, overrides: Partial<CloudFolderStuckDoc> = {}): DaemonEvent {
  return {
    kind: 'doc-stuck',
    incidentId: relPath,
    documentPath: relPath,
    relPath,
    reason: 'too-large',
    owner: 'user',
    shape: null,
    detail: null,
    attempts: 1,
    since: 1,
    nextRetryAt: null,
    ...overrides,
  };
}

describe('counting the first transfer between a folder and its brain', () => {
  test('uploading a folder keeps its totals while each kind fills up', () => {
    const transfer = new FirstTransfer(files(['a.md', 'b.md'], ['one.png', 'two.png']), files([]));
    expect(transfer.counts).toEqual({
      direction: 'upload',
      documents: { done: 0, total: 2 },
      assets: { done: 0, total: 2 },
    });

    expect(transfer.observe(acked('a.md'))).toBe(true);
    expect(transfer.observe(acked('b.md'))).toBe(true);
    expect(
      transfer.observe({ kind: 'upload-settled', relPath: 'one.png', finalPath: 'one.png' }),
    ).toBe(true);
    expect(
      transfer.observe({
        kind: 'upload-created',
        relPath: 'two.png',
        reservedPath: 'two.png',
        uploadId: 'up_1',
        deduped: false,
      }),
    ).toBe(false);

    expect(transfer.counts).toEqual({
      direction: 'upload',
      documents: { done: 2, total: 2 },
      assets: { done: 1, total: 2 },
    });
  });

  test('downloading a brain counts the files that have reached the folder', () => {
    const transfer = new FirstTransfer(files([]), files(['a.md', 'b.md'], ['one.png']));
    transfer.observe({
      kind: 'materialized',
      documentPath: 'a.md',
      relPath: 'a.md',
      initial: true,
    });
    transfer.arrived('one.png');
    expect(transfer.counts).toEqual({
      direction: 'download',
      documents: { done: 1, total: 2 },
      assets: { done: 1, total: 1 },
    });
  });

  test('resuming after a restart starts from the files both sides already have', () => {
    const transfer = new FirstTransfer(files(['a.md', 'b.md', 'c.md']), files(['a.md', 'b.md']));
    expect(transfer.counts).toMatchObject({
      direction: 'upload',
      documents: { done: 2, total: 3 },
    });
  });

  test('files missing on each side go both ways', () => {
    const transfer = new FirstTransfer(files(['mine.md']), files(['theirs.md']));
    expect(transfer.counts).toMatchObject({ direction: 'both', documents: { done: 0, total: 2 } });
  });

  test('a repeated event counts a file once', () => {
    const transfer = new FirstTransfer(files(['a.md', 'b.md']), files([]));
    transfer.observe(acked('a.md'));
    expect(transfer.observe(acked('a.md'))).toBe(false);
    expect(transfer.counts.documents).toEqual({ done: 1, total: 2 });
  });

  test('a cloud listing completes uploads whose event never arrived, and new cloud files leave the totals alone', () => {
    const transfer = new FirstTransfer(files(['a.md'], ['one.png']), files([]));
    expect(transfer.listed(files(['a.md', 'later.md'], ['one.png']), true, always)).toBe(true);
    expect(transfer.counts).toEqual({
      direction: 'upload',
      documents: { done: 1, total: 1 },
      assets: { done: 1, total: 1 },
    });
  });

  test('a file gone from the folder before it uploads leaves the total at the next listing', () => {
    const transfer = new FirstTransfer(files(['a.md', 'gone.md'], ['one.png']), files(['b.md']));
    const inFolder = (relPath: string) => relPath !== 'gone.md' && relPath !== 'b.md';
    expect(transfer.listed(files(['b.md']), true, inFolder)).toBe(true);
    expect(transfer.counts).toEqual({
      direction: 'both',
      documents: { done: 0, total: 2 },
      assets: { done: 0, total: 1 },
    });
  });

  test('a download that leaves the cloud leaves the total, but only on a complete listing', () => {
    const transfer = new FirstTransfer(files([]), files(['a.md', 'b.md']));
    expect(transfer.listed(files(['a.md']), false, always)).toBe(false);
    expect(transfer.counts.documents.total).toBe(2);
    expect(transfer.listed(files(['a.md']), true, always)).toBe(true);
    expect(transfer.counts.documents.total).toBe(1);
  });

  test.each<[string, DaemonEvent]>([
    [
      'held back from uploading',
      {
        kind: 'upload-status',
        relPath: 'big.mov',
        status: { kind: 'held', reason: 'too-large' },
      },
    ],
    ['stopped until someone acts', stuck('big.mov')],
    [
      'deleted before it uploads',
      { kind: 'deleted', relPath: 'big.mov', direction: 'local', trashedPath: null },
    ],
  ])('a file %s leaves the total, so the rest can finish', (_case, event) => {
    const transfer = new FirstTransfer(files([], ['big.mov', 'one.png']), files([]));
    transfer.arrived('one.png');
    expect(transfer.observe(event)).toBe(true);
    expect(transfer.counts.assets).toEqual({ done: 1, total: 1 });
  });

  test('a name spelled with separate accents matches the same name spelled whole', () => {
    const transfer = new FirstTransfer(files(['Cafe\u0301.md']), files(['Caf\u00e9.md']));
    expect(transfer.counts.documents).toEqual({ done: 1, total: 1 });
  });

  test('a name in other letter case on each side is the same file', () => {
    const transfer = new FirstTransfer(files(['Readme.md']), files(['README.md']));
    expect(transfer.counts.documents).toEqual({ done: 1, total: 1 });
  });

  test('a file that is retrying stays in the total', () => {
    const transfer = new FirstTransfer(files(['a.md']), files([]));
    expect(
      transfer.observe(stuck('a.md', { reason: 'internal', owner: 'system', nextRetryAt: 5 })),
    ).toBe(false);
    expect(transfer.counts.documents).toEqual({ done: 0, total: 1 });
  });

  test('a file renamed before it uploads is still counted under its new name', () => {
    const transfer = new FirstTransfer(files(['a.md']), files([]));
    transfer.observe({ kind: 'renamed', from: 'a.md', to: 'b.md', direction: 'local' });
    expect(transfer.observe(acked('b.md'))).toBe(true);
    expect(transfer.counts.documents).toEqual({ done: 1, total: 1 });
  });
});
