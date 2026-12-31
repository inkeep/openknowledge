import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  FolderSyncAssetPublicationOperation,
  FolderSyncBatch,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import { CustodyStore } from '../custody-store.ts';
import { AssetAdmissionRefused, DocumentAdmissionRefused } from '../failure-classes.ts';
import { createDaemonLogger } from '../logger.ts';
import { createFolderSyncApi, type FolderSyncApi } from './api.ts';
import { FolderSyncExecutor } from './executor.ts';

type AppliedOutcome = Extract<
  Extract<FolderSyncBatch, { kind: 'detailed' }>['operations'][number],
  { kind: 'applied' }
>;

const errors = [
  new DocumentAdmissionRefused(),
  new AssetAdmissionRefused(),
  Object.assign(new Error('policy unavailable'), { code: 'EIO' }),
];
for (const timing of ['before-send', 'request'] as const) {
  test.each(errors)(
    `executor preserves admission failure at ${timing} ($name) without any HTTP request`,
    async (refusal) => {
      const root = mkdtempSync(join(tmpdir(), 'ok-executor-admission-'));
      const custody = CustodyStore.open(join(root, 'custody.db'));
      const logger = createDaemonLogger('executor-admission', { level: 'silent' });
      const gate = BindingSafetyGate.load({
        store: custody.safetyFor('workspace'),
        folder: root,
        identity: {
          workspaceId: 'workspace',
          principalId: 'person',
          serverUrl: 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111',
        },
        logger,
      });
      try {
        gate.finishChecking();
        const journal = custody.folderSyncJournalFor('workspace');
        const digest = `sha256:${'a'.repeat(64)}`;
        const operation: FolderSyncAssetPublicationOperation = {
          kind: 'asset_create',
          operationId: 'upload-1',
          dependsOn: [],
          guards: [],
          path: 'one.png',
          effects: { createsFolders: [] },
          destination: {
            resource: { kind: 'path', path: 'one.png', parent: { kind: 'root' } },
            predicate: 'absent',
            expected: { kind: 'snapshot', version: 'ofs1.absent' },
          },
          content: { digest, length: 1, contentType: 'image/png' },
        };
        const batch = journal.createBatch({
          origin: 'automatic',
          reviewId: 'automatic',
          reviewRevision: 0,
          safetyGeneration: gate.generation,
          policyVersion: 1,
          identity: {
            bindingId: '11111111-1111-4111-8111-111111111111',
            incarnationId: '22222222-2222-4222-8222-222222222222',
          },
          manifestHash: digest,
          operations: [{ operation, operationHash: digest, sourcePath: 'one.png' }],
        });
        journal.markRegistered(batch.batchKey, '33333333-3333-4333-8333-333333333333', 1);
        let sent = 0;
        const api = createFolderSyncApi(
          'https://cloud.test/projects/11111111-1111-4111-8111-111111111111',
          {
            fetch: async () => {
              sent++;
              return new Response(null, { status: 503 });
            },
          },
        );
        const executor = new FolderSyncExecutor({ api, journal, logger, sleep: async () => {} });
        let checks = 0;
        await expect(
          executor.run(batch.batchKey, {
            admit: () => gate.require('asset-publication'),
            content: async () => ({ kind: 'none' }),
            assertAdmitted: () => {
              if (++checks === (timing === 'before-send' ? 1 : 2)) throw refusal;
            },
          }),
        ).rejects.toBe(refusal);
        expect(sent).toBe(0);
        if (timing === 'before-send')
          expect(journal.readBatch(batch.batchKey)?.operations[0]?.remote).toBe('unsent');
      } finally {
        gate.dispose();
        custody.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
}

test('executor runs a multi-operation batch without rereading the whole batch after every operation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-executor-linear-'));
  const custody = CustodyStore.open(join(root, 'custody.db'));
  const logger = createDaemonLogger('executor-linear', { level: 'silent' });
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor('workspace'),
    folder: root,
    identity: {
      workspaceId: 'workspace',
      principalId: 'person',
      serverUrl: 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111',
    },
    logger,
  });
  try {
    gate.finishChecking();
    const journal = custody.folderSyncJournalFor('workspace');
    const digest = `sha256:${'a'.repeat(64)}`;
    const ops = Array.from({ length: 12 }, (_, i) => {
      const operation: FolderSyncAssetPublicationOperation = {
        kind: 'asset_create',
        operationId: `upload-${i}`,
        dependsOn: [],
        guards: [],
        path: `assets/img-${i}.png`,
        effects: { createsFolders: [] },
        destination: {
          resource: { kind: 'path', path: `assets/img-${i}.png`, parent: { kind: 'root' } },
          predicate: 'absent',
          expected: { kind: 'snapshot', version: 'ofs1.absent' },
        },
        content: { digest, length: 1, contentType: 'image/png' },
      };
      return { operation, operationHash: digest, sourcePath: `assets/img-${i}.png` };
    });
    const batch = journal.createBatch({
      origin: 'automatic',
      reviewId: 'automatic',
      reviewRevision: 0,
      safetyGeneration: gate.generation,
      policyVersion: 1,
      identity: {
        bindingId: '11111111-1111-4111-8111-111111111111',
        incarnationId: '22222222-2222-4222-8222-222222222222',
      },
      manifestHash: digest,
      operations: ops,
    });
    journal.markRegistered(batch.batchKey, '33333333-3333-4333-8333-333333333333', 1);
    let readCount = 0;
    const origRead = journal.readBatch.bind(journal);
    journal.readBatch = (key) => {
      readCount++;
      return origRead(key);
    };
    const executed: AppliedOutcome[] = [];
    const api: FolderSyncApi = {
      ...createFolderSyncApi('https://cloud.test/projects/11111111-1111-4111-8111-111111111111'),
      async execute(_identity, _batchId, operationId, operationHash) {
        const index = executed.length;
        const item = {
          kind: 'asset' as const,
          itemId: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
        };
        const outcome: AppliedOutcome = {
          kind: 'applied',
          operationId,
          operationKind: 'asset_create',
          operationHash,
          cleanup: 'none',
          receipt: {
            item,
            result: {
              state: 'present',
              path: `assets/img-${index}.png`,
              version: `ofs1.v${index}`,
            },
            produced: [{ resource: item, version: `ofs1.v${index}` }],
            commitId: `commit-${index}`,
          },
        };
        executed.push(outcome);
        return outcome;
      },
      async getBatch(identity, id) {
        return {
          ...identity,
          id,
          sequence: 1,
          manifestHash: digest,
          kind: 'detailed',
          status: 'completed',
          reviewId: 'automatic',
          operations: executed,
        };
      },
    };
    const executor = new FolderSyncExecutor({ api, journal, logger, sleep: async () => {} });
    const result = await executor.run(batch.batchKey, {
      admit: () => gate.require('asset-publication'),
      content: async () => ({ kind: 'none' }),
    });
    expect(executed.map(({ operationId }) => operationId)).toEqual(
      ops.map(({ operation }) => operation.operationId),
    );
    expect(result.kind).toBe('completed');
    expect(result.batch.state).toBe('terminal');
    expect(result.batch.operations.every((op) => op.remote === 'applied')).toBe(true);
    expect(readCount).toBeLessThan(ops.length);
  } finally {
    gate.dispose();
    custody.close();
    rmSync(root, { recursive: true, force: true });
  }
});
