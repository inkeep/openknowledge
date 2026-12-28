import assert from 'node:assert/strict';
import { agentPresenceKey, bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import {
  type FrontmatterEdit,
  frontmatterEditOf,
  takeBackFrontmatterEdit,
} from '@inkeep/openknowledge-core/bridge';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentUndo,
  agentWriteMd,
  agentWriteMdSession,
  agentWriteSession,
  assertBridgeInvariant,
  createTestClient,
  createTestServer,
  frontmatterPatchRequest,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function person(documentPath: string) {
  const client = await createTestClient(server.port, documentPath);
  const properties = bindFrontmatterDoc(client.provider);
  const edits: FrontmatterEdit[] = [];
  client.doc.on('afterTransaction', (transaction) => {
    const edit = transaction.local ? frontmatterEditOf(transaction) : undefined;
    if (edit !== undefined) edits.push(edit);
  });
  onTestFinished(async () => {
    properties.dispose();
    await client.cleanup();
  });
  return { client, properties, edits };
}

async function everyoneReads(clients: readonly TestClient[], source: string): Promise<void> {
  await expect
    .poll(() => clients.map(({ ytext }) => ytext.toString()), { timeout: 10_000 })
    .toEqual(clients.map(() => source));
  for (const { ytext, fragment } of clients) assertBridgeInvariant(ytext, fragment);
}

test('taking back my property edit keeps what another person changed since, for both, and Redo does it again', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const start = '---\ntitle: Trip\nstatus: draft\nowner: Ana\n---\nMeeting notes\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const them = await person(documentPath);
  const both = [me.client, them.client];
  await everyoneReads(both, start);

  me.properties.patch({ status: null });
  await everyoneReads(both, '---\ntitle: Trip\nowner: Ana\n---\nMeeting notes\n');
  them.properties.patch({ title: 'Hike' });
  const changed = '---\ntitle: Hike\nowner: Ana\n---\nMeeting notes\n';
  await everyoneReads(both, changed);

  takeBackFrontmatterEdit(me.client.ytext, me.edits[0], 'undo');
  await everyoneReads(both, '---\ntitle: Hike\nstatus: draft\nowner: Ana\n---\nMeeting notes\n');

  takeBackFrontmatterEdit(me.client.ytext, me.edits[1], 'redo');
  await everyoneReads(both, changed);
});

test('undoing a tool edit keeps the neighbouring property edited in the panel', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const start = '---\nseason: spring\ncolour: gold\n---\nGarden\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const them = await person(documentPath);
  const both = [me.client, them.client];
  await everyoneReads(both, start);

  const response = await frontmatterPatchRequest(server, documentPath, { set: { colour: 'blue' } });
  expect(response.status).toBe(200);
  const sessionId = await agentWriteSession(response);
  const painted = start.replace('gold', 'blue');
  await everyoneReads(both, painted);
  expect(me.properties.patch({ season: 'summer' }).ok).toBe(true);
  await everyoneReads(both, painted.replace('spring', 'summer'));

  await agentUndo(server, { documentPath, sessionId, steps: 1 });
  await everyoneReads(both, start.replace('spring', 'summer'));
  takeBackFrontmatterEdit(me.client.ytext, me.edits[0], 'undo');
  await everyoneReads(both, start);
});

test.each([
  { name: 'first property', start: 'Garden\n', restored: '' },
  { name: 'only value', start: '---\ncolour: gold\n---\n\nGarden\n', restored: 'colour: gold\n' },
])(
  'undoing a tool edit to the $name keeps a later addition in the panel',
  async ({ start, restored }) => {
    const documentPath = `property-undo-${crypto.randomUUID()}.md`;
    await agentWriteMd(server, start, { documentPath, position: 'replace' });
    const me = await person(documentPath);
    const them = await person(documentPath);
    const both = [me.client, them.client];
    await everyoneReads(both, start);

    const response = await frontmatterPatchRequest(server, documentPath, {
      set: { colour: 'blue' },
    });
    expect(response.status).toBe(200);
    const sessionId = await agentWriteSession(response);
    await everyoneReads(both, '---\ncolour: blue\n---\n\nGarden\n');
    expect(me.properties.patch({ season: 'summer' }).ok).toBe(true);
    await everyoneReads(both, '---\ncolour: blue\nseason: summer\n---\n\nGarden\n');

    await agentUndo(server, { documentPath, sessionId, steps: 1 });
    await everyoneReads(both, `---\n${restored}season: summer\n---\n\nGarden\n`);
  },
);

