import { MessageType } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from 'lib0/encoding';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { mountPromiseHasResolved } from '@/editor/mount-promise';
import { PreSyncDisconnectError, SyncAccessError, SyncTimeoutError } from '@/editor/sync-promise';
import { persistMode } from '@/editor/use-editor-mode';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { deepActiveElement } from '@/lib/focus-return';
import { openBrainWindowWithTabs } from './brain-window-tabs.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

type PageAnswer = 'open' | 'hold' | 'refuse' | 'drop';

const FAILURE_AFTER = {
  hold: SyncTimeoutError,
  refuse: SyncAccessError,
  drop: PreSyncDisconnectError,
};

const RECOVERED_BY_REACT =
  'There was an error during concurrent rendering but React was able to recover by instead synchronously rendering the entire root.';

function answerPagesOnTheConnection() {
  const answers = new Map<string, PageAnswer>();
  const held = new Map<string, (() => void)[]>();
  const shut = new Set<string>();
  const sockets = new Set<FakeCollabSocket>();
  const letFail: { path: string; Failure: (typeof FAILURE_AFTER)[keyof typeof FAILURE_AFTER] }[] =
    [];
  const acceptRecovery = (event: ErrorEvent) => {
    const error: unknown = event.error;
    if (!(error instanceof Error) || error.message !== RECOVERED_BY_REACT) return;
    const { cause } = error;
    const caused = letFail.some(
      ({ path, Failure }) => cause instanceof Failure && cause.documentPath === path,
    );
    if (caused) event.preventDefault();
  };
  window.addEventListener('error', acceptRecovery);
  onTestFinished(() => window.removeEventListener('error', acceptRecovery));
  const receive = FakeCollabSocket.prototype.receive;
  const spy = vi.spyOn(FakeCollabSocket.prototype, 'receive').mockImplementation(function deliver(
    this: FakeCollabSocket,
    data,
  ) {
    sockets.add(this);
    const pass = (frame: typeof data) => Reflect.apply(receive, this, [frame]);
    if (typeof data === 'string') return pass(data);
    const decoder = createDecoder(new Uint8Array(data));
    const routingKey = readVarString(decoder);
    const kind = readVarUint(decoder);
    const [documentPath = ''] = routingKey.split('\u0000', 1);
    const answer = answers.get(documentPath) ?? 'open';
    if (answer === 'open') {
      if (kind === MessageType.Auth) shut.delete(documentPath);
      return shut.has(documentPath) ? undefined : pass(data);
    }
    if (answer === 'hold') {
      held.set(documentPath, [
        ...(held.get(documentPath) ?? []),
        () => Reflect.apply(deliver, this, [data]),
      ]);
      return;
    }
    if (kind !== MessageType.Auth) return;
    shut.add(documentPath);
    const encoder = createEncoder();
    writeVarString(encoder, routingKey);
    if (answer === 'drop') {
      writeVarUint(encoder, MessageType.CLOSE);
      writeVarString(encoder, 'The page connection dropped');
    } else {
      writeVarUint(encoder, MessageType.Auth);
      writeVarUint(encoder, 1);
      writeVarString(encoder, COLLABORATION_REJECTION.permissionDenied);
    }
    pass(toUint8Array(encoder));
  });
  onTestFinished(() => spy.mockRestore());
  return {
    answer(documentPath: string, answer: PageAnswer) {
      if (answer !== 'open') letFail.push({ path: documentPath, Failure: FAILURE_AFTER[answer] });
      answers.set(documentPath, answer);
      const waiting = held.get(documentPath) ?? [];
      held.delete(documentPath);
      for (const send of waiting) send();
    },
    waitsOn: (documentPath: string) => held.has(documentPath),
    lose() {
      const lost = [...sockets];
      sockets.clear();
      for (const socket of lost) socket.closeFromServer(1006, '');
    },
    isBack: () => [...sockets].some((socket) => socket.readyState === WebSocket.OPEN),
  };
}

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const heading = (name: string) => page.getByRole('heading', { name, exact: true });
const loading = page.getByRole('status', { name: 'Loading document' });
const markdownMode = page.getByRole('button', { name: 'Markdown editor', exact: true });
const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
const refusal = page.getByRole('region', { name: "Couldn't open document" });
const tryAgain = page.getByRole('button', { name: 'Try again' });

const expectFilesFocus = (name: string) =>
  expect.poll(() => deepActiveElement()).toBe(row(name).element());

const ROOM = { width: 1600, height: 900 };
const headed = (path: string) => `# About ${path}`;

const forgetEditorMode = () => {
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
};

async function framesFromReadyToShown(path: string, text: Locator, signal: AbortSignal) {
  let frames = 0;
  while (!text.query()?.checkVisibility()) {
    signal.throwIfAborted();
    if (mountPromiseHasResolved(path)) frames++;
    await new Promise(requestAnimationFrame);
  }
  expect(mountPromiseHasResolved(path)).toBe(true);
  return frames;
}

