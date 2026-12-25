import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  BRAIN_SERVER,
  RESTARTED_BRAIN_SERVER,
} from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { getEditorForDoc } from '@/editor/active-editor';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import { UNREAD_LETTERS_DEADLINE_MS } from './editor-destination-focus';
import { eventually } from './file-tree-window.test-helper';

const NOTE = 'note.md';
const visualEditor = page.getByRole('textbox', { name: 'Page content', exact: true });
const sourceEditor = page.getByRole('textbox', { name: 'Markdown source', exact: true });

afterEach(() => {
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
});

async function openNote({
  stampsLineage = false,
  ...options
}: Partial<BrainWindowOptions> & { readonly stampsLineage?: boolean } = {}) {
  const opened = await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [NOTE],
    documentText: () => 'First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.',
    ...options,
  });
  opened.served.stampsLineage = stampsLineage;
  await page.getByRole('treeitem', { name: NOTE, exact: true }).dblClick();
  await expect.element(visualEditor.getByText('Middle paragraph.')).toBeVisible();
  return opened;
}

async function typeBehind(paragraph: string, editor: Locator, keys: string): Promise<void> {
  if (editor === sourceEditor)
    await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
  await editor.getByText(paragraph).click();
  await userEvent.keyboard(`{End}${keys}`);
}

function shownLines(editor: Locator): (string | null)[] {
  return Array.from(editor.element().children, (line) => line.textContent).filter(Boolean);
}

function addParagraphAbove({ files, served }: Awaited<ReturnType<typeof openNote>>): void {
  const document = served.documents.get(files.idAt(NOTE) ?? '');
  if (document === undefined) throw new Error('No page is served');
  document.getText('source').insert(0, 'Somebody adds this.\n\n');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('Somebody adds this.')]);
  document.getXmlFragment('default').insert(0, [paragraph]);
}

function serverRefusesTheOldConnection(): void {
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The open page has no connection to its server');
  emitProviderEvent(provider, 'authenticationFailed', { reason: 'server-instance-mismatch' });
}

test.each([
  ['visual', visualEditor],
  ['Markdown source', sourceEditor],
])(
  'the next key after the server restarts lands where the person was typing in the %s editor',
  async (_kind, editor) => {
    const opened = await openNote();
    await typeBehind('Middle paragraph.', editor, '7');
    await eventually(() => shownLines(editor)).toContain('Middle paragraph.7');
    const before = editor.element();

    addParagraphAbove(opened);
    serverRefusesTheOldConnection();

    await expect.poll(() => before.isConnected, { timeout: 15_000 }).toBe(false);
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('8');
    await eventually(() => shownLines(editor)).toEqual([
      'Somebody adds this.',
      'First paragraph.',
      'Middle paragraph.78',
      'Last paragraph.',
    ]);
    const open = window.__activeProvider?.document;
    const kept =
      editor === sourceEditor ? open?.getText('source') : open?.getXmlFragment('default');
    expect(kept?.toString()).toContain('Middle paragraph.78');
  },
);

test('the next key replaces what the person had marked when the server comes back at another address', async () => {
  let origin = BRAIN_SERVER;
  await openNote({
    stampsLineage: true,
    answers: { open: async () => ({ kind: 'ready', origin }) },
  });
  await typeBehind('Middle paragraph.', visualEditor, '7{Shift>}{ArrowLeft}{/Shift}');
  await eventually(() => getEditorForDoc(NOTE)?.state.selection.empty).toBe(false);
  const pool = window.__providerPool;
  const socket = window.__activeProvider?.configuration.websocketProvider.webSocket;

  origin = RESTARTED_BRAIN_SERVER;
  socket?.close();

  await expect.poll(() => window.__providerPool, { timeout: 15_000 }).not.toBe(pool);
  await expect.element(visualEditor).toHaveFocus();
  await userEvent.keyboard('8');
  await eventually(() => shownLines(visualEditor)).toEqual([
    'First paragraph.',
    'Middle paragraph.8',
    'Last paragraph.',
  ]);
});

function holdStoredCopies(): () => void {
  const held = Promise.withResolvers<void>();
  const open = IDBFactory.prototype.open;
  const opening = vi.spyOn(IDBFactory.prototype, 'open');
  onTestFinished(() => {
    held.resolve();
    opening.mockRestore();
  });
  opening.mockImplementation(function (this: IDBFactory, name, version) {
    const request = open.call(this, name, version);
    if (!name.includes('ydoc')) return request;
    return new Proxy(request, {
      get: (target, key) => Reflect.get(target, key, target),
      set: (target, key, handler) =>
        Reflect.set(
          target,
          key,
          key === 'onsuccess' ? (event: Event) => held.promise.then(() => handler(event)) : handler,
          target,
        ),
    });
  });
  return held.resolve;
}

