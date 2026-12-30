import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { DecorationSet, EditorView } from '@tiptap/pm/view';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '../clipboard/clipboard-editor.test-helper';
import { joinQuickChangesIntoOneUndoStep, textPosition } from '../editor-rig.test-helper';
import { buildPageEditor, nextFrame, savedMarkdown, showOnPage } from '../page-editor.test-helper';
import { appendToParagraph, applyRemoteChange } from '../pattern-d-provider.test-helper';
import { insertParagraphAt } from '../y-fragment-seed.test-helper';
import {
  chunkWrapperDecorationKey,
  chunkWrapperDecorationPlugin,
} from './chunk-wrapper-decoration';
import { linkResolutionDecorationKey } from './link-resolution-decoration';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*', toDOM: () => ['p', 0] },
    list: { group: 'block', content: 'paragraph+', toDOM: () => ['ul', 0] },
    text: {},
  },
});

test('preserves chunk decorations across updates with unchanged inputs', ({ onTestFinished }) => {
  const builds = vi.spyOn(DecorationSet, 'create');
  onTestFinished(() => {
    builds.mockRestore();
  });

  const host = document.createElement('div');
  document.body.append(host);
  onTestFinished(() => host.remove());

  const first = schema.node('paragraph', null, schema.text('First block'));
  const second = schema.node('paragraph', null, schema.text('Second block'));
  const third = schema.node('paragraph', null, schema.text('Third block'));
  const doc = schema.node('doc', null, [first, second, third]);
  const view = new EditorView(host, {
    state: EditorState.create({ doc, plugins: [chunkWrapperDecorationPlugin()] }),
  });
  onTestFinished(() => view.destroy());

  const renderedBlocks = (attribute: string) =>
    Array.from(view.dom.querySelectorAll(`p[${attribute}]`), (block) => block.textContent);
  const selected = () => renderedBlocks('data-ok-selection-block');
  const fresh = () => renderedBlocks('data-ok-fresh-block');
  const refreshLinks = () => {
    view.dispatch(view.state.tr.setMeta(linkResolutionDecorationKey, { refresh: true }));
  };

  const firstBlock = view.nodeDOM(0);
  assert(firstBlock instanceof HTMLElement);
  expect(getComputedStyle(firstBlock).contentVisibility).toBe('visible');
  const height = getComputedStyle(firstBlock).height;
  expect(Number.parseFloat(height)).toBeGreaterThan(0);
  expect(selected()).toEqual(['First block']);
  expect(firstBlock.style.getPropertyValue('--ok-cv-h')).toBe('');

  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
  expect(firstBlock.style.getPropertyValue('--ok-cv-h')).toBe('');

  const initialBuilds = builds.mock.calls.length;
  expect(initialBuilds).toBeGreaterThan(0);
  refreshLinks();
  refreshLinks();
  const linkRefreshRebuilds = builds.mock.calls.length - initialBuilds;
  expect(selected()).toEqual(['First block']);
  expect(firstBlock.style.getPropertyValue('--ok-cv-h')).toBe(height);

  const beforeSameBlockMove = builds.mock.calls.length;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
  const sameBlockMoveRebuilds = builds.mock.calls.length - beforeSameBlockMove;
  const secondTextPos = first.nodeSize + 1;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, secondTextPos)));
  expect(selected()).toEqual(['First block', 'Second block']);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, secondTextPos)));
  expect(selected()).toEqual(['Second block']);
  const previouslySelectedBlock = view.nodeDOM(0);
  assert(previouslySelectedBlock instanceof HTMLElement);
  expect(previouslySelectedBlock.style.getPropertyValue('--ok-cv-h')).toBe(height);

  const beforeDocEdit = builds.mock.calls.length;
  view.dispatch(view.state.tr.insertText(' revised', view.state.doc.content.size - 1));
  expect(view.dom.lastElementChild?.textContent).toBe('Third block revised');
  expect(fresh()).toEqual([]);
  expect(builds.mock.calls.length).toBeGreaterThan(beforeDocEdit);

  view.dispatch(
    view.state.tr.insert(
      view.state.doc.content.size,
      schema.node('paragraph', null, schema.text('New block')),
    ),
  );
  expect(fresh()).toEqual(['New block']);
  const beforeFreshRefresh = builds.mock.calls.length;
  refreshLinks();
  const freshBlockRefreshRebuilds = builds.mock.calls.length - beforeFreshRefresh;
  expect(fresh()).toEqual(['New block']);
  view.dispatch(view.state.tr.setMeta(chunkWrapperDecorationKey, { releaseFresh: true }));
  expect(fresh()).toEqual([]);

  expect({ linkRefreshRebuilds, sameBlockMoveRebuilds, freshBlockRefreshRebuilds }).toEqual({
    linkRefreshRebuilds: 0,
    sameBlockMoveRebuilds: 0,
    freshBlockRefreshRebuilds: 0,
  });

  view.dispatch(
    view.state.tr.setSelection(
      TextSelection.create(view.state.doc, 2, view.state.doc.content.size - 1),
    ),
  );
  expect(selected()).toEqual(['First block', 'New block']);
});

