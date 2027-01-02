import { applyFastDiff } from '@inkeep/openknowledge-core/bridge/apply-diff';
import { isMacOS } from '@tiptap/core';
import { createDecoder, readVarString } from 'lib0/decoding';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { writeBlocks } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { BRAIN_SERVER } from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { getEditorForDoc } from '@/editor/active-editor';
import { appendToParagraph } from '@/editor/pattern-d-provider.test-helper';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from '@/lib/documents-events';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { toast } from '@/lib/toast';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { eventually, treeRow } from './file-tree-window.test-helper';

const safetyCopies = vi.hoisted(() => ({ canBeSaved: Promise.resolve(), letThemBeSaved() {} }));
vi.mock('@/editor/recovered-edits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/recovered-edits')>();
  const saveRecoveredEdit: typeof actual.saveRecoveredEdit = async (...edit) => {
    await safetyCopies.canBeSaved;
    return actual.saveRecoveredEdit(...edit);
  };
  return { ...actual, saveRecoveredEdit };
});
vi.mock('@/editor/recovered-edits-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/recovered-edits-notice')>()),
  showRecoveredEdit: () => {},
}));

const ABOVE = 'Somebody else types here. ';
const BELOW = 'Somebody else adds this.';
const LINE_END = isMacOS() ? '{Meta>}{ArrowRight}{/Meta}' : '{End}';
const OPEN_FIND = isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}';

const EDITORS = [
  { kind: 'visual editor', from: 'note.md', to: 'renamed.md', name: 'Page content' },
  { kind: 'Markdown editor', from: 'note.md', to: 'renamed.md', name: 'Markdown source' },
  { kind: 'text editor', from: 'note.txt', to: 'renamed.txt', name: /text editor$/ },
] as const;

type OpenEditor = (typeof EDITORS)[number];
type OpenedWindow = Awaited<ReturnType<typeof openBrainWindow>>;

const surface = ({ name }: OpenEditor) => page.getByRole('textbox', { name });
const activeTab = () =>
  document.querySelector('[data-editor-tab-sortable][data-active-tab="true"]')?.textContent;

afterEach(() => {
  safetyCopies.letThemBeSaved();
  toast.clearAll();
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
});

function holdSafetyCopies(): void {
  const { promise, resolve } = Promise.withResolvers<void>();
  Object.assign(safetyCopies, { canBeSaved: promise, letThemBeSaved: resolve });
}

function slowStorageForRenames() {
  const pool = window.__providerPool;
  if (!pool) throw new Error('The window has no open pages');
  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const rename = pool.renameAndClearPersistence.bind(pool);
  const spy = vi.spyOn(pool, 'renameAndClearPersistence').mockImplementation(async (...renamed) => {
    asked.resolve();
    await answered.promise;
    return rename(...renamed);
  });
  onTestFinished(() => {
    answered.resolve();
    spy.mockRestore();
  });
  return { asked: asked.promise, answer: () => answered.resolve() };
}

function holdCleanupOf(path: string) {
  const entry = window.__providerPool?.peek(path);
  const copy = entry?.kind === 'active' ? entry.persistence : null;
  if (!copy) throw new Error('The open page has no copy in this browser');
  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const clear = copy.clearData.bind(copy);
  const spy = vi.spyOn(copy, 'clearData').mockImplementation(async (...read) => {
    asked.resolve();
    await answered.promise;
    return clear(...read);
  });
  onTestFinished(() => {
    answered.resolve();
    spy.mockRestore();
  });
  return { asked: asked.promise, answer: () => answered.resolve() };
}

async function openAtTheMiddle(
  editor: OpenEditor,
  options: Partial<Parameters<typeof openBrainWindow>[0]> = {},
): Promise<OpenedWindow> {
  const opened = await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [editor.from],
    documentText: () => 'First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.',
    ...options,
  });
  opened.served.stampsLineage = true;
  await page.getByRole('treeitem', { name: editor.from, exact: true }).dblClick();
  await expect.element(page.getByText('Middle paragraph.').first()).toBeVisible();
  if (editor.kind === 'Markdown editor')
    await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
  await caretToEndOf('Middle paragraph.', editor);
  return opened;
}

async function caretToEndOf(paragraph: string, editor: OpenEditor, keys = ''): Promise<void> {
  await surface(editor).getByText(paragraph).click();
  await userEvent.keyboard(LINE_END + keys);
  if (editor.kind === 'visual editor')
    await eventually(() => hasReadTheSelection(editor.from)).toBe(true);
}

function hasReadTheSelection(path: string): boolean {
  const view = getEditorForDoc(path)?.view;
  const shown = document.getSelection();
  if (!view || !shown?.anchorNode || !shown.focusNode) return false;
  const { anchor, head } = view.state.selection;
  return (
    anchor === view.posAtDOM(shown.anchorNode, shown.anchorOffset) &&
    head === view.posAtDOM(shown.focusNode, shown.focusOffset)
  );
}

function typeAbove({ files, served }: OpenedWindow, path: string): void {
  const document = served.documents.get(files.idAt(path) ?? '');
  const paragraph = document?.getXmlFragment('default').get(0);
  const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (document === undefined || !(text instanceof Y.XmlText)) throw new Error('no page is served');
  document.getText('source').insert(0, ABOVE);
  text.insert(0, ABOVE);
}

function addBelow({ files, served }: OpenedWindow, path: string): void {
  const document = served.documents.get(files.idAt(path) ?? '');
  if (document === undefined) throw new Error('no page is served');
  const source = document.getText('source');
  source.insert(source.length, `\n\n${BELOW}`);
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(BELOW)]);
  document.getXmlFragment('default').push([paragraph]);
}

