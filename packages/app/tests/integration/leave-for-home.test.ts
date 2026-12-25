import './idb-preload';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { homeNavigation, refusesToSave } from '../../src/editor/device-brain.test-helper';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import {
  createTestClient,
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;
const windows: ProviderPool[] = [];

afterEach(async () => {
  for (const pool of windows.splice(0)) pool.dispose();
  await server?.cleanup();
  server = undefined;
});

test('Home waits until the server has a deletion kept when the connection was lost, and it comes back once', async () => {
  const live = await createTestServer();
  server = live;
  const documentPath = `${randomUUID()}.md`;
  const peer = await createTestClient(live.port, documentPath);
  peer.ytext.insert(0, 'Obsolete text\n');
  const serverText = () =>
    live.hocuspocus.documents.get(documentPath)?.getText('source').toString();
  await pollUntil(() => serverText() === 'Obsolete text\n');

  const brainId = randomUUID();
  const openWindow = async (options = {}) => {
    const pool = new ProviderPool(3, `${live.wsUrl}/collab`, {
      storageScope: localBrainScope(brainId),
      ...options,
    });
    windows.push(pool);
    await seedPoolServerInstanceId(live, pool);
    const page = pool.open(documentPath);
    if (page?.kind !== 'active') throw new Error('Expected an open page');
    pool.setActive(documentPath);
    const source = page.provider.document.getText('source');
    return { pool, page, source, leave: () => pool.dispose() };
  };
  const synced = ({ page }: Awaited<ReturnType<typeof openWindow>>) =>
    pollUntil(() => page.provider.isSynced && page.provider.unsyncedChanges === 0, 10_000, 20);

  const offline = await openWindow({ persistenceFactory: refusesToSave });
  await synced(offline);
  expect(offline.source.toString()).toBe('Obsolete text\n');
  offline.pool.session.websocket.disconnect();
  offline.source.delete(0, offline.source.length);
  await offline.pool.keepUnsentEditsForNextServer();
  offline.leave();
  expect(serverText()).toBe('Obsolete text\n');

  const shown = await openWindow();
  const { goHome, notice } = homeNavigation(brainId, shown);
  expect(await goHome()).toBe('the brain');
  expect(notice()).toBe('Waiting to sync');
  await pollUntil(() => notice() === null, 10_000, 20, 'the notice to go once the server has it');
  expect(serverText()?.trim()).toBe('');
  expect(await goHome()).toBe('Home');

  const reopened = await openWindow();
  await synced(reopened);
  expect(reopened.source.toString().trim()).toBe('');
  expect(peer.ytext.toString().trim()).toBe('');
});
