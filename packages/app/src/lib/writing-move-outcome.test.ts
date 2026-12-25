import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { writeAccountBoundCopy } from '@/editor/account-bound-copy-io';
import * as actualRecovery from '@/editor/recovered-edits-preservation';
import {
  cloudBrainScope,
  installWebStorageInNode,
  TEST_CLOUD_BRAIN_ID,
  TEST_CLOUD_SERVER,
} from '@/editor/stored-names.test-helper';
import {
  markPendingBrainFailed,
  noteCopyDelivered,
  notePendingWriting,
  noteWritingCarryFailed,
  readPendingBrains,
  recordAcceptedBrain,
} from './pending-brain-record';
import { pendingWritingCopyKey } from './pending-brain-record-state';
import {
  moveFailedWritingInto,
  PendingWritingPartlyMovedError,
  PendingWritingSourceNotClearedError,
  PendingWritingTargetOccupiedError,
  PendingWritingUnreadableError,
  pendingWritingFiles,
} from './pending-brain-recovery';
import {
  runWritingMove,
  type WritingMoveFailure,
  writingMoveFailureOf,
} from './writing-move-outcome';

async function importRefused(
  status: number,
  code: string,
  data?: Record<string, unknown>,
): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () => Response.json({ code, message: 'Refused.', data }, { status }),
  });
  return client.brains.files.import({ brainId: 'b1', path: 'untitled.md', base64: 'YQ==' }).then(
    () => expect.unreachable('the import resolved'),
    (error: unknown) => error,
  );
}

describe('why setup writing could not be moved', () => {
  test.each<[string, WritingMoveFailure, number, string, Record<string, unknown>?]>([
    ['every free name is taken', 'name-taken', 409, 'DOCUMENT_ALREADY_EXISTS'],
    [
      'a name differs only in letter case',
      'name-taken',
      409,
      'NAME_COLLISION',
      { clashesWith: 'Untitled.md' },
    ],
    ['too many uploads are running', 'busy', 409, 'CONCURRENT_OPERATION'],
    ['too many requests were sent', 'busy', 429, 'TOO_MANY_REQUESTS'],
    ['the writing is too large', 'too-large', 413, 'PAYLOAD_TOO_LARGE'],
    ['the brain is out of storage', 'out-of-storage', 507, 'STORAGE_LIMIT_REACHED'],
    ['the storage quota is used up', 'out-of-storage', 507, 'STORAGE_FULL'],
    ['the brain is full', 'out-of-storage', 507, 'INSUFFICIENT_STORAGE'],
    ['this account cannot write to the brain', 'refused', 403, 'FORBIDDEN'],
    ['the brain is briefly unavailable', 'transient', 503, 'SERVICE_UNAVAILABLE'],
    ['a gateway gave up waiting', 'transient', 504, 'GATEWAY_TIMEOUT'],
    [
      'of a 507 under a code this build does not know, which may have applied',
      'transient',
      507,
      'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
    ],
  ])('an import refused because %s reads as %s', async (_name, failure, status, code, data) => {
    expect(writingMoveFailureOf(await importRefused(status, code, data))).toBe(failure);
  });

  test('a page the brain made again already holds with other writing is a name taken', () => {
    expect(writingMoveFailureOf(new PendingWritingTargetOccupiedError('b2', ['untitled']))).toBe(
      'name-taken',
    );
  });

  test('a dropped connection is transient', () => {
    expect(writingMoveFailureOf(new TypeError('Failed to fetch'))).toBe('transient');
  });
});

