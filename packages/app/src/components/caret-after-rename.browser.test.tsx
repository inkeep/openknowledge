import { isMacOS } from '@tiptap/core';
import { createDecoder, readVarString } from 'lib0/decoding';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BRAIN_SERVER } from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { getEditorForDoc } from '@/editor/active-editor';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from '@/lib/documents-events';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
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

const ABOVE = 'Somebody else types here. ';
const BELOW = 'Somebody else adds this.';
const LINE_END = isMacOS() ? '{Meta>}{ArrowRight}{/Meta}' : '{End}';

const EDITORS = [
  { kind: 'visual editor', from: 'note.md', to: 'renamed.md', name: 'Page content' },
  { kind: 'Markdown editor', from: 'note.md', to: 'renamed.md', name: 'Markdown source' },
  { kind: 'text editor', from: 'note.txt', to: 'renamed.txt', name: /text editor$/ },
] as const;

type OpenEditor = (typeof EDITORS)[number];
type OpenedWindow = Awaited<ReturnType<typeof openBrainWindow>>;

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

async function openAtTheMiddle(
  editor: OpenEditor,
  answerRequest?: Parameters<typeof openBrainWindow>[0]['answerRequest'],
): Promise<OpenedWindow> {
  const opened = await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [editor.from],
    documentText: () => 'First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.',
    answerRequest,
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
    const opened = await openAtTheMiddle(editor, (url, init, files) => {
      if (!url.pathname.endsWith('/move')) return undefined;
      return answer.promise.then(() => {
        const moved = files.answer(url, init);
        if (moved === undefined) throw new Error('the server did not move the page');
        return moved;
      });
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