test('reserves no height for a list while the caret moves between its items', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const items = ['One', 'Two'].map((text) => schema.node('paragraph', null, schema.text(text)));
  const doc = schema.node('doc', null, schema.node('list', null, items));
  const view = new EditorView(host, {
    state: EditorState.create({ doc, plugins: [chunkWrapperDecorationPlugin()] }),
  });
  onTestFinished(() => {
    view.destroy();
    host.remove();
  });
  const list = view.nodeDOM(0);
  assert.instanceOf(list, HTMLElement);

  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(doc)));
  expect(view.state.selection.$from.parent.textContent).toBe('Two');
  expect(list.style.getPropertyValue('--ok-cv-h')).toBe('');
});

async function openPage(lines: readonly string[]) {
  const { editor, shared } = buildPageEditor(lines.join('\n\n'));
  const { view } = editor;
  const page = (await showOnPage(editor)).firstElementChild;
  assert.instanceOf(page, HTMLElement);

  const blocks = () => [...view.dom.querySelectorAll<HTMLElement>(':scope > .ok-chunk-wrapper')];
  const block = (text: string) => {
    const found = blocks().filter(({ textContent }) => textContent === text);
    assert(found.length === 1, `one block reads "${text}"`);
    return found[0] as HTMLElement;
  };
  return {
    editor,
    shared,
    page,
    blocks,
    block,
    caretTo(text: string) {
      let end: number | undefined;
      view.state.doc.forEach((node, pos) => {
        if (node.textContent === text) end = pos + node.nodeSize - 1;
      });
      assert(end !== undefined, `the page has the line "${text}"`);
      editor.commands.setTextSelection(end);
    },
  };
}

function boxes(blocks: readonly HTMLElement[]) {
  return blocks.map((block) => {
    const { top, height } = block.getBoundingClientRect();
    return { text: block.textContent, top, height };
  });
}

type OpenPage = Awaited<ReturnType<typeof openPage>>;