function servedParts({ files, served }: OpenedWindow, path: string) {
  const document = served.documents.get(files.idAt(path) ?? '');
  if (document === undefined) throw new Error('no page is served');
  return { source: document.getText('source'), blocks: document.getXmlFragment('default') };
}

function removeMiddle(opened: OpenedWindow, path: string): void {
  const { source, blocks } = servedParts(opened, path);
  const line = '\n\nMiddle paragraph.';
  source.delete(source.toString().indexOf(line), line.length);
  blocks.delete(1, 1);
}

function typeBehindMiddle(opened: OpenedWindow, path: string): void {
  const { source, blocks } = servedParts(opened, path);
  const line = 'Middle paragraph.';
  source.insert(source.toString().indexOf(line) + line.length, '!');
  appendToParagraph(blocks, 1, '!');
}

function moveFile({ files }: OpenedWindow, from: string, to: string): void {
  files.answer(new URL(`${BRAIN_SERVER}/v1/brains/local/documents/${files.idAt(from)}/move`), {
    method: 'POST',
    body: JSON.stringify({ path: to }),
  });
}

function connectionOf(path: string) {
  const provider = window.__providerPool?.peek(path)?.provider;
  if (!provider) throw new Error('The open page has no connection to its server');
  return provider;
}

function sendEdits(opened: OpenedWindow, path: string): void {
  const provider = connectionOf(path);
  const { doc } = servedParts(opened, path).source;
  if (doc) Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(doc), provider);
}

function sendToNewName({ from, to }: OpenEditor): void {
  emitProviderEvent(connectionOf(from), 'authenticationFailed', {
    reason: `rename-redirect:${to}`,
  });
}

function renameElsewhere(opened: OpenedWindow, editor: OpenEditor): void {
  moveFile(opened, editor.from, editor.to);
  sendToNewName(editor);
}

function renameInFileList(opened: OpenedWindow, from: string, to: string): void {
  moveFile(opened, from, to);
  emitDocumentsChanged(['files']);
}

function anotherEditorTakesFocus(before: Element): Promise<void> {
  return new Promise((resolve) => {
    const onFocus = ({ target }: FocusEvent) => {
      if (target === before || !(target instanceof HTMLElement) || !target.isContentEditable)
        return;
      document.removeEventListener('focusin', onFocus);
      resolve();
    };
    document.addEventListener('focusin', onFocus);
    onTestFinished(() => document.removeEventListener('focusin', onFocus));
  });
}

async function typeOnAfter(editor: OpenEditor, rename: () => void): Promise<void> {
  const reopened = anotherEditorTakesFocus(surface(editor).element());
  rename();
  await reopened;
  await userEvent.keyboard(' two');
}

function shownLines(editor: OpenEditor): string[] {
  return Array.from(surface(editor).element().children, (line) => line.textContent ?? '').filter(
    (line) => line.trim() !== '',
  );
}

test.each(EDITORS)(
  'the $kind keeps the caret where somebody types when the page is renamed and has new text above',
  async (editor) => {
    const opened = await openAtTheMiddle(editor);
    await userEvent.keyboard(' One');
    typeAbove(opened, editor.from);

    await typeOnAfter(editor, () => renameElsewhere(opened, editor));

    expect(shownLines(editor)).toEqual([
      `${ABOVE}First paragraph.`,
      'Middle paragraph. One two',
      'Last paragraph.',
    ]);
  },
);

test.each(
  EDITORS.flatMap((editor) => [
    { ...editor, held: 'caret', keys: '{ArrowLeft}{ArrowRight}', line: 'Last paragraph. two' },
    {
      ...editor,
      held: 'selection',
      keys: '{Shift>}{ArrowLeft}{/Shift}',
      line: 'Last paragraph two',
    },
  ]),
)(
  'the $kind keeps the $held at the end of the text when the page is renamed and has new text behind it',
  async ({ keys, line, ...editor }) => {
    const opened = await openAtTheMiddle(editor);
    await caretToEndOf('Last paragraph.', editor, keys);
    addBelow(opened, editor.from);

    await typeOnAfter(editor, () => renameElsewhere(opened, editor));

    expect(shownLines(editor)).toEqual(['First paragraph.', 'Middle paragraph.', line, BELOW]);
  },
);

test.each(EDITORS)(
  'the $kind keeps the caret behind a letter that the server did not get before the page was renamed',
  async (editor) => {
    const opened = await openAtTheMiddle(editor);
    await userEvent.keyboard(' On');
    opened.served.receivesTyping = false;
    await userEvent.keyboard('e');
    holdSafetyCopies();

    await typeOnAfter(editor, () => {
      opened.served.receivesTyping = true;
      renameElsewhere(opened, editor);
    });

    expect(shownLines(editor)).toEqual([
      'First paragraph.',
      'Middle paragraph. One two',
      'Last paragraph.',
    ]);
  },
);

test.each(EDITORS)(
  'the $kind finds the caret by its number when the server has made the renamed page anew',
  async (editor) => {
    const opened = await openAtTheMiddle(editor);
    const id = opened.files.idAt(editor.from) ?? '';
    opened.served.documents.get(id)?.destroy();
    opened.served.documents.delete(id);

    await typeOnAfter(editor, () => renameElsewhere(opened, editor));

    expect(shownLines(editor)).toEqual([
      'First paragraph.',
      'Middle paragraph. two',
      'Last paragraph.',
    ]);
  },
);

