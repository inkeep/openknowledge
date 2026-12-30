import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, Extension, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { EditorContent } from '@tiptap/react';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { createElement } from 'react';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { collaborationCursorOverlayPlugin } from '../collaboration-cursor-overlay';
import { textPosition } from '../editor-rig.test-helper';
import { placePeerCaret } from '../peer-caret.test-helper';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

function openPage(doc: Y.Doc) {
  const host = document.body.appendChild(document.createElement('div'));
  const awareness = new Awareness(doc);
  const element = () => document.createElement('span');
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Collaboration.configure({ document: doc }),
      Extension.create({
        name: 'colleagues',
        addProseMirrorPlugins: () => [
          collaborationCursorOverlayPlugin(awareness, {
            documentPath: 'page.md',
            caretBuilder: () => ({ caret: element(), label: element() }),
            selectionBuilder: () => ({ class: 'colleague' }),
          }),
        ],
      }),
    ],
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    awareness.destroy();
    doc.destroy();
  });
  return { editor, provider: { awareness } };
}

function twoWindows(source: string) {
  const docs = [new Y.Doc(), new Y.Doc()];
  const page = docs[0].getXmlFragment('default');
  prosemirrorJSONToYXmlFragment(getSchema(sharedExtensions), markdown.parse(source), page);
  const deliver = () => {
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]), 'peer');
    Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1]), 'peer');
  };
  deliver();
  return { mover: openPage(docs[0]), writer: openPage(docs[1]), deliver };
}

async function typeAt(editor: Editor, pos: number, keys: string) {
  editor.commands.setTextSelection(pos);
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard(keys);
}

type Person = ReturnType<typeof openPage>;

function showCursorOf(writer: Person, mover: Person) {
  const { awareness } = writer.provider;
  expect(awareness.getLocalState()?.cursor).toBeTruthy();
  const sent = encodeAwarenessUpdate(awareness, [awareness.clientID]);
  applyAwarenessUpdate(mover.provider.awareness, sent, 'remote');
}

function markedLines({ state: { selection } }: Editor) {
  return [selection.$from, selection.$to].map(({ parent }) => parent.textContent);
}

const LINES = 'Alpha\n\nBravo\n\nCharlie\n';
const STEPS = '1. Alpha\n2. Bravo\n3. Charlie\n';

test.each<{
  page: string;
  marks: [string, string];
  way: 'Up' | 'Down';
  writesIn: string;
  alsoIn?: string;
  becomes: string;
}>([
  {
    page: LINES,
    marks: ['Bravo', 'Bravo'],
    way: 'Up',
    writesIn: 'Alpha',
    becomes: 'Bravo\n\nAlpha later\n\nCharlie\n',
  },
  {
    page: LINES,
    marks: ['Bravo', 'Bravo'],
    way: 'Down',
    writesIn: 'Bravo',
    becomes: 'Alpha\n\nCharlie\n\nBravo later\n',
  },
  {
    page: LINES,
    marks: ['Bravo', 'Bravo'],
    way: 'Up',
    writesIn: 'Bravo',
    alsoIn: 'Alpha',
    becomes: 'Bravo later\n\nAlpha\n\nCharlie\n',
  },
  {
    page: STEPS,
    marks: ['Bravo', 'Bravo'],
    way: 'Up',
    writesIn: 'Alpha',
    becomes: '1. Bravo\n2. Alpha later\n3. Charlie\n',
  },
  {
    page: STEPS,
    marks: ['Bravo', 'Bravo'],
    way: 'Down',
    writesIn: 'Bravo',
    becomes: '1. Alpha\n2. Charlie\n3. Bravo later\n',
  },
  {
    page: STEPS,
    marks: ['Alpha', 'Bravo'],
    way: 'Down',
    writesIn: 'Charlie',
    becomes: '1. Charlie later\n2. Alpha\n3. Bravo\n',
  },
  {
    page: 'Alpha\n\n- Bravo\n- Charlie\n',
    marks: ['Bravo', 'Charlie'],
    way: 'Up',
    writesIn: 'Alpha',
    becomes: '- Bravo\n- Charlie\n\nAlpha later\n',
  },
  {
    page: '- Alpha\n\nBravo\n',
    marks: ['Alpha', 'Alpha'],
    way: 'Down',
    writesIn: 'Alpha',
    becomes: 'Bravo\n\n- Alpha later\n',
  },
])(
  'a word being typed in "$writesIn" stays whole when somebody else moves $marks $way in $page',
  async ({ page, marks, way, writesIn, alsoIn, becomes }) => {
    const { mover, writer, deliver } = twoWindows(page);
    if (alsoIn) placePeerCaret(mover, alsoIn);
    const end = textPosition(writer.editor, writesIn) + writesIn.length;
    await typeAt(writer.editor, end, ' lat{ArrowLeft}');
    showCursorOf(writer, mover);

    const [from, to] = marks.map((text) => textPosition(mover.editor, text) + 2);
    mover.editor.commands.setTextSelection({ from, to });
    mover.editor.view.focus();
    await userEvent.keyboard(`{ControlOrMeta>}{Shift>}{Arrow${way}}{/Shift}{/ControlOrMeta}`);
    deliver();
    writer.editor.view.focus();
    await userEvent.keyboard('{ArrowRight}er');
    deliver();

    expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
    expect(markedLines(mover.editor)).toEqual(marks.map((text) => expect.stringContaining(text)));

    mover.editor.view.focus();
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    deliver();
    const back = page.replace(writesIn, `${writesIn} later`);
    expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([back, back]);
    expect(markedLines(mover.editor)).toEqual(marks.map((text) => expect.stringContaining(text)));
  },
);

