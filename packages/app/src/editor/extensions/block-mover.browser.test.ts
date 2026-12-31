import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, Extension, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { createElement } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { collaborationCursorOverlayPlugin } from '../collaboration-cursor-overlay';
import { pressEditorKey, textPosition } from '../editor-rig.test-helper';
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

test.each([
  {
    moved: 'Bravo',
    way: 'Up',
    page: '> [!NOTE]\n> Alpha\n\nBravo\n',
    becomes: 'Bravo\n\n> [!NOTE]\n> Alpha later\n',
  },
  {
    moved: 'Bravo',
    way: 'Up',
    page: 'Alpha\n\nBravo\n',
    becomes: 'Bravo\n\nAlpha later\n',
  },
  {
    moved: 'Bravo',
    way: 'Down',
    page: 'Bravo\n\n- Alpha\n',
    becomes: '- Alpha later\n\nBravo\n',
  },
  {
    moved: 'Bravo',
    way: 'Up',
    page: '- Alpha\n- Bravo\n',
    becomes: '- Bravo\n- Alpha later\n',
  },
  {
    moved: 'Alpha',
    way: 'Up',
    page: 'Bravo\n\nAlpha\n',
    becomes: 'Alpha later\n\nBravo\n',
  },
  {
    moved: 'Alpha',
    way: 'Down',
    page: '> [!NOTE]\n> Alpha\n\nBravo\n',
    becomes: 'Bravo\n\n> [!NOTE]\n> Alpha later\n',
  },
  {
    moved: 'Alpha',
    way: 'Up twice',
    page: 'Bravo\n\nCharlie\n\nAlpha\n',
    becomes: 'Alpha later\n\nBravo\n\nCharlie\n',
  },
])(
  'what an agent writes in "Alpha" stays whole while somebody moves "$moved": $way in $page',
  async ({ moved, way, page, becomes }) => {
    const { mover, writer, deliver } = twoWindows(page);
    const end = textPosition(writer.editor, 'Alpha') + 'Alpha'.length;
    writer.editor.commands.insertContentAt(end, ' la');
    deliver();
    writer.editor.commands.insertContentAt(end + ' la'.length, 'ter');

    const [direction, twice] = way.split(' ');
    const arrow = `{Arrow${direction}}`.repeat(twice ? 2 : 1);
    await typeAt(
      mover.editor,
      textPosition(mover.editor, moved),
      `{ControlOrMeta>}{Shift>}${arrow}{/Shift}{/ControlOrMeta}`,
    );
    deliver();

    expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
  },
);

test.each([
  { who: 'a colleague, whose cursor is seen,', hasCursor: true, moved: 'Bravo', way: 'Up' },
  { who: 'an agent, there last of all,', hasCursor: false, moved: 'Alpha', way: 'Down' },
])(
  'what $who writes in "Alpha" stays whole when somebody moves "$moved" and an agent has written in "Bravo" too',
  async ({ hasCursor, moved, way }) => {
    const { mover, writer, deliver } = twoWindows('Alpha\n\nBravo\n');
    const writeBehind = (words: string, added: string) => {
      const end = textPosition(writer.editor, words) + words.length;
      writer.editor.commands.insertContentAt(end, added);
    };
    if (hasCursor) {
      await typeAt(writer.editor, textPosition(writer.editor, 'Alpha'), '{End}');
      showCursorOf(writer, mover);
    } else {
      writeBehind('Alpha', ' la');
      deliver();
    }
    writeBehind('Bravo', '!');
    deliver();
    if (!hasCursor) {
      writeBehind('Alpha la', 't');
      deliver();
    }
    writeBehind(hasCursor ? 'Alpha' : 'Alpha lat', hasCursor ? ' later' : 'er');

    await typeAt(
      mover.editor,
      textPosition(mover.editor, moved),
      `{ControlOrMeta>}{Shift>}{Arrow${way}}{/Shift}{/ControlOrMeta}`,
    );
    deliver();

    const becomes = 'Bravo!\n\nAlpha later\n';
    expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
  },
);

interface Others {
  write(behind: string, words: string): void;
  remove(line: string): void;
  relink(line: string): void;
  deliver(): void;
  move(line: string, way: 'Up' | 'Down'): Promise<void>;
}