function expectShownWithinAFewFrames(waits: readonly number[]) {
  const median = waits.toSorted((a, b) => a - b)[Math.floor(waits.length / 2)];
  expect(median, waits.join(', ')).toBeLessThan(7);
}

test.for([
  { mode: 'wysiwyg', shown: (path: string) => heading(`About ${path}`) },
  { mode: 'source', shown: (path: string) => page.getByText(headed(path), { exact: true }) },
] as const)(
  'a ready page replaces its loading bars within a few frames in $mode mode',
  async ({ mode, shown }, { signal }) => {
    onTestFinished(forgetEditorMode);
    persistMode(mode);
    const connection = answerPagesOnTheConnection();
    const pages = ['one.md', 'two.md', 'three.md', 'four.md', 'five.md'];
    await openPaneWindow({ documents: ['start.md', ...pages], documentText: headed });
    await row('start.md').click();
    await expect.element(shown('start.md')).toBeVisible();

    const waits: number[] = [];
    for (const path of pages) {
      connection.answer(path, 'hold');
      window.location.hash = `#/${path}`;
      const pane = page.getByRole('region', { name: path, exact: true });
      await expect.element(pane.getByRole('status', { name: 'Loading document' })).toBeVisible();
      await expect.poll(() => connection.waitsOn(path)).toBe(true);
      connection.answer(path, 'open');
      waits.push(await framesFromReadyToShown(path, shown(path), signal));
    }
    expectShownWithinAFewFrames(waits);
  },
);

test('a page that stops being a slide deck shows its visual editor within a few frames', async ({
  signal,
}) => {
  onTestFinished(forgetEditorMode);
  await openPaneWindow({ documents: ['deck.md'], documentText: headed });
  window.location.hash = '#/deck.md';
  await expect.element(heading('About deck.md')).toBeVisible();

  const slides = '---\nslides: true\n---\n';
  const waits: number[] = [];
  for (let round = 0; round < 3; round++) {
    await markdownMode.click();
    await expect.element(source).toBeVisible();
    const view = getFullPageCmEntryForDoc('deck.md')?.view;
    if (view === undefined) throw new Error('The source editor is missing');
    view.dispatch({ changes: { from: 0, insert: slides } });
    await expect.poll(() => mountPromiseHasResolved('deck.md')).toBe(false);
    view.dispatch({ changes: { from: 0, to: slides.length } });
    await expect.element(markdownMode).not.toHaveAttribute('aria-disabled', 'true');
    markdownMode.element().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    waits.push(await framesFromReadyToShown('deck.md', heading('About deck.md'), signal));
  }
  expectShownWithinAFewFrames(waits);
});

test('a restored pane can be edited while the page beside it is still loading', async () => {
  const connection = answerPagesOnTheConnection();
  connection.answer('slow.md', 'hold');
  await openBrainWindowWithTabs(
    { viewport: ROOM, documents: ['slow.md', 'ready.md'] },
    ['slow.md'],
    'slow.md',
    [],
    ['ready.md'],
  );
  await expect.poll(() => connection.waitsOn('slow.md')).toBe(true);
  const editor = (path: string) =>
    page
      .getByRole('region', { name: path, exact: true })
      .getByRole('textbox', { name: 'Page content' });
  const ready = editor('ready.md');
  await ready.click();
  await expect.element(ready).toHaveFocus();
  await userEvent.keyboard('{End}abc');
  await expect.element(ready).toMatchTextContent(/abc$/);
  await expect.element(loading).toHaveAttribute('aria-busy', 'true');
  connection.answer('slow.md', 'open');
  await expect.element(editor('slow.md')).toBeVisible();
  await expect.element(loading).not.toBeInTheDocument();
  await userEvent.keyboard('d');
  await expect.element(ready).toMatchTextContent(/abcd$/);
});

test('a refused page says so each time it is shown, goes back, and opens once Try again is allowed', async () => {
  const connection = answerPagesOnTheConnection();
  await openPaneWindow({
    viewport: ROOM,
    documents: ['first.md', 'second.md'],
    documentText: headed,
  });
  await row('first.md').click();
  await expect.element(heading('About first.md')).toBeVisible();

  connection.answer('second.md', 'refuse');
  await row('second.md').click();
  await expect.element(refusal.getByRole('alert')).toMatchTextContent(/Access was refused/);
  await expect.element(tryAgain).toHaveFocus();
  window.dispatchEvent(new Event('online'));
  await userEvent.tab();
  await expect.element(refusal.getByRole('button', { name: 'Go back' })).toHaveFocus();

  await row('first.md').click();
  await expect.element(heading('About first.md')).toBeVisible();
  await expect.element(refusal).not.toBeInTheDocument();
  await row('second.md').click();
  await expect.element(refusal).toBeVisible();

  await refusal.getByRole('button', { name: 'Go back' }).click();
  await expect.element(heading('About first.md')).toBeVisible();
  await expect.element(refusal).not.toBeInTheDocument();
  expect(window.location.hash).toBe('#/first.md');

  await row('second.md').click();
  await expect.element(refusal).toBeVisible();
  connection.answer('second.md', 'open');
  await tryAgain.click();
  await expect.element(heading('About second.md')).toBeVisible();
  await expect.element(refusal).not.toBeInTheDocument();
});

