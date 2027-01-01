import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { Messages } from '@lingui/core';
import { assert, expect, onTestFinished, test } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { revealCaretLabels } from '@/editor/cursor-label-visibility';
import { i18n } from '@/lib/i18n';
import russian from '@/locales/ru/messages.json';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  editorTextForSource,
  markdownSourceCollab,
  sourcePositionsAt,
  sourceSelectionPlace,
  textSourceCollab,
} from './text-source-collab';

withAppStylesheet();

function mountTextEditor(text: string, format: 'text' | 'markdown' = 'text') {
  const localDoc = new Y.Doc();
  const ytext = localDoc.getText('source');
  ytext.insert(0, text);
  const peerDoc = new Y.Doc();
  Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(localDoc));
  peerDoc.on('update', (update: Uint8Array) => Y.applyUpdate(localDoc, update, 'peer'));
  const peerText = peerDoc.getText('source');
  const strayDoc = new Y.Doc();

  const localAwareness = new Awareness(localDoc);
  const publish = (awareness: Awareness, cursor: unknown) => {
    awareness.setLocalStateField('cursor', cursor);
    applyAwarenessUpdate(
      localAwareness,
      encodeAwarenessUpdate(awareness, [awareness.clientID]),
      'remote',
    );
  };
  const peerAwareness = new Awareness(peerDoc);
  peerAwareness.setLocalStateField('user', { name: 'Alex', color: '#2563eb' });
  const strayAwareness = new Awareness(strayDoc);
  strayAwareness.setLocalStateField('user', { name: 'Ines', color: '#16a34a' });

  const undoManager = new Y.UndoManager(ytext);
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: editorTextForSource(ytext.toString()),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorView.lineWrapping,
        format === 'markdown'
          ? markdownSourceCollab(ytext, undoManager)
          : textSourceCollab(ytext, localAwareness, { undoManager }),
      ],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    host.remove();
    localDoc.destroy();
    peerDoc.destroy();
    strayDoc.destroy();
  });

  const peerCaretAt = (index: number) => {
    const position = Y.relativePositionToJSON(
      Y.createRelativePositionFromTypeIndex(peerText, index),
    );
    publish(peerAwareness, { anchor: position, head: position });
  };
  const publishStray = (position: unknown) =>
    publish(strayAwareness, { anchor: position, head: position });
  const caretLabels = () =>
    Array.from(view.dom.querySelectorAll('.cm-ySelectionInfo'), (label) => label.textContent);
  const publishedHead = () => {
    const cursor: unknown = localAwareness.getLocalState()?.cursor;
    if (typeof cursor !== 'object' || cursor === null || !('head' in cursor)) return null;
    return Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(cursor.head),
      localDoc,
    )?.index;
  };

  return {
    view,
    sourceText: () => ytext.toString(),
    peerAwareness,
    peerText,
    replaceAsPeer: (text: string) =>
      peerDoc.transact(() => {
        peerText.delete(0, peerText.length);
        peerText.insert(0, text);
      }),
    editInDiagram: (...renames: [label: string, renamed: string][]) => {
      undoManager.addTrackedOrigin('diagram');
      undoManager.captureTimeout = Number.POSITIVE_INFINITY;
      undoManager.stopCapturing();
      for (const [label, renamed] of renames) {
        const from = ytext.toString().indexOf(label);
        localDoc.transact(() => {
          ytext.delete(from, label.length);
          ytext.insert(from, renamed);
        }, 'diagram');
      }
    },
    undo: () => undoManager.undo(),
    redo: () => undoManager.redo(),
    peerCaretAt,
    publishStray,
    caretLabels,
    publishedHead,
  };
}