test.each<{ when: string; act: (others: Others) => Promise<void>; becomes: string }>([
  {
    when: 'its last save changed the line above too',
    act: async ({ write, deliver, move }) => {
      write('Start', '!');
      write('Alpha', ' la');
      deliver();
      write('Alpha la', 'ter');
      await move('Bravo', 'Up');
    },
    becomes: 'Start!\n\nBravo\n\nAlpha later\n\nCharlie\n',
  },
  {
    when: 'somebody has deleted the line above meanwhile',
    act: async ({ write, remove, deliver, move }) => {
      write('Bravo', ' la');
      deliver();
      remove('Start');
      deliver();
      write('Bravo la', 'ter');
      await move('Alpha', 'Down');
    },
    becomes: 'Bravo later\n\nAlpha\n\nCharlie\n',
  },
  {
    when: 'its last save changed only a link in it, and the line above',
    act: async ({ write, relink, deliver, move }) => {
      write('Start', '!');
      relink('Alpha');
      deliver();
      write('Alpha', ' later');
      await move('Bravo', 'Up');
    },
    becomes: 'Start!\n\nBravo\n\n[Alpha](new.md) later\n\nCharlie\n',
  },
  {
    when: 'another line has just moved past it',
    act: async ({ write, deliver, move }) => {
      write('Alpha', ' la');
      deliver();
      write('Bravo', '!');
      deliver();
      await move('Bravo', 'Up');
      deliver();
      write('Alpha la', 'ter');
      await move('Charlie', 'Up');
    },
    becomes: 'Start\n\nBravo!\n\nCharlie\n\nAlpha later\n',
  },
])('an agent goes on in the line that one moves past, when $when', async ({ act, becomes }) => {
  const { mover, writer, deliver } = twoWindows('Start\n\nAlpha\n\nBravo\n\nCharlie\n');
  const { editor } = writer;
  await act({
    deliver,
    write: (behind, words) =>
      editor.commands.insertContentAt(textPosition(editor, behind) + behind.length, words),
    remove: (line) => {
      const from = textPosition(editor, line) - 1;
      editor.commands.deleteRange({ from, to: from + line.length + 2 });
    },
    relink: (line) => {
      const from = textPosition(editor, line);
      const link = editor.schema.marks.link.create({ href: 'new.md' });
      editor.view.dispatch(editor.state.tr.addMark(from, from + line.length, link));
    },
    move: (line, way) =>
      typeAt(
        mover.editor,
        textPosition(mover.editor, line),
        `{ControlOrMeta>}{Shift>}{Arrow${way}}{/Shift}{/ControlOrMeta}`,
      ),
  });
  deliver();

  expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
});

const callout = (text: string) => `<Callout type="note">\n\n${text}\n\n</Callout>`;
const accordion = (text: string) => `<Accordion title="More">\n\n${text}\n\n</Accordion>`;

async function openedLine(editor: Editor, text: string) {
  const line = () =>
    [...editor.view.dom.querySelectorAll('p')].find((p) => p.textContent.includes(text));
  await expect.poll(line).toBeTruthy();
  line()?.closest('details')?.setAttribute('open', '');
  expect(line()?.checkVisibility()).toBe(true);
  return line;
}