test.each(
  EDITORS.flatMap((editor) => [
    { ...editor, first: 'answer' },
    { ...editor, first: 'notice to open pages' },
  ]),
)(
  'the $kind keeps the caret where somebody types on while the rename they asked for is on its way, when its $first comes first',
  async ({ first, ...editor }) => {
    const answer = Promise.withResolvers<void>();
    const opened = await openAtTheMiddle(editor, {
      answerRequest: (url, init, files) => {
        if (!url.pathname.endsWith('/move')) return undefined;
        return answer.promise.then(() => {
          const moved = files.answer(url, init);
          if (moved === undefined) throw new Error('the server did not move the page');
          return moved;
        });
      },
    });
    const finished = Promise.withResolvers<void>();
    onTestFinished(
      subscribeToDocumentsChanged((channels) => {
        if (channels.includes('graph')) finished.resolve();
      }),
    );
    await page.getByRole('treeitem', { name: editor.from, exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await userEvent.fill(page.getByRole('textbox', { name: /^Rename / }), editor.to);
    await userEvent.keyboard('{Enter}');
    await caretToEndOf('Middle paragraph.', editor);
    await userEvent.keyboard(' One');

    await typeOnAfter(
      editor,
      first === 'answer' ? answer.resolve : () => renameElsewhere(opened, editor),
    );
    answer.resolve();
    await finished.promise;

    expect(shownLines(editor)).toEqual([
      'First paragraph.',
      'Middle paragraph. One two',
      'Last paragraph.',
    ]);
  },
);

const PAGE_EDITORS = EDITORS.filter(({ kind }) => kind !== 'text editor');

async function lookAtOtherPage(): Promise<void> {
  await page.getByRole('treeitem', { name: 'other.md', exact: true }).dblClick();
  await eventually(activeTab).toContain('other');
}

const tab = (path: string) => page.getByRole('button', { name: path, exact: true });

async function expectReading(editor: OpenEditor, text = surface(editor)): Promise<void> {
  const scrollHost = () => text.element().closest('.editor-doc-scroll');
  await eventually(() => document.activeElement === scrollHost()).toBe(true);
  const before = text.element().textContent;
  await userEvent.keyboard('two');
  expect(text.element().textContent).toBe(before);
}

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, when: 'before' },
    { ...editor, when: 'during' },
    { ...editor, when: 'during, known only from the file list' },
    { ...editor, when: 'twice during' },
    { ...editor, when: 'during, and back to the old name' },
    { ...editor, when: 'never' },
  ]),
)(
  'back by its tab after a look at another page, typing goes on in the $kind where one stopped (renamed elsewhere: $when)',
  async ({ when, ...editor }) => {
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    if (when === 'before') {
      const reopened = anotherEditorTakesFocus(surface(editor).element());
      renameElsewhere(opened, editor);
      await reopened;
    }
    await lookAtOtherPage();
    let path: string = when === 'never' ? editor.from : editor.to;
    if (when === 'during, known only from the file list') {
      window.__providerPool?.session.suspendSubscription(connectionOf(editor.from));
      renameInFileList(opened, editor.from, editor.to);
    } else if (when !== 'before' && when !== 'never') renameElsewhere(opened, editor);
    if (when === 'twice during' || when === 'during, and back to the old name') {
      await expect.element(tab(editor.to)).toBeVisible();
      path = when === 'twice during' ? 'again.md' : editor.from;
      renameInFileList(opened, editor.to, path);
    }

    await tab(path).click();
    await userEvent.keyboard(' two');

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two');
  },
);

test.each(PAGE_EDITORS)(
  'typing goes on in the $kind of a renamed page that was still opening when one looked at another page',
  async (editor) => {
    const opening = Promise.withResolvers<void>();
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    opened.served.heldAnswers.set(opened.files.idAt(editor.from) ?? '', opening.promise);
    renameElsewhere(opened, editor);
    await eventually(activeTab).toContain('renamed');
    await lookAtOtherPage();
    opening.resolve();

    await tab(editor.to).click();
    await userEvent.keyboard(' two');

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two');
  },
);

test.each(PAGE_EDITORS)(
  'what one types before a renamed page is shown counts as writing in the $kind at the next look away',
  async (editor) => {
    const opening = Promise.withResolvers<void>();
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    await lookAtOtherPage();
    opened.served.heldAnswers.set(opened.files.idAt(editor.from) ?? '', opening.promise);
    renameElsewhere(opened, editor);
    await tab(editor.to).click();
    await eventually(() => document.activeElement?.matches('[data-editor-region]')).toBe(true);
    await userEvent.keyboard(' two');
    expect(surface(editor).query()).toBeNull();
    opening.resolve();
    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two');
    await lookAtOtherPage();

    await tab(editor.to).click();
    await userEvent.keyboard(' three');

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two three');
  },
);

test.each([
  { ...EDITORS[1], pressed: 'the shortcut of Find', keys: OPEN_FIND },
  ...PAGE_EDITORS.map((editor) => ({ ...editor, pressed: 'Enter', keys: '{Enter}' })),
])(
  'the $kind of a renamed page opens for reading when one presses $pressed before it is shown',
  async ({ pressed: _, keys, ...editor }) => {
    const opening = Promise.withResolvers<void>();
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    await lookAtOtherPage();
    opened.served.heldAnswers.set(opened.files.idAt(editor.from) ?? '', opening.promise);
    renameElsewhere(opened, editor);
    await tab(editor.to).click();
    await eventually(() => document.activeElement?.matches('[data-editor-region]')).toBe(true);
    await userEvent.keyboard(keys);
    opening.resolve();

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one');
    await expectReading(editor);
  },
);

