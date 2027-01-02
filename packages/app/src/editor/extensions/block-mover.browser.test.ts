import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, Extension, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { createElement } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { collaborationCursorOverlayPlugin } from '../collaboration-cursor-overlay';
import { pressEditorKey, readUndoManager, textPosition } from '../editor-rig.test-helper';
import { PageHistory } from '../page-history';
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
      PageHistory,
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
const HEADINGS = '## Alpha\n\n## Bravo\n\n## Charlie\n';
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

test.each([{ colleagues: [] }, { colleagues: ['Alpha', 'Bravo'] }])(
  'Undo takes back a drop and none of the letters typed right before it, with cursors in $colleagues',
  ({ colleagues }) => {
    const { mover } = twoWindows('Top\n\nAlpha\n\nBravo\n\nEnd\n');
    for (const words of colleagues) placePeerCaret(mover, words);
    mover.editor.view.focus();
    mover.editor.commands.insertContentAt(textPosition(mover.editor, 'End') + 3, '!');

    dragBlock(mover.editor, 'Bravo', 'the top');
    expect(saved(mover.editor)).toBe('Top\n\nBravo\n\nAlpha\n\nEnd!\n');
    mover.editor.commands.undo();

    expect(saved(mover.editor)).toBe('Top\n\nAlpha\n\nBravo\n\nEnd!\n');
  },
);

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
  { page: HEADINGS, becomes: '## Alpha later\n\n## Bravo later\n\n## Charlie\n' },
  { page: STEPS, becomes: '1. Alpha later\n2. Bravo later\n3. Charlie\n' },
  {
    page: '1. Alpha\n1. Bravo\n1. Charlie\n',
    becomes: '1. Alpha later\n1. Bravo later\n1. Charlie\n',
  },
])(
  'what a colleague writes in "Alpha" and "Bravo" after somebody has moved one past the other stays when that is undone: $page',
  async ({ page, becomes }) => {
    const { mover, writer, deliver } = twoWindows(page);
    await typeAt(
      mover.editor,
      textPosition(mover.editor, 'Bravo'),
      '{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}',
    );
    deliver();
    for (const line of ['Alpha', 'Bravo']) {
      const end = textPosition(writer.editor, line) + line.length;
      writer.editor.commands.insertContentAt(end, ' later');
    }
    deliver();

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    deliver();

    expect([mover, writer].map(({ editor }) => saved(editor))).toEqual([becomes, becomes]);
  },
);

test('undoing a move keeps a colleague’s words in the heading they edited after two moves', () => {
  const { mover, writer, deliver } = twoWindows('## Packing\n\nTravel\n\nArrival\n');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Packing'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Packing'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  expect(saved(writer.editor)).toBe('Travel\n\nArrival\n\n## Packing\n');

  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Packing') + 7, ' list');
  deliver();
  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('Travel\n\n## Packing list\n\nArrival\n');
  mover.editor.commands.undo();
  deliver();
  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('## Packing list\n\nTravel\n\nArrival\n');
});

test('undoing a move leaves one copy of a letter a colleague retyped', () => {
  const { mover, writer, deliver } = twoWindows(HEADINGS);
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Alpha'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  const end = textPosition(writer.editor, 'Alpha') + 5;
  writer.editor.commands.deleteRange({ from: end - 1, to: end });
  writer.editor.commands.insertContentAt(end - 1, 'a');
  deliver();
  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(HEADINGS);
});