test.each([
  {
    page: 'an open accordion above a callout',
    boxes: [accordion('Mine'), callout('Theirs')],
    correction: '',
  },
  {
    page: 'an open accordion above another one',
    boxes: [accordion('Mine'), accordion('Theirs')],
    correction: '',
  },
  {
    page: 'a callout above a tab group, corrected in the same moment,',
    boxes: [callout('Mine'), '<Tabs>\n<Tab label="One">\n\nTheirs\n\n</Tab>\n</Tabs>'],
    correction: 'All ',
  },
])(
  'a word being typed in $page stays there when somebody else selects the lower box and moves it up',
  async ({ boxes, correction }) => {
    const { mover, writer, deliver } = twoWindows(`${boxes.join('\n\n')}\n`);
    const windows = [mover, writer].map(({ editor }, key) =>
      createElement(EditorContent, { editor, key }),
    );
    renderWithI18n(createElement('div', null, windows));
    const line = await openedLine(writer.editor, 'Mine');
    await typeAt(writer.editor, textPosition(writer.editor, 'Mine') + 'Mine'.length, ' la');
    showCursorOf(writer, mover);
    deliver();

    mover.editor.view.focus();
    mover.editor.commands.insertContentAt(textPosition(mover.editor, 'Mine'), correction);
    mover.editor.commands.setNodeSelection(mover.editor.state.doc.child(0).nodeSize);
    showCursorOf(mover, writer);
    await expect.poll(() => writer.editor.view.dom.querySelector('.colleague')).toBeTruthy();
    await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}');
    writer.editor.view.focus();
    deliver();
    await userEvent.keyboard('t');
    await expect.poll(() => line()?.checkVisibility()).toBe(true);
    await userEvent.keyboard('er');
    deliver();

    for (const { editor } of [mover, writer]) {
      const texts = editor.state.doc.children.map(({ textContent }) => textContent);
      expect(texts).toEqual(['Theirs', `${correction}Mine later`]);
    }
  },
);

test.each([
  { way: 'Down', boxes: ['Mine', 'Theirs'], becomes: ['Theirs', 'Mine later'] },
  { way: 'Up', boxes: ['Theirs', 'Mine'], becomes: ['Mine later', 'Theirs'] },
])(
  'an accordion one writes in, with words somebody else has marked, and the one Arrow$way moves it past both stay open',
  async ({ way, boxes, becomes }) => {
    const { mover, writer, deliver } = twoWindows(`${boxes.map(accordion).join('\n\n')}\n`);
    const { editor } = mover;
    renderWithI18n(createElement(EditorContent, { editor }));
    const lines = [await openedLine(editor, 'Mine'), await openedLine(editor, 'Theirs')];
    const from = textPosition(writer.editor, 'Mine');
    writer.editor.view.focus();
    writer.editor.commands.setTextSelection({ from, to: from + 'Mine'.length });
    showCursorOf(writer, mover);
    await expect.poll(() => editor.view.dom.querySelector('.colleague')).toBeTruthy();

    await typeAt(editor, from + 'Mine'.length, ' la');
    deliver();
    await userEvent.keyboard(`{ControlOrMeta>}{Shift>}{Arrow${way}}{/Shift}{/ControlOrMeta}ter`);

    const texts = editor.state.doc.children.map(({ textContent }) => textContent);
    expect(texts).toEqual(becomes);
    expect(lines.map((line) => line()?.checkVisibility())).toEqual([true, true]);
  },
);

test('two accordions stay open when somebody else moves one, and one moves the other back and forth with Undo', async () => {
  const { mover, writer, deliver } = twoWindows(`${accordion('Mine')}\n\n${accordion('Theirs')}\n`);
  const { editor } = writer;
  renderWithI18n(createElement(EditorContent, { editor }));
  const lines = [await openedLine(editor, 'Mine'), await openedLine(editor, 'Theirs')];
  const seen = () => ({
    texts: editor.state.doc.children.map(({ textContent }) => textContent),
    open: lines.map((line) => line()?.checkVisibility()),
  });
  await typeAt(editor, textPosition(editor, 'Mine') + 'Mine'.length, '!');
  showCursorOf(writer, mover);
  deliver();

  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Theirs'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowUp');
  deliver();
  expect(seen()).toEqual({ texts: ['Theirs', 'Mine!'], open: [true, true] });

  for (const [key, texts] of [
    ['Mod-Shift-ArrowUp', ['Mine!', 'Theirs']],
    ['Mod-z', ['Theirs', 'Mine!']],
    ['Mod-Shift-ArrowUp', ['Mine!', 'Theirs']],
  ] as const) {
    pressEditorKey(editor, key);
    expect(seen()).toEqual({ texts, open: [true, true] });
  }
  await userEvent.keyboard('!');
  expect(seen()).toEqual({ texts: ['Mine!!', 'Theirs'], open: [true, true] });
});

