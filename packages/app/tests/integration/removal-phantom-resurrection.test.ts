import './idb-preload';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  getMetrics,
  HocuspocusAuthRejection,
  parseAuthRejectionWire,
  resetMetrics,
} from '@inkeep/openknowledge-server';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { z } from 'zod';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { isDocumentListed } from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  createPageRequest,
  createTestServer,
  documentIdOf,
  fileActionsAt,
  movePathRequest,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
} from './test-harness';

async function pollUntilAsync(
  predicate: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await wait(intervalMs);
  }
  throw new Error(`pollUntilAsync timed out after ${timeoutMs}ms`);
}

async function providerAuthOutcome(
  server: TestServer,
  documentName: string,
  claim: { expectedDocumentId?: string; expectedDocLineageEpoch?: string } = {},
): Promise<HocuspocusAuthRejection | null> {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser', ...claim }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: documentName,
    document,
  });
  try {
    return await new Promise<HocuspocusAuthRejection | null>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no authentication outcome for ${documentName} within 8s`)),
        8000,
      );
      provider.on('synced', () => {
        clearTimeout(timer);
        resolve(null);
      });
      provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
        clearTimeout(timer);
        const { kind, payload } = parseAuthRejectionWire(reason);
        if (kind === null) reject(new Error(`unrecognized rejection ${JSON.stringify(reason)}`));
        else resolve(new HocuspocusAuthRejection(kind, reason, payload));
      });
    });
  } finally {
    provider.destroy();
    document.destroy();
  }
}

async function runAuthGuard(
  server: TestServer,
  documentName: string,
): Promise<HocuspocusAuthRejection | null> {
  return providerAuthOutcome(server, documentName);
}

async function renamePath(port: number, fromPath: string, toPath: string) {
  return movePathRequest(port, { kind: 'file', fromPath, toPath });
}

async function renameFolder(port: number, fromPath: string, toPath: string) {
  const answer = await fileActionsAt(port).move({
    kind: 'folder',
    fromPath,
    toPath,
    includeMoved: true,
  });
  return {
    status: answer.status,
    body: z
      .object({
        moved: z.array(z.object({ fromPath: z.string(), file: z.object({ kind: z.string() }) })),
      })
      .parse(answer.body),
  };
}

async function deletePath(port: number, path: string, kind: 'file' | 'folder' = 'file') {
  return fileActionsAt(port).delete({ kind, path });
}

async function deleteForGood(server: TestServer, path: string) {
  const deleted = await fileActionsAt(server.port).delete({ kind: 'file', path, permanent: true });
  expect(deleted.status).toBe(200);
  await pollUntilAsync(async () => (await runAuthGuard(server, path)) === null, 20_000);
}

async function createPage(port: number, path: string) {
  const response = await createPageRequest(port, { path });
  return {
    status: response.status,
    body: z.object({ document: z.object({ path: z.string() }) }).parse(await response.json()),
  };
}

async function seedDoc(
  server: TestServer,
  documentPath: string,
  content = '# seed\n',
): Promise<void> {
  const filePath = join(server.contentDir, documentPath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
  await pollUntilAsync(() => isDocumentListed(server.port, documentPath), 8000);
}

async function writeMd(server: TestServer, documentPath: string, markdown: string): Promise<void> {
  const res = await agentWriteMdRequest(server.port, {
    documentPath,
    markdown,
    position: 'replace',
  });
  if (!res.ok) throw new Error(`agent-write-md failed for ${documentPath}: ${res.status}`);
}

async function pollUntilGuardSettled(
  server: TestServer,
  documentPath: string,
  expected: 'admit' | 'reject',
  timeoutMs = 5000,
): Promise<HocuspocusAuthRejection | null> {
  let last: HocuspocusAuthRejection | null = null;
  if (expected === 'reject')
    await pollUntilAsync(
      async () => !(await isDocumentListed(server.port, documentPath)),
      timeoutMs,
    );
  await pollUntilAsync(async () => {
    last = await runAuthGuard(server, documentPath);
    return expected === 'admit' ? last === null : last !== null;
  }, timeoutMs);
  return last;
}

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

beforeEach(() => {
  resetMetrics();
});

describe('removalRedirectGuard — auth-rejection mechanism', () => {
  test('QA-001: rename A → B rejects any reconnect to A and prevents resurrection', async () => {
    const fromName = `rename-${crypto.randomUUID()}.md`;
    const toName = `rename-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);

    const res = await renamePath(server.port, fromName, toName);
    expect(res.status).toBe(200);

    const rejection = await runAuthGuard(server, fromName);
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
    expect(parsed.kind).toBe('rename-redirect');
    expect(parsed.payload).toBe(toName);

    expect(existsSync(join(server.contentDir, fromName))).toBe(false);
    expect(existsSync(join(server.contentDir, toName))).toBe(true);
    expect(getMetrics().authRenameRedirectCount).toBeGreaterThanOrEqual(1);
    expect(getMetrics().authDocDeletedCount).toBe(0);
  }, 30_000);

  test('QA-002: delete A routes a connection to A through doc-deleted', async () => {
    const documentPath = `delete-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);

    const res = await deletePath(server.port, documentPath);
    expect(res.status).toBe(200);

    const rejection = await runAuthGuard(server, documentPath);
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
    expect(parsed.kind).toBe('doc-deleted');
    expect(parsed.payload).toBeUndefined();

    expect(existsSync(join(server.contentDir, documentPath))).toBe(false);
    expect(getMetrics().authDocDeletedCount).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test('a tab whose page is deleted for good while its connection is gone is told so, and its typing does not bring the page back', async () => {
    const documentPath = `erase-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);
    const url = `ws://127.0.0.1:${server.port}/collab`;
    const session = new CollaborationSession(url, new CollaborationLifecycle(), {
      websocket: { WebSocketPolyfill: WebSocket },
    });
    const pool = new ProviderPool(3, url, { session });
    onTestFinished(() => {
      pool.dispose();
      session.dispose();
    });
    const told = vi.fn();
    pool.setOnDocDeleted(told);
    await seedPoolServerInstanceId(server, pool);
    pool.open(documentPath);
    pool.setActive(documentPath);
    await pollUntil(() => pool.getActive()?.hasSynced === true, 10_000, 25, 'the page to open');

    session.websocket.disconnect();
    await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 25);
    pool.getActive()?.provider.document.getText('source').insert(0, 'Typed meanwhile.\n');
    await deleteForGood(server, documentPath);
    void session.websocket.connect();

    await pollUntil(() => told.mock.calls.length > 0, 10_000, 25, 'the tab to be told');
    expect(existsSync(join(server.contentDir, documentPath))).toBe(false);
    expect(await isDocumentListed(server.port, documentPath)).toBe(false);
  }, 60_000);

  test('a tab follows its moved page by the ID it names, also when another page had the old name since and was deleted for good', async () => {
    const fromName = `moved-${crypto.randomUUID()}.md`;
    const toName = `moved-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);
    const expectedDocumentId = await documentIdOf(server.port, fromName);
    await renamePath(server.port, fromName, toName);
    expect((await createPage(server.port, fromName)).status).toBe(201);
    await deleteForGood(server, fromName);

    const rejection = await providerAuthOutcome(server, fromName, { expectedDocumentId });

    expect(rejection).toMatchObject({ kind: 'rename-redirect', payload: toName });
  }, 60_000);

  test('the address of a page deleted for good is free for a window that only remembers the page', async () => {
    const documentPath = `erase-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);
    await deleteForGood(server, documentPath);

    const rejection = await providerAuthOutcome(server, documentPath, {
      expectedDocLineageEpoch: 'remembered',
    });

    expect(rejection?.kind).toBe('doc-lineage-mismatch');
  }, 60_000);

  test('QA-003: rename then create-page at OLD path admits (file-existence-first)', async () => {
    const fromName = `recreate-${crypto.randomUUID()}.md`;
    const toName = `recreate-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);
    await renamePath(server.port, fromName, toName);

    const created = await createPage(server.port, fromName);
    expect(created.status).toBe(201);
    expect(created.body.document.path).toBe(fromName);

    const rejection = await runAuthGuard(server, fromName);
    expect(rejection).toBeNull();
    expect(existsSync(join(server.contentDir, fromName))).toBe(true);
  }, 30_000);

  test('QA-004: delete then create-page at deleted path admits', async () => {
    const documentPath = `delete-recreate-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);
    await deletePath(server.port, documentPath);

    const created = await createPage(server.port, documentPath);
    expect(created.status).toBe(201);

    const rejection = await runAuthGuard(server, documentPath);
    expect(rejection).toBeNull();
    expect(existsSync(join(server.contentDir, documentPath))).toBe(true);
  }, 30_000);

  test('QA-005: chained renames A → B → C reject any reconnect to A (no resurrection)', async () => {
    const a = `chain-${crypto.randomUUID()}.md`;
    const b = `chain-${crypto.randomUUID()}.md`;
    const c = `chain-${crypto.randomUUID()}.md`;
    await seedDoc(server, a);

    expect((await renamePath(server.port, a, b)).status).toBe(200);
    expect((await renamePath(server.port, b, c)).status).toBe(200);

    const rejection = await runAuthGuard(server, a);
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
    expect(parsed.kind).toBe('rename-redirect');
    expect(parsed.payload).toBe(c);

    expect(existsSync(join(server.contentDir, a))).toBe(false);
    expect(existsSync(join(server.contentDir, b))).toBe(false);
    expect(existsSync(join(server.contentDir, c))).toBe(true);
  }, 30_000);

  test('QA-FOLDER: folder rename arms the cache for every descendant doc (no duplicate folder)', async () => {
    const fromFolder = `foods-${crypto.randomUUID()}`;
    const toFolder = `recipes-${crypto.randomUUID()}`;
    await writeMd(server, `${fromFolder}/apple.md`, '# Apple\n\nbody-apple\n');
    await writeMd(server, `${fromFolder}/sub/banana.md`, '# Banana\n\nbody-banana\n');

    const res = await renameFolder(server.port, fromFolder, toFolder);
    expect(res.status).toBe(200);
    expect(
      res.body.moved
        .filter((r) => r.file.kind === 'document')
        .map((r) => r.fromPath)
        .sort(),
    ).toEqual([`${fromFolder}/apple.md`, `${fromFolder}/sub/banana.md`]);

    expect(existsSync(join(server.contentDir, `${fromFolder}/apple.md`))).toBe(false);
    expect(readFileSync(join(server.contentDir, `${toFolder}/apple.md`), 'utf-8')).toContain(
      'body-apple',
    );
    expect(readFileSync(join(server.contentDir, `${toFolder}/sub/banana.md`), 'utf-8')).toContain(
      'body-banana',
    );

    for (const [oldName, newName] of [
      [`${fromFolder}/apple.md`, `${toFolder}/apple.md`],
      [`${fromFolder}/sub/banana.md`, `${toFolder}/sub/banana.md`],
    ]) {
      const rejection = await runAuthGuard(server, oldName);
      expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
      const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
      expect(parsed.kind).toBe('rename-redirect');
      expect(parsed.payload).toBe(newName);
    }
  }, 30_000);

  test('the system document bypasses the removal guard', async () => {
    expect(await runAuthGuard(server, '__system__')).toBeNull();
    expect(getMetrics().authRenameRedirectCount).toBe(0);
    expect(getMetrics().authDocDeletedCount).toBe(0);
  });
});

