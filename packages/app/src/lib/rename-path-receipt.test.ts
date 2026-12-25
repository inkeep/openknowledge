import { expect, test } from 'vitest';
import { RenamePathReceiptSchema } from './rename-path-receipt.ts';

const EARLIER_RECEIPT = {
  renamed: [{ fromPath: 'notes/a.md', toPath: 'notes/b.mdx' }],
  renamedAssets: [{ fromPath: 'a.png', toPath: 'b.png' }],
  skippedDocs: [
    { path: 'notes/d.md', reason: 'rewrite-failed' },
    { path: 'notes/e.mdx', reason: 'too-large' },
  ],
  linksNotRewritten: { reason: 'storage-full', detail: 'The brain has run out of storage space.' },
};

const PUBLISHED_RECEIPT = {
  renamed: EARLIER_RECEIPT.renamed,
  renamedAssets: EARLIER_RECEIPT.renamedAssets,
  rewrittenDocs: [],
  skippedDocs: [
    { path: 'notes/d.md', reason: 'rewrite_failed' },
    { path: 'notes/e.mdx', reason: 'too_large' },
  ],
  linksNotRewritten: {
    reason: 'storage_full',
    detail: 'The brain has run out of storage space.',
  },
};

test('a move receipt from an earlier server keeps its mappings and gains the published skip and stop reasons', () => {
  expect(RenamePathReceiptSchema.parse(EARLIER_RECEIPT)).toEqual(PUBLISHED_RECEIPT);
});

test.each([
  ['in the published spelling', PUBLISHED_RECEIPT],
  [
    'whose skip and stop reasons come from a later release',
    {
      ...PUBLISHED_RECEIPT,
      skippedDocs: [{ path: 'notes/d.md', reason: 'a-reason-from-a-later-release' }],
      linksNotRewritten: {
        reason: 'a-stop-reason-from-a-later-release',
        detail: 'The brain has run out of storage space.',
      },
    },
  ],
])('a move receipt %s parses unchanged', (_name, receipt) => {
  expect(RenamePathReceiptSchema.parse(receipt)).toEqual(receipt);
});

test('a move receipt that leaves out the link report gains empty lists and a null stop', () => {
  const moved = {
    renamed: EARLIER_RECEIPT.renamed,
    renamedAssets: EARLIER_RECEIPT.renamedAssets,
  };

  expect(RenamePathReceiptSchema.parse(moved)).toEqual({
    ...moved,
    rewrittenDocs: [],
    skippedDocs: [],
    linksNotRewritten: null,
  });
});
