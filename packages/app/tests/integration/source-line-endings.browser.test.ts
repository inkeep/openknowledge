import type { EditorView } from '@codemirror/view';
import { describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { mountSourceUndoEditor } from './source-undo-rig.test-helper';

const RELAY = Object.freeze({ kind: 'relay' });

interface Person {
  readonly doc: Y.Doc;
  readonly ytext: Y.Text;
  readonly view: EditorView;
}

function editorOn(doc: Y.Doc): Person {
  const ytext = doc.getText('source');
  const parent = document.body.appendChild(document.createElement('div'));
  const { view, destroy } = mountSourceUndoEditor({ ytext, parent });
  onTestFinished(() => {
    destroy();
    parent.remove();
  });
  return { doc, ytext, view };
}

function openForTwo(source: string) {
  const mine = new Y.Doc();
  mine.getText('source').insert(0, source);
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  let connected = true;
  const relay = (from: Y.Doc, to: Y.Doc) =>
    from.on('update', (update: Uint8Array, origin: unknown) => {
      if (connected && origin !== RELAY) Y.applyUpdate(to, update, RELAY);
    });
  relay(mine, theirs);
  relay(theirs, mine);
  const catchUp = (from: Y.Doc, to: Y.Doc) =>
    Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), RELAY);
  return {
    me: editorOn(mine),
    peer: editorOn(theirs),
    disconnect: () => {
      connected = false;
    },
    reconnect: () => {
      connected = true;
      catchUp(mine, theirs);
      catchUp(theirs, mine);
    },
  };
}

function selectionOf({ view }: Person) {
  const { from, to } = view.state.selection.main;
  return { from, to, selected: view.state.sliceDoc(from, to) };
}

async function placeCaret({ view }: Person, line: number, keys = ''): Promise<void> {
  const shown = view.contentDOM.querySelectorAll('.cm-line')[line - 1];
  if (!shown) throw new Error(`Line ${line} is not shown`);
  await userEvent.click(shown);
  await userEvent.keyboard(`{Home}${keys}`);
}

const SELECT_NEXT = '{Shift>}{ArrowRight}{/Shift}';
const UNDO = '{ControlOrMeta>}z{/ControlOrMeta}';
const REDO = '{ControlOrMeta>}{Shift>}Z{/Shift}{/ControlOrMeta}';

async function expectSource(raw: string, writer: Person, other: Person): Promise<void> {
  const shown = raw.replace(/\r\n?/g, '\n');
  await expect.poll(() => writer.ytext.toString()).toBe(raw);
  for (const { ytext, view } of [writer, other]) {
    expect.soft(ytext.toString()).toBe(raw);
    expect.soft(view.state.doc.toString()).toBe(shown);
  }
  const reopened = new Y.Doc();
  reopened.getText('source').insert(0, raw);
  expect.soft(editorOn(reopened).view.state.doc.toString()).toBe(shown);
}

describe('typing in Markdown source keeps every other line ending of the file', () => {
  test.each([
    ['a letter after a Windows line ending', '\r\n', 'Q'],
    ['a NUL after a Windows line ending', '\r\n', '\u0000'],
    ['a NUL after a line feed', '\n', '\u0000'],
    ['a NUL after a lone carriage return', '\r', '\u0000'],
  ])('over %s, and through undo and redo', async (_what, separator, target) => {
    const initial = `😀A${separator}B${target}C\n`;
    const edited = `😀A${separator}BXC\n`;
    const { me, peer } = openForTwo(initial);
    await placeCaret(me, 2, `{ArrowRight}${SELECT_NEXT}`);
    expect(selectionOf(me).selected).toBe(target);

    await userEvent.keyboard('X');
    await expectSource(edited, me, peer);

    await userEvent.keyboard(UNDO);
    await expectSource(initial, me, peer);
    expect(selectionOf(me).selected).toBe(target);

    await userEvent.keyboard(REDO);
    await expectSource(edited, me, peer);
  });

  test('over the selection that Undo gave back', async () => {
    const { me, peer } = openForTwo('start\r\nBQC\r\n');
    await placeCaret(me, 2, `{ArrowRight}${SELECT_NEXT}`);
    await userEvent.keyboard('X');
    await expectSource('start\r\nBXC\r\n', me, peer);
    await userEvent.keyboard(UNDO);
    expect(selectionOf(me).selected).toBe('Q');

    await userEvent.keyboard('Y');

    await expectSource('start\r\nBYC\r\n', me, peer);
  });

  test('with a caret at each of two selected words, in a file that starts with a byte order mark', async () => {
    const { me, peer } = openForTwo('\uFEFFstart\r\nAQB\r\nCQD\r\n');
    await placeCaret(me, 2, `{ArrowRight}${SELECT_NEXT}`);
    await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
    const { ranges } = me.view.state.selection;
    expect(ranges.map(({ from, to }) => me.view.state.sliceDoc(from, to))).toEqual(['Q', 'Q']);

    await userEvent.keyboard('{Enter}');

    await expectSource('\uFEFFstart\r\nA\r\nB\r\nC\r\nD\r\n', me, peer);
  });
});