describe('RecentlyRemovedDocs — cache lifecycle', () => {
  test('QA-008 spine populate: rename via /v1 arms the cache as renamed', async () => {
    const fromName = `spine-${crypto.randomUUID()}.md`;
    const toName = `spine-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);
    await renamePath(server.port, fromName, toName);

    const rejection = await runAuthGuard(server, fromName);
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
    expect(parsed.kind).toBe('rename-redirect');
    expect(parsed.payload).toBe(toName);
  }, 30_000);

  test('peek-guard: watcher unpaired-delete after spine rename does not downgrade entry', async () => {
    const wins: Array<'rename-redirect' | 'doc-deleted'> = [];
    for (let i = 0; i < 10; i++) {
      const fromName = `peek-guard-${crypto.randomUUID()}.md`;
      const toName = `peek-guard-${crypto.randomUUID()}.md`;
      await seedDoc(server, fromName);
      await renamePath(server.port, fromName, toName);
      await wait(120);
      const rejection = await runAuthGuard(server, fromName);
      const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
      wins.push(parsed.kind as 'rename-redirect' | 'doc-deleted');
    }
    expect(wins.every((k) => k === 'rename-redirect')).toBe(true);
  }, 30_000);

  test('QA-009 handleDeletePath populate: cache holds deleted entry after /v1 deletion', async () => {
    const documentPath = `delete-populate-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);
    await deletePath(server.port, documentPath);

    const rejection = await runAuthGuard(server, documentPath);
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    expect(parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason).kind).toBe(
      'doc-deleted',
    );
  }, 30_000);

  test('QA-010 create-page invalidation: stale renamed entry dropped on recreate', async () => {
    const documentPath = `invalidate-${crypto.randomUUID()}.md`;
    const renamedTarget = `invalidate-${crypto.randomUUID()}`;
    await seedDoc(server, documentPath);
    await renamePath(server.port, documentPath, renamedTarget);

    expect(await runAuthGuard(server, documentPath)).toBeInstanceOf(HocuspocusAuthRejection);

    expect((await createPage(server.port, documentPath)).status).toBe(201);

    expect(await runAuthGuard(server, documentPath)).toBeNull();
  }, 30_000);

  test('QA-008 watcher rename: external fs.renameSync arms the cache via reconcile (any reject kind)', async () => {
    const fromName = `watch-rename-${crypto.randomUUID()}.md`;
    const toName = `watch-rename-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);

    renameSync(join(server.contentDir, fromName), join(server.contentDir, toName));

    const rejection = await pollUntilGuardSettled(server, fromName, 'reject');
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    const parsed = parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason);
    expect(['rename-redirect', 'doc-deleted']).toContain(parsed.kind);
    expect(existsSync(join(server.contentDir, fromName))).toBe(false);
    expect(existsSync(join(server.contentDir, toName))).toBe(true);
  }, 30_000);

  test('QA-009 watcher delete: external fs.unlinkSync arms the cache via reconcile', async () => {
    const documentPath = `watch-delete-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);

    unlinkSync(join(server.contentDir, documentPath));

    const rejection = await pollUntilGuardSettled(server, documentPath, 'reject');
    expect(parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason).kind).toBe(
      'doc-deleted',
    );
  }, 30_000);

  test('QA-010 watcher add invalidation: external write at a stale name clears the entry', async () => {
    const documentPath = `watch-add-${crypto.randomUUID()}.md`;
    const successor = `watch-add-${crypto.randomUUID()}`;
    await seedDoc(server, documentPath);
    await renamePath(server.port, documentPath, successor);

    expect(await runAuthGuard(server, documentPath)).toBeInstanceOf(HocuspocusAuthRejection);

    writeFileSync(join(server.contentDir, documentPath), '# resurrected\n', 'utf-8');

    await pollUntilGuardSettled(server, documentPath, 'admit');
  }, 30_000);

  test('QA-011 sidebar handleDelete IDB-clear: server-side round-trip prevents resurrection', async () => {
    const documentPath = `sidebar-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);

    expect((await deletePath(server.port, documentPath)).status).toBe(200);

    const rejection = await runAuthGuard(server, documentPath);
    expect(rejection).toBeInstanceOf(HocuspocusAuthRejection);
    expect(parseAuthRejectionWire((rejection as HocuspocusAuthRejection).reason).kind).toBe(
      'doc-deleted',
    );
    expect(existsSync(join(server.contentDir, documentPath))).toBe(false);
  }, 30_000);

  test("active-tab end-to-end: server-side rename of an open doc fires authenticationFailed with 'rename-redirect:<newDocumentPath>'", async () => {
    const fromName = `active-tab-${crypto.randomUUID()}.md`;
    const toName = `active-tab-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);

    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `ws://127.0.0.1:${server.port}/collab`,
      name: fromName,
      document: doc,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('initial sync timed out')), 8000);
        provider.on('synced', () => {
          clearTimeout(timer);
          resolve();
        });
      });

      let closed = false;
      provider.on('close', () => {
        closed = true;
      });

      const rejectionPromise = new Promise<{ reason: string }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('authenticationFailed did not fire within 10s')),
          10_000,
        );
        provider.on('authenticationFailed', (payload: { reason: string }) => {
          clearTimeout(timer);
          resolve(payload);
        });
      });

      expect((await renamePath(server.port, fromName, toName)).status).toBe(200);

      await pollUntilAsync(async () => closed, 10_000);
      await provider.sendToken();

      const failed = await rejectionPromise;
      const parsed = parseAuthRejectionWire(failed.reason);
      expect(parsed.kind).toBe('rename-redirect');
      expect(parsed.payload).toBe(toName);
    } finally {
      provider.destroy();
    }
  }, 30_000);

  test("active-tab end-to-end: server-side delete of an open doc fires authenticationFailed with 'doc-deleted'", async () => {
    const documentPath = `active-tab-del-${crypto.randomUUID()}.md`;
    await seedDoc(server, documentPath);

    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `ws://127.0.0.1:${server.port}/collab`,
      name: documentPath,
      document: doc,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('initial sync timed out')), 8000);
        provider.on('synced', () => {
          clearTimeout(timer);
          resolve();
        });
      });

      provider.on('close', () => {
        void provider.sendToken();
      });

      const rejectionPromise = new Promise<{ reason: string }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('authenticationFailed did not fire within 10s')),
          10_000,
        );
        provider.on('authenticationFailed', (payload: { reason: string }) => {
          clearTimeout(timer);
          resolve(payload);
        });
      });

      expect((await deletePath(server.port, documentPath)).status).toBe(200);

      const failed = await rejectionPromise;
      const parsed = parseAuthRejectionWire(failed.reason);
      expect(parsed.kind).toBe('doc-deleted');
      expect(parsed.payload).toBeUndefined();
    } finally {
      provider.destroy();
    }
  }, 30_000);

  test('renaming a page leaves admission of the system document alone', async () => {
    const fromName = `coexist-${crypto.randomUUID()}.md`;
    const toName = `coexist-${crypto.randomUUID()}.md`;
    await seedDoc(server, fromName);
    await renamePath(server.port, fromName, toName);

    expect(await runAuthGuard(server, fromName)).toBeInstanceOf(HocuspocusAuthRejection);
    expect(await runAuthGuard(server, '__system__')).toBeNull();
  }, 30_000);
});