test('undoing a move and then a tool edit puts each property back once', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const start = '---\ngarden: north\nseason: spring\ncolour: gold\n---\nGarden\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const them = await person(documentPath);
  const both = [me.client, them.client];
  await everyoneReads(both, start);

  const response = await frontmatterPatchRequest(server, documentPath, { set: { colour: 'blue' } });
  expect(response.status).toBe(200);
  const sessionId = await agentWriteSession(response);
  const painted = start.replace('gold', 'blue');
  await everyoneReads(both, painted);
  expect(me.properties.reorder(['garden', 'colour', 'season']).ok).toBe(true);
  await everyoneReads(both, '---\ngarden: north\ncolour: blue\nseason: spring\n---\nGarden\n');

  takeBackFrontmatterEdit(me.client.ytext, me.edits[0], 'undo');
  await everyoneReads(both, painted);
  await agentUndo(server, { documentPath, sessionId, steps: 1 });
  await everyoneReads(both, start);
});

test('undoing the panel addition and then the first tool property restores the original first line', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  await agentWriteMd(server, 'Garden\n', { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const them = await person(documentPath);
  const both = [me.client, them.client];
  const response = await frontmatterPatchRequest(server, documentPath, {
    set: { season: 'spring' },
  });
  const sessionId = await agentWriteSession(response);
  const first = '---\nseason: spring\n---\n\nGarden\n';
  await everyoneReads(both, first);
  expect(me.properties.patch({ colour: 'gold' }).ok).toBe(true);
  await everyoneReads(both, '---\nseason: spring\ncolour: gold\n---\n\nGarden\n');
  takeBackFrontmatterEdit(me.client.ytext, me.edits[0], 'undo');
  await everyoneReads(both, first);
  await agentUndo(server, { documentPath, sessionId, steps: 1 });
  await everyoneReads(both, 'Garden\n');
});

test.each(['body', 'property'])(
  'Undoing a tool property change and a second %s edit keeps the addition between them',
  async (kind) => {
    const documentPath = `property-undo-${crypto.randomUUID()}.md`;
    const start = '---\nseason: spring\n---\nGarden\n';
    await agentWriteMd(server, start, { documentPath, position: 'replace' });
    const me = await person(documentPath);
    const agentId = 'garden-planner';
    const response = await frontmatterPatchRequest(
      server,
      documentPath,
      { set: { season: 'fall' } },
      { agentId },
    );
    const sessionId = await agentWriteSession(response);
    await everyoneReads([me.client], start.replace('spring', 'fall'));
    expect(me.properties.patch({ colour: 'gold' }).ok).toBe(true);
    const them = await person(documentPath);
    const current = '---\nseason: fall\ncolour: gold\n---\nGarden\n';
    await everyoneReads([them.client, me.client], current);
    if (kind === 'body') {
      await agentWriteMd(server, 'Water the plants.\n', {
        documentPath,
        agentId,
        position: 'append',
      });
      await everyoneReads([me.client, them.client], `${current}\nWater the plants.\n`);
    } else {
      const added = await frontmatterPatchRequest(
        server,
        documentPath,
        { set: { time: 'morning' } },
        { agentId },
      );
      expect(added.ok).toBe(true);
      await everyoneReads([me.client, them.client], current.replace('gold', 'gold\ntime: morning'));
    }
    await agentUndo(server, { documentPath, sessionId, steps: 'all' });
    await everyoneReads([me.client, them.client], current.replace('fall', 'spring'));
  },
);

test('Undo all removes the original property lines of a tool replacement', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const agentId = 'trip-planner';
  const start = 'Original plan\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const replacement = '---\nseason: spring\ncolour: gold\n---\nGarden\n';
  await agentWriteMd(server, replacement, { documentPath, agentId, position: 'replace' });
  await everyoneReads([me.client], replacement);
  const response = await frontmatterPatchRequest(
    server,
    documentPath,
    { set: { colour: 'blue' } },
    { agentId },
  );
  const sessionId = await agentWriteSession(response);
  await everyoneReads([me.client], replacement.replace('gold', 'blue'));
  await agentUndo(server, { documentPath, sessionId, steps: 'all' });
  await everyoneReads([me.client], start);
});

