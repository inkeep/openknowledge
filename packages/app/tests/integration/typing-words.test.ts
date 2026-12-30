import { EditorState } from '@codemirror/state';
import { redo, undo } from '@tiptap/y-tiptap';
import { assert, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { checkWords } from '../../../../test-support/kept-words.test-helper.ts';
import { markdownChanges, regionsOf, SourceText } from '../../src/components/text-source-collab';
import { openPage, pageEditor } from './word-edits.test-helper.ts';

const pageWords =
  'early birds chase small flies above green reeds along quiet river banks every night three brown foxes climb steep hills where apple trees catch light';
const markdownWords =
  'young ducks cross clear ponds while white geese guard their sandy nests fresh winds carry sweet songs among rough rocks below snowy peaks until march';

function pair(
  id: number,
  block: 'paragraph' | 'list' | 'quote' | 'task',
  carets: 'block end and sky' | 'orange and sky' | 'start and sunset' | 'block end and ridge',
  finish: 'keep' | 'press Enter' | 'page undo redo' | 'Markdown undo redo',
  size: 12 | 25,
  timing: [
    pageKeyMs: number,
    staggerMs: number,
    markdownKeyMs: number,
    travelMs: number,
    batchMs: number,
  ],
) {
  const [pageKeyMs, staggerMs, markdownKeyMs, travelMs, batchMs] = timing;
  return {
    id,
    block,
    carets,
    finish,
    size,
    pageKeyMs,
    staggerMs,
    markdownKeyMs,
    travelMs,
    batchMs,
  } as const;
}

const stories = [
  pair(4, 'paragraph', 'block end and ridge', 'keep', 25, [70, 80, 70, 30, 300]),
  pair(5, 'list', 'block end and sky', 'keep', 25, [110, 350, 110, 250, 125]),
  pair(7, 'list', 'start and sunset', 'keep', 25, [150, 80, 150, 30, 500]),
  pair(8, 'list', 'block end and ridge', 'keep', 12, [70, 80, 110, 30, 300]),
  pair(11, 'quote', 'start and sunset', 'keep', 25, [150, 350, 70, 30, 300]),
  pair(15, 'task', 'start and sunset', 'keep', 25, [110, 80, 150, 120, 500]),
  pair(16, 'task', 'block end and ridge', 'keep', 25, [150, 350, 110, 250, 300]),
  pair(17, 'paragraph', 'block end and sky', 'press Enter', 12, [70, 0, 110, 250, 125]),
  pair(20, 'paragraph', 'block end and ridge', 'press Enter', 12, [110, 0, 70, 30, 500]),
  pair(23, 'list', 'start and sunset', 'press Enter', 12, [70, 0, 110, 120, 500]),
  pair(24, 'list', 'block end and ridge', 'press Enter', 12, [70, 0, 70, 30, 500]),
  pair(25, 'quote', 'block end and sky', 'press Enter', 25, [70, 0, 70, 30, 125]),
  pair(29, 'task', 'block end and sky', 'press Enter', 12, [70, 0, 70, 250, 300]),
  pair(31, 'task', 'start and sunset', 'press Enter', 25, [110, 80, 110, 30, 500]),
  pair(32, 'task', 'block end and ridge', 'press Enter', 25, [70, 350, 150, 250, 125]),
  pair(33, 'paragraph', 'block end and sky', 'page undo redo', 12, [150, 80, 70, 120, 500]),
  pair(36, 'paragraph', 'block end and ridge', 'page undo redo', 25, [150, 80, 70, 120, 125]),
  pair(37, 'list', 'block end and sky', 'page undo redo', 25, [110, 80, 150, 250, 125]),
  pair(39, 'list', 'start and sunset', 'page undo redo', 12, [110, 0, 150, 250, 125]),
  pair(40, 'list', 'block end and ridge', 'page undo redo', 12, [110, 80, 70, 30, 500]),
  pair(41, 'quote', 'block end and sky', 'page undo redo', 12, [70, 0, 110, 30, 500]),
  pair(43, 'quote', 'start and sunset', 'page undo redo', 12, [70, 80, 150, 120, 125]),
  pair(47, 'task', 'start and sunset', 'page undo redo', 25, [70, 350, 150, 120, 500]),
  pair(48, 'task', 'block end and ridge', 'page undo redo', 12, [70, 0, 70, 250, 500]),
  pair(51, 'paragraph', 'start and sunset', 'Markdown undo redo', 12, [70, 350, 110, 120, 300]),
  pair(52, 'paragraph', 'block end and ridge', 'Markdown undo redo', 12, [110, 0, 70, 30, 125]),
  pair(53, 'list', 'block end and sky', 'Markdown undo redo', 25, [70, 0, 110, 120, 500]),
  pair(55, 'list', 'start and sunset', 'Markdown undo redo', 25, [110, 80, 70, 30, 300]),
  pair(56, 'list', 'block end and ridge', 'Markdown undo redo', 25, [150, 80, 110, 120, 125]),
  pair(57, 'quote', 'block end and sky', 'Markdown undo redo', 12, [110, 0, 70, 30, 300]),
  pair(59, 'quote', 'start and sunset', 'Markdown undo redo', 12, [110, 350, 150, 120, 500]),
  pair(61, 'task', 'block end and sky', 'Markdown undo redo', 12, [70, 80, 70, 30, 125]),
  pair(63, 'task', 'start and sunset', 'Markdown undo redo', 25, [70, 80, 110, 30, 125]),
  pair(64, 'task', 'block end and ridge', 'Markdown undo redo', 12, [70, 0, 70, 250, 300]),
  pair(27, 'quote', 'start and sunset', 'press Enter', 12, [70, 80, 110, 120, 125]),
  pair(178, 'paragraph', 'orange and sky', 'Markdown undo redo', 12, [150, 350, 70, 30, 125]),
];

type Story = (typeof stories)[number];
function sentence(text: string, { size, finish }: Story, prepend = false) {
  const words = text.split(' ').slice(0, size);
  const half = Math.floor(size / 2);
  const breakAt = finish === 'press Enter' ? '\n' : ' ';
  const message = words.slice(0, half).join(' ') + breakAt + words.slice(half).join(' ');
  return prepend ? `${message} ` : ` ${message}`;
}

function connect(server: Y.Doc, client: Y.Doc, { travelMs, batchMs }: Story) {
  const sender = { source: 'connection', connection: {} };
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== sender) setTimeout(() => Y.applyUpdate(client, update, 'remote'), travelMs);
  });
  const pending: Uint8Array[] = [];
  let next = 0;
  function deliver() {
    next = Date.now() + batchMs;
    Y.applyUpdate(server, Y.mergeUpdates(pending.splice(0)), sender);
  }
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return;
    setTimeout(() => {
      pending.push(update);
      if (Date.now() >= next) deliver();
      else if (pending.length === 1) setTimeout(deliver, next - Date.now());
    }, travelMs);
  });
  return () => {
    expect(next).toBeGreaterThan(0);
    expect(pending).toHaveLength(0);
  };
}