test('a word half typed in Japanese goes on when somebody else moves the line below it up', async () => {
  const { mover, writer, deliver } = twoWindows('Mine\n\nTheirs\n');
  const compose = (text: string) =>
    cdp().send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await typeAt(writer.editor, textPosition(writer.editor, 'Mine') + 'Mine'.length, ' ');
  showCursorOf(writer, mover);
  deliver();

  await compose('にほ');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Theirs'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowUp');
  const ended = vi.fn();
  writer.editor.view.dom.addEventListener('compositionend', ended);
  deliver();
  await compose('にほん');
  expect(ended).not.toHaveBeenCalled();
  await cdp().send('Input.insertText', { text: '日本' });
  await expect.poll(() => writer.editor.view.composing).toBe(false);
  deliver();

  const texts = [mover, writer].map(({ editor }) => saved(editor));
  expect(texts).toEqual(['Theirs\n\nMine 日本\n', 'Theirs\n\nMine 日本\n']);
});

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

const CALLOUT = callout('In the callout');
const ACCORDION = '<Accordion title="More" defaultOpen>\n\nIn the accordion\n\n</Accordion>';

function blockWith({ doc }: Editor['state'], words: string): number {
  let pos = 0;
  doc.forEach((node, offset) => {
    if (node.textContent.includes(words)) pos = offset;
  });
  return pos;
}

function dragBlock({ state, view }: Editor, words: string, to: 'the top' | 'the end' | 'a cell') {
  const node = NodeSelection.create(state.doc, blockWith(state, words));
  view.dispatch(state.tr.setSelection(node));
  view.dragging = Object.assign({ slice: node.content(), move: true }, { node });
  const block = view.nodeDOM(blockWith(state, to === 'the end' ? 'End' : 'Top'));
  assert(block instanceof HTMLElement);
  const edge = to === 'a cell' ? view.dom.querySelector('td p') : block;
  assert(edge instanceof HTMLElement);
  const { left, top, bottom } = edge.getBoundingClientRect();
  const place =
    to === 'the top'
      ? { clientX: left + 99, clientY: bottom - 1 }
      : { clientX: left + 1, clientY: top + 1 };
  expect(view.posAtCoords({ left: place.clientX, top: place.clientY })).not.toBeNull();
  const event = { ...place, bubbles: true, cancelable: true, dataTransfer: new DataTransfer() };
  view.dom.dispatchEvent(new DragEvent('drop', event));
}

test.each([
  {
    boxes: [CALLOUT, ACCORDION],
    writesIn: 'In the callout',
    moved: 'In the accordion',
    to: 'the top',
    becomes: ['Top', 'In the accordion', 'In the callout later', 'End'],
  },
  {
    boxes: [ACCORDION, CALLOUT],
    writesIn: 'In the accordion',
    moved: 'In the accordion',
    to: 'the end',
    becomes: ['Top', 'In the callout', 'In the accordion later', 'End'],
  },
  {
    boxes: [CALLOUT, 'Between', ACCORDION],
    writesIn: 'Between',
    moved: 'In the accordion',
    to: 'the top',
    becomes: ['Top', 'In the accordion', 'In the callout', 'Between later', 'End'],
  },
] as const)(
  'a word being typed after "$writesIn" stays whole when somebody else drags "$moved" to $to',
  async ({ boxes, writesIn, moved, to, becomes }) => {
    const { mover, writer, deliver } = twoWindows(['Top', ...boxes, 'End\n'].join('\n\n'));
    const windows = [mover, writer].map(({ editor }, key) =>
      createElement(EditorContent, { editor, key }),
    );
    renderWithI18n(createElement('div', null, windows));
    const shows = ({ editor }: Person) => editor.view.dom.textContent.includes(moved);
    await expect.poll(() => shows(mover) && shows(writer)).toBe(true);
    const end = textPosition(writer.editor, writesIn) + writesIn.length;
    await typeAt(writer.editor, end, ' lat{ArrowLeft}');
    showCursorOf(writer, mover);

    dragBlock(mover.editor, moved, to);
    deliver();
    writer.editor.view.focus();
    await userEvent.keyboard('{ArrowRight}er');
    deliver();

    for (const { editor } of [mover, writer])
      expect(editor.state.doc.children.map(({ textContent }) => textContent)).toEqual(becomes);
  },
);