describe('a key pressed in a new block before the page is drawn again', () => {
  const LINE = 'Start here:';

  function pressEnter(view: EditorView): { drawn: () => boolean } {
    let drawn = false;
    requestAnimationFrame(() => {
      drawn = true;
    });
    view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(view.state.selection.$from.parent.content.size).toBe(0);
    return { drawn: () => drawn };
  }

  async function typeNatively(text: string): Promise<void> {
    // oxlint-disable-next-line typescript/no-deprecated -- execCommand is the only way to run Chromium's native insertText, the command a keypress runs, in the same task as Enter
    document.execCommand('insertText', false, text);
    await Promise.resolve();
  }

  const caret = ({ state }: EditorView) => {
    const { parent, parentOffset } = state.selection.$from;
    return { line: parent.textContent, offset: parentOffset };
  };

  test('a marker typed right after Enter keeps the caret behind it, so a space makes it a list', async () => {
    const { editor, caretTo } = await openPage([LINE]);
    caretTo(LINE);
    const { drawn } = pressEnter(editor.view);
    await typeNatively('*');
    expect(drawn()).toBe(false);
    expect(caret(editor.view)).toEqual({ line: '*', offset: 1 });

    await userEvent.keyboard(' Milk');
    expect(savedMarkdown(editor)).toBe(`${LINE}\n\n* Milk\n`);
  });

  test('a letter typed right after a marker has become a list lands in the list', async () => {
    const { editor, caretTo } = await openPage([LINE]);
    caretTo(LINE);
    await userEvent.keyboard('{Enter}1.');
    let drawn = false;
    requestAnimationFrame(() => {
      drawn = true;
    });
    await typeNatively(' ');
    expect(editor.state.doc.lastChild?.type.name).toBe('list');
    await typeNatively('n');
    expect(drawn).toBe(false);
    expect(caret(editor.view)).toEqual({ line: 'n', offset: 1 });

    await userEvent.keyboard('ext');
    expect(savedMarkdown(editor)).toBe(`${LINE}\n\n1. next\n`);
  });

  test.each([
    { when: 'on a page at rest', flashing: false },
    { when: 'while an agent edit is marked with motion reduced', flashing: true },
  ])('moving back up right after Enter keeps the column, $when', async ({ flashing }) => {
    const { editor, page, caretTo } = await openPage([LINE, 'The agent added this line.']);
    if (flashing) {
      onTestFinished(async () => {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      });
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      Object.assign(page.dataset, { agentFlashState: 'editing', agentFlashPosition: 'append' });
    }
    caretTo(LINE);
    const { drawn } = pressEnter(editor.view);
    editor.commands.insertContent('A longer new line');
    document.getSelection()?.modify('move', 'backward', 'line');
    expect(drawn()).toBe(false);

    await expect.poll(() => caret(editor.view)).toEqual({ line: LINE, offset: LINE.length });
  });
});

const insertAsTheBrowserDoes = (text: string) => cdp().send('Input.insertText', { text });

test.each([
  ['the first item of a list', '- Ripe pears\n- Rye bread', 'o', userEvent.keyboard],
  ['a quote', '> Ripe pears\n>\n> Rye bread', 'o', userEvent.keyboard],
  ['a list, from an emoji on', '- Ripe pears\n- Rye bread', '🍐', insertAsTheBrowserDoes],
])(
  'one Undo takes back a word typed over the end of a line and %s',
  async (_what, block, first, type) => {
    const { editor } = await openPage(['Buy milk', block]);
    joinQuickChangesIntoOneUndoStep(editor);
    const before = savedMarkdown(editor);
    editor.commands.setTextSelection({
      from: textPosition(editor, 'milk'),
      to: textPosition(editor, ' pears'),
    });

    await type(first);
    await expect.poll(() => editor.view.dom.querySelector('[data-ok-fresh-block]')).toBeNull();
    await userEvent.keyboard('ld');
    expect(savedMarkdown(editor)).toContain(`Buy ${first}ld pears\n`);

    editor.commands.undo();
    expect(savedMarkdown(editor)).toBe(before);
  },
);

test.each(['x', 'fresh'])(
  '"%s" pasted over the end of a line and a list item stays when the word behind it is undone',
  async (words) => {
    const list = '- Ripe pears\n- Rye bread\n';
    const editor = await mountClipboardEditor(`Buy milk\n\n${list}`, null, {
      shared: new Y.Doc(),
    });
    editor.view.focus();
    joinQuickChangesIntoOneUndoStep(editor);
    editor.commands.setTextSelection({
      from: textPosition(editor, 'milk'),
      to: textPosition(editor, ' pears'),
    });

    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', words);
    dispatchClipboardEvent(editor, 'paste', clipboard);
    await expect.poll(() => editor.view.dom.querySelector('[data-ok-fresh-block]')).toBeNull();
    await userEvent.keyboard('er');
    expect(markdown.serialize(editor.getJSON())).toContain(`Buy ${words}er pears\n`);

    editor.commands.undo();
    expect(markdown.serialize(editor.getJSON())).toContain(`Buy ${words} pears\n`);
  },
);

