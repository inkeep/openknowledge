import { EditorView } from '@codemirror/view';
import { Editor } from '@tiptap/core';
import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { registerEditor, unregisterEditor } from './active-editor';
import { fullPageCmCommands } from './full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from './full-page-cm-views';
import {
  applyRemoteChange,
  buildSeededPatternDProvider,
  fakeClipboard,
} from './pattern-d-provider.test-helper';
import { landingFlashField } from './plugins/landing-flash-source';
import { revealSearchHit } from './reveal-search-hit';
import { __resetScrollRestoreCoordination } from './scroll-restore-coordination';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const PAGE = 'guides/river.md';
const BEDS = 'The path runs between the flower beds.\n\n'.repeat(40);

beforeEach(() => {
  __resetScrollRestoreCoordination();
  window.location.hash = `#/${PAGE}`;
  onTestFinished(() => {
    window.location.hash = '';
  });
});

function pane(className = '') {
  const element = document.body.appendChild(document.createElement('div'));
  element.className = className;
  element.style.cssText = 'height: 300px; width: 500px; overflow: auto';
  onTestFinished(() => element.remove());
  return element;
}

function openInPageEditor(markdown: string) {
  const shared = buildSeededPatternDProvider('search-hit', (doc) => replaceRawBody(doc, markdown));
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: shared.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  editor.mount(pane());
  registerEditor(PAGE, editor);
  onTestFinished(() => {
    unregisterEditor(PAGE, editor);
    editor.destroy();
    shared.cleanup();
  });
  const marked = () => editor.view.dom.querySelector('.ok-find-match-active');
  return {
    editor,
    marked,
    markedParagraph: () => marked()?.closest('p')?.textContent,
    changeByAnother: (next: string) =>
      applyRemoteChange(shared.ydoc, (remote) => replaceRawBody(remote, next)),
  };
}

function openInMarkdownView(text: string, className?: string) {
  const view = new EditorView({
    doc: text,
    extensions: [landingFlashField, EditorView.theme({ '&': { height: '100%' } })],
    parent: pane(className),
  });
  registerFullPageCmView(PAGE, view, 'sourceEditor', fullPageCmCommands);
  onTestFinished(() => {
    unregisterFullPageCmView(PAGE, view);
    view.destroy();
  });
  const marks = () => [...view.dom.querySelectorAll('.cm-searchMatch-selected')];
  return { view, marked: () => marks().map((mark) => mark.textContent) };
}

const framesLater = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