test('a callout dropped on a cell, which takes none, stays in the page of everybody', async () => {
  const { mover, writer, deliver } = twoWindows(
    `Top\n\n${CALLOUT}\n\n| A | B |\n| --- | --- |\n| cell | last |\n`,
  );
  const { editor } = mover;
  renderWithI18n(createElement(EditorContent, { editor }));
  await expect.poll(() => editor.view.dom.textContent).toContain('In the callout');
  const before = saved(editor);

  dragBlock(editor, 'In the callout', 'a cell');
  deliver();

  expect([saved(editor), saved(writer.editor)]).toEqual([before, before]);
});

test('what an agent writes in a block stays whole when somebody drags the one above it down past it', async () => {
  const { mover, writer, deliver } = twoWindows('Top\n\nBravo\n\nAlpha\n\nEnd\n');
  const end = textPosition(writer.editor, 'Alpha') + 'Alpha'.length;
  writer.editor.commands.insertContentAt(end, ' la');
  deliver();
  writer.editor.commands.insertContentAt(end + ' la'.length, 'ter');

  dragBlock(mover.editor, 'Bravo', 'the end');
  deliver();

  const becomes = 'Top\n\nAlpha later\n\nBravo\n\nEnd\n';
  expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
});

test('what an agent writes in one of the blocks that are passed stays whole, also with a colleague in the one that is dragged', async () => {
  const { mover, writer, deliver } = twoWindows('Top\n\nAlpha\n\nCharlie\n\nBravo\n\nEnd\n');
  const alpha = textPosition(writer.editor, 'Alpha') + 'Alpha'.length;
  await typeAt(writer.editor, textPosition(writer.editor, 'Bravo'), '{End}');
  showCursorOf(writer, mover);
  writer.editor.commands.insertContentAt(alpha, ' later');

  dragBlock(mover.editor, 'Bravo', 'the top');
  deliver();

  const becomes = 'Top\n\nBravo\n\nAlpha later\n\nCharlie\n\nEnd\n';
  expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
});

test('one goes on in the box that somebody drags up although a third cursor stands in the one it passes', async () => {
  const { mover, writer, deliver } = twoWindows(
    `Top\n\n${CALLOUT}\n\n${callout('Bravo')}\n\nEnd\n`,
  );
  const windows = [mover, writer].map(({ editor }, key) =>
    createElement(EditorContent, { editor, key }),
  );
  renderWithI18n(createElement('div', null, windows));
  await expect.poll(() => writer.editor.view.dom.textContent).toContain('Bravo');
  placePeerCaret(mover, 'In the callout');
  await typeAt(writer.editor, textPosition(writer.editor, 'Bravo') + 'Bravo'.length, '!');
  showCursorOf(writer, mover);
  deliver();

  dragBlock(mover.editor, 'Bravo', 'the top');
  deliver();
  writer.editor.view.focus();
  await userEvent.keyboard(' later');
  deliver();

  for (const { editor } of [mover, writer]) {
    const texts = editor.state.doc.children.map(({ textContent }) => textContent);
    expect(texts).toEqual(['Top', 'Bravo! later', 'In the callout', 'End']);
  }
});

test('a block dropped where it was keeps the words that somebody else is writing in it', async () => {
  const { mover, writer, deliver } = twoWindows('Top\n\nBravo\n\nEnd\n');
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Bravo') + 5, ' later');

  dragBlock(mover.editor, 'Bravo', 'the top');
  deliver();

  expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([
    'Top\n\nBravo later\n\nEnd\n',
    'Top\n\nBravo later\n\nEnd\n',
  ]);
});

test.each([
  { page: LINES, becomes: 'Alpha\n\nBravo later\n\nCharlie\n' },
  { page: STEPS, becomes: '1. Alpha\n2. Bravo later\n3. Charlie\n' },
])(
  'what a colleague writes in "Bravo" after somebody has moved it up stays when that is undone: $page',
  async ({ page, becomes }) => {
    const { mover, writer, deliver } = twoWindows(page);
    await typeAt(
      mover.editor,
      textPosition(mover.editor, 'Bravo'),
      '{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}',
    );
    deliver();
    const end = textPosition(writer.editor, 'Bravo') + 'Bravo'.length;
    writer.editor.commands.insertContentAt(end, ' later');
    deliver();

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    deliver();

    expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
  },
);
