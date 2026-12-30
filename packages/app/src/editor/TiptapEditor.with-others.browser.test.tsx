import type { HocuspocusProvider } from '@hocuspocus/provider';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import type { AgentFlashEntry } from '@inkeep/openknowledge-core/types/awareness';
import { cleanup as leavePage } from '@testing-library/react';
import { type Editor, getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { act, Suspense } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, type Locator, page, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { PageListProvider } from '@/components/PageListContext';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { paintsOnTop } from '../../tests/foundation/paints-on-top.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { getEditorForDoc } from './active-editor';
import { DOCUMENT_SCROLL_HOST_CLASS } from './document-scrollports';
import { __resetCacheForTests } from './editor-cache';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';
import { __resetMountPromiseCache } from './mount-promise';
import {
  appendToParagraph,
  applyRemoteChange,
  buildSeededPatternDProvider,
} from './pattern-d-provider.test-helper';
import { placePeerCaret } from './peer-caret.test-helper';
import { SourceEditor } from './SourceEditor';
import { TiptapEditor } from './TiptapEditor';

const context = vi.hoisted(() => ({
  activePath: '',
  systemProvider: null as unknown,
}));

vi.mock('./DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./DocumentContext')>()),
  useDocumentContext: () => ({
    principal: null,
    activeProvider: null,
    openTarget: () => {},
    recycleDocument: () => {},
    ...context,
  }),
}));

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

const markdownManager = new MarkdownManager({ extensions: coreExtensions });

function seedMarkdown(ydoc: Y.Doc, markdown: string): void {
  prosemirrorJSONToYXmlFragment(
    getSchema(sharedExtensions),
    markdownManager.parseWithFallback(markdown),
    ydoc.getXmlFragment('default'),
  );
  ydoc.getText('source').insert(0, markdown);
}

interface OpenPage {
  readonly ydoc: Y.Doc;
  readonly provider: HocuspocusProvider;
  readonly system: Awareness;
  readonly scroller: HTMLElement;
  readonly editor: Editor;
}

async function openPage(
  markdown: string,
  mode: 'visual' | 'source' = 'visual',
  knowsTheBrain = true,
): Promise<OpenPage> {
  const { documentPath, ydoc, provider, cleanup } = buildSeededPatternDProvider(
    'with-others',
    (document) => seedMarkdown(document, markdown),
  );
  const systemDoc = new Y.Doc();
  const system = new Awareness(systemDoc);
  context.activePath = documentPath;
  context.systemProvider = knowsTheBrain
    ? { document: systemDoc, awareness: system, on: () => {}, off: () => {} }
    : null;
  onTestFinished(() => {
    __resetMountPromiseCache();
    __resetCacheForTests();
    cleanup();
    system.destroy();
    systemDoc.destroy();
  });
  const portalTarget = document.createElement('div');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await act(async () => {
    renderWithI18n(
      <PageListProvider enabled={false}>
        <div
          className={DOCUMENT_SCROLL_HOST_CLASS}
          data-testid="editor-scroll-container"
          style={{ width: 600, height: 400, overflow: 'auto' }}
        >
          <Suspense fallback={null}>
            <TiptapEditor
              provider={provider}
              isSourceMode={mode === 'source'}
              portalTarget={portalTarget}
            />
            {mode === 'source' ? (
              <SourceEditor
                documentPath={documentPath}
                provider={provider}
                ytext={ydoc.getText('source')}
                isSourceModeActive
                isSlideDeck={false}
              />
            ) : null}
          </Suspense>
        </div>
      </PageListProvider>,
    );
  });
  vi.unstubAllGlobals();
  await expect.poll(() => getEditorForDoc(documentPath)).not.toBeNull();
  const editor = getEditorForDoc(documentPath);
  assert(editor);
  const scroller = page.getByTestId('editor-scroll-container').element();
  assert(scroller instanceof HTMLElement);
  return { ydoc, provider, system, scroller, editor };
}

const THREE_LINES = 'Alpha line.\n\nBravo line.\n\nCharlie line.\n';
const QUIET_MS = 1_000;