test.each<{ since: string; page: string; last: string; act: (writer: Editor) => void }>([
  {
    since: 'joined one to the line above it and taken that back',
    page: '- Top\n- Alpha\n- Bravo\n- Charlie\n',
    last: 'Charlie',
    act: (writer) => {
      writer.commands.setTextSelection(textPosition(writer, 'Bravo'));
      pressEditorKey(writer, 'Backspace');
      writer.commands.undo();
    },
  },
  {
    since: 'pressed Enter in the one that has another below it',
    page: '- Top\n- Alpha\n  - Bravo\n',
    last: 'Alpha',
    act: (writer) => {
      writer.commands.setTextSelection(textPosition(writer, 'Alpha') + 3);
      pressEditorKey(writer, 'Enter');
    },
  },
  {
    since: 'dragged a word of one into a new line below it',
    page: '- Top\n- Alpha team plan\n',
    last: 'plan',
    act: (writer) => {
      const word = textPosition(writer, 'team ');
      writer.commands.deleteRange({ from: word, to: word + 5 });
      writer.commands.setTextSelection(textPosition(writer, 'plan') + 4);
      pressEditorKey(writer, 'Enter');
      writer.commands.insertContent('team');
    },
  },
])(
  'no line goes when one takes back the line one has added and others were taken in under, after a colleague has $since',
  ({ page, last, act }) => {
    const { mover, writer, deliver } = twoWindows(page);
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Top') + 3);
    pressEditorKey(mover.editor, 'Enter');
    mover.editor.commands.insertContent('Today');
    readUndoManager(mover.editor)?.stopCapturing();
    const from = textPosition(mover.editor, 'Alpha');
    mover.editor.commands.setTextSelection({ from, to: textPosition(mover.editor, last) + 2 });
    pressEditorKey(mover.editor, 'Tab');
    deliver();
    act(writer.editor);
    deliver();

    for (const becomes of [page.replace('- Top\n', '- Top\n- Today\n'), page]) {
      mover.editor.commands.undo();
      deliver();
      for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(becomes);
    }
  },
);

const INVOICE = 'https://example.com/invoice';

test.each([
  {
    what: 'a page link that Enter has put into a new item',
    word: 'Budget',
    page: '- Top\n- Plan [[Budget]]\n\nEnd\n',
    moves: [['Plan', 'Tab']],
    act: (writer: Editor) => {
      writer.commands.setTextSelection(textPosition(writer, 'Plan') + 5);
      pressEditorKey(writer, 'Enter');
    },
  },
  {
    what: 'an amount that stands in another item now',
    word: '100',
    page: '- Top\n- Price TBD\n- Tax\n- Refund 100\n\nNotes\n\nEnd\n',
    moves: [
      ['Price', 'Mod-Shift-ArrowDown'],
      ['Notes', 'Mod-Shift-ArrowUp'],
    ],
    act: (writer: Editor) => {
      const amount = textPosition(writer, ' 100');
      writer.commands.deleteRange({ from: amount, to: amount + 4 });
      const open = textPosition(writer, 'TBD');
      writer.commands.insertContentAt({ from: open, to: open + 3 }, '100');
    },
  },
  {
    what: 'an amount that stands in the heading below its paragraph now',
    word: '100',
    page: 'Top\n\nPlan 100\n\n## Cost TBD\n\nEnd\n',
    moves: [['Plan', 'Mod-Shift-ArrowDown', 'Cost']],
    act: (writer: Editor) => {
      const amount = textPosition(writer, ' 100');
      writer.commands.deleteRange({ from: amount, to: amount + 4 });
      const open = textPosition(writer, 'TBD');
      writer.commands.insertContentAt({ from: open, to: open + 3 }, '100');
    },
  },
  {
    what: 'an amount that stands in an item now which one has lifted out from above another',
    word: '100',
    page: '- Plan\n  - Price\n  - Later\n- Refund 100\n\nNotes\n\nEnd\n',
    moves: [
      ['Price', 'Shift-Tab'],
      ['Notes', 'Mod-Shift-ArrowUp'],
    ],
    act: (writer: Editor) => {
      const amount = textPosition(writer, ' 100');
      writer.commands.deleteRange({ from: amount, to: amount + 4 });
      writer.commands.insertContentAt(textPosition(writer, 'Price') + 5, ' 100');
    },
  },
  {
    what: 'a page link that stands in the heading below its paragraph now, where another has taken its place',
    word: 'Budget',
    page: 'Top\n\nPlan [[Budget]]\n\n## Cost\n\n## End\n\nDone\n',
    moves: [['Plan', 'Mod-Shift-ArrowDown', 'Cost']],
    act: (writer: Editor) => {
      const { tr, schema } = writer.state;
      const link = textPosition(writer, 'Plan ') + 'Plan '.length;
      tr.setNodeAttribute(link, 'target', 'Travel');
      const cost = tr.mapping.map(textPosition(writer, 'Cost') + 'Cost'.length);
      tr.insert(cost, schema.node('wikiLink', { target: 'Budget' }));
      writer.view.dispatch(tr);
    },
  },
  {
    what: 'a page link that stands in the heading below its paragraph now, where the old one leads to a section',
    word: '[[Budget]]',
    page: 'Top\n\nPlan [[Budget]]\n\n## Cost\n\n## End\n\nDone\n',
    moves: [['Plan', 'Mod-Shift-ArrowDown', 'Cost']],
    act: (writer: Editor) => {
      const { tr, schema } = writer.state;
      tr.setNodeAttribute(textPosition(writer, 'Plan ') + 'Plan '.length, 'anchor', 'Travel');
      const cost = textPosition(writer, 'Cost') + 'Cost'.length;
      tr.insert(cost, schema.node('wikiLink', { target: 'Budget' }));
      writer.view.dispatch(tr);
    },
  },
  {
    what: 'a link that is on the paragraph above its heading now',
    word: INVOICE,
    page: `Top\n\nBudget\n\n## [Refund](${INVOICE})\n\n## End\n\nDone\n`,
    moves: [['Budget', 'Mod-Shift-ArrowDown', 'Refund']],
    act: (writer: Editor) => {
      const mark = (word: string) => {
        const from = textPosition(writer, word);
        writer.commands.setTextSelection({ from, to: from + word.length });
      };
      mark('Refund');
      writer.commands.unsetLink();
      mark('Budget');
      writer.commands.setLink({ href: INVOICE });
    },
  },
])('taking back every move leaves $what once on the page', ({ word, page, moves, act }) => {
  const { mover, writer, deliver } = twoWindows(page);
  for (const [first, key, last = first] of moves) {
    const [from, to] = [first, last].map((line) => textPosition(mover.editor, line));
    mover.editor.commands.setTextSelection({ from, to: to + 1 });
    expect(pressEditorKey(mover.editor, key).docMoved).toBe(true);
    deliver();
  }
  act(writer.editor);
  deliver();

  for (const step of ['undo', 'redo', 'undo'] as const) {
    for (let i = 0; i < moves.length; i++) {
      mover.editor.commands[step]();
      deliver();
      for (const { editor } of [mover, writer]) expect(saved(editor).split(word)).toHaveLength(2);
    }
  }
});