test.each(PAGE_EDITORS)(
  'typing goes on in the $kind behind what one typed while the page was getting its new name',
  async (editor) => {
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    const storage = slowStorageForRenames();
    renameElsewhere(opened, editor);
    await storage.asked;
    await userEvent.keyboard(' more');
    await lookAtOtherPage();
    storage.answer();

    await tab(editor.to).click();
    await userEvent.keyboard(' two');

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one more two');
  },
);

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, last: editor.to },
    { ...editor, last: 'again.md' },
  ]),
)(
  'typing goes on in the $kind when Files shows $last before the first rename finishes',
  async ({ last, ...editor }) => {
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    await lookAtOtherPage();
    const cleanup = holdCleanupOf(editor.from);
    sendToNewName(editor);
    await cleanup.asked;
    moveFile(opened, editor.from, editor.to);
    if (last !== editor.to) moveFile(opened, editor.to, last);
    emitDocumentsChanged(['files']);
    await expect.element(tab(last)).toBeVisible();
    cleanup.answer();

    await tab(last).click();
    await userEvent.keyboard(' two');

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two');
    await eventually(() => window.__providerPool?.isRenamePending(editor.from)).toBe(false);
    expect(activeTab()).toContain(last.replace('.md', ''));
    expect(shownLines(editor)).toContain('Middle paragraph. one two');
  },
);

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, change: 'removed the line', left: ['First paragraph.', 'Last paragraph.'] },
    {
      ...editor,
      change: 'typed at the cursor',
      left: ['First paragraph.', 'Middle paragraph.!', 'Last paragraph.'],
    },
    {
      ...editor,
      change: 'typed in another line',
      left: [`${ABOVE}First paragraph.`, 'Middle paragraph.', 'Last paragraph.'],
    },
  ]),
)(
  'the $kind of a renamed page opens for reading when somebody has $change meanwhile',
  async ({ change, left, ...editor }) => {
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard('x{Backspace}');
    await lookAtOtherPage();
    if (change === 'removed the line') removeMiddle(opened, editor.from);
    else if (change === 'typed at the cursor') typeBehindMiddle(opened, editor.from);
    else typeAbove(opened, editor.from);
    renameElsewhere(opened, editor);

    await tab(editor.to).click();

    await eventually(() => shownLines(editor)).toEqual(left);
    await expectReading(editor);
  },
);

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, when: 'before one closed it' },
    { ...editor, when: 'while closing it' },
    { ...editor, when: 'after one opened it again' },
  ]),
)(
  'a page that one closed and opened again only to read stays for reading in the $kind (renamed $when)',
  async ({ when, ...editor }) => {
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    const closed = when === 'before one closed it' ? editor.to : editor.from;
    if (closed === editor.to) {
      const reopened = anotherEditorTakesFocus(surface(editor).element());
      renameElsewhere(opened, editor);
      await reopened;
    }
    await lookAtOtherPage();
    const cleanup = when === 'while closing it' ? holdCleanupOf(closed) : undefined;
    if (cleanup) {
      sendToNewName(editor);
      await cleanup.asked;
    }
    await tab(closed).hover();
    await page.getByRole('button', { name: `Close ${closed}`, exact: true }).click();
    if (cleanup) {
      renameInFileList(opened, editor.from, editor.to);
      cleanup.answer();
      await eventually(() => window.__providerPool?.isRenamePending(closed)).toBe(false);
    }
    const reopened = cleanup ? editor.to : closed;
    await treeRow(reopened).dblClick();
    await eventually(activeTab).toContain(reopened.replace('.md', ''));
    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one');
    await lookAtOtherPage();
    if (reopened === editor.from) renameElsewhere(opened, editor);

    await tab(editor.to).click();

    await eventually(activeTab).toContain('renamed');
    await expectReading(editor);
  },
);

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, scroll: 'a little', by: 40 },
    { ...editor, scroll: 'past the cursor', by: 1500 },
  ]),
)(
  'after scrolling $scroll in a renamed page, typing goes on in the $kind only if the cursor is in sight',
  async ({ scroll, by, ...editor }) => {
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      documentText: () => `First paragraph.\n\nMiddle paragraph.\n\n${'Details.\n\n'.repeat(80)}`,
    });
    await userEvent.keyboard(' one');
    const reopened = anotherEditorTakesFocus(surface(editor).element());
    renameElsewhere(opened, editor);
    await reopened;
    const scrolled = () => surface(editor).element().closest('.editor-doc-scroll')?.scrollTop ?? 0;
    const start = scrolled();
    await userEvent.wheel(surface(editor).getByText('Middle paragraph. one'), { delta: { y: by } });
    await eventually(scrolled).toBe(start + by);
    await lookAtOtherPage();

    await tab(editor.to).click();

    if (scroll === 'past the cursor') return expectReading(editor);
    await userEvent.keyboard(' two');
    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two');
  },
);

test.each(PAGE_EDITORS)(
  'back in a renamed page one sees the line one types on in the $kind, also in a window made lower meanwhile',
  async (editor) => {
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      documentText: () =>
        `First paragraph.\n\n${'Details.\n\n'.repeat(12)}Middle paragraph.\n\n${'Details.\n\n'.repeat(60)}`,
    });
    await userEvent.keyboard(' one');
    await lookAtOtherPage();
    renameElsewhere(opened, editor);
    await expect.element(tab(editor.to)).toBeVisible();
    onTestFinished(() => page.viewport(1440, 900));
    await page.viewport(1440, 420);

    await tab(editor.to).click();

    await expect.element(surface(editor)).toHaveFocus();
    await expect
      .element(surface(editor).getByText('Middle paragraph. one'))
      .toBeInViewport({ ratio: 1 });
  },
);