test('the text editor translates a guest role and preserves a real name that reads Guest', async () => {
  i18n.load('ru', russian.messages as unknown as Messages);
  i18n.activate('ru');
  onTestFinished(() => i18n.activate('en'));
  const { view, peerAwareness, peerCaretAt, caretLabels } = mountTextEditor('alpha beta');
  const user = { name: 'Guest', principalId: 'nick', color: '#2563eb' };
  peerAwareness.setLocalStateField('user', { ...user, fallbackRole: 'guest' });
  peerCaretAt(2);
  await expect.poll(caretLabels).toEqual(['Гость']);
  revealCaretLabels(user);
  const roleLabel = view.dom.querySelector('.cm-ySelectionInfo');
  expect(roleLabel).toHaveClass('is-temporarily-visible');
  peerAwareness.setLocalStateField('user', user);
  peerCaretAt(2);
  await expect.poll(caretLabels).toEqual(['Guest']);
  i18n.activate('en');
  expect(roleLabel).toHaveTextContent('Гость');
});

test('a long email is ellipsized in the source editor without changing the label text', async () => {
  const { view, peerAwareness, peerCaretAt, caretLabels } = mountTextEditor('alpha beta');
  const email = `${'long-name-'.repeat(6)}@example.com`;
  peerAwareness.setLocalStateField('user', { name: email, color: '#2563eb' });
  peerCaretAt(2);
  await expect.poll(caretLabels).toEqual([email]);
  const label = view.dom.querySelector('.cm-ySelectionInfo');
  assert(label);
  expect(getComputedStyle(label).textOverflow).toBe('ellipsis');
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
});

function halfClockPastTheEnd(text: Y.Text): unknown {
  const end = Y.createRelativePositionFromTypeIndex(text, text.length, -1);
  assert(end.item);
  return {
    ...Y.relativePositionToJSON(end),
    item: { client: end.item.client, clock: end.item.clock + 0.5 },
  };
}

test.for<(text: Y.Text) => unknown>([
  () => ({}),
  () => ({ item: { client: 7, clock: -1 } }),
  () => ({ type: { client: 7, clock: -1 } }),
  halfClockPastTheEnd,
])(
  'a peer whose caret cannot be placed leaves the other carets, remote edits and the local caret working (case %#)',
  async (strayPosition) => {
    const { view, peerText, peerCaretAt, publishStray, caretLabels, publishedHead } =
      mountTextEditor('alpha beta gamma');
    view.focus();
    view.dispatch({ selection: EditorSelection.cursor(2) });
    await expect.poll(publishedHead).toBe(2);
    peerCaretAt(6);
    await expect.poll(caretLabels).toEqual(['Alex']);

    publishStray(strayPosition(peerText));
    peerText.insert(0, 'so ');
    peerCaretAt(9);
    view.dispatch({ selection: EditorSelection.cursor(12) });

    expect(view.state.doc.toString()).toBe('so alpha beta gamma');
    await expect.poll(caretLabels).toEqual(['Alex']);
    await expect.poll(publishedHead).toBe(12);
    const caret = view.dom.querySelector('.cm-ySelectionCaret');
    assert(caret);
    expect(view.posAtDOM(caret)).toBe(9);
  },
);

test('new Markdown lines follow the body even when the frontmatter uses other endings', () => {
  const page = '---\ntitle: Trees\n---\nCedar\r\nMaple\r\n';
  const { view, sourceText } = mountTextEditor(page, 'markdown');
  const from = view.state.doc.line(4).to;
  view.dispatch({ changes: { from, insert: '\nOak' } });
  expect(sourceText()).toBe(page.replace('Cedar', 'Cedar\r\nOak'));
  expect(view.state.doc.line(5).text).toBe('Oak');
});

test.for(['text', 'markdown'] as const)(
  'a peer rewriting the page above and below the caret keeps it and the drawn line it is in (%s)',
  (format) => {
    const reading = 'The line being read';
    const page = `Title\n\n${reading}\n\nThe end`;
    const { view, peerText } = mountTextEditor(page, format);
    view.dispatch({ selection: EditorSelection.cursor(page.indexOf(reading) + 4) });
    const drawnLine = [...view.contentDOM.children].find((line) => line.textContent === reading);
    assert(drawnLine);

    const rewritten = `New title\n\nAdded above\n\n${reading}\n\nA new end`;
    peerText.doc?.transact(() => {
      peerText.delete(0, peerText.length);
      peerText.insert(0, rewritten);
    });

    expect(view.state.doc.toString()).toBe(rewritten);
    expect(view.state.selection.main.head).toBe(rewritten.indexOf(reading) + 4);
    expect(drawnLine.isConnected).toBe(true);
  },
);