test('a line break in place of the end of a line and a list item stays when the words behind it are undone', async () => {
  const { editor } = await openPage(['Buy milk', '- Ripe pears\n- Rye bread']);
  joinQuickChangesIntoOneUndoStep(editor);
  editor.commands.setTextSelection({
    from: textPosition(editor, 'milk'),
    to: textPosition(editor, 'pears'),
  });

  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.poll(() => editor.view.dom.querySelector('[data-ok-fresh-block]')).toBeNull();
  await userEvent.keyboard('old ');
  expect(savedMarkdown(editor)).toContain('Buy \\\nold pears\n');

  editor.commands.undo();
  expect(savedMarkdown(editor)).toContain('Buy \\\npears\n');
});

describe('blocks keep their place', () => {
  const LINES = ['# Layout', 'Departing line', 'Following line', 'Closing line', 'Peer line'];

  function expectReleased(block: HTMLElement): void {
    for (const animation of block.getAnimations()) animation.finish();
    expect(getComputedStyle(block).contentVisibility).toBe('auto');
  }

  function leave({ editor, block }: OpenPage, left: string): void {
    const departed = block(left);
    editor.commands.setTextSelection(1);
    expectReleased(departed);
  }

  const peerEdits = ({ shared }: OpenPage) =>
    applyRemoteChange(shared, (peer) =>
      appendToParagraph(peer.getXmlFragment('default'), 4, ' edited'),
    );

  test.each([
    {
      when: 'the caret leaves one of them',
      act: () => {},
      after: () => {},
      left: 'Departing line',
    },
    {
      when: 'the caret leaves one that was just made',
      act: ({ editor }: OpenPage) => {
        editor.commands.splitBlock();
        editor.commands.insertContent('New line');
      },
      after: () => {},
      left: 'New line',
    },
    {
      when: 'the caret leaves and then someone else edits below',
      act: () => {},
      after: peerEdits,
      left: 'Departing line',
    },
  ])('when $when', async ({ act, after, left }) => {
    const page = await openPage(LINES);
    page.caretTo('Departing line');
    act(page);
    const unchanged = page.blocks().filter(({ textContent }) => !textContent.startsWith('Peer'));
    const before = boxes(unchanged);

    page.editor.commands.setTextSelection(1);
    after(page);
    leave(page, left);

    expect(boxes(unchanged)).toEqual(before);
  });

  test('when a selection that reached into a table shrinks back out of it', async () => {
    const { editor, blocks } = await openPage([
      'Line above',
      '| Name | Team |\n| - | - |\n| Ada | Docs |',
      'Line below',
    ]);
    let cell: number | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (node.text === 'Name') cell = pos;
    });
    assert(cell !== undefined);
    editor.commands.setTextSelection({ from: 1, to: cell + 1 });
    expect(editor.state.selection.$to.index(0)).toBe(1);
    const before = boxes(blocks());

    editor.commands.setTextSelection({ from: 1, to: cell });
    expect(editor.state.selection.$to.index(0)).toBe(0);
    const [, table] = blocks();
    assert(table);
    expectReleased(table);

    expect(boxes(blocks())).toEqual(before);
  });

  test('in every frame while someone else adds one between them', async () => {
    const { shared, caretTo, blocks, block } = await openPage([
      '# Title',
      'Line above',
      'Line below',
      'Closing line',
    ]);
    caretTo('Closing line');
    const heights = () => boxes(blocks()).map(({ height }) => height);
    const tallest = Math.max(...heights());
    const top = block('Line below').getBoundingClientRect().top;

    applyRemoteChange(shared, (peer) =>
      insertParagraphAt(peer.getXmlFragment('default'), 2, 'New line'),
    );
    const seen = [];
    for (let frame = 0; frame < 3; frame++) {
      seen.push({
        tallest: Math.max(...heights()),
        below: block('Line below').getBoundingClientRect().top,
      });
      await nextFrame();
    }

    const { height } = block('New line').getBoundingClientRect();
    expect(height).toBeGreaterThan(0);
    const [first] = seen;
    assert(first);
    expect(first.below).toBeGreaterThanOrEqual(top + height);
    expect(seen).toEqual(seen.map(() => ({ tallest, below: first.below })));
    expectReleased(block('New line'));
  });
});
