import { redo, undo } from '@tiptap/y-tiptap';
import { assert, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { checkWords } from '../../../../test-support/kept-words.test-helper.ts';
import { composeAndWriteRawBody } from '../../../server/src/bridge-intake.ts';
import { mdManager } from '../../../server/src/md-manager.ts';
import { settlePendingFragmentForPublication } from '../../../server/src/server-observers.ts';
import { withLiveAgentClientId } from '../../../server/src/storage/live-agent-client-id.ts';
import { createHandlePaste } from '../../src/editor/clipboard/handle-paste';
import { markdownEditor, openPage, pageEditor } from './word-edits.test-helper.ts';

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

function connect(
  server: Y.Doc,
  client: Y.Doc,
  { travelMs, batchMs }: Pick<Story, 'travelMs' | 'batchMs'>,
) {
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

function markdownWriter(doc: Y.Doc, at: string) {
  const source = doc.getText('source');
  const editor = markdownEditor(doc);
  const start = source.toString();
  assert(start.includes(at));
  editor.update({ selection: { anchor: start.indexOf(at) + at.length } });
  source.observe(() => expect(editor.state.doc.toString()).toBe(source.toString()));
  function type(letter: string) {
    const from = editor.state.selection.main.head;
    if (letter === '\n') {
      const line = editor.state.doc.lineAt(from);
      const mark = /^[> ]*(?:- (?:\[ \] )?)?/.exec(line.text)?.[0] ?? '';
      if (from - line.from >= mark.length) letter += mark;
    }
    editor.update({
      changes: { from, insert: letter },
      selection: { anchor: from + letter.length },
    });
  }
  return { history: editor.history, type };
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
  const source = markdownWriter(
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
  const saved = await reopen();
  const onPage = block === 'list' || block === 'task' ? page : page.replace('\n', '\n\n');
  function intendedLines() {
    switch (carets) {
      case 'start and sunset':
        return initial.replace('orange', `${onPage}orange`).replace('sunset', `sunset${markdown}`);
      case 'orange and sky':
        return initial.replace('orange', `orange${onPage}`).replace('sky', `sky${markdown}`);
      case 'block end and ridge':
        return initial.replace('sky', `sky${onPage}`).replace('ridge', `ridge${markdown}`);
      case 'block end and sky':
        if (block === 'quote') return undefined;
        return initial.replace(
          'sky',
          `sky${saved.indexOf('early') < saved.indexOf('young') ? onPage + markdown : markdown + onPage}`,
        );
    }
  }
  checkWords(
    id,
    ['Page:', page, 'Markdown:', markdown].join('\n'),
    saved,
    [initial, page, markdown].join(' '),
    'app run test:integration typing-words.test.ts',
    intendedLines(),
  );
});

const listNetwork = { travelMs: 50, batchMs: 125 };
const listRun = 'app run test:integration typing-words.test.ts';

function listReport(id: number, saved: string) {
  return `Saved:\n${saved}\nRun corepack pnpm --dir packages/${listRun} -t 'story ${id} '`;
}

function pressEnter({ editor }: ReturnType<typeof pageEditor>) {
  const event = { key: 'Enter' } as KeyboardEvent;
  assert(
    editor.state.plugins.some((plugin) =>
      plugin.props.handleKeyDown?.call(plugin, editor.view, event),
    ),
  );
  vi.advanceTimersByTime(90);
}

function settle(server: Y.Doc) {
  vi.runAllTimers();
  vi.advanceTimersByTime(5000);
  settlePendingFragmentForPublication(server);
  vi.runAllTimers();
}

function agentEdit(server: Y.Doc, from: string, to: string) {
  const text = server.getText('source').toString();
  assert(text.includes(from));
  const next = text.replace(from, to);
  server.transact(
    () => withLiveAgentClientId(server, () => composeAndWriteRawBody(server, next, 'agent')),
    {
      source: 'local',
      skipStoreHooks: false,
      context: { origin: 'agent-write', paired: true, session_id: 's' },
    },
  );
}

const table = '| Altex | Blauex |\n| --- | --- |\n| Clarex | Dorfex |\n';

type Layout = 'a gap' | 'touching lists' | 'a table above the gap' | 'a table below the gap';

async function lists(seed: number, nested: boolean, shape: Layout) {
  const outer = nested ? '- [ ] ' : '- ';
  const inner = nested ? '  - [ ] ' : '- ';
  const trailing = shape === 'a table below the gap';
  const initial = [
    '# Orchard',
    '',
    'North morning rests.',
    '',
    `${outer}Aspen rye`,
    `${outer}Cedar oat`,
    `${inner}Clover wheat`,
    `${inner}Maple corn`,
    `${inner}Birch hay`,
    ...(shape === 'touching lists' ? ['', 'Divider', ''] : []),
    `${outer}Peach fig`,
    `${outer}Plum kiwi`,
    `${outer}Pear lime`,
    ...(trailing ? [`${inner}Hazel nut`] : []),
    '',
    'South evening falls.',
    '',
  ].join('\n');
  const { server, replica, reopen } = await openPage(seed, initial);
  const page = replica(Y.encodeStateAsUpdate(server));
  const writer = pageEditor(page);
  const { editor, endOf } = writer;
  const sent = connect(server, page, listNetwork);
  const position = (label: string) => editor.state.doc.resolve(endOf(label));
  if (shape === 'touching lists') {
    const divider = position('Divider');
    editor.view.dispatch(editor.state.tr.delete(divider.before(), divider.after()));
  } else {
    editor.commands.setTextSelection(endOf('hay'));
    for (let i = 0; i < (nested ? 3 : 2); i++) pressEnter(writer);
  }
  settle(server);
  let expected = initial.replace('\nDivider\n', '\n');
  if (shape === 'a table above the gap' || trailing) {
    const owner = trailing ? 'Pear' : 'Cedar';
    const at = position(owner).end(-1);
    const node = editor.schema.nodeFromJSON(mdManager.parse(table)).child(0);
    const tr = editor.state.tr.insert(at, node).setMeta('paste', true);
    if (trailing) tr.insert(at + node.nodeSize, editor.schema.nodes.paragraph.create());
    editor.view.dispatch(tr);
    settle(server);
    const parent = position(owner).node(-1);
    expect(parent.child(parent.childCount - (trailing ? 2 : 1)).type.name).toBe('table');
    if (trailing) expect(parent.lastChild?.eq(editor.schema.nodes.paragraph.create())).toBe(true);
    expected += table;
  }
  const top = position('Birch').index(0);
  const bottom = position('Peach').index(0);
  expect(position('Birch').depth).toBe(nested ? 5 : 3);
  expect(bottom - top).toBe(shape === 'touching lists' ? 1 : 2);
  if (shape !== 'touching lists')
    expect(editor.state.doc.child(top + 1).eq(editor.schema.nodes.paragraph.create())).toBe(true);
  return { server, replica, reopen, sent, editor, endOf, expected, inner, outer };
}

function listStory(
  seed: number,
  shape: Layout,
  nested: boolean,
  item: string,
  edit: 'an agent writes' | 'Markdown changes' | 'a bullet is added' | 'a bullet is removed',
  delayMs: number,
) {
  return { id: 200 + seed, seed, shape, nested, item, edit, delayMs };
}

const listStories = [
  listStory(1, 'a gap', false, 'Maple corn', 'an agent writes', 1040),
  listStory(12, 'a gap', true, 'Plum kiwi', 'Markdown changes', 1183),
  listStory(14, 'a gap', true, 'Maple corn', 'a bullet is added', 759),
  listStory(26, 'touching lists', true, 'Maple corn', 'an agent writes', 1515),
  listStory(33, 'touching lists', false, 'Birch hay', 'Markdown changes', 856),
  listStory(41, 'touching lists', false, 'Plum kiwi', 'a bullet is added', 810),
  listStory(46, 'touching lists', true, 'Birch hay', 'a bullet is removed', 575),
  listStory(50, 'a table above the gap', true, 'Maple corn', 'an agent writes', 1377),
  listStory(56, 'a table above the gap', true, 'Maple corn', 'Markdown changes', 1755),
] as const;

test.each(listStories)(
  'story $id keeps the sentence after "$item" beside $shape when $edit',
  async ({ id, seed, shape, nested, item, edit, delayMs }) => {
    const { server, replica, reopen, sent, editor, endOf, expected, inner, outer } = await lists(
      seed,
      nested,
      shape,
    );
    const sentence = 'amber apple black birch bread bride brick brook';
    const before = server.getText('source').toString();
    const peer = edit === 'Markdown changes' ? replica(Y.encodeStateAsUpdate(server)) : undefined;
    const peerSent = peer && connect(server, peer, listNetwork);
    editor.commands.setTextSelection(endOf(item));
    for (const [i, letter] of [...` ${sentence}`].entries())
      setTimeout(() => editor.view.dispatch(editor.state.tr.insertText(letter)), i * 60);
    vi.advanceTimersByTime(delayMs);
    let from = 'morning',
      to = 'sunrise';
    if (peer) {
      const source = markdownEditor(peer);
      const at = source.state.doc.toString().indexOf(from);
      assert(at >= 0);
      source.update({ changes: { from: at, to: at + from.length, insert: to } });
    } else {
      if (edit === 'a bullet is added' || edit === 'a bullet is removed') {
        from = `${inner}Clover wheat\n`;
        to = edit === 'a bullet is added' ? `${inner}Linden dew\n${from}` : '';
      }
      agentEdit(server, from, to);
    }
    settle(server);
    sent();
    peerSent?.();
    const saved = await reopen();
    const line = `${item === 'Plum kiwi' ? outer : inner}${item} ${sentence}`;
    checkWords(
      id,
      [before, edit, from, to, line].join('\n'),
      saved,
      `${expected.replace(from, to)} ${sentence}`,
      listRun,
    );
    expect(saved.split('\n'), listReport(id, saved)).toContain(line);
    if (!to.includes(from)) expect(saved, listReport(id, saved)).not.toContain(from.trim());
  },
);

test('story 276 keeps the word below the gap without adding blank lines after a table', async () => {
  const { server, reopen, sent, editor, endOf, expected, outer } = await lists(
    76,
    true,
    'a table below the gap',
  );
  const before = server.getText('source').toString();
  editor.commands.setTextSelection(endOf('kiwi'));
  let old = 'morning';
  for (const [i, letter] of [...'watermelon'].entries()) {
    editor.view.dispatch(editor.state.tr.insertText(i ? letter : ` ${letter}`));
    settle(server);
    const next = `weather${i + 1}x`;
    agentEdit(server, old, next);
    settle(server);
    old = next;
  }
  sent();
  const saved = await reopen();
  const line = `${outer}Plum kiwi watermelon`;
  checkWords(276, before + line, saved, `${expected.replace('morning', old)} watermelon`, listRun);
  expect(saved.split('\n'), listReport(276, saved)).toContain(line);
  const blanks = (text: string) => text.split('\n').filter((line) => !line.trim()).length;
  expect(blanks(saved), listReport(276, saved)).toBeLessThanOrEqual(blanks(before));
});

function pasteText({ view }: ReturnType<typeof pageEditor>['editor'], text: string) {
  const event = {
    clipboardData: {
      types: ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  } as unknown as ClipboardEvent;
  assert(createHandlePaste({ mdManager })(view, event));
}

test('story 281 keeps both tables pasted above a break when an agent edits the first line', async () => {
  const initial = 'North morning\n\n- [ ] Cedar\n  - [ ] Maple\n  - [ ] Birch\n- [ ] Peach\n';
  const { server, replica, reopen } = await openPage(50, initial);
  const page = replica(Y.encodeStateAsUpdate(server));
  const writer = pageEditor(page);
  const { editor, endOf } = writer;
  const sent = connect(server, page, { travelMs: 100, batchMs: 125 });
  editor.commands.setTextSelection(endOf('Birch'));
  for (let i = 0; i < 3; i++) pressEnter(writer);
  vi.runAllTimers();
  const fruit = '| Fruit | Colour |\n| --- | --- |\n| Plum | Purple |\n';
  editor.commands.setTextSelection(endOf('Birch'));
  pasteText(editor, table);
  settle(server);
  expect(server.getText('source').toString()).toContain('Dorfex');
  editor.commands.setTextSelection(endOf('Birch'));
  pasteText(editor, fruit);
  expect(editor.getText()).toContain('Purple');
  vi.advanceTimersByTime(80);
  agentEdit(server, 'morning', 'sunrise');
  vi.runAllTimers();
  sent();
  const saved = await reopen();
  const expected = initial.replace('morning', 'sunrise') + fruit + table;
  checkWords(281, initial + table + fruit, saved, expected, listRun);
  expect(saved, listReport(281, saved)).toContain('  | Plum | Purple |\n\n  | Altex | Blauex |');
  expect(saved, listReport(281, saved)).toContain('  | Clarex | Dorfex |\n\n\n\n- [ ] Peach');
});

test('typing after pasted links stays after them when an agent edits another paragraph', async () => {
  const { server, replica, reopen } = await openPage(51, 'Log.\n\nAfternoon.\n');
  const page = replica(Y.encodeStateAsUpdate(server));
  const { editor, endOf } = pageEditor(page);
  const sent = connect(server, page, listNetwork);
  editor.commands.setTextSelection(endOf('Log.'));
  const text = ' See [[Map]] and [[Route]]. ';
  pasteText(editor, text);
  settle(server);
  editor.view.dispatch(editor.state.tr.insertText('A'));
  agentEdit(server, 'Afternoon', 'Evening');
  settle(server);
  editor.view.dispatch(editor.state.tr.insertText('ll set.'));
  settle(server);
  sent();
  expect(await reopen()).toBe(`Log.${text}All set.\n\nEvening.\n`);
});