test('a page that is refused while it loads takes focus only from the Files row that opened it', async () => {
  const connection = answerPagesOnTheConnection();
  const waiting = ['opened.md', 'shortcut.md', 'left.md'];
  for (const path of waiting) connection.answer(path, 'hold');
  await openPaneWindow({
    viewport: ROOM,
    documents: ['first.md', ...waiting],
    documentText: headed,
  });
  await row('first.md').dblClick();
  await expect.element(heading('About first.md')).toBeVisible();

  const openHeld = async (path: string) => {
    await row(path).click();
    await expect.element(loading).toBeVisible();
    await expect.element(loading).toHaveAttribute('aria-busy', 'true');
    await expect.element(loading).not.toHaveAttribute('aria-live');
    await expectFilesFocus(path);
    await expect.poll(() => connection.waitsOn(path)).toBe(true);
  };
  const switchTab = async (path: string) => {
    await userEvent.keyboard('{Control>}{Tab}{/Control}');
    await expect.element(row(path)).toHaveAttribute('aria-selected', 'true');
    await expectFilesFocus(path);
  };

  await openHeld('opened.md');
  await switchTab('first.md');
  await openHeld('opened.md');
  connection.answer('opened.md', 'refuse');
  await expect.element(tryAgain).toHaveFocus();

  await openHeld('shortcut.md');
  await switchTab('first.md');
  await switchTab('shortcut.md');
  connection.answer('shortcut.md', 'refuse');
  await expect.element(tryAgain).toBeVisible();
  await expectFilesFocus('shortcut.md');

  await openHeld('left.md');
  await userEvent.keyboard('{ArrowDown}{ArrowUp}');
  await expectFilesFocus('left.md');
  connection.answer('left.md', 'refuse');
  await expect.element(tryAgain).toBeVisible();
  await expectFilesFocus('left.md');
});

test('a page that is slow or loses its connection says which, keeps Try again until it is back, then opens by itself', async () => {
  const connection = answerPagesOnTheConnection();
  await openPaneWindow({
    viewport: ROOM,
    documents: ['first.md', 'slow.md', 'dropped.md'],
    documentText: headed,
  });
  await row('first.md').click();
  await expect.element(heading('About first.md')).toBeVisible();

  const overrides = window.__okPerfOverrides;
  onTestFinished(() => {
    window.__okPerfOverrides = overrides;
  });
  window.__okPerfOverrides = { ...overrides, SYNC_TIMEOUT_MS: 300 };
  connection.answer('slow.md', 'hold');
  await row('slow.md').click();
  await expect
    .element(page.getByRole('region', { name: "Couldn't load document" }).getByRole('alert'))
    .toMatchTextContent(/slow\.md/);
  await expect.element(tryAgain).toBeVisible();
  window.__okPerfOverrides = overrides;

  connection.answer('dropped.md', 'drop');
  await row('dropped.md').click();
  const dropped = page.getByRole('region', { name: 'Connection dropped' });
  await expect.element(dropped.getByRole('alert')).toMatchTextContent(/dropped\.md/);
  await expect.element(tryAgain).toHaveFocus();

  connection.answer('dropped.md', 'hold');
  window.dispatchEvent(new Event('online'));
  await expect.poll(() => connection.waitsOn('dropped.md')).toBe(true);
  await expect.element(dropped).toBeVisible();
  await expect.element(tryAgain).toHaveFocus();

  connection.answer('slow.md', 'open');
  connection.answer('dropped.md', 'open');
  await expect.element(heading('About dropped.md')).toBeVisible();
  await expect.element(dropped).not.toBeInTheDocument();
  await heading('About dropped.md').click();
  await userEvent.keyboard('{End} again');
  await expect.element(heading('About dropped.md again')).toBeVisible();
});

test('an open page stays readable and editable while the connection is lost and after it is back', async () => {
  const connection = answerPagesOnTheConnection();
  await openPaneWindow({ viewport: ROOM, documents: ['first.md'], documentText: headed });
  await row('first.md').click();
  await heading('About first.md').click();
  connection.lose();
  await userEvent.keyboard('{End} offline');
  await expect.element(heading('About first.md offline')).toBeVisible();
  await expect.poll(connection.isBack, { timeout: 10_000 }).toBe(true);
  await userEvent.keyboard(' and back');
  await expect.element(heading('About first.md offline and back')).toBeVisible();

  getCollaborationLifecycle().setEnabled(true);
  onTestFinished(() => getCollaborationLifecycle().setEnabled(false));
  document.dispatchEvent(new Event('freeze'));
  await expect.poll(connection.isBack, { timeout: 10_000 }).toBe(false);
  await userEvent.keyboard(' and away');
  document.dispatchEvent(new Event('resume'));
  await expect.poll(connection.isBack, { timeout: 10_000 }).toBe(true);
  await expect.element(heading('About first.md offline and back and away')).toBeVisible();
  expect(page.getByRole('alert').query()).toBeNull();
});
