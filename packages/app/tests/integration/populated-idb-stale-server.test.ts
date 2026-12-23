import './idb-preload';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { readRecoveredEdits } from '../../src/editor/recovered-edits';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { seedClientPersistenceState } from './renderer-harness.test-helper';
import {
  createRestartableServer,
  fetchDocumentContent,
  pollUntil,
  seedPoolServerInstanceId,
} from './test-harness';

const CURRENT_SERVER_MARKDOWN = `# Current Server Doc

Paragraph with unique marker T14-CURRENT.

[[current-sibling]]
`;

const STALE_MARKER = 'T14-STALE-FROM-PRIOR-SESSION';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe('T14: populated IDB meets stale server instance', () => {
  test("a stored copy of another page's history stays out of the page and is offered as a recovered copy", async () => {
    const server = await createRestartableServer();
    cleanups.push(() => server.shutdown());
    writeFileSync(join(server.contentDir, 'test-doc.md'), CURRENT_SERVER_MARKDOWN, 'utf-8');
    await expect
      .poll(async () => (await fetchDocumentContent(server.port, 'test-doc.md')).text(), {
        timeout: 5000,
      })
      .toContain('T14-CURRENT');

    const seedDoc = new Y.Doc();
    seedDoc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 't14-retired-lineage');
    seedDoc.getText('source').insert(0, STALE_MARKER);
    const staleBytes = Y.encodeStateAsUpdate(seedDoc);
    seedDoc.destroy();

    await seedClientPersistenceState('test-doc.md', [staleBytes]);

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());
    pool.setExpectedServerInstanceId('t14-stale-instance-id-mismatch-xyz');

    pool.open('test-doc.md');
    pool.setActive('test-doc.md');
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
    await seedPoolServerInstanceId(server, pool);

    await pollUntil(
      async () => {
        const edits = await readRecoveredEdits({
          namespace: null,
          storageScope: localBrainScope(),
        });
        const offered = edits.some(
          (edit) => edit.documentPath === 'test-doc.md' && edit.markdown.includes(STALE_MARKER),
        );
        const page = pool.getActive()?.provider;
        return offered && page?.isSynced === true && page.unsyncedChanges === 0;
      },
      15_000,
      50,
      'the other history to be offered as a recovered copy and the page to settle',
    );

    const entry = pool.getActive();
    if (!entry) throw new Error('pool has no active entry after mismatch-recycle');
    const clientText = entry.provider.document.getText('source').toString();

    expect((clientText.match(/T14-CURRENT/g) ?? []).length).toBe(1);
    expect((clientText.match(/\[\[current-sibling\]\]/g) ?? []).length).toBe(1);
    expect((clientText.match(new RegExp(STALE_MARKER, 'g')) ?? []).length).toBe(0);
  }, 30_000);
});