test('the line one reads in a text file stays in place when a teammate writes above it and their cursor follows', async ({
  signal,
}) => {
  const page = Array.from({ length: 200 }, (_, index) => `Line ${index + 1}`).join('\n');
  const { view, peerText, peerCaretAt } = mountTextEditor(page);
  const reading = view.state.doc.line(100);
  const topOfReading = () =>
    [...view.contentDOM.children]
      .find((line) => line.textContent === reading.text)
      ?.getBoundingClientRect().top;
  view.dom.style.height = '300px';
  view.dispatch({ effects: EditorView.scrollIntoView(reading.from, { y: 'center' }) });
  await framesPassed(signal);
  const place = topOfReading();
  assert(place !== undefined);

  peerText.insert(0, 'Added above\n'.repeat(20));
  peerCaretAt(0);

  expect(view.state.doc.line(20).text).toBe('Added above');
  await expect.poll(topOfReading).toBeCloseTo(place, 0);
});

const PARAGRAPH = Array.from({ length: 600 }, (_, index) => `word${index}`).join(' ');
const PAGE = [
  ...Array.from({ length: 100 }, (_, index) => `Line ${index}`),
  PARAGRAPH,
  ...Array.from({ length: 20 }, (_, index) => `Last ${index}`),
  'End',
].join('\n');

const LINES = 'Added words\n'.repeat(45);
const WORDS = 'Added words '.repeat(200);

async function whenDrawn(signal: AbortSignal): Promise<void> {
  await framesPassed(signal);
  await document.fonts.ready;
  await framesPassed(signal);
}

test.for([
  { doing: 'writing in', words: 'Last 15', where: 'at the end', added: LINES, at: 'End' },
  { doing: 'reading', words: 'Last 15', where: 'at the end', added: LINES, at: 'End' },
  { doing: 'writing in', words: 'Last 15', where: 'just above it', added: LINES, at: 'Last 14' },
  { doing: 'writing in', words: 'word400', where: 'in its paragraph', added: WORDS, at: 'word10 ' },
  { doing: 'reading', words: 'word400', where: 'in its paragraph', added: WORDS, at: 'word10 ' },
  { doing: 'reading', words: 'Line 50', where: 'right before it', added: LINES, at: 'Line 50' },
  {
    doing: 'reading away from the cursor',
    words: 'Line 50',
    where: 'right before it',
    added: LINES,
    at: 'Line 50',
  },
])(
  'the line one is $doing in a text file ($words) stays in place when a teammate adds text $where',
  async ({ doing, words, added, at }, { signal }) => {
    const { view, peerText } = mountTextEditor(PAGE);
    view.dom.style.cssText = 'height: 300px; width: 400px';
    const position = PAGE.indexOf(words);
    const top = () => view.coordsAtPos(view.state.doc.toString().indexOf(words))?.top;
    if (doing !== 'reading') view.focus();
    view.dispatch({
      selection: { anchor: doing === 'writing in' ? position : 0 },
      effects: EditorView.scrollIntoView(position, { y: 'start', yMargin: 0 }),
    });
    await whenDrawn(signal);
    const place = top();
    assert(place !== undefined);

    peerText.insert(PAGE.indexOf(at), added);

    await framesPassed(signal);
    expect(view.state.doc.length).toBe(PAGE.length + added.length);
    expect(Math.abs((top() ?? Number.NaN) - place)).toBeLessThanOrEqual(1);
  },
);

