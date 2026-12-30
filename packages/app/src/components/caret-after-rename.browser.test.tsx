import { isMacOS } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BRAIN_SERVER } from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { getEditorForDoc } from '@/editor/active-editor';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from '@/lib/documents-events';
import {
  documentItem,
  filesListedAt,
  isFileListRequest,
} from '@/test-utils/file-items.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { eventually } from './file-tree-window.test-helper';

const safetyCopies = vi.hoisted(() => ({ canBeSaved: Promise.resolve(), letThemBeSaved() {} }));
vi.mock('@/editor/recovered-edits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/recovered-edits')>();
  const saveRecoveredEdit: typeof actual.saveRecoveredEdit = async (...edit) => {
    await safetyCopies.canBeSaved;
    return actual.saveRecoveredEdit(...edit);
  };
  return { ...actual, saveRecoveredEdit };
});

const ABOVE = 'Somebody else types here. ';
const BELOW = 'Somebody else adds this.';
const STORED_COPY_READ_LIMIT_MS = 10_000;
const LINE_END = isMacOS() ? '{Meta>}{ArrowRight}{/Meta}' : '{End}';

const EDITORS = [
  { kind: 'visual editor', from: 'note.md', to: 'renamed.md', name: 'Page content' },
  { kind: 'Markdown editor', from: 'note.md', to: 'renamed.md', name: 'Markdown source' },
  { kind: 'text editor', from: 'note.txt', to: 'renamed.txt', name: /text editor$/ },
] as const;

type OpenEditor = (typeof EDITORS)[number];
type OpenedWindow = Awaited<ReturnType<typeof openBrainWindow>>;
type ListedItem = ReturnType<typeof documentItem>;

const surface = ({ name }: OpenEditor) => page.getByRole('textbox', { name });

afterEach(() => {
  safetyCopies.letThemBeSaved();
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
});

function holdSafetyCopies(): void {
  const { promise, resolve } = Promise.withResolvers<void>();
  Object.assign(safetyCopies, { canBeSaved: promise, letThemBeSaved: resolve });
}

async function holdStoredCopy(path: string): Promise<() => void> {
  const persistence = await vi.waitFor(
    () => {
      const opened = window.__providerPool?.peek(path);
      if (opened?.kind !== 'active' || opened.persistence === null)
        throw new Error('The open page keeps no copy on this device');
      return opened.persistence;
    },
    { timeout: STORED_COPY_READ_LIMIT_MS },
  );
  const { promise, resolve } = Promise.withResolvers<void>();
  onTestFinished(() => resolve());
  const clear = persistence.clearData.bind(persistence);
  vi.spyOn(persistence, 'clearData').mockImplementation((...rows) =>
    promise.then(() => clear(...rows)),
  );
  return resolve;
}

async function openAtTheMiddle(
  editor: OpenEditor,
  answers: Pick<Parameters<typeof openBrainWindow>[0], 'answerRequest' | 'documentOpened'> = {},
): Promise<OpenedWindow> {
  const opened = await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [editor.from],
    documentText: () => 'First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.',
    ...answers,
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

function renameElsewhere({ files }: OpenedWindow, { from, to }: OpenEditor): void {
  files.answer(new URL(`${BRAIN_SERVER}/v1/brains/local/documents/${files.idAt(from)}/move`), {
    method: 'POST',
    body: JSON.stringify({ path: to }),
  });
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The open page has no connection to its server');
  emitProviderEvent(provider, 'authenticationFailed', { reason: `rename-redirect:${to}` });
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
  'words typed in the $kind stay out of another page that has taken the new name meanwhile',
  async (editor) => {
    const otherPage = Promise.withResolvers<void>();
    onTestFinished(() => otherPage.resolve());
    let listedBetweenTheRenames: ListedItem[] | null = null;
    const opened = await openAtTheMiddle(editor, {
      documentOpened: (path) => (path === editor.to ? otherPage.promise : undefined),
      answerRequest: (url) =>
        listedBetweenTheRenames !== null && isFileListRequest(url)
          ? Response.json(filesListedAt(listedBetweenTheRenames, url))
          : undefined,
    });
    const { files, served } = opened;
    const ask = (path: string, body: object) =>
      files.answer(new URL(`${BRAIN_SERVER}/v1/brains/local/documents${path}`), {
        method: 'POST',
        body: JSON.stringify(body),
      });
    renameElsewhere(opened, editor);
    const id = files.idAt(editor.to);
    listedBetweenTheRenames = [documentItem(editor.to, { id })];
    ask(`/${id}/move`, { path: editor.to.replace('renamed', 'final') });
    ask('', { path: editor.to, content: 'Another page.' });

    const connection = () => window.__providerPool?.peek(editor.to)?.provider;
    const refused = await vi.waitFor(() => connection() ?? Promise.reject(new Error('not asked')));
    refused.permissionDeniedHandler('doc-lineage-mismatch');
    await eventually(() => [undefined, refused].includes(connection())).toBe(false);
    await userEvent.keyboard(' one');
    otherPage.resolve();
    await expect.element(surface(editor).getByText('Another page.')).toBeVisible();
    await userEvent.keyboard(' two');
    listedBetweenTheRenames = null;
    emitDocumentsChanged(['files']);
    await expect.element(surface(editor).getByText('Middle paragraph. one two')).toBeVisible();
    await userEvent.keyboard(' three');

    await eventually(() => shownLines(editor)).toContain('Middle paragraph. one two three');
    const other = served.documents.get(files.idAt(editor.to) ?? '');
    expect(other?.getText('source').toString()).toBe('Another page.');
  },
);

test.each(EDITORS)(
  'typing goes on in the $kind at once when the page is renamed, though its old copy cannot be deleted yet',
  async (editor) => {
    const opened = await openAtTheMiddle(editor);
    await holdStoredCopy(editor.from);

    await typeOnAfter(editor, () => renameElsewhere(opened, editor));

    expect(window.__providerPool?.isRenamePending(editor.from)).toBe(true);
    await eventually(() => shownLines(editor)).toContain('Middle paragraph. two');
  },
);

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
      answerRequest(url, init, files) {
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