test('a word that a colleague has carried from a line one has taken out of its list is there once after both Undos', () => {
  const page = '- Alpha beta\n- Charlie\n\n## Notes\n\nEnd\n';
  const { mover, writer, deliver } = twoWindows(page);
  for (const [line, key] of [
    ['Notes', 'Mod-Shift-ArrowUp'],
    ['Alpha', 'Shift-Tab'],
  ]) {
    mover.editor.commands.setTextSelection(textPosition(mover.editor, line));
    expect(pressEditorKey(mover.editor, key).docMoved).toBe(true);
    deliver();
  }
  const word = textPosition(writer.editor, ' beta');
  writer.editor.commands.deleteRange({ from: word, to: word + 5 });
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Charlie') + 7, ' beta');
  deliver();

  for (let i = 0; i < 2; i++) mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(page);
});

test('a colleague’s words stay in a block one has moved after they had corrected another', () => {
  const { mover, writer, deliver } = twoWindows('## Packing\n\n## Travel\n\n## Arrival\n\nEnd\n');
  const move = (line: string, key: string) => {
    mover.editor.commands.setTextSelection(textPosition(mover.editor, line));
    expect(pressEditorKey(mover.editor, key).docMoved).toBe(true);
    deliver();
  };
  move('Packing', 'Mod-Shift-ArrowDown');
  const ending = textPosition(writer.editor, 'ing');
  writer.editor.commands.deleteRange({ from: ending, to: ending + 3 });
  deliver();
  move('Arrival', 'Mod-Shift-ArrowDown');
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Arrival') + 7, ' late');
  deliver();

  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('## Travel\n\n## Pack\n\n## Arrival late\n\nEnd\n');
});

const INVOICE_LINE = { type: 'paragraph', content: [{ type: 'text', text: 'Invoice' }] };
const INVOICE_NOTE = `Invoice <Callout type="note">see [the bill](${INVOICE}) first</Callout>`;