describe('a search result opened in the page editor', () => {
  test('marks the longest searched word in the sentence it showed, with the cursor behind it, until the next key', async () => {
    const { editor, marked, markedParagraph } = openInPageEditor(
      `Past the gate the spillway drops to the lake.\n\n${BEDS}Past the gate the spillway drops to the river.\n`,
    );
    revealSearchHit(PAGE, 'gate spillway', 'Past the gate the spillway drops to the river.');

    await expect.poll(markedParagraph).toBe('Past the gate the spillway drops to the river.');
    expect(marked()).toHaveTextContent('spillway');
    await expect.poll(marked).toBeInViewport();
    const { selection, doc } = editor.state;
    expect(selection.empty).toBe(true);
    expect(doc.textBetween(selection.$head.start(), selection.head)).toBe(
      'Past the gate the spillway',
    );

    await userEvent.keyboard('{Shift}');
    expect(marked()).toBeNull();
  });

  test('stays at the top when its sentence is gone, although a similar one remains', async () => {
    const { editor, marked } = openInPageEditor(
      `${BEDS}In spring the northern spillway carries meltwater from the upper lake.\n`,
    );
    revealSearchHit(
      PAGE,
      'spillway',
      'After the storm the northern spillway lost its railing, and a crew closed the footbridge.',
    );
    await framesLater();
    expect(marked()).toBeNull();
    expect(editor.state.selection.head).toBe(1);

    revealSearchHit(
      PAGE,
      'spillway',
      'In spring the northern spillway carries meltwater from the upper lake.',
    );
    await expect.poll(marked).toHaveTextContent('spillway');
  });

  test.each([
    {
      change: 'was changed at one end',
      markdown: 'Past the gate the spillway drops to the lake.',
      snippet: 'Past the gate the spillway drops to the river.',
    },
    {
      change: 'has a picture with a long description beside the words',
      markdown:
        'Read the spillway guide ![A detailed description of the north embankment and emergency overflow channel](diagram.png).',
      snippet:
        'Read the spillway guide A detailed description of the north embankment and emergency overflow channel.',
    },
  ])('finds a sentence that $change', async ({ markdown, snippet }) => {
    const { marked } = openInPageEditor(`${BEDS}${markdown}\n`);
    revealSearchHit(PAGE, 'spillway', snippet);
    await expect.poll(marked).toHaveTextContent('spillway');
    await expect.poll(marked).toBeInViewport();
  });

  test.each([
    {
      where: 'a link to a page',
      markdown: 'Water leaves by the [[Upper Spillway]] in spring.',
      snippet: 'Water leaves by the Upper Spillway in spring.',
      node: 'wikiLink',
    },
    {
      where: 'a tag',
      markdown: 'Ask about #spillway today.',
      snippet: 'Ask about #spillway today.',
      node: 'tag',
    },
  ])('marks a word inside $where, with the cursor behind it', async (shown) => {
    const { editor, marked } = openInPageEditor(`${BEDS}${shown.markdown}\n`);
    revealSearchHit(PAGE, 'spillway', shown.snippet);
    await expect.poll(marked).not.toBeNull();
    expect(editor.state.selection.$head.nodeBefore?.type.name).toBe(shown.node);
  });

  test('keeps its mark on the words while somebody else edits above and below, and drops it when they change the words', async () => {
    const { marked, markedParagraph, changeByAnother } = openInPageEditor(
      'First note.\n\nThe spillway drops to the river.\n\nLast note.\n',
    );
    revealSearchHit(PAGE, 'spillway', 'The spillway drops to the river.');
    await expect.poll(marked).toHaveTextContent('spillway');

    changeByAnother('First note, and more.\n\nThe spillway drops to the river.\n\nLast note.\n');
    expect(marked()).toHaveTextContent('spillway');
    changeByAnother(
      'First note, and more.\n\nThe spillway drops to the river.\n\nLast note, and more.\n',
    );
    expect(marked()).toHaveTextContent('spillway');
    expect(markedParagraph()).toBe('The spillway drops to the river.');

    changeByAnother(
      'First note, and more.\n\nThe weir drops to the river.\n\nLast note, and more.\n',
    );
    expect(marked()).toBeNull();
  });
});

describe('a search result opened in the Markdown view', () => {
  test('finds the sentence on a page that has no page editor, past its properties and a long link address', async () => {
    const link = `[needle](https://example.com/${'long/'.repeat(20)})`;
    const { view, marked } = openInMarkdownView(
      `---\ntitle: needle is the right term\n---\n\n${BEDS}${link} is the right term.\n`,
    );
    revealSearchHit(PAGE, 'needle', 'needle is the right term.');
    await expect.poll(marked).toEqual(['needle']);
    expect(view.state.sliceDoc(view.state.selection.main.head)).toMatch(/^\]\(https/);
  });

  test('stays at the top when only a property still has the sentence', async () => {
    const { view, marked } = openInMarkdownView(
      `---\ntitle: needle is the right term\n---\n\n${BEDS}A thimble helps.\n`,
    );
    revealSearchHit(PAGE, 'needle', 'needle is the right term');
    await framesLater();
    expect(marked()).toEqual([]);
    expect(view.state.selection.main.head).toBe(0);

    revealSearchHit(PAGE, 'thimble', 'A thimble helps.');
    await expect.poll(marked).toEqual(['thimble']);
  });

  test('leaves a Markdown view that the page editor has replaced alone', async () => {
    const markdown = `${BEDS}The spillway drops to the river.\n`;
    const source = openInMarkdownView(markdown, 'ok-mode-hidden');
    const { marked } = openInPageEditor(markdown);
    revealSearchHit(PAGE, 'spillway', 'The spillway drops to the river.');
    await expect.poll(marked).toHaveTextContent('spillway');
    expect(source.view.state.selection.main.head).toBe(0);
  });
});