function useActivityClock(): void {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function brainActivity({ system }: OpenPage): number {
  return system.getLocalState()?.humanPresence.lastActiveAt;
}

function published({ provider, system }: OpenPage) {
  return { page: provider.awareness?.getLocalState(), brain: system.getLocalState() };
}

test('your presence counts your caret as activity, and not what someone else types above it', async () => {
  const opened = await openPage(THREE_LINES);
  const { editor, ydoc } = opened;
  expect(published(opened).brain?.humanPresence, 'you show on the page as it opens').toMatchObject({
    currentDoc: context.activePath,
  });
  useActivityClock();
  await userEvent.click(page.getByText('Bravo line.'));
  await userEvent.keyboard('{End}');
  vi.advanceTimersByTime(QUIET_MS);
  const idle = published(opened);
  expect(idle.brain?.humanPresence).toMatchObject({
    currentDoc: context.activePath,
    lastActiveAt: idle.page?.lastActiveAt,
  });
  const caret = editor.state.selection.head;

  applyRemoteChange(ydoc, (remote) =>
    appendToParagraph(remote.getXmlFragment('default'), 0, ' Typed by a peer.'),
  );
  vi.advanceTimersByTime(QUIET_MS);

  await expect.element(page.getByText('Alpha line. Typed by a peer.')).toBeVisible();
  expect(editor.state.selection.head).toBe(caret + ' Typed by a peer.'.length);
  expect(published(opened)).toEqual(idle);

  await userEvent.keyboard('{ArrowLeft}');
  vi.advanceTimersByTime(QUIET_MS);

  expect(brainActivity(opened)).toBeGreaterThan(idle.page?.lastActiveAt);
  expect(published(opened).page?.lastActiveAt).toBe(brainActivity(opened));
});

test('in the Markdown editor too, your typing is activity and what a peer types above it is not', async () => {
  const opened = await openPage(THREE_LINES, 'source');
  const { ydoc } = opened;
  const source = page.getByRole('textbox', { name: 'Markdown source' });
  await expect.element(source).toBeVisible();
  useActivityClock();
  await userEvent.click(source.getByText('Bravo line.'));
  await userEvent.keyboard('{End}');
  vi.advanceTimersByTime(QUIET_MS);
  const idle = published(opened);
  const idleSince = brainActivity(opened);

  applyRemoteChange(ydoc, (remote) => remote.getText('source').insert(0, 'Typed by a peer. '));
  vi.advanceTimersByTime(QUIET_MS);

  await expect.element(source.getByText('Typed by a peer. Alpha line.')).toBeVisible();
  expect(published(opened)).toEqual(idle);

  await userEvent.keyboard('!');

  await expect.element(source.getByText('Bravo line.!')).toBeVisible();
  expect(brainActivity(opened)).toBeGreaterThan(idleSince);
});

test('in the Markdown editor, selecting a word is activity and a peer replacing it is not', async () => {
  const opened = await openPage(THREE_LINES, 'source');
  const { ydoc } = opened;
  const source = page.getByRole('textbox', { name: 'Markdown source' });
  await expect.element(source).toBeVisible();
  useActivityClock();
  vi.advanceTimersByTime(QUIET_MS);
  const beforeSelecting = brainActivity(opened);
  await userEvent.dblClick(source.getByText('Bravo line.'), { position: { x: 5, y: 5 } });
  expect(getSelection()?.toString()).toBe('Bravo');
  vi.advanceTimersByTime(QUIET_MS);
  const idle = published(opened);
  expect(brainActivity(opened)).toBeGreaterThan(beforeSelecting);

  applyRemoteChange(ydoc, (remote) => {
    const text = remote.getText('source');
    const at = text.toString().indexOf('Bravo');
    text.delete(at, 'Bravo'.length);
    text.insert(at, 'Tango');
  });
  vi.advanceTimersByTime(QUIET_MS);

  await expect.element(source.getByText('Tango line.')).toBeVisible();
  expect(published(opened)).toEqual(idle);
});

test("letters typed while the page marks an agent's edit all stay", async () => {
  const { editor, ydoc, scroller } = await openPage(THREE_LINES);
  await userEvent.click(page.getByText('Bravo line.'));
  editor.commands.setTextSelection(editor.state.selection.$head.end());
  useActivityClock();

  applyRemoteChange(ydoc, (remote) => {
    appendToParagraph(remote.getXmlFragment('default'), 0, ' Added by the agent.');
    remote.getMap<AgentFlashEntry>('agent-flash').set('write-1', {
      agentId: 'agent-1',
      timestamp: Date.now() + 1,
      type: 'insert',
    });
  });
  expect(scroller.querySelector('[data-agent-flash-state="editing"]')).not.toBeNull();
  await userEvent.keyboard(' Still typing.');

  await expect.element(page.getByText('Bravo line. Still typing.')).toBeVisible();
  await expect.element(page.getByText('Alpha line. Added by the agent.')).toBeVisible();
});

test("leaving a page while an agent's edit is marked clears the mark from the kept editor", async () => {
  const { editor, ydoc } = await openPage(THREE_LINES);
  const mark = () => editor.view.dom.querySelector('.ok-agent-insert-flash');
  useActivityClock();
  applyRemoteChange(ydoc, (remote) => {
    appendToParagraph(remote.getXmlFragment('default'), 0, ' Added by the agent.');
    remote.getMap<AgentFlashEntry>('agent-flash').set('write-1', {
      agentId: 'agent-1',
      timestamp: Date.now() + 1,
      type: 'insert',
    });
  });
  expect(mark()).not.toBeNull();

  leavePage();

  expect(editor.isDestroyed).toBe(false);
  expect(mark()).toBeNull();
});

test('looking into a broken block and leaving it writes nothing to the page everyone shares', async () => {
  const { ydoc, scroller } = await openPage(
    'Before.\n\n<Foo>\nfirst\nsecond\nthird\n</Bar>\n\nAfter.\n',
  );
  const codeEditor = () => scroller.querySelector('.raw-mdx-fallback-wrapper .cm-content');
  await expect.poll(codeEditor).not.toBeNull();
  const block = page.getByRole('textbox', { name: /broken MDX source/i });
  const updates = vi.fn();
  ydoc.on('update', updates);

  await userEvent.click(block.getByText('third'));
  const focusedCodeEditor = () => scroller.querySelector('.cm-focused');
  await expect.poll(focusedCodeEditor).not.toBeNull();
  await userEvent.click(page.getByText('After.'));
  await expect.poll(focusedCodeEditor).toBeNull();

  expect(updates).not.toHaveBeenCalled();
  await expect.element(block.getByText('third')).toBeVisible();
});

test.each(['light', 'dark'])(
  'with reduced motion, the line an agent adds is marked by a still bar, with no movement and no wash, in the %s theme',
  async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    onTestFinished(() => document.documentElement.classList.remove('dark'));
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const { ydoc } = await openPage(THREE_LINES);

    applyRemoteChange(ydoc, (remote) => {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('Added by the agent.')]);
      remote.getXmlFragment('default').push([paragraph]);
      remote.getMap<AgentFlashEntry>('agent-flash').set('write-1', {
        agentId: 'agent-1',
        timestamp: Date.now() + 1,
        type: 'insert',
      });
    });

    const line = page.getByText('Added by the agent.');
    await expect.element(line).toBeVisible();
    const added = line.element().closest('.ProseMirror > *');
    assert(added);
    await expect.poll(() => added.getAnimations().length).toBeGreaterThan(0);
    const animations = added.getAnimations();
    for (const animation of animations) animation.pause();
    const lookAt = (time: number) => {
      for (const animation of animations) animation.currentTime = time;
      const { transform, backgroundColor, boxShadow } = getComputedStyle(added);
      return { transform, backgroundColor, boxShadow };
    };
    const still = { transform: 'none', backgroundColor: 'rgba(0, 0, 0, 0)' };
    expect(lookAt(160)).toMatchObject(still);
    expect(lookAt(2_000)).toMatchObject({
      ...still,
      boxShadow: expect.stringMatching(/^rgb\(.* inset$/),
    });
  },
);

