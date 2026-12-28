import { afterEach, expect, test, vi } from 'vitest';
import type { ImportedFile } from './inventory.ts';
import { OutsideWrites } from './outside-writes.ts';

afterEach(() => {
  vi.useRealTimers();
});

test('setting the clock of the computer back does not lengthen the wait for a writer', () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const writes = new OutsideWrites();
  const file = {
    docClass: 'markdown',
    relPath: 'note.md',
    bytes: new TextEncoder().encode('# Written outside\n'),
    changedNs: String(BigInt(Date.now()) * 1_000_000n),
    modifiedNs: '1',
    device: '1',
    inode: '1',
    contentHash: 'hash',
  } as unknown as ImportedFile;
  writes.rememberNewFile(file, { workspaceId: 'workspace', docId: 'note' });
  expect(writes.holds('note')).toBe(true);

  vi.setSystemTime(Date.now() - 3_600_000);

  expect(writes.delayFor(['note'], false)).toBe(2_000);
});
