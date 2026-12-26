import './idb-preload';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, test } from 'vitest';
import { captureStateVector, computeUnsyncedUpdate } from '../../src/editor/client-persistence';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  createRestartableServer,
  pollUntil,
  seedPoolServerInstanceId,
  withServerRestart,
} from './test-harness';

const SEED_MD = `# Seed Heading

Base paragraph.
`;

const cleanups: Array<() => Promise<void> | void> = [];

function openWithStoredCopy(pool: ProviderPool, timeoutMs: number): Promise<void> {
  return pollUntil(
    () => {
      const entry = pool.getActive();
      return entry?.provider.isSynced === true && entry.persistence !== null;
    },
    timeoutMs,
    50,
    'the page to sync and attach its stored copy',
  );
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
}, 30_000);

describe('T12: buffer-and-replay across server-instance-mismatch', () => {
  test('clean mismatch recycle: no unsynced delta, no duplication, server state becomes authoritative', async () => {
    let server = await createRestartableServer();
    cleanups.push(() => server.shutdown());

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());
    await seedPoolServerInstanceId(server, pool);

    writeFileSync(join(server.contentDir, 'test-doc.md'), SEED_MD, 'utf-8');
    pool.open('test-doc.md');
    pool.setActive('test-doc.md');
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);
    await wait(500);

    server = await withServerRestart(pool.session.websocket, () =>
      server.killAndRestartOnSamePort({ downtimeMs: 400 }),
    );
    cleanups.unshift(() => server.shutdown());
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);

    const afterRestart = readFileSync(join(server.contentDir, 'test-doc.md'), 'utf-8');
    expect((afterRestart.match(/# Seed Heading/g) ?? []).length).toBe(1);
    expect((afterRestart.match(/Base paragraph\./g) ?? []).length).toBe(1);

    const entry = pool.getActive();
    if (!entry) throw new Error('pool has no active entry after recycle');
    expect(entry.lastServerSyncedSV).toBeInstanceOf(Uint8Array);
  }, 30_000);

  test('mismatch recycle keeps the stored copy, and the reopened page loads it once', async () => {
    let server = await createRestartableServer();
    cleanups.push(() => server.shutdown());

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());
    await seedPoolServerInstanceId(server, pool);

    writeFileSync(join(server.contentDir, 'test-doc.md'), SEED_MD, 'utf-8');
    pool.open('test-doc.md');
    pool.setActive('test-doc.md');
    await openWithStoredCopy(pool, 10_000);

    const preRestartEntry = pool.getActive();
    if (!preRestartEntry?.persistence) throw new Error('expected pre-restart persistence');
    const preRestartPersistence = preRestartEntry.persistence;
    let clearDataCalled = false;
    const origClearData = preRestartPersistence.clearData.bind(preRestartPersistence);
    preRestartPersistence.clearData = async () => {
      clearDataCalled = true;
      return origClearData();
    };

    await wait(500);
    server = await withServerRestart(pool.session.websocket, () =>
      server.killAndRestartOnSamePort({ downtimeMs: 400 }),
    );
    cleanups.unshift(() => server.shutdown());
    await openWithStoredCopy(pool, 15_000);

    expect(clearDataCalled).toBe(false);

    const postRestartEntry = pool.getActive();
    if (!postRestartEntry?.persistence) throw new Error('expected post-restart persistence');
    expect(postRestartEntry.persistence).not.toBe(preRestartPersistence);
    expect(await postRestartEntry.persistence.whenSynced).toBe('loaded');
    expect(postRestartEntry.provider.document.getText('source').toString()).toBe(SEED_MD);
  }, 30_000);

  test('buffer-replay helpers are exported from client-persistence module', () => {
    expect(typeof captureStateVector).toBe('function');
    expect(typeof computeUnsyncedUpdate).toBe('function');
  });
});