interface Point {
  readonly x: number;
  readonly y: number;
}

async function drawnPeer(): Promise<{ caret: HTMLElement; name: HTMLElement }> {
  await expect.poll(() => document.querySelector('.collaboration-cursor__caret')).not.toBeNull();
  const caret = document.querySelector<HTMLElement>('.collaboration-cursor__caret');
  const name = document.querySelector<HTMLElement>('.collaboration-cursor__label');
  assert(caret && name);
  return { caret, name };
}

test('somebody who puts their caret on the page shows their name beside it for a moment', async () => {
  const opened = await openPage(THREE_LINES);
  placePeerCaret(opened, 'Bravo');
  const { name } = await drawnPeer();
  await expect.element(name).toHaveClass('is-temporarily-visible');
});

test('somebody who appears with text selected keeps their name beside it', async () => {
  const opened = await openPage(THREE_LINES);
  placePeerCaret(opened, 'Bravo', { selecting: 'Bravo' });
  const { name } = await drawnPeer();
  await expect.element(name).toHaveClass('has-active-selection');
});

test("a peer's selection and an overlapping Find result stay distinct in forced colors", async () => {
  const opened = await openPage('A river bend and a shallow river.');
  await emulateForcedColors('light');
  opened.editor.commands.setFindQuery('river');
  placePeerCaret(opened, 'shallow river', { selecting: 'shallow river' });
  const selected = page.getByText('shallow', { exact: true });
  await expect.element(selected).toBeVisible();
  const prefix = getComputedStyle(selected.element());
  const hit = getComputedStyle(page.getByText('river', { exact: true }).last().element());
  expect.soft(prefix.borderTopWidth).not.toBe('0px');
  expect.soft(hit.borderTopWidth).not.toBe('0px');
  expect.soft(hit.outlineStyle).not.toBe(prefix.outlineStyle);

  opened.editor.commands.setFindQuery('');
  opened.editor.commands.selectAll();
  const copied = new DataTransfer();
  opened.editor.view.dom.dispatchEvent(
    new ClipboardEvent('copy', { clipboardData: copied, bubbles: true, cancelable: true }),
  );
  expect(copied.getData('text/html')).toContain('shallow river');
  expect(copied.getData('text/html')).not.toContain('dotted');
});