const CALLOUT = '<Callout type="note">\n\nIn the callout\n\n</Callout>';
const ACCORDION = '<Accordion title="More" defaultOpen>\n\nIn the accordion\n\n</Accordion>';

test.each([
  { writesIn: 'In the callout', moved: 'In the accordion', boxes: [CALLOUT, ACCORDION] },
  { writesIn: 'In the accordion', moved: 'In the callout', boxes: [ACCORDION, CALLOUT] },
])(
  'a word being typed after "$writesIn" stays there when somebody else selects the box below it and moves it up',
  async ({ writesIn, moved, boxes }) => {
    const { mover, writer, deliver } = twoWindows(`${boxes.join('\n\n')}\n`);
    const windows = [mover, writer].map(({ editor }, key) =>
      createElement(EditorContent, { editor, key }),
    );
    renderWithI18n(createElement('div', null, windows));
    const shown = (text: string) => writer.editor.view.dom.textContent.includes(text);
    await expect.poll(() => shown(writesIn) && shown(moved)).toBe(true);
    await typeAt(writer.editor, textPosition(writer.editor, writesIn) + writesIn.length, ' la');
    showCursorOf(writer, mover);
    deliver();

    mover.editor.view.focus();
    mover.editor.commands.setNodeSelection(mover.editor.state.doc.child(0).nodeSize);
    showCursorOf(mover, writer);
    await expect.poll(() => writer.editor.view.dom.querySelector('.colleague')).toBeTruthy();
    await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}');
    writer.editor.view.focus();
    deliver();
    await userEvent.keyboard('ter');
    deliver();

    for (const { editor } of [mover, writer]) {
      const texts = editor.state.doc.children.map(({ textContent }) => textContent);
      expect(texts).toEqual([moved, `${writesIn} later`]);
    }
  },
);

test('a paragraph passed by one from which Shift+Down reached for a callout stays when one types on', async () => {
  const { mover } = twoWindows('One\n\nTwo\n\nThree\n\n> [!NOTE]\n> Box\n');
  const { editor } = mover;
  renderWithI18n(createElement(EditorContent, { editor }));
  await expect.poll(() => editor.view.dom.textContent).toContain('Box');

  const end = textPosition(editor, 'Three') + 'Three'.length;
  await typeAt(editor, end, '{Shift>}{ArrowDown}{/Shift}');
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta} more');

  expect(saved(editor)).toBe('One\n\nThree more\n\nTwo\n\n> [!NOTE]\n> Box\n');
});