test('the cursor at the end of a wrapped row stays at its height when a teammate adds text in its paragraph', async ({
  signal,
}) => {
  const { view, peerText } = mountTextEditor(PAGE);
  view.dom.style.cssText = 'height: 300px; width: 400px';
  view.focus();
  const inRow = EditorSelection.cursor(PAGE.indexOf('word400'));
  view.dispatch({ selection: inRow, scrollIntoView: true });
  await whenDrawn(signal);
  view.dispatch({ selection: EditorSelection.create([view.moveToLineBoundary(inRow, true)]) });
  const rowOfCursor = () => view.coordsAtPos(view.state.selection.main.head, -1)?.top;
  const place = rowOfCursor();
  assert(place !== undefined && place === view.coordsAtPos(inRow.head)?.top);

  peerText.insert(PAGE.indexOf('word10 '), WORDS);

  await framesPassed(signal);
  expect(Math.abs((rowOfCursor() ?? Number.NaN) - place)).toBeLessThanOrEqual(1);
});

test('at the very top of a text file, text that a teammate adds above the first line shows', async ({
  signal,
}) => {
  const { view, peerText } = mountTextEditor(PAGE);
  view.dom.style.height = '300px';
  await framesPassed(signal);

  peerText.insert(0, 'Added words\n');

  await framesPassed(signal);
  expect(view.scrollDOM.scrollTop).toBe(0);
});