test.each(['ltr', 'rtl'])(
  "a peer's name sits whole on top of its caret in a table cell, in a %s interface",
  async (direction) => {
    document.documentElement.dir = direction;
    onTestFinished(() => document.documentElement.removeAttribute('dir'));
    const opened = await openPage('| Action | Owner |\n| --- | --- |\n| Invite | Yes |\n');

    placePeerCaret(opened, 'Yes');
    const { caret, name } = await drawnPeer();

    await expect
      .poll(() => {
        const at = caret.getBoundingClientRect();
        const label = name.getBoundingClientRect();
        return label.bottom <= at.top && Math.abs(label.left - at.left) <= 2;
      })
      .toBe(true);
    expect(name.textContent).toBe('Alex');
    expect(paintsOnTop(name)).toBe(true);
    expect(Number.parseFloat(getComputedStyle(caret).borderLeftWidth)).toBeGreaterThan(0);
  },
);

test.each<{
  press: string;
  on: (line: Locator, at: Point) => Promise<void>;
  selects: readonly [from: number, to: number];
  typed: string;
}>([
  {
    press: 'click',
    on: (line, position) => line.click({ position, force: true }),
    selects: [9, 9],
    typed: 'Alpha brXavo charlie',
  },
  {
    press: 'double click',
    on: (line, position) => line.dblClick({ position, force: true }),
    selects: [7, 12],
    typed: 'Alpha X charlie',
  },
  {
    press: 'Shift+click',
    on: (line, position) => line.click({ position, force: true, modifiers: ['Shift'] }),
    selects: [1, 9],
    typed: 'Xavo charlie',
  },
  {
    press: 'drag',
    on: async (line, position) => {
      const { left, top } = line.element().getBoundingClientRect();
      const wordEnd = document.createRange();
      wordEnd.setStart(line.element().firstChild ?? line.element(), 'Alpha bravo'.length);
      onTestFinished(() => commands.mouse(['up']));
      await commands.mouse([
        { to: { x: left + position.x, y: top + position.y } },
        'down',
        { to: { x: wordEnd.getBoundingClientRect().left, y: top + position.y }, steps: 5 },
        'up',
      ]);
    },
    selects: [9, 12],
    typed: 'Alpha brX charlie',
  },
])(
  "a $press on a peer's caret does what it does on the text behind it",
  async ({ on, selects, typed }) => {
    const opened = await openPage('Alpha bravo charlie\n');
    const { editor } = opened;
    editor.commands.focus('start');
    placePeerCaret(opened, 'Alpha br');
    const { caret } = await drawnPeer();
    const line = editor.view.dom.querySelector('p');
    assert(line);
    await expect.poll(() => caret.getBoundingClientRect().height).toBeGreaterThan(0);
    const drawn = caret.getBoundingClientRect();
    const text = line.getBoundingClientRect();

    await on(page.elementLocator(line), {
      x: drawn.left + drawn.width / 2 - text.left,
      y: drawn.top + drawn.height / 2 - text.top,
    });
    await expect
      .poll(() => [editor.state.selection.from, editor.state.selection.to])
      .toEqual(selects);
    await userEvent.keyboard('X');

    expect(line.textContent).toBe(typed);
  },
);

