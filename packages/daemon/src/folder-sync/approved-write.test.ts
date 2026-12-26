import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { FolderSyncOutcomeUnknownError } from '../failure-classes.ts';
import { approvedWriteLanded } from './approved-write.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const path = 'archive/notes.md';
const wanted = { reviewId: 'review-1', path, digest: digest('# Merged\n'), replaces: 'v2' };

type Batch = Parameters<typeof approvedWriteLanded>[0][number];
type Entry = Batch['operations'][number];

function update({
  text = '# Merged\n',
  version = 'v2',
  at = path,
  remote = 'applied',
}: {
  text?: string;
  version?: string;
  at?: string;
  remote?: Entry['remote'];
} = {}): Entry {
  return {
    remote,
    operation: {
      kind: 'document_update',
      operationId: 'op-1',
      path: at,
      guards: [],
      dependsOn: [],
      item: {
        resource: { kind: 'document', itemId: 'doc-1' },
        expected: { kind: 'snapshot', version },
      },
      content: { digest: `sha256:${digest(text)}`, length: Buffer.byteLength(text) },
    },
  };
}

function created(text: string): Entry {
  return {
    remote: 'applied',
    operation: {
      kind: 'document_create',
      operationId: 'op-1',
      path,
      destination: {
        resource: { kind: 'path', path, parent: { kind: 'root' } },
        predicate: 'absent',
        expected: { kind: 'snapshot', version: 'ofs1.destination' },
      },
      effects: { createsFolders: [] },
      guards: [],
      dependsOn: [],
      content: { digest: `sha256:${digest(text)}`, length: Buffer.byteLength(text) },
    },
  };
}

const batch = (operation: Entry, over: Partial<Batch> = {}): Batch => ({
  origin: 'approved',
  reviewId: 'review-1',
  operations: [operation],
  ...over,
});

describe('the cloud write a reviewed choice waits for', () => {
  test('counts once the cloud applied that text over the reviewed version', () => {
    expect(approvedWriteLanded([batch(update())], wanted)).toBe(true);
  });

  test.each([
    ['an earlier merge with other text', batch(update({ text: '# Earlier\n' }))],
    ['the same text written over an older version', batch(update({ version: 'v1' }))],
    ['a copy created there with the same text', batch(created('# Merged\n'))],
    ['the same text at another path', batch(update({ at: 'notes.md' }))],
    ['a write the cloud refused', batch(update({ remote: 'refused' }))],
    ['another review', batch(update(), { reviewId: 'review-2' })],
  ])('does not count %s', (_case, earlier) => {
    expect(approvedWriteLanded([earlier], wanted)).toBe(false);
  });

  test('is unknown while the cloud has not answered', () => {
    expect(() => approvedWriteLanded([batch(update({ remote: 'sent' }))], wanted)).toThrow(
      FolderSyncOutcomeUnknownError,
    );
  });
});