test.each(['clicking another line', 'following the outline'])(
  '%s to read after a rename cancels the old writing place',
  async (action) => {
    const editor = EDITORS[0];
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      documentText: () =>
        `## Plan\n\nFirst paragraph.\n\nMiddle paragraph.\n\n${'Details.\n\n'.repeat(40)}## Summary\n\n${'Notes.\n\n'.repeat(25)}`,
    });
    await userEvent.keyboard(' one');
    const reopened = anotherEditorTakesFocus(surface(editor).element());
    renameElsewhere(opened, editor);
    await reopened;
    if (action === 'following the outline') {
      await page
        .getByRole('navigation', { name: 'Document outline' })
        .getByRole('button', { name: 'Summary', exact: true })
        .click();
      const scroll = surface(editor).element().closest('.editor-doc-scroll');
      if (!scroll) throw new Error('The page has no scroll container');
      await eventually(() => scroll.scrollTop).toBeGreaterThan(scroll.clientHeight);
    } else {
      await surface(editor).getByText('First paragraph.').click();
      await userEvent.keyboard('{ArrowLeft}');
    }
    await lookAtOtherPage();
    await tab(editor.to).click();

    await expectReading(editor);
  },
);

test('returning through Files spends the writing place even if one only reads', async () => {
  const editor = EDITORS[0];
  const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
  await userEvent.keyboard(' one');
  await lookAtOtherPage();
  renameElsewhere(opened, editor);
  await treeRow(editor.to).click();
  await eventually(activeTab).toContain('renamed');
  await eventually(() => shownLines(editor)).toContain('Middle paragraph. one');

  await tab('other.md').click();
  await eventually(activeTab).toContain('other');
  await tab(editor.to).click();

  await expectReading(editor);
});

async function openSearchWindow() {
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  await expect.element(page.getByRole('combobox')).toHaveFocus();
}

async function searchForPage(path: string) {
  await openSearchWindow();
  await userEvent.keyboard(path);
  await expect
    .element(page.getByTestId(`command-palette-nav-file-${path}`))
    .toHaveAttribute('aria-selected', 'true');
}

async function findPageByName(path: string) {
  await searchForPage(path);
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('combobox')).not.toBeInTheDocument();
}

function fileListThatWaits() {
  const requested = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  onTestFinished(() => listing.resolve());
  let isHeld = false;
  const answerRequest: Parameters<typeof openBrainWindow>[0]['answerRequest'] = (
    url,
    init,
    files,
  ) => {
    if (!isHeld || !url.pathname.endsWith('/files')) return undefined;
    requested.resolve();
    return listing.promise.then(
      () => files.answer(url, init) ?? expect.unreachable('No file list'),
    );
  };
  return {
    answerRequest,
    requested: requested.promise,
    hold: () => {
      isHeld = true;
    },
    letCome: () => {
      isHeld = false;
      listing.resolve();
    },
  };
}

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, when: 'after its tab has the new name' },
    { ...editor, when: 'while its tab is still being moved' },
  ]),
)(
  'opening a renamed page from search $when in the $kind keeps reading focus when Files catches up',
  async ({ when, ...editor }) => {
    const fileList = fileListThatWaits();
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      answerRequest: fileList.answerRequest,
    });
    await userEvent.keyboard(' one');
    await lookAtOtherPage();
    fileList.hold();
    const cleanup = when.startsWith('while') ? holdCleanupOf(editor.from) : undefined;
    renameElsewhere(opened, editor);
    await cleanup?.asked;
    await expect.element(tab(cleanup ? editor.from : editor.to)).toBeVisible();
    await fileList.requested;

    await findPageByName(editor.to);
    cleanup?.answer();
    await eventually(
      () =>
        document.activeElement?.closest<HTMLElement>('[data-ok-activity-host]')?.dataset
          .okActivityHost,
    ).toBe(editor.to);
    expect(decodeURIComponent(location.hash)).toBe(`#/${editor.to}`);

    fileList.letCome();
    await expect.element(treeRow(editor.to)).toBeVisible();
    await eventually(activeTab).toContain('renamed');
    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one');
    await expectReading(editor);
  },
);

test('search opens a page that has its first name back and not the page that took the other one', async () => {
  const editor = EDITORS[0];
  const fileList = fileListThatWaits();
  const opened = await openAtTheMiddle(editor, {
    documents: [editor.from, 'other.md', 'draft.md'],
    documentText: (path) => (path === editor.from ? 'Middle paragraph.' : `This is ${path}.`),
    answerRequest: fileList.answerRequest,
  });
  await lookAtOtherPage();
  fileList.hold();
  renameElsewhere(opened, editor);
  await expect.element(tab(editor.to)).toBeVisible();
  await fileList.requested;
  moveFile(opened, editor.to, editor.from);
  moveFile(opened, 'draft.md', editor.to);

  await searchForPage(editor.from);
  await eventually(() => document.querySelector('[data-search-result="true"]')).not.toBeNull();
  await userEvent.keyboard('{Enter}');

  expect(decodeURIComponent(location.hash)).toBe(`#/${editor.from}`);
  fileList.letCome();
  await expect.element(treeRow(editor.to)).toBeVisible();
  await eventually(activeTab).toContain('note');
  await eventually(() => shownLines(editor)).toEqual(['Middle paragraph.']);
});