test.each([
  {
    where: 'quote',
    page: '> Price 100\n\nEnd\n',
    added: markdown.parse(INVOICE_NOTE).content?.[0],
    back: `> ${INVOICE_NOTE}\n>\n> **Price** 100\n\nEnd\n`,
  },
  {
    where: 'list',
    page: '- Price 100\n\nEnd\n',
    added: { type: 'listItem', content: [INVOICE_LINE] },
    back: '- Invoice\n- **Price** 100\n\nEnd\n',
  },
  {
    where: 'heading',
    page: '## Price 100\n\nEnd\n',
    added: { type: 'wikiLink', attrs: { target: 'Budget' } },
    back: '## [[Budget]]**Price** 100\n\nEnd\n',
  },
])(
  'one’s own correction from before a move is taken back where it was in a $where although a colleague has added something in front of it and changed its format',
  ({ page, added, back }) => {
    const { mover, writer, deliver } = twoWindows(page);
    const digit = textPosition(mover.editor, '100');
    mover.editor.commands.insertContentAt({ from: digit, to: digit + 1 }, '2');
    readUndoManager(mover.editor)?.stopCapturing();
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Price'));
    expect(pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown').docMoved).toBe(true);
    deliver();
    const from = textPosition(writer.editor, 'Price');
    writer.editor.commands.setTextSelection({ from, to: from + 5 });
    writer.editor.commands.toggleBold();
    const { tr, schema } = writer.editor.state;
    assert(added);
    const node = schema.nodeFromJSON(added);
    const price = tr.doc.resolve(from);
    const place = node.isInline
      ? price.start()
      : price.before(price.depth - (node.isTextblock ? 0 : 1));
    writer.editor.view.dispatch(tr.insert(place, node));
    deliver();

    for (let i = 0; i < 2; i++) mover.editor.commands.undo();
    deliver();

    for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(back);
  },
);

test('an amount that one’s own Undo has brought back stands once after a colleague has carried it into a moved block', () => {
  const page = '## Pay 100\n\n## Refund\n\nEnd\n';
  const { mover, writer, deliver } = twoWindows(page);
  const step = (act: () => void) => {
    act();
    readUndoManager(mover.editor)?.stopCapturing();
    deliver();
  };
  step(() => {
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Pay'));
    pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  });
  const amount = () => textPosition(mover.editor, ' 100');
  step(() => mover.editor.commands.deleteRange({ from: amount(), to: amount() + 4 }));
  step(() => mover.editor.commands.undo());
  step(() => mover.editor.commands.insertContentAt(textPosition(mover.editor, 'End') + 3, ' now'));
  step(() => {
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Refund'));
    pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  });
  const from = textPosition(writer.editor, ' 100');
  writer.editor.commands.deleteRange({ from, to: from + 4 });
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Refund') + 6, ' 100');
  deliver();

  for (let i = 0; i < 3; i++) mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(page);
});

test.each(['## Travel', '- Travel', '| Plan |\n| --- |\n| Travel |'])(
  'one’s own words come back into a line one has emptied and moved, where a colleague has written since: %j',
  (block) => {
    const { mover, writer, deliver } = twoWindows(`${block}\n\n## Notes\n`);
    const from = textPosition(mover.editor, 'Travel');
    mover.editor.commands.deleteRange({ from, to: from + 'Travel'.length });
    readUndoManager(mover.editor)?.stopCapturing();
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Notes'));
    expect(pressEditorKey(mover.editor, 'Mod-Shift-ArrowUp').docMoved).toBe(true);
    deliver();
    const { tr, schema } = writer.editor.state;
    let emptied = -1;
    tr.doc.descendants((node, pos) => {
      if (node.isTextblock && node.childCount === 0) emptied = pos + 1;
    });
    const words = [schema.node('wikiLink', { target: 'Budget' }), schema.text('later')];
    writer.editor.view.dispatch(tr.insert(emptied, words));
    deliver();

    for (let i = 0; i < 2; i++) mover.editor.commands.undo();
    deliver();

    for (const { editor } of [mover, writer])
      for (const words of ['Travel', '[[Budget]]', 'later']) expect(saved(editor)).toContain(words);
  },
);

test('a step that goes back to the first place is the first again although a file with numbers has come since', () => {
  const { mover, writer, deliver } = twoWindows('1. Freeze\n2. Build\n3. Check\n');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Freeze'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  const { state, view } = writer.editor;
  const tr = state.tr.insertText(' it', textPosition(writer.editor, 'Freeze') + 6);
  state.doc.child(0).forEach((_step, offset, index) => {
    tr.setNodeAttribute(tr.mapping.map(1 + offset), 'sourceOrdinal', index + 1);
  });
  view.dispatch(tr);
  deliver();

  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toMatch(/^1\. Freeze it\n/);
});

test('a word that a colleague has split off between two moves of its item is there after both Undos', () => {
  const { mover, writer, deliver } = twoWindows('- Top\n- Alpha\n- Bravo two\n');
  const move = (key: string) => {
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Bravo'));
    expect(pressEditorKey(mover.editor, key).docMoved).toBe(true);
    deliver();
  };
  move('Tab');
  writer.editor.commands.setTextSelection(textPosition(writer.editor, 'two'));
  pressEditorKey(writer.editor, 'Enter');
  deliver();
  move('Mod-Shift-ArrowUp');
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Bravo') + 5, ' later');
  deliver();

  for (let i = 0; i < 2; i++) {
    mover.editor.commands.undo();
    deliver();
    for (const { editor } of [mover, writer]) expect(saved(editor).split('two')).toHaveLength(2);
  }
});

test('what a colleague writes in a moved item stays when they have gone on in a line of its own below it', async () => {
  const { mover, writer, deliver } = twoWindows('- Alpha\n- Bravo\n- Charlie\n- End\n');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Bravo'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  await typeAt(writer.editor, textPosition(writer.editor, 'Bravo') + 5, ' later{Enter}Delta');
  deliver();
  expect(saved(mover.editor)).toBe('- Alpha\n- Charlie\n- Bravo later\n- Delta\n- End\n');

  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('- Alpha\n- Bravo later\n- Charlie\n- Delta\n- End\n');
});

test('a heading that Undo takes out of a hidden note comes back as it was when one moved it there', () => {
  const page = '## Bravo\n\n%%\nHidden\n%%\n\nEnd\n';
  const { mover, writer, deliver } = twoWindows(page);
  const { state, view } = mover.editor;
  const heading = state.doc.child(0);
  const note = textPosition(mover.editor, 'Hidden') + 'Hidden'.length + 1;
  const tr = state.tr.insert(note, heading).delete(0, heading.nodeSize);
  view.dispatch(tr.setMeta('uiEvent', 'drop'));
  deliver();
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Bravo') + 5, ' later');
  deliver();
  expect(saved(mover.editor)).toBe('%%\nHidden\n\n## Bravo later\n%%\n\nEnd\n');

  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(page);
});

test('Undo brings back a letter one has deleted right after lifting its item although a colleague writes in it', async () => {
  const { mover, writer, deliver } = twoWindows('- Trip\n  - Costs\n- Shipping\n');
  await typeAt(mover.editor, textPosition(mover.editor, 'Costs'), '{Backspace}{Delete}');
  deliver();
  expect(saved(writer.editor)).toBe('- Trip\n- osts\n- Shipping\n');
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'osts') + 4, ' later');
  deliver();

  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toContain('  - Costs');
});