function holdTheLimitOnUnsentLetters(): () => (() => void) | undefined {
  const schedule = window.setTimeout;
  let runOut: (() => void) | undefined;
  const timers = vi.spyOn(window, 'setTimeout').mockImplementation(((
    handler: TimerHandler,
    delay?: number,
    ...rest: unknown[]
  ) => {
    const isTheLimit =
      delay === UNREAD_LETTERS_DEADLINE_MS &&
      new Error().stack?.includes('editor-destination-focus');
    if (!isTheLimit || typeof handler !== 'function') return schedule(handler, delay, ...rest);
    runOut = () => handler();
    return schedule(() => {}, 0);
  }) as typeof setTimeout);
  onTestFinished(() => timers.mockRestore());
  return () => runOut;
}

async function restartBeforeTheLettersAreSent(
  paragraph: string,
  editor: Locator,
  keys: string,
): Promise<{ readonly bringLettersBack: () => void; readonly runOutOfTime: () => void }> {
  const { served } = await openNote({ stampsLineage: true });
  served.receivesTyping = false;
  await typeBehind(paragraph, editor, keys);
  await eventually(() => shownLines(editor)).toContain(`${paragraph}hello`);
  const bringLettersBack = holdStoredCopies();
  const limit = holdTheLimitOnUnsentLetters();

  serverRefusesTheOldConnection();

  await expect
    .poll(limit, { timeout: 15_000, message: 'the cursor waits for the unsent letters' })
    .toBeDefined();
  expect(shownLines(editor)).toEqual(['First paragraph.', 'Middle paragraph.', 'Last paragraph.']);
  return { bringLettersBack, runOutOfTime: () => limit()?.() };
}

test.each([
  ['visual', visualEditor, 'hello{Shift>}{Enter}{/Shift}', ['Middle paragraph.hello8']],
  ['Markdown source', sourceEditor, 'hello{Enter}', ['Middle paragraph.hello', '8']],
])(
  'the next key lands after an unsent line that the copy on this device brings back late in the %s editor',
  async (_kind, editor, keys, typed) => {
    const { bringLettersBack } = await restartBeforeTheLettersAreSent(
      'Middle paragraph.',
      editor,
      keys,
    );

    bringLettersBack();

    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('8');
    await eventually(() => shownLines(editor)).toEqual([
      'First paragraph.',
      ...typed,
      'Last paragraph.',
    ]);
  },
);

test.each([
  ['visual', visualEditor],
  ['Markdown source', sourceEditor],
])(
  'the %s editor takes typing again after a restart when the copy on this device never opens',
  async (_kind, editor) => {
    const { runOutOfTime } = await restartBeforeTheLettersAreSent(
      'Last paragraph.',
      editor,
      'hello',
    );

    runOutOfTime();

    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('8');
    await eventually(() => shownLines(editor)).toEqual([
      'First paragraph.',
      'Middle paragraph.',
      'Last paragraph.8',
    ]);
  },
);

const newFile = page.getByRole('button', { name: /^New file\b/ });
const focusNewFile = () => (newFile.element() as HTMLElement).focus();

test.each([
  ['moved to the sidebar', focusNewFile],
  [
    'moved to the sidebar and left it again',
    () => {
      focusNewFile();
      (newFile.element() as HTMLElement).blur();
    },
  ],
  ['left the window and came back', () => window.dispatchEvent(new Event('blur'))],
  [
    'clicked where nothing takes the focus',
    () =>
      userEvent.click(document.querySelector('[data-slot="sidebar-header"]') as Element, {
        position: { x: 4, y: 4 },
      }),
  ],
  ['scrolled the page', () => userEvent.wheel(visualEditor, { delta: { y: 40 } })],
])(
  'a person who %s while the server restarted does not get the cursor back in the page',
  async (_what, act) => {
    const { bringLettersBack } = await restartBeforeTheLettersAreSent(
      'Middle paragraph.',
      visualEditor,
      'hello',
    );
    await expect.element(newFile).toBeEnabled();
    await act();
    const focused = document.activeElement;
    expect(visualEditor.element().contains(focused)).toBe(false);

    bringLettersBack();

    await eventually(() => shownLines(visualEditor)).toContain('Middle paragraph.hello');
    expect(document.activeElement).toBe(focused);
  },
);

test('a restart while an editor inside the page had focus does not send the next key to the page editor', async () => {
  await openNote();
  getEditorForDoc(NOTE)?.commands.insertContentAt(0, {
    type: 'rawMdxFallback',
    content: [{ type: 'text', text: '<Steps>Original step body.</Steps>' }],
  });
  const inner = visualEditor.getByRole('textbox');
  await expect.element(inner).toHaveAttribute('contenteditable', 'true');
  await inner.click();
  await expect.element(inner).toHaveFocus();
  const before = visualEditor.element();

  serverRefusesTheOldConnection();

  await expect.poll(() => before.isConnected, { timeout: 15_000 }).toBe(false);
  await expect.element(inner).toMatchTextContent(/Original step body/);
  await userEvent.keyboard('8');
  await expect.element(visualEditor).not.toHaveFocus();
  expect(getEditorForDoc(NOTE)?.state.doc.textContent).not.toContain('8');
});