function selectionDrawnIn(drawing: string) {
  const anchor = drawing.search(/[[|]/);
  const head = drawing.includes(']') ? drawing.indexOf(']') - 1 : anchor;
  return { text: drawing.replace(/[[\]|]/g, ''), anchor, head };
}

test.for(
  (['text', 'markdown'] as const).flatMap(
    (format) =>
      [
        {
          format,
          what: 'a caret at the end of the text',
          before: 'one two|',
          added: [[7, ' more']],
          after: 'one two| more',
        },
        {
          format,
          what: 'a selection up to the end of the text',
          before: 'one [two]',
          added: [[7, ' more']],
          after: 'one [two] more',
        },
        {
          format,
          what: 'a caret at the start of a line',
          before: 'one\n|two',
          added: [[4, 'more\n']],
          after: 'one\nmore\n|two',
        },
        {
          format,
          what: 'a selected line',
          before: 'one\n[two]\nend',
          added: [
            [7, ' more'],
            [4, 'more\n'],
          ],
          after: 'one\nmore\n[two] more\nend',
        },
      ] as const,
  ),
)(
  'the place of $what stays with its own text when a peer adds more right beside it ($format)',
  ({ format, before, added, after }) => {
    const { text, anchor, head } = selectionDrawnIn(before);
    const { view, peerText } = mountTextEditor(text, format);
    const selection =
      anchor === head ? EditorSelection.cursor(head, 1) : EditorSelection.range(anchor, head);
    view.dispatch({ selection });
    const place = sourceSelectionPlace(view);
    assert(place);

    for (const [index, more] of added) peerText.insert(index, more);

    const expected = selectionDrawnIn(after);
    expect(view.state.doc.toString()).toBe(expected.text);
    expect(sourcePositionsAt(view, place)).toMatchObject({
      anchor: expected.anchor,
      head: expected.head,
    });
  },
);

test.for(['text', 'markdown'] as const)(
  'typing after a peer swaps the emoji beside the caret keeps the new emoji whole (%s)',
  (format) => {
    const { view, sourceText, peerText } = mountTextEditor('🔴 blocked', format);
    view.dispatch({ selection: EditorSelection.cursor(4) });
    peerText.doc?.transact(() => {
      peerText.delete(0, peerText.length);
      peerText.insert(0, '🟢 done');
    });

    view.dispatch(view.state.replaceSelection('\n'));

    expect(sourceText()).toBe('\n🟢 done');
    expect(view.state.doc.toString()).toBe('\n🟢 done');
  },
);

test.for(['text', 'markdown'] as const)(
  'a peer can rewrite both sides of a selection or caret without moving the next edit (%s)',
  (format) => {
    const { view, replaceAsPeer, sourceText, undo } = mountTextEditor(
      'Red boats sail east.',
      format,
    );
    view.dispatch({ selection: EditorSelection.range(9, 4) });
    replaceAsPeer('Blue boats sail west.');
    expect(view.state.selection.main).toMatchObject({ anchor: 10, head: 5 });
    view.dispatch({ selection: EditorSelection.cursor(10) });
    replaceAsPeer('Blue\r\nboats sail\r\nwest.');
    expect(view.state.doc.toString()).toBe('Blue\nboats sail\nwest.');
    view.dispatch(view.state.replaceSelection('?'));
    expect(sourceText()).toBe('Blue\r\nboats? sail\r\nwest.');
    undo();
    view.dispatch(view.state.replaceSelection('!'));
    expect(sourceText()).toBe('Blue\r\nboats! sail\r\nwest.');
  },
);

test.for(
  (['text', 'markdown'] as const).flatMap((format) =>
    [
      { selected: 'boats', rewritten: 'Welcome.', typed: 'Welcome+.' },
      { selected: 'boats', rewritten: 'Red ships sail.', typed: 'Red ships+ sail.' },
      { selected: 'boats', rewritten: 'New words here.', typed: 'New words+ here.' },
      { selected: 'Red boats sail', rewritten: 'New words here.', typed: 'New words here+.' },
      { selected: 'Red boats sail.', rewritten: 'New words here.', typed: 'New words here.+' },
      { selected: 'Red', rewritten: 'Welcome.', typed: 'Welcome+.' },
      { selected: 'boats sail', rewritten: 'Red boats.', typed: 'Red +.' },
    ].map((change) => ({ format, ...change })),
  ),
)(
  'typing over "$selected" after a peer made it "$rewritten" keeps the words of the peer ($format)',
  ({ format, selected, rewritten, typed }) => {
    const text = 'Red boats sail.';
    const { view, replaceAsPeer, sourceText } = mountTextEditor(text, format);
    const from = text.indexOf(selected);
    view.dispatch({ selection: EditorSelection.range(from, from + selected.length) });
    replaceAsPeer(rewritten);

    view.dispatch(view.state.replaceSelection('+'));

    expect(sourceText()).toBe(typed);
  },
);

test.for(['text', 'markdown'] as const)(
  'a peer replacing one of several selected passages leaves the others selected (%s)',
  (format) => {
    const { view, replaceAsPeer, sourceText } = mountTextEditor('Red boats  sail east.', format);
    view.dispatch({
      selection: EditorSelection.create(
        [EditorSelection.range(4, 9), EditorSelection.range(9, 11), EditorSelection.range(16, 20)],
        2,
      ),
    });
    replaceAsPeer('Red ships  sail east.');
    expect(view.state.selection.main).toMatchObject({ from: 16, to: 20 });

    view.dispatch(view.state.replaceSelection('+'));

    expect(sourceText()).toBe('Red ships++sail +.');
  },
);

test('Undo and Redo of edits made in the diagram bring back the selection from before each of them', () => {
  const { view, sourceText, editInDiagram, undo, redo } = mountTextEditor('A[Start] --> B[End]');
  const place = () => {
    const { from, to } = view.state.selection.main;
    return [sourceText(), from, to];
  };
  view.dispatch({ selection: EditorSelection.range(2, 7) });
  editInDiagram(['End', 'Close'], ['Start', 'Begin']);
  editInDiagram(['Close', 'Stop']);
  expect(place()).toEqual(['A[Begin] --> B[Stop]', 7, 7]);

  undo();
  expect(place()).toEqual(['A[Begin] --> B[Close]', 7, 7]);
  undo();
  expect(place()).toEqual(['A[Start] --> B[End]', 2, 7]);
  redo();
  expect(place()).toEqual(['A[Begin] --> B[Close]', 7, 7]);
});