test.each([
  { before: '## Travel', after: '### Travel' },
  { before: '## Travel', after: '## Travel' },
])(
  'undoing a paste over $before brings it back although a colleague has deleted $after',
  ({ before, after }) => {
    const page = `${before}\n\nBravo\n\nEnd\n`;
    const { mover, writer, deliver } = twoWindows(page);
    const to = textPosition(mover.editor, 'Bravo') + 'Bravo'.length + 1;
    const { content = [] } = markdown.parse(`Bravo\n\n${after}\n`);
    mover.editor.commands.insertContentAt({ from: 0, to }, content);
    deliver();
    expect(saved(writer.editor)).toBe(`Bravo\n\n${after}\n\nEnd\n`);
    const { doc } = writer.editor.state;
    const from = doc.child(0).nodeSize;
    writer.editor.commands.deleteRange({ from, to: from + doc.child(1).nodeSize });
    deliver();

    mover.editor.commands.undo();
    deliver();

    for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(page);
  },
);

test.each(['### North', '## North'])(
  'undoing a paste with "%s" brings back a line whose like a colleague has changed elsewhere in it',
  (revised) => {
    const page = '## North\n\nApproved\n\n## South\n\nNotes\n';
    const { mover, writer, deliver } = twoWindows(page);
    const { content = [] } = markdown.parse(`${revised}\n\n## South\n\nApproved\n\nNotes\n`);
    mover.editor.commands.insertContentAt(
      { from: 0, to: mover.editor.state.doc.content.size },
      content,
    );
    deliver();
    const from = textPosition(writer.editor, 'Approved');
    writer.editor.commands.insertContentAt({ from, to: from + 'Approved'.length }, 'Deferred');
    deliver();

    mover.editor.commands.undo();
    deliver();

    for (const { editor } of [mover, writer])
      expect(saved(editor)).toContain('## North\n\nApproved\n\n## South\n');
  },
);