test('search opens a page under its name in Files while its tab still has the older one', async () => {
  const editor = EDITORS[0];
  const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
  await userEvent.keyboard(' one');
  await lookAtOtherPage();
  const cleanup = holdCleanupOf(editor.from);
  sendToNewName(editor);
  await cleanup.asked;
  renameInFileList(opened, editor.from, editor.to);
  await expect.element(treeRow(editor.to)).toBeVisible();
  await expect.element(tab(editor.from)).toBeVisible();

  await findPageByName(editor.to);

  expect(decodeURIComponent(location.hash)).toBe(`#/${editor.to}`);
  cleanup.answer();
  await eventually(() => shownLines(editor)).toContain('Middle paragraph. one');
});

test('a page that somebody changes and renames beside the page in use opens for reading when one comes back to it', async () => {
  const editor = EDITORS[0];
  const opened = await openAtTheMiddle(editor, {
    viewport: { width: 2000, height: 900 },
    documents: [editor.from, 'third.md', 'other.md'],
  });
  for (const path of ['third.md', 'other.md']) await treeRow(path).dblClick();
  await tab('other.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  const left = page.getByRole('region', { name: 'pane 1', exact: true });
  const text = left.getByRole('textbox', { name: editor.name });
  await tab(editor.from).click();
  await text.getByText('Middle paragraph.').click();
  await userEvent.keyboard(`${LINE_END} one`);
  await tab('other.md').click();
  typeAbove(opened, editor.from);
  sendEdits(opened, editor.from);
  await expect.element(text.getByText(`${ABOVE}First paragraph.`)).toBeVisible();
  renameElsewhere(opened, editor);
  await expect.element(tab(editor.to)).toBeVisible();

  await tab('third.md').click();
  await eventually(activeTab).toContain('third');
  await tab(editor.to).click();

  await expect.element(text.getByText('Middle paragraph. one')).toBeVisible();
  await expectReading(editor, text);
});

test.each(PAGE_EDITORS)(
  'a renamed page that one finds in the search window opens for reading in the $kind',
  async (editor) => {
    const opened = await openAtTheMiddle(editor, { documents: [editor.from, 'other.md'] });
    await userEvent.keyboard(' one');
    await lookAtOtherPage();
    renameElsewhere(opened, editor);
    await expect.element(tab(editor.to)).toBeVisible();
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await expect.element(page.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard(editor.to);
    await expect
      .element(page.getByTestId(`command-palette-nav-file-${editor.to}`))
      .toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');

    await eventually(activeTab).toContain('renamed');
    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one');
    await expectReading(editor);
  },
);

test('reading in Markdown after returning to a renamed page does not count as writing', async () => {
  const [visual, markdown] = EDITORS;
  const opened = await openAtTheMiddle(visual, { documents: [visual.from, 'other.md'] });
  await userEvent.keyboard(' one');
  await lookAtOtherPage();
  renameElsewhere(opened, visual);
  await tab(visual.to).click();
  await expect.element(surface(visual)).toHaveFocus();
  await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
  await caretToEndOf('First paragraph.', markdown);
  await lookAtOtherPage();
  await tab(visual.to).click();

  await expectReading(markdown);
});

test.each(['a writer', 'a tool'])(
  'a deleted Markdown line cannot hand typing to an identical line when %s removes it',
  async (who) => {
    const editor = EDITORS[1];
    const first = 'First paragraph.\n\nReady.';
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      documentText: () => `${first}\n\nMiddle paragraph.\n\nReady.`,
    });
    await surface(editor).getByText('Ready.').nth(1).click();
    await userEvent.keyboard(`${LINE_END}x{Backspace}`);
    await lookAtOtherPage();
    const { source, blocks } = servedParts(opened, editor.from);
    if (who === 'a tool') applyFastDiff(source, source.toString(), first);
    else source.delete(first.length, source.length - first.length);
    blocks.delete(2, 2);
    renameElsewhere(opened, editor);
    await tab(editor.to).click();

    await eventually(() => shownLines(editor)).toEqual(['First paragraph.', 'Ready.']);
    await expectReading(editor);
  },
);

test.each(
  PAGE_EDITORS.flatMap((editor) => [
    { ...editor, where: 'behind', about: ['Email Alice by Thursday.', 'Email Bob by Friday.'] },
    {
      ...editor,
      where: 'in front of',
      about: ['Email Bob by Friday.', 'Email Alice by Thursday.'],
    },
    { ...editor, where: 'in the place of', about: ['Email Bob by Friday.'] },
  ]),
)(
  'typing about Alice cannot go on in a line about Bob that a tool puts $where it in the $kind before it renames the page',
  async ({ about, ...editor }) => {
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      documentText: () => 'Middle paragraph.\n\nEmail Alice by Friday',
    });
    await caretToEndOf('Email Alice by Friday', editor, '.');
    await lookAtOtherPage();
    const { source } = servedParts(opened, editor.from);
    const changed = ['Middle paragraph.', ...about];
    source.doc?.transact(() => {
      applyFastDiff(source, source.toString(), changed.join('\n\n'));
      if (source.doc) writeBlocks(source.doc, changed.join('\n\n'));
    });
    renameElsewhere(opened, editor);

    await tab(editor.to).click();

    await eventually(() => shownLines(editor)).toEqual(changed);
    await expectReading(editor);
  },
);