function markdownEditor(doc: Y.Doc, at: string) {
  const source = doc.getText('source');
  const own = {};
  const history = new Y.UndoManager(source, {
    trackedOrigins: new Set([own]),
    captureTimeout: Number.POSITIVE_INFINITY,
  });
  const start = source.toString();
  assert(start.includes(at));
  let state = EditorState.create({
    doc: start,
    selection: { anchor: start.indexOf(at) + at.length },
  });
  source.observe((event, tr) => {
    if (tr.origin === own) return;
    const before = new SourceText(state.doc.toString(), 'markdown');
    const after = new SourceText(source.toString(), 'markdown');
    const changes = markdownChanges(regionsOf(before, after, event.delta), before, after);
    state = state.update({ changes }).state;
    assert(state.doc.toString() === source.toString());
  });
  function type(letter: string) {
    const from = state.selection.main.head;
    if (letter === '\n') {
      const line = state.doc.lineAt(from);
      const mark = /^[> ]*(?:- (?:\[ \] )?)?/.exec(line.text)?.[0] ?? '';
      if (from - line.from >= mark.length) letter += mark;
    }
    state = state.update({
      changes: { from, insert: letter },
      selection: { anchor: from + letter.length },
    }).state;
    doc.transact(() => source.insert(from, letter), own);
  }
  return { history, type };
}

test.each(stories)('story $id keeps every word in a $block, $carets, $finish', async (story) => {
  const { id, block, carets, finish, pageKeyMs, staggerMs, markdownKeyMs } = story;
  const page = sentence(pageWords, story, carets === 'start and sunset');
  const markdown = sentence(markdownWords, story);
  const prefix = { paragraph: '', list: '- ', task: '- [ ] ', quote: '> ' }[block];
  const initial = `${prefix}orange sunset sky\n${prefix ? '' : '\n'}${prefix}blue mountain ridge\n`;
  const { server, replica, reopen } = await openPage(id, initial);
  const bytes = Y.encodeStateAsUpdate(server);
  const left = replica(bytes),
    right = replica(bytes);
  const { editor, endOf } = pageEditor(left);
  const source = markdownEditor(
    right,
    carets === 'start and sunset' ? 'sunset' : carets === 'block end and ridge' ? 'ridge' : 'sky',
  );
  const pageSent = connect(server, left, story),
    markdownSent = connect(server, right, story);
  vi.advanceTimersByTime(5000);
  editor.commands.setTextSelection(
    carets === 'start and sunset'
      ? endOf('orange') - 6
      : carets === 'orange and sky'
        ? endOf('orange')
        : editor.state.doc.resolve(endOf('sky')).end(),
  );
  for (const [i, key] of [...page].entries())
    setTimeout(() => {
      if (key !== '\n') editor.view.dispatch(editor.state.tr.insertText(key));
      else if (block === 'list' || block === 'task')
        assert(
          editor.commands.splitListItem('listItem', block === 'task' ? { checked: false } : {}),
        );
      else assert(editor.commands.splitBlock());
    }, i * pageKeyMs);
  for (const [i, key] of [...markdown].entries())
    setTimeout(() => source.type(key), staggerMs + i * markdownKeyMs);
  vi.runAllTimers();
  pageSent();
  markdownSent();
  function gone(typed: string) {
    vi.runAllTimers();
    const saved = server.getText('source').toString();
    return typed
      .trim()
      .split(' ')
      .filter((word) => !saved.includes(word));
  }
  if (finish.endsWith('undo redo')) vi.advanceTimersByTime(5000);
  if (finish === 'page undo redo') {
    const before = editor.getText();
    assert(undo(editor.state));
    expect(editor.getText()).not.toBe(before);
    expect(gone(markdown)).toEqual([]);
    assert(redo(editor.state));
  }
  if (finish === 'Markdown undo redo') {
    const text = right.getText('source');
    const before = text.toString();
    assert(source.history.undo());
    expect(text.toString()).not.toBe(before);
    expect(gone(page)).toEqual([]);
    assert(source.history.redo());
  }
  vi.runAllTimers();
  checkWords(
    id,
    ['Page:', page, 'Markdown:', markdown].join('\n'),
    await reopen(),
    [initial, page, markdown].join(' '),
    'app run test:integration typing-words.test.ts',
  );
});