test.each(['Move up', 'Move down'])(
  'what a colleague writes in two boxes stays when “%s” on one of them is undone',
  async (name) => {
    const box = (title: string) => `<Callout title="${title}">\n${title} body\n</Callout>`;
    const { mover, writer, deliver } = twoWindows(
      `<Callout title="Group">\n${box('First')}\n\n${box('Last')}\n</Callout>\n`,
    );
    const lines = ({ editor }: Person) =>
      editor.state.doc.child(0).children.map(({ textContent }) => textContent);
    renderWithI18n(createElement(EditorContent, { editor: mover.editor }));
    const shown = page.elementLocator(mover.editor.view.dom);
    await userEvent.click(shown.getByText(name === 'Move up' ? 'Last body' : 'First body'));
    await userEvent.click(shown.getByRole('button', { name }));
    deliver();
    expect(lines(writer)).toEqual(['Last body', 'First body']);
    for (const line of ['First body', 'Last body']) {
      const end = textPosition(writer.editor, line) + line.length;
      writer.editor.commands.insertContentAt(end, '!');
    }
    deliver();

    mover.editor.commands.undo();
    deliver();

    const becomes = ['First body!', 'Last body!'];
    expect([mover, writer].map(lines)).toEqual([becomes, becomes]);
  },
);

test.each([
  ['heading', '## Bravo'],
  ['to-do', '- [ ] Bravo'],
  ['quote', '> Bravo'],
  ['code block', '```\nBravo\n```'],
  ['box', callout('Bravo')],
  ['table', '| Who |\n| --- |\n| Bravo |'],
])(
  'what a colleague writes in a %s after one has moved it stays in it through Undo and Redo',
  (_kind, block) => {
    const { mover, writer, deliver } = twoWindows(`Top\n\n${block}\n\nTravel\n\nEnd\n`);
    const blocks = ({ editor }: Person) =>
      editor.state.doc.children.map(({ type, textContent }) => `${type.name}: ${textContent}`);
    const [top, moved, travel, end] = blocks(mover);
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Bravo'));
    pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
    deliver();
    writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Bravo') + 5, ' later');
    deliver();
    expect(blocks(mover)).toEqual([top, travel, `${moved} later`, end]);

    mover.editor.commands.undo();
    deliver();
    const back = [top, `${moved} later`, travel, end];
    expect([mover, writer].map(blocks)).toEqual([back, back]);

    mover.editor.commands.redo();
    deliver();
    const again = [top, travel, `${moved} later`, end];
    expect([mover, writer].map(blocks)).toEqual([again, again]);
  },
);

test.each([
  { key: 'Tab', page: '- Alpha\n- Bravo\n- Charlie\n' },
  { key: 'Tab', page: '1. Alpha\n1. Bravo\n1. Charlie\n' },
  { key: 'Shift-Tab', page: '- Alpha\n  - Bravo\n- Charlie\n' },
])(
  'what a colleague writes in an item after one has pressed $key in it stays through Undo and Redo: $page',
  ({ key, page }) => {
    const { mover, writer, deliver } = twoWindows(page);
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Bravo'));
    expect(pressEditorKey(mover.editor, key).docMoved).toBe(true);
    deliver();
    writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Bravo') + 5, ' later');
    deliver();
    const changed = saved(mover.editor);

    for (const [step, becomes] of [
      ['undo', page.replace('Bravo', 'Bravo later')],
      ['redo', changed],
    ] as const) {
      mover.editor.commands[step]();
      deliver();
      for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(becomes);
    }
  },
);

test.each([
  { at: 0, words: 'Now ' },
  { at: 5, words: ' later' },
])(
  'undoing the move of an item that is a link keeps "$words", which a colleague has written beside it',
  ({ at, words }) => {
    const { mover, writer, deliver } = twoWindows(`- [Alpha](${INVOICE})\n- Bravo\n`);
    mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Alpha'));
    pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
    deliver();
    writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Alpha') + at, {
      type: 'text',
      text: words,
    });
    deliver();
    const written = at === 0 ? `${words}[Alpha](${INVOICE})` : `[Alpha](${INVOICE})${words}`;
    expect(saved(mover.editor)).toBe(`- Bravo\n- ${written}\n`);

    mover.editor.commands.undo();
    deliver();

    for (const { editor } of [mover, writer]) expect(saved(editor)).toBe(`- ${written}\n- Bravo\n`);
  },
);