test.each([
  { shown: 'Alice', link: '[[Alice]]', changed: '[[Bob]]' },
  { shown: 'the client', link: '[the client](Alice.md)', changed: '[the client](Bob.md)' },
])(
  'typing about Alice cannot go on in a line whose $link a tool points to Bob before it renames the page',
  async ({ shown, link, changed }) => {
    const editor = EDITORS[0];
    const text = (to: string) => `Middle paragraph.\n\nEmail ${to} by Friday`;
    const opened = await openAtTheMiddle(editor, {
      documents: [editor.from, 'other.md'],
      documentText: () => text(link),
    });
    await caretToEndOf(`Email ${shown} by Friday`, editor, '.');
    await lookAtOtherPage();
    const { source } = servedParts(opened, editor.from);
    source.doc?.transact(() => {
      applyFastDiff(source, source.toString(), `${text(changed)}.`);
      if (source.doc) writeBlocks(source.doc, `${text(changed)}.`);
    });
    renameElsewhere(opened, editor);

    await tab(editor.to).click();

    const content = () => JSON.stringify(getEditorForDoc(editor.to)?.getJSON());
    await eventually(content).toContain('Bob');
    await expectReading(editor);
  },
);

test.each([
  {
    place: 'an accordion that is closed again',
    block: '<Accordion title="Schedule">\n\nMiddle paragraph.\n\n</Accordion>',
    open: () => page.getByText('Schedule').click(),
  },
  {
    place: 'the second of two tabs',
    block:
      '<Tabs>\n<Tab label="First">\n\nPublic.\n\n</Tab>\n<Tab label="Second">\n\nMiddle paragraph.\n\n</Tab>\n</Tabs>',
    open: () => page.getByRole('tab', { name: 'Second' }).click(),
  },
])('a renamed page opens for reading when one had written in $place', async ({ block, open }) => {
  const editor = EDITORS[0];
  const opened = await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [editor.from, 'other.md'],
    documentText: (path) => (path === editor.from ? `Intro.\n\n${block}\n\nAfter.` : 'Other.'),
  });
  opened.served.stampsLineage = true;
  await treeRow(editor.from).dblClick();
  await open();
  await caretToEndOf('Middle paragraph.', editor);
  await userEvent.keyboard(' one');
  await lookAtOtherPage();
  renameElsewhere(opened, editor);

  await tab(editor.to).click();

  await expect.element(surface(editor).getByText('After.')).toBeVisible();
  const before = getEditorForDoc(editor.to)?.state.doc.textContent;
  expect(before).toContain('Middle paragraph. one');
  await expectReading(editor);
  expect(getEditorForDoc(editor.to)?.state.doc.textContent).toBe(before);
});

test('when two pages trade names typing follows each page', async () => {
  const editor = EDITORS[1];
  const opened = await openAtTheMiddle(editor, {
    documents: [editor.from, editor.to, 'other.md'],
  });
  await userEvent.keyboard('x{Backspace}');
  await treeRow(editor.to).dblClick();
  await eventually(activeTab).toContain('renamed');
  await caretToEndOf('First paragraph.', editor, 'x{Backspace}');
  await lookAtOtherPage();
  moveFile(opened, editor.from, 'temporary.md');
  moveFile(opened, editor.to, editor.from);
  renameInFileList(opened, 'temporary.md', editor.to);
  await eventually(
    () => document.querySelector('[data-editor-tab-sortable]')?.textContent,
  ).toContain('renamed');

  await tab(editor.from).click();
  await userEvent.keyboard(' one');
  await eventually(() => shownLines(editor)).toContain('First paragraph. one');
  await tab(editor.to).click();
  await userEvent.keyboard(' two');
  await eventually(() => shownLines(editor)).toContain('Middle paragraph. two');
});

async function renameSleepingDraft(
  options: Pick<Parameters<typeof openBrainWindow>[0], 'answerRequest' | 'documentOpened'>,
) {
  const { files, served } = await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['draft.md', 'home.md'],
    documentText: (path) => (path === 'draft.md' ? 'Old plan' : 'Home screen'),
    ...options,
  });
  served.stampsLineage = true;
  await treeRow('draft.md').dblClick();
  await expect.element(surface(EDITORS[0]).getByText('Old plan')).toBeVisible();
  await treeRow('home.md').dblClick();
  await expect.element(surface(EDITORS[0]).getByText('Home screen')).toBeVisible();

  const id = files.idAt('draft.md');
  const pool = window.__providerPool;
  const draft = pool?.peek('draft.md');
  if (!id || !pool || !draft) throw new Error('Draft must be open in the background');
  pool.session.suspendSubscription(draft.provider);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  onTestFinished(() => visibility.mockRestore());
  document.dispatchEvent(new Event('visibilitychange'));
  const documents = `${BRAIN_SERVER}/v1/brains/local/documents`;
  files.answer(new URL(`${documents}/${id}/move`), {
    method: 'POST',
    body: JSON.stringify({ path: 'proposal.md' }),
  });
  expect(files.idAt('proposal.md')).toBe(id);
  return {
    files,
    served,
    id,
    documents,
    tab: page.getByRole('button', { name: 'proposal.md', exact: true }).first(),
    wake() {
      emitDocumentsChanged();
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    },
    saved: (pageId: string) => served.documents.get(pageId)?.getXmlFragment('default').toString(),
  };
}

