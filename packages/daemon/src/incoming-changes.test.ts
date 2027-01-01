import { expect, test } from 'vitest';
import type { DocMapping } from './custody-store.ts';
import { IncomingChanges, type IncomingCustody } from './incoming-changes.ts';

const page: DocMapping = { relPath: 'old/page.md', contentHash: 'text', remoteRevision: 'e.7' };

function changesOver(overrides: Partial<IncomingCustody>): IncomingChanges {
  return new IncomingChanges({
    mapping: () => page,
    heldAt: () => false,
    current: () => false,
    pushing: () => false,
    stuck: () => false,
    stuckName: () => false,
    unreadable: () => {},
    ...overrides,
  });
}

test('a moved page leaves the count while its own push is counted, and is back once Cloud has that push', () => {
  let pushing = true;
  const changes = changesOver({ pushing: () => pushing });
  changes.track([{ kind: 'move', docId: 'page', from: page.relPath }]);
  expect(changes.remaining).toBe(0);
  pushing = false;
  expect(changes.remaining).toBe(1);
});

test('a page whose record cannot be read stays counted until the next look, and the count stops nothing', () => {
  let isReadable = false;
  const failures: unknown[] = [];
  const changes = changesOver({
    mapping: () => {
      if (!isReadable) throw new Error('disk I/O error');
      return null;
    },
    unreadable: (error) => failures.push(error),
  });

  changes.track([{ kind: 'outgoing', docId: 'page', from: page.relPath }]);

  expect(changes.remaining).toBe(1);
  expect(failures).toHaveLength(1);
  isReadable = true;
  changes.settleAll();
  expect(changes.remaining).toBe(0);
});

test('a page that waits for another page to be read still counts while that other page is being pushed', () => {
  const changes = changesOver({ pushing: (docId) => docId === 'other' });
  changes.track([
    { kind: 'leave', docId: 'page', from: page.relPath, heldBy: [{ docId: 'other' }] },
  ]);
  expect(changes.remaining).toBe(1);
});

test.for([
  { when: 'is already in the folder', landed: true },
  { when: 'lands before the rename is sent', landed: false },
])('a renamed page stays counted when an edit of it from Cloud $when', ({ landed }) => {
  let inFolder = landed;
  const changes = changesOver({ current: () => inFolder });
  changes.track([{ kind: 'outgoing', docId: 'page', from: page.relPath }]);
  changes.track([{ kind: 'edit', docId: 'page', from: page.relPath, revision: 'e.7' }]);
  inFolder = true;
  changes.settleAll();
  expect(changes.remaining).toBe(1);
});