test('undoing the move of an empty heading keeps what a colleague has written in it', () => {
  const { mover, writer, deliver } = twoWindows('## \n\nTravel\n');
  mover.editor.commands.setTextSelection(1);
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  writer.editor.commands.insertContentAt(writer.editor.state.doc.content.size - 1, 'Packing');
  deliver();
  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer]) expect(saved(editor)).toBe('## Packing\n\nTravel\n');
});

test('one goes on in the cell of a table whose move one has taken back while a colleague writes in another row', async () => {
  const table = (ben: string, ava: string) =>
    `| Who | Plan |\n| --- | --- |\n| Ava | Pack${ava} |\n| Ben | Cook${ben} |\n\nTravel\n`;
  const { mover, writer, deliver } = twoWindows(table('', ''));
  const write = (behind: string, words: string) => {
    const end = textPosition(writer.editor, behind) + behind.length;
    writer.editor.commands.insertContentAt(end, words);
    deliver();
  };
  writer.editor.view.focus();
  writer.editor.commands.setTextSelection(textPosition(writer.editor, 'Travel'));
  showCursorOf(writer, mover);
  await typeAt(mover.editor, textPosition(mover.editor, 'Pack'), '{End}');
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  deliver();
  write('Cook', ' rice');
  mover.editor.commands.undo();
  deliver();

  write('rice', ' and beans');
  await userEvent.keyboard(' light');
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe(table(' rice and beans', ' light'));
});

test('a colleague’s words in an item stay when its move and a later one of the list around it are undone', () => {
  const { mover, writer, deliver } = twoWindows('- Alpha\n- Bravo\n\nDelta\n');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Alpha'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Delta'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowUp');
  deliver();
  expect(saved(writer.editor)).toBe('Delta\n\n- Bravo\n- Alpha\n');

  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Alpha') + 5, ' later');
  deliver();
  for (let i = 0; i < 2; i++) mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('- Alpha later\n- Bravo\n\nDelta\n');
});

test('the next Undo takes back one’s own last word after a move was undone in a line that others changed in two places', () => {
  const { mover, writer, deliver } = twoWindows('- Alpha\n- Bravo plan\n\nDinner\n');
  const write = ({ editor }: Person, behind: string, words: string) => {
    editor.commands.insertContentAt(textPosition(editor, behind) + behind.length, words);
    readUndoManager(editor)?.stopCapturing();
  };
  write(mover, 'Dinner', ' Friday');
  write(mover, 'plan', ' book');
  deliver();
  writer.editor.view.focus();
  writer.editor.commands.setTextSelection(textPosition(writer.editor, 'Alpha'));
  showCursorOf(writer, mover);
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Bravo'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowUp');
  deliver();
  write(writer, 'Bravo', ' daily');
  write(writer, 'book', ' call Maya');
  deliver();

  mover.editor.commands.undo();
  expect(saved(mover.editor)).toBe('- Alpha\n- Bravo daily plan book call Maya\n\nDinner Friday\n');
  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('- Alpha\n- Bravo daily plan call Maya\n\nDinner Friday\n');
});

test('a colleague’s words stay when Undo passes a step whose line they have deleted and takes back the move before it', () => {
  const { mover, writer, deliver } = twoWindows('## Packing\n\nTravel\n\nArrival\n');
  mover.editor.commands.setTextSelection(textPosition(mover.editor, 'Packing'));
  pressEditorKey(mover.editor, 'Mod-Shift-ArrowDown');
  const end = textPosition(mover.editor, 'Arrival') + 'Arrival'.length;
  mover.editor.commands.deleteRange({ from: end - 1, to: end });
  deliver();

  const line = writer.editor.state.doc.resolve(textPosition(writer.editor, 'Arriva'));
  writer.editor.commands.deleteRange({ from: line.before(), to: line.after() });
  writer.editor.commands.insertContentAt(textPosition(writer.editor, 'Packing') + 7, ' list');
  deliver();
  mover.editor.commands.undo();
  deliver();

  for (const { editor } of [mover, writer])
    expect(saved(editor)).toBe('## Packing list\n\nTravel\n');
});