test('typing in Draft after a click while Files catches up goes to the replacement page', async () => {
  const requested = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  onTestFinished(() => listing.resolve());
  let hold = false;
  const { files, id, documents, wake, tab, saved } = await renameSleepingDraft({
    answerRequest(url, init, files) {
      if (!hold || !url.pathname.endsWith('/files')) return undefined;
      requested.resolve();
      return listing.promise.then(
        () => files.answer(url, init) ?? expect.unreachable('No file list'),
      );
    },
  });
  files.answer(new URL(documents), {
    method: 'POST',
    body: JSON.stringify({ path: 'draft.md', content: 'New plan' }),
  });
  const replacement = files.idAt('draft.md');
  if (!replacement || replacement === id) throw new Error('Expected a new Draft');

  hold = true;
  wake();
  await requested.promise;
  await treeRow('draft.md').click();
  await expect.poll(() => decodeURIComponent(location.hash)).toBe('#/draft.md');
  hold = false;
  listing.resolve();
  await expect.element(tab).toBeVisible();
  await surface(EDITORS[0])
    .getByText(/^(Old|New) plan$/)
    .click();
  await userEvent.keyboard(`${LINE_END} for May`);

  const pages = { proposal: saved(id), draft: saved(replacement) };
  expect(
    pages,
    `Saved pages\n${JSON.stringify(pages)}\nRun from public/openknowledge\ncorepack pnpm --dir packages/app run test:browser caret-after-rename.browser.test.tsx -t "typing in Draft"`,
  ).toEqual({
    proposal: '<paragraph>Old plan</paragraph>',
    draft: '<paragraph>New plan for May</paragraph>',
  });
});

test('the first click on a renamed background page takes the whole sentence', async () => {
  const opened = Promise.withResolvers<void>();
  const sync = Promise.withResolvers<void>();
  onTestFinished(() => sync.resolve());
  const { served, id, wake, tab, saved } = await renameSleepingDraft({
    documentOpened(path) {
      if (path !== 'proposal.md') return;
      opened.resolve();
      return sync.promise;
    },
  });
  served.documents.get(id)?.destroy();
  served.documents.delete(id);
  wake();
  await tab.click();
  await opened.promise;

  const loading = page.getByRole('status', { name: 'Loading document' });
  const words = page.getByText('Old plan', { exact: true });
  await expect.element(loading.or(words).first()).toBeVisible();
  if (loading.query()) sync.resolve();
  await expect.element(words).toBeVisible();
  await words.click({ force: true });
  await userEvent.keyboard(`${LINE_END}. We leave tomorrow.`);
  sync.resolve();
  await expect.element(surface(EDITORS[0]).getByText(/Old plan/)).toBeVisible();

  const written = saved(id);
  expect(
    written,
    `Saved page\n${written}\nRun from public/openknowledge\ncorepack pnpm --dir packages/app run test:browser caret-after-rename.browser.test.tsx -t "the first click on a renamed"`,
  ).toBe('<paragraph>Old plan. We leave tomorrow.</paragraph>');
});

function holdMove(): () => void {
  const pool = window.__providerPool;
  if (!pool) throw new Error('No page is open');
  const { promise, resolve } = Promise.withResolvers<void>();
  const move = pool.renameAndClearPersistence.bind(pool);
  const moving = vi
    .spyOn(pool, 'renameAndClearPersistence')
    .mockImplementation(async (...paths) => {
      await promise;
      await move(...paths);
    });
  onTestFinished(() => {
    resolve();
    moving.mockRestore();
  });
  return resolve;
}

function holdAnswersFor(path: string) {
  const held: (() => void)[] = [];
  const receive = FakeCollabSocket.prototype.receive;
  const receiving = vi.spyOn(FakeCollabSocket.prototype, 'receive').mockImplementation(function (
    this: FakeCollabSocket,
    data,
  ) {
    const isForPath =
      data instanceof ArrayBuffer &&
      readVarString(createDecoder(new Uint8Array(data))).split('\u0000', 1)[0] === path;
    if (isForPath) held.push(() => receive.call(this, data));
    else receive.call(this, data);
  });
  onTestFinished(() => receiving.mockRestore());
  return {
    asked: () => held.length > 0,
    answer() {
      receiving.mockRestore();
      for (const deliver of held) deliver();
    },
  };
}

test.each(['before', 'after'])(
  'the first Back stays in a renamed page that still waits for letters typed %s the address got the new name',
  async (typed) => {
    const editor = EDITORS[0];
    const opened = await openBrainWindow({
      viewport: { width: 1440, height: 900 },
      documents: ['first.md', editor.from],
      documentText: (path) => (path === editor.from ? 'Invite' : 'Other page'),
    });
    opened.served.stampsLineage = true;
    await treeRow('first.md').dblClick();
    await expect.element(surface(editor).getByText('Other page')).toBeVisible();
    await treeRow(editor.from).dblClick();
    await caretToEndOf('Invite', editor, ' Sam');
    const letMove = holdMove();
    const renamedPage = holdAnswersFor(editor.to);
    const address = () => decodeURIComponent(location.hash);

    renameElsewhere(opened, editor);
    if (typed === 'before') await userEvent.keyboard(' and Jo');
    letMove();
    await expect.poll(address).toBe(`#/${editor.to}`);
    await expect.poll(renamedPage.asked).toBe(true);
    if (typed === 'after') await userEvent.keyboard(' and Jo');
    const wentBack = new Promise((resolve) =>
      addEventListener('popstate', resolve, { once: true }),
    );
    history.back();
    await wentBack;

    expect(address()).toBe(`#/${editor.to}`);
    renamedPage.answer();
    await expect.element(surface(editor).getByText('Invite Sam and Jo')).toBeVisible();
    const saved = opened.served.documents.get(opened.files.idAt(editor.to) ?? '');
    await expect
      .poll(() => saved?.getXmlFragment('default').toString())
      .toBe('<paragraph>Invite Sam and Jo</paragraph>');

    history.back();
    await expect.element(surface(editor).getByText('Other page')).toBeVisible();
  },
);