test('a line typed before the closing fence stays inside during a tool edit of the only property', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const start = '---\nowner: Ana\n---\nPlan\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  await everyoneReads([me.client], start);
  const offline = new Y.Doc();
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(me.client.doc));
  offline.getText('source').insert(start.lastIndexOf('---'), 'status: ready\n');
  const response = await frontmatterPatchRequest(server, documentPath, { set: { owner: 'Bo' } });
  const sessionId = await agentWriteSession(response);
  await everyoneReads([me.client], start.replace('Ana', 'Bo'));
  Y.applyUpdate(me.client.doc, Y.encodeStateAsUpdate(offline));
  const them = await person(documentPath);
  const both = [me.client, them.client];
  const typed = '---\nowner: Bo\nstatus: ready\n---\nPlan\n';
  await everyoneReads(both, typed);
  await agentUndo(server, { documentPath, sessionId, steps: 1 });
  await everyoneReads(both, typed.replace('Bo', 'Ana'));
});

test.each([
  { written: 'Garden\n', kept: 'season: summer\n' },
  {
    written: '---\nseason: spring\ncolour: gold\n---\nGarden\n',
    kept: 'season: summer\ncolour: gold\n',
  },
])(
  'undoing a replacement keeps the panel edit above the old body ($written)',
  async ({ written, kept }) => {
    const documentPath = `property-undo-${crypto.randomUUID()}.md`;
    await agentWriteMd(server, 'Plan\n', { documentPath, position: 'replace' });
    const me = await person(documentPath);
    const them = await person(documentPath);
    const both = [me.client, them.client];
    const sessionId = await agentWriteMdSession(server, written, {
      documentPath,
      agentId: 'planner',
      position: 'replace',
    });
    await everyoneReads(both, written);
    expect(me.properties.patch({ season: 'summer' }).ok).toBe(true);
    await everyoneReads(both, `---\n${kept}---\nGarden\n`);
    await agentUndo(server, { documentPath, sessionId, steps: 1 });
    await everyoneReads(both, `---\n${kept}---\nPlan\n`);
  },
);

test('Undo all keeps the remaining properties fenced after a person removes a line between steps and Undo', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const agentId = 'planner';
  await agentWriteMd(server, 'Plan\n', { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const them = await person(documentPath);
  const both = [me.client, them.client];
  const written = '---\nseason: spring\ncolour: gold\nowner: Ana\n---\nGarden\n';
  const sessionId = await agentWriteMdSession(server, written, {
    documentPath,
    agentId,
    position: 'replace',
  });
  await everyoneReads(both, written);
  const session = server.sessionManager.getLiveSession(documentPath, agentPresenceKey(sessionId));
  assert(session);
  session.um.stopCapturing();
  const response = await frontmatterPatchRequest(
    server,
    documentPath,
    { set: { colour: 'blue' } },
    { agentId },
  );
  expect(response.ok).toBe(true);
  await everyoneReads(both, written.replace('gold', 'blue'));
  me.client.ytext.delete(4, 'season: spring\n'.length);
  await everyoneReads(both, '---\ncolour: blue\nowner: Ana\n---\nGarden\n');
  await agentUndo(server, { documentPath, sessionId, steps: 'all' });
  await everyoneReads(both, '---\ncolour: gold\nowner: Ana\n---\nPlan\n');
});

test('one Undo takes back two property requests inside the capture window', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const start = '---\nseason: spring\ncolour: gold\n---\nPlan\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const agentId = 'planner';
  const first = await frontmatterPatchRequest(
    server,
    documentPath,
    { set: { season: 'summer' } },
    { agentId },
  );
  const sessionId = await agentWriteSession(first);
  const session = server.sessionManager.getLiveSession(documentPath, agentPresenceKey(sessionId));
  assert(session);
  session.um.captureTimeout = Number.POSITIVE_INFINITY;
  await everyoneReads([me.client], start.replace('spring', 'summer'));
  const second = await frontmatterPatchRequest(
    server,
    documentPath,
    { set: { colour: 'blue' } },
    { agentId },
  );
  expect(second.ok).toBe(true);
  await everyoneReads([me.client], start.replace('spring', 'summer').replace('gold', 'blue'));
  await agentUndo(server, { documentPath, sessionId, steps: 1 });
  await everyoneReads([me.client], start);
});