describe('a carriage return and a line feed that come together are one line break', () => {
  test('after the character between them is deleted, for the next key and for Undo', async () => {
    const { me, peer } = openForTwo('p\r\na\rQ\nb\r\n');
    await placeCaret(me, 3, SELECT_NEXT);
    expect(selectionOf(me).selected).toBe('Q');

    await userEvent.keyboard('{Backspace}');
    await expectSource('p\r\na\r\nb\r\n', me, peer);

    await userEvent.keyboard(UNDO);
    await expectSource('p\r\na\rQ\nb\r\n', me, peer);
    await userEvent.keyboard(REDO);
    await expectSource('p\r\na\r\nb\r\n', me, peer);

    await userEvent.keyboard('X');
    await expectSource('p\r\na\r\nXb\r\n', me, peer);
  });

  test('after Enter between them, which adds no line to see', async () => {
    const { me, peer } = openForTwo('a\rb');
    await placeCaret(me, 2);

    await userEvent.keyboard('{Enter}');

    await expectSource('a\r\nb', me, peer);
  });

  test('but Enter behind a lone carriage return adds a line in a page with Windows line endings', async () => {
    const { me, peer } = openForTwo('p\r\nq\r\na\rb');
    await placeCaret(me, 4);

    await userEvent.keyboard('{Enter}');

    await expectSource('p\r\nq\r\na\r\r\nb', me, peer);
  });

  test('after someone else adds the line feed, for the keys at the start of the joined line', async () => {
    const { me, peer } = openForTwo('a\rb');
    await placeCaret(me, 2);

    peer.ytext.insert(2, '\n');
    await expectSource('a\r\nb', me, peer);

    await userEvent.keyboard('{Enter}');
    await expectSource('a\r\n\r\nb', me, peer);
    await userEvent.keyboard('X');
    await expectSource('a\r\n\r\nXb', me, peer);
  });
});

describe('Backspace deletes what is shown as selected after someone else edits beside it', () => {
  const MINE_AND_THEIRS = [
    'each edit as it is made',
    'both edits at once, after a lost connection',
  ];

  test.each(MINE_AND_THEIRS)(
    'when they join a carriage return and a line feed: %s',
    async (how) => {
      const { me, peer, disconnect, reconnect } = openForTwo('a\rQ\nb');
      await placeCaret(me, 2, `{ArrowRight}${SELECT_NEXT}`);
      expect(selectionOf(me).selected).toBe('\n');

      if (how !== MINE_AND_THEIRS[0]) disconnect();
      await placeCaret(peer, 2, `${SELECT_NEXT}{Backspace}`);
      await placeCaret(peer, 2, 'X');
      reconnect();

      await expectSource('a\r\nXb', me, peer);
      me.view.focus();
      expect(selectionOf(me)).toEqual({ from: 2, to: 2, selected: '' });
      await userEvent.keyboard('{Backspace}');
      await expectSource('aXb', me, peer);
      await userEvent.keyboard(UNDO);
      await expectSource('a\r\nXb', me, peer);
      await userEvent.keyboard(REDO);
      await expectSource('aXb', me, peer);
    },
  );

  test.each(MINE_AND_THEIRS)('when they split them again with Undo: %s', async (how) => {
    const { me, peer, disconnect, reconnect } = openForTwo('a\rQ\nbcd');
    await placeCaret(peer, 2, `${SELECT_NEXT}{Backspace}`);
    await expectSource('a\r\nbcd', me, peer);
    await placeCaret(me, 2, SELECT_NEXT.repeat(2));
    expect(selectionOf(me).selected).toBe('bc');

    if (how !== MINE_AND_THEIRS[0]) disconnect();
    peer.view.focus();
    await userEvent.keyboard(UNDO);
    await placeCaret(peer, 3, `${SELECT_NEXT}X`);
    reconnect();

    await expectSource('a\rQ\nXcd', me, peer);
    me.view.focus();
    expect(selectionOf(me)).toEqual({ from: 4, to: 6, selected: 'Xc' });
    await userEvent.keyboard('{Backspace}');
    await expectSource('a\rQ\nd', me, peer);
    await userEvent.keyboard(UNDO);
    await expectSource('a\rQ\nXcd', me, peer);
    await userEvent.keyboard(REDO);
    await expectSource('a\rQ\nd', me, peer);
  });

  test('and keeps their words typed right before a selected line break', async () => {
    const { me, peer } = openForTwo('a\nb');
    await placeCaret(me, 1, `{End}${SELECT_NEXT}`);
    expect(selectionOf(me).selected).toBe('\n');

    await placeCaret(peer, 1, '{End}X');
    await expectSource('aX\nb', me, peer);
    me.view.focus();
    expect(selectionOf(me).selected).toBe('\n');
    await userEvent.keyboard('{Backspace}');

    await expectSource('aXb', me, peer);
  });
});
