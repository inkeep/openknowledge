import { assert, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { checkWords } from '../../../../test-support/kept-words.test-helper.ts';
import { composeAndWriteRawBody } from '../../../server/src/bridge-intake.ts';
import { withLiveAgentClientId } from '../../../server/src/storage/live-agent-client-id.ts';
import { startOfflinePrefetch } from '../../src/editor/offline-prefetch';
import {
  noteServerContentChanged,
  subscribeServerContentChanges,
} from '../../src/lib/server-content-changes';
import { openPage, pageEditor } from './word-edits.test-helper.ts';

const initial = 'orchard trail\n\nsilver river bends\n\nautumn leaves\n';

const stories = [
  { id: 9, disconnectSeconds: 2, action: 'type at the end', after: 'river' },
  { id: 15, disconnectSeconds: 2, action: 'bold silver', after: 'bends' },
  { id: 16, disconnectSeconds: 2, action: 'insert a paragraph', after: 'river' },
  { id: 17, disconnectSeconds: 12, action: 'type at the end', after: 'river' },
  { id: 23, disconnectSeconds: 12, action: 'bold silver', after: 'river' },
  { id: 24, disconnectSeconds: 12, action: 'insert a paragraph', after: 'bends' },
  { id: 18, disconnectSeconds: 12, action: 'split after river', after: 'river' },
  { id: 20, disconnectSeconds: 12, action: 'make a heading', after: 'bends' },
  { id: 21, disconnectSeconds: 12, action: 'make a quote', after: 'river' },
  { id: 22, disconnectSeconds: 12, action: 'make a list', after: 'bends' },
] as const;

async function cachedCopy(server: Y.Doc, disconnectSeconds: number, change: string) {
  let online = true,
    copy: Uint8Array | undefined,
    revisions: Record<string, string> = {};
  const stop = startOfflinePrefetch({
    target: {
      listLocalCopies: async () => new Set(copy ? ['a.md'] : []),
      async cacheDocumentForOffline(path) {
        expect(online).toBe(true);
        expect(path).toBe('a.md');
        copy = Y.encodeStateAsUpdate(server);
        return 'cached';
      },
    },
    loadPages: async () => [
      { documentPath: 'a.md', modified: '', revision: server.getText('source').toString() },
    ],
    readRevisions: async () => revisions,
    writeRevisions: async (r) => {
      revisions = r;
    },
    canRun: () => online,
    hasStorageRoom: async () => true,
    exclusive: (run) => run(),
    startDelayMs: 15000,
    betweenDocumentsMs: 250,
    rerunMs: 1800000,
    maxConsecutiveFailures: 3,
    storageCheckEvery: 20,
    subscribeChanges: subscribeServerContentChanges,
  });
  try {
    await vi.advanceTimersByTimeAsync(20000);
    assert(copy);
    server.transact(
      () => withLiveAgentClientId(server, () => composeAndWriteRawBody(server, change, 'agent')),
      {
        source: 'local',
        skipStoreHooks: false,
        context: { origin: 'agent-write', paired: true, session_id: 's' },
      },
    );
    expect(server.getText('source').toString()).toBe(change);
    noteServerContentChanged(['a.md']);
    await vi.advanceTimersByTimeAsync(disconnectSeconds * 1000);
    online = false;
    return copy;
  } finally {
    stop();
  }
}

test.each(stories)(
  'story $id keeps every word offline $disconnectSeconds seconds after a colleague writes, then $action',
  async ({ id, after, action, disconnectSeconds }) => {
    const { server, replica, reopen } = await openPage(id, initial);
    const mine = `willow${id}s`;
    const change = initial.replace(after, `${after} cedar${id}s`);
    const page = replica(await cachedCopy(server, disconnectSeconds, change));
    const cached = page.getText('source').toString();
    const { editor, endOf } = pageEditor(page);
    const before = editor.state.doc;
    let expected = change;
    let lines = change;
    editor.commands.setTextSelection(endOf('river'));
    switch (action) {
      case 'type at the end':
        editor.commands.setTextSelection(editor.state.selection.$head.end());
        editor.view.dispatch(editor.state.tr.insertText(` ${mine}`));
        expected += mine;
        lines = change.replace('\n\nautumn', ` ${mine}\n\nautumn`);
        break;
      case 'insert a paragraph':
        editor.commands.insertContentAt(editor.state.selection.$head.after(), {
          type: 'paragraph',
          content: [{ type: 'text', text: mine }],
        });
        expected += mine;
        lines = change.replace('\n\nautumn', `\n\n${mine}\n\nautumn`);
        break;
      case 'split after river':
        editor.commands.splitBlock();
        lines = change.replace('river ', 'river\n\n');
        break;
      case 'make a heading':
        editor.commands.setHeading({ level: 2 });
        break;
      case 'make a quote':
        editor.commands.toggleBlockquote();
        break;
      case 'make a list':
        editor.commands.toggleBulletList();
        break;
      case 'bold silver':
        editor.commands.setTextSelection({ from: endOf('silver') - 6, to: endOf('silver') });
        editor.commands.toggleMark('strong');
        break;
    }
    expect(editor.state.doc.eq(before)).toBe(false);
    const local = editor.getText();
    const prior = server.getXmlFragment('default').toString();
    const remote = Y.encodeStateAsUpdate(server, Y.encodeStateVector(page));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(page, Y.encodeStateVector(server)), {
      source: 'connection',
      connection: {},
    });
    Y.applyUpdate(page, remote, 'remote');
    expect(server.getXmlFragment('default').toString()).not.toBe(prior);
    checkWords(
      id,
      ['Colleague wrote:', change, 'Offline edit:', action, local].join('\n'),
      await reopen(),
      expected,
      'app run test:integration offline-words.test.ts',
      lines,
    );
    expect(cached).toBe(disconnectSeconds === 2 ? initial : change);
  },
);

test('story 26 keeps the exclamation mark typed offline after a colleague makes a list', async () => {
  const { server, replica, reopen } = await openPage(26, initial);
  const list = initial.replace('silver', '- silver');
  const page = replica(await cachedCopy(server, 12, list));
  const { editor, endOf } = pageEditor(page);
  editor.commands.setTextSelection(endOf('river'));
  editor.view.dispatch(editor.state.tr.insertText('!'));
  expect(editor.getText()).toContain('silver river! bends');

  Y.applyUpdate(server, Y.encodeStateAsUpdate(page, Y.encodeStateVector(server)), {
    source: 'connection',
    connection: {},
  });
  const saved = await reopen();
  expect(
    saved,
    `Saved:\n${saved}\nRun corepack pnpm --dir packages/app run test:integration offline-words.test.ts -t 'story 26 '`,
  ).toBe(list.replace('river', 'river!'));
});
