import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { Messages } from '@lingui/core';
import { assert, expect, onTestFinished, test } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { revealCaretLabels } from '@/editor/cursor-label-visibility';
import { i18n } from '@/lib/i18n';
import russian from '@/locales/ru/messages.json';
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
  peerDoc.on('update', (update: Uint8Array) => Y.applyUpdate(localDoc, update));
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

  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: editorTextForSource(ytext.toString()),
      extensions: [
        format === 'markdown'
          ? markdownSourceCollab(ytext, new Y.UndoManager(ytext))
          : textSourceCollab(ytext, localAwareness, { undoManager: new Y.UndoManager(ytext) }),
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