async function writingKeptWhileItsReaderCannotLoad(saved: readonly string[]) {
  const target = { brainId: 'b2', workspaceAlias: 'team', alias: 'new', name: 'New' };
  const send = vi.fn<typeof fetch>();
  const client = createPublicApiClient({
    connection: { connectionType: 'browser' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: send,
  });
  installWebStorageInNode();
  vi.stubGlobal('window', { okDesktop: { config: { cloudServer: TEST_CLOUD_SERVER } } });
  const reader = { loads: 0 };
  vi.doMock(import('@/editor/recovered-edits-preservation'), () => {
    reader.loads += 1;
    if (reader.loads === 1) throw new TypeError('Failed to fetch dynamically imported module');
    return { ...actualRecovery };
  });
  onTestFinished(() => {
    vi.doUnmock('@/editor/recovered-edits-preservation');
    vi.unstubAllGlobals();
  });
  const accountId = crypto.randomUUID();
  const brainId = TEST_CLOUD_BRAIN_ID;
  recordAcceptedBrain(accountId, {
    brainId,
    workspaceAlias: 'team',
    workspaceId: 'w1',
    name: 'Old',
    alias: 'old',
    description: '',
    createdAt: 1000,
    audience: 'team',
  });
  notePendingWriting(accountId, brainId, 2000);
  markPendingBrainFailed(accountId, brainId, 'setup-failed');
  noteWritingCarryFailed(accountId, brainId, target);
  const draft = new Y.Doc();
  draft.getText('source').insert(0, '# Launch');
  for (const documentPath of saved) {
    const copy = {
      accountId,
      storageScope: cloudBrainScope(accountId),
      branch: 'main',
      documentPath,
    };
    await writeAccountBoundCopy(copy, Y.encodeStateAsUpdate(draft));
    if (documentPath === 'sent.md')
      noteCopyDelivered(
        accountId,
        brainId,
        target.brainId,
        pendingWritingCopyKey(copy),
        'sent-1.md',
      );
  }
  draft.destroy();
  return {
    move: () => runWritingMove(() => moveFailedWritingInto(accountId, brainId, target, client)),
    keptFiles: () => pendingWritingFiles(accountId, brainId),
    record: () => readPendingBrains(accountId),
    reader,
    send,
  };
}

describe('the outcome of moving setup writing', () => {
  test('writing that has all arrived is moved without loading the Markdown reader', async () => {
    const kept = await writingKeptWhileItsReaderCannotLoad(['sent.md']);

    expect(await kept.move()).toEqual({ kind: 'moved', pages: ['sent-1.md'] });
    expect(kept.reader.loads).toBe(0);
    expect(kept.record()).toEqual([]);
    expect(await kept.keptFiles()).toEqual([]);
    expect(kept.send).not.toHaveBeenCalled();
  });

  test('when the Markdown reader cannot load, the page still to send stays on this device', async () => {
    const kept = await writingKeptWhileItsReaderCannotLoad(['sent.md', 'launch.md']);

    expect(await kept.move()).toEqual({
      kind: 'partly-moved',
      pages: ['sent-1.md'],
      failure: 'reload-required',
    });
    expect(kept.send).not.toHaveBeenCalled();
    expect(await kept.keptFiles()).toContainEqual({
      documentPath: 'launch.md',
      markdown: '# Launch',
    });
  });

  test.each([
    {
      stop: 'a connection dropped before any arrived',
      error: new PendingWritingPartlyMovedError('b1', [], new TypeError('offline')),
      outcome: { kind: 'not-moved', failure: 'transient' },
    },
    {
      stop: 'an unreadable copy after a page arrived',
      error: new PendingWritingUnreadableError('b1', ['beta'], ['alpha']),
      outcome: { kind: 'partly-moved', pages: ['alpha'], failure: 'unreadable' },
    },
    {
      stop: 'a clean-up that failed after all arrived',
      error: new PendingWritingSourceNotClearedError('b1', ['untitled'], new Error()),
      outcome: { kind: 'old-copy-kept', pages: ['untitled'] },
    },
  ])('$stop is reported as $outcome.kind', async ({ error, outcome }) => {
    expect(await runWritingMove(() => Promise.reject(error))).toEqual(outcome);
  });
});