test("a peer's caret scrolled out of a wide table is hidden with its name and does not widen the page", async () => {
  const columns = Array.from({ length: 14 }, (_, column) => `Measurement${column}`);
  const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |\n`;
  const opened = await openPage(
    `${row(columns)}${row(columns.map(() => '---'))}${row(columns.map((_, column) => `Value${column}`))}`,
  );
  const { scroller } = opened;
  const wrapper = scroller.querySelector('.tableWrapper');
  assert(wrapper);
  expect(wrapper.scrollWidth).toBeGreaterThan(wrapper.clientWidth);
  const pageWidth = scroller.scrollWidth;

  placePeerCaret(opened, 'Value13');
  const { caret, name } = await drawnPeer();

  await expect.element(caret).not.toBeVisible();
  await expect.element(name).not.toBeVisible();
  expect(scroller.scrollWidth).toBe(pageWidth);

  wrapper.scrollLeft = wrapper.scrollWidth;
  await expect.element(caret).toBeVisible();
});

const TALL_TABLE = `| Column A | Column B |\n| --- | --- |\n${Array.from({ length: 35 }, (_, row) => `| Row ${row} | Value ${row} |`).join('\n')}\n`;

test("a peer's caret in a table's header stays in the header while the header stays pinned", async () => {
  const opened = await openPage(`${TALL_TABLE}\nAfter the table.\n`);
  const { scroller } = opened;
  placePeerCaret(opened, 'Column A');
  const { caret } = await drawnPeer();
  const header = scroller.querySelector('th');
  const table = header?.closest('table');
  assert(header && table);

  scroller.scrollTop = 320;

  await expect
    .poll(() => header.getBoundingClientRect().top - table.getBoundingClientRect().top)
    .toBeGreaterThan(40);
  await expect
    .poll(() => {
      const cell = header.getBoundingClientRect();
      const at = caret.getBoundingClientRect();
      return (
        at.height > 0 &&
        at.top >= cell.top - 1 &&
        at.bottom <= cell.bottom + 1 &&
        at.left >= cell.left - 1 &&
        at.left <= cell.right + 1
      );
    })
    .toBe(true);
});

test('the parts of a numbered list stay apart while a colleague has the page open as Markdown', async () => {
  const { editor, provider, system } = await openPage(
    '1. one\n2. two\n\nnote\n\n3. three\n\nend\n',
  );
  const colleague = new Awareness(new Y.Doc());
  onTestFinished(() => colleague.destroy());
  const announce = (state: Record<string, unknown>) => {
    colleague.setLocalState(state);
    const update = encodeAwarenessUpdate(colleague, [colleague.clientID]);
    applyAwarenessUpdate(system, update, 'remote');
  };
  const counts = () => [...editor.view.dom.querySelectorAll('ol')].map((list) => list.start);
  announce({ humanPresence: { currentDoc: provider.configuration.name } });
  editor.commands.setTextSelection(textPosition(editor, 'note'));
  editor.commands.deleteNode('paragraph');
  expect(editor.state.doc.textContent).toBe('onetwothreeend');
  expect(counts()).toEqual([1, 3]);

  announce({ humanPresence: { currentDoc: 'another.md' } });
  editor.commands.setTextSelection(textPosition(editor, 'two') + 3);
  editor.commands.splitListItem('listItem');
  editor.commands.insertContent('new');
  await expect.poll(counts).toEqual([1]);
  expect(editor.state.doc.textContent).toBe('onetwonewthreeend');
});

test('the parts of a numbered list stay apart in a window that can’t tell who else is there', async () => {
  const { editor } = await openPage('1. one\n\nnote\n\n2. two\n', 'visual', false);
  editor.commands.setTextSelection(textPosition(editor, 'note'));
  editor.commands.deleteNode('paragraph');
  expect(editor.state.doc.textContent).toBe('onetwo');
  expect(editor.view.dom.querySelectorAll('ol')).toHaveLength(2);
});
