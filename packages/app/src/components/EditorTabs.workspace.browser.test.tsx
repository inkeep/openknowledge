import { Editor, isMacOS } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { SidebarProvider } from '@/components/ui/base-sidebar';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { DocumentProvider, useDocumentContext } from '@/editor/DocumentContext';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import type { TabOpenDisposition } from '@/editor/editor-panes';
import {
  clearRenameFocusIdentity,
  publishRenameFocusIdentity,
  rememberPageFocus,
} from '@/editor/rename-focus-intent';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { switchBrainScope } from '@/lib/brain-scope';
import { fakeCollabSockets } from '@/lib/fake-collab-socket.test-helper';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { keyboardSensorListens } from '@/test-utils/keyboard-sensor.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorWorkspace } from './EditorWorkspace';
import { ExternalHandoffGateProvider } from './handoff/ExternalHandoffGate';
import { PageListProvider } from './PageListContext';
import { expectFocusMark } from './ui/focus-mark.test-helper';

const PRIMARY = isMacOS() ? 'Meta' : 'Control';
const chord = (keys: string) => userEvent.keyboard(`{${PRIMARY}>}${keys}{/${PRIMARY}}`);
const nextTab = () => userEvent.keyboard('{Control>}{Tab}{/Control}');
const previousTab = () => userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
const button = (name: string) => page.getByRole('button', { name, exact: true });

let open: (documentPath: string, disposition?: TabOpenDisposition) => void = () => {};
let openFolder: (folderPath: string) => void = () => {};
let showDialog: (shown: boolean) => void = () => {};
let connected = false;

function TestControls() {
  const { collabUrl, openTarget } = useDocumentContext();
  connected = collabUrl !== null;
  const [dialog, setDialog] = useState(false);
  open = (documentPath, disposition) =>
    openTarget({ kind: 'doc', target: documentPath, documentPath }, { disposition });
  openFolder = (folderPath) => openTarget({ kind: 'folder', target: folderPath, folderPath });
  showDialog = setDialog;
  return (
    <Dialog open={dialog}>
      <DialogContent>
        <DialogTitle>Command palette</DialogTitle>
      </DialogContent>
    </Dialog>
  );
}

async function renderTabWorkspace() {
  const beneath = globalThis.fetch;
  vi.stubGlobal('WebSocket', fakeCollabSockets().Socket);
  serveLocalBrainBootstrap({ collabUrl: 'ws://localhost:1/collab' });
  const withBootstrap = globalThis.fetch;
  const answers: Record<string, object> = {
    '/v1/brains/local': {
      kind: 'local',
      id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
      name: 'Notes',
      folder: '/brain',
    },
    '/v1/brains/local/skills': { items: [], nextCursor: null, etag: null, hostAliases: {} },
  };
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const answer = answers[url.pathname];
    return answer === undefined
      ? withBootstrap(input, init)
      : Promise.resolve(Response.json(answer));
  });
  const { innerWidth, innerHeight } = window;
  await page.viewport(1400, 600);
  const address = window.location.href;
  onTestFinished(async () => {
    await page.viewport(innerWidth, innerHeight);
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', beneath);
    switchBrainScope({ brainPath: null });
    __resetServerCapabilitiesStoreForTests();
    window.history.replaceState(null, '', address);
  });
  setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } });
  renderWithI18n(
    <TooltipProvider>
      <SidebarProvider>
        <PageListProvider enabled={false}>
          <ConflictsProvider enabled={false}>
            <DocumentProvider>
              <ExternalHandoffGateProvider>
                <TestControls />
                <main className="flex min-w-0 flex-1 flex-col">
                  <EditorWorkspace
                    renderHeader={(tabs) => <header>{tabs}</header>}
                    renderPane={() => null}
                  />
                </main>
              </ExternalHandoffGateProvider>
            </DocumentProvider>
          </ConflictsProvider>
        </PageListProvider>
      </SidebarProvider>
    </TooltipProvider>,
  );
  await expect.poll(() => connected).toBe(true);
}

function strips() {
  return [...document.querySelectorAll('[data-editor-pane-tabs]')].map((strip) =>
    [...strip.querySelectorAll<HTMLElement>('[data-editor-tab-sortable]')].map((tab) =>
      [
        tab.dataset.activeTab === 'true' ? '> ' : '',
        tab.querySelector('button')?.textContent,
        tab.dataset.previewTab === 'true' ? ' (preview)' : '',
      ].join(''),
    ),
  );
}

const expectTabs = (...expected: string[][]) => expect.poll(strips).toEqual(expected);

async function openTabs(...documentPaths: string[]) {
  for (const documentPath of documentPaths) {
    open(documentPath);
    await expect.element(button(documentPath)).toBeVisible();
  }
}

async function chooseFromTabMenu(name: string, item: string) {
  await button(name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item, exact: true }).click();
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
}

function tabOf(documentPath: string): HTMLElement {
  const tab = document.querySelector<HTMLElement>(`[data-editor-tab-id="${documentPath}"]`);
  if (tab === null) throw new Error(`No tab holds ${documentPath}`);
  return tab;
}

function focusTab(documentPath: string) {
  tabOf(documentPath).focus();
}

test('the keyboard steps through, opens, closes and brings back tabs, but not behind a dialog', async () => {
  await renderTabWorkspace();
  await openTabs('one.md', 'two.md', 'three.md');
  await expectTabs(['one', 'two', '> three']);

  await nextTab();
  await expectTabs(['> one', 'two', 'three']);
  await previousTab();
  await expectTabs(['one', 'two', '> three']);
  await chord('2');
  await expectTabs(['one', '> two', 'three']);
  focusTab('one.md');
  await userEvent.keyboard('{Enter}');
  await expectTabs(['> one', 'two', 'three']);

  button('Close one.md').element().focus();
  await userEvent.keyboard('{Space}');
  await expectTabs(['> two', 'three']);
  await chord('{Shift>}T{/Shift}');
  await expectTabs(['two', 'three', '> one']);
  await chord('t');
  await expectTabs(['two', 'three', 'one', '> New tab']);
  await chord('1');
  await expectTabs(['> two', 'three', 'one', 'New tab']);
  await chord('9');
  await expectTabs(['two', 'three', 'one', '> New tab']);
  await chord('7');
  expect(strips()).toEqual([['two', 'three', 'one', '> New tab']]);
  await button('three.md').click({ button: 'middle' });
  await expectTabs(['two', 'one', '> New tab']);

  showDialog(true);
  await expect.element(page.getByRole('dialog')).toBeVisible();
  for (const keys of ['t', '1', '{Shift>}T{/Shift}']) await chord(keys);
  await nextTab();
  expect(strips()).toEqual([['two', 'one', '> New tab']]);
});

test('the shortcuts follow the tabs in the order they are shown, with a blank tab between two pages', async () => {
  await renderTabWorkspace();
  await openTabs('one.md');
  await chord('t');
  await chord('1');
  await openTabs('two.md');
  await expectTabs(['one', 'New tab', '> two']);

  await chord('2');
  await expectTabs(['one', '> New tab', 'two']);
  await nextTab();
  await expectTabs(['one', 'New tab', '> two']);
  await chord('9');
  await expectTabs(['one', 'New tab', '> two']);
});

test('Space and the arrow keys move a tab, Escape puts it back, and each step is announced', async () => {
  await renderTabWorkspace();
  await openTabs('one.md', 'two.md', 'three.md');
  const announced = () =>
    document.querySelector('body > [id^="DndLiveRegion"][aria-live="assertive"]')?.textContent;
  const dropPlace = () =>
    [...document.querySelectorAll<HTMLElement>('[data-editor-tab-drop-indicator]')].map((line) =>
      [
        line.dataset.editorTabDropIndicator,
        line.closest<HTMLElement>('[data-editor-tab-id]')?.dataset.editorTabId,
      ].join(' '),
    );
  expect(document.querySelector('body > [id^="DndDescribedBy"]')?.textContent).toMatch(
    /Press Space to pick up a tab/,
  );

  const pickUpOne = async () => {
    const before = announced();
    focusTab('one.md');
    await userEvent.keyboard('{Space}');
    await expect.poll(announced).not.toBe(before);
    expect(announced()).toMatch(/one\.md/);
    await keyboardSensorListens();
  };

  await pickUpOne();
  await userEvent.keyboard('{ArrowRight}');
  await expect.poll(dropPlace).toEqual(['before three.md']);
  const moving = announced();
  await userEvent.keyboard('{Escape}');
  await expect.poll(dropPlace).toEqual([]);
  await expect.poll(announced).not.toBe(moving);
  expect(strips()).toEqual([['one', 'two', '> three']]);

  await pickUpOne();
  await userEvent.keyboard('{ArrowRight}');
  await expect.poll(dropPlace).toEqual(['before three.md']);
  await userEvent.keyboard('{Space}');
  await expectTabs(['two', 'one', '> three']);

  await pickUpOne();
  await userEvent.keyboard('{ArrowLeft}');
  await expect.poll(dropPlace).toEqual(['before two.md']);
  await userEvent.keyboard('{Enter}');
  await expectTabs(['one', 'two', '> three']);
});

test('the tab menu keeps, pins, moves, renames and closes tabs', async () => {
  await renderTabWorkspace();
  await openTabs('one.md', 'two.md');
  open('notes.ts.md', 'preview');
  await expectTabs(['one', 'two', '> notes.ts (preview)']);
  await chord('1');
  await expectTabs(['> one', 'two', 'notes.ts (preview)']);
  await chooseFromTabMenu('notes.ts.md', 'Keep open');
  await expectTabs(['> one', 'two', 'notes.ts']);
  await chooseFromTabMenu('notes.ts.md', 'Rename');
  const newName = page.getByRole('dialog').getByRole('textbox');
  await expect.element(newName).toHaveValue('notes.ts.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(newName).not.toBeInTheDocument();

  await chooseFromTabMenu('one.md', 'Pin tab');
  await expect.element(button('Unpin one.md')).toBeVisible();
  await button('one.md').click({ button: 'middle' });
  await button('New tab').click();
  await expectTabs(['one', 'two', 'notes.ts', '> New tab']);
  await chooseFromTabMenu('two.md', 'Close others');
  await expectTabs(['> one', 'two']);
  await chooseFromTabMenu('two.md', 'Close all unpinned');
  await expectTabs(['> one']);
  await button('Unpin one.md').click();
  await expect.element(button('Close one.md')).toBeVisible();
  await chooseFromTabMenu('one.md', 'Pin tab');
  await chooseFromTabMenu('one.md', 'Unpin tab');
  await expect.element(button('Close one.md')).toBeVisible();

  await button('one.md').click({ button: 'right' });
  for (const name of ['Move to new pane left', 'Move to new pane right'])
    await expect
      .element(page.getByRole('menuitem', { name }))
      .toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');
  await openTabs('two.md');
  await chooseFromTabMenu('two.md', 'Move to new pane left');
  await expectTabs(['> two'], ['> one']);
  const moved = page.getByText('Moved two.md to a new pane on the left.');
  await expect.element(moved).toBeInTheDocument();
  expect(moved.element().closest('[aria-live="polite"]')).not.toBeNull();
  await button('one.md').click({ button: 'middle' });
  await expectTabs(['> two']);
  await button('New tab').click();
  await chooseFromTabMenu('Activate new tab', 'Move to new pane right');
  await expectTabs(['> two'], ['> New tab']);
  openFolder('plans');
  await expectTabs(['> two'], ['> plans/']);
  await button('New tab').nth(1).click();
  await chooseFromTabMenu('plans/', 'Move to new pane right');
  await expectTabs(['> two'], ['> New tab'], ['> plans/']);
});

function showPage(documentPath: string) {
  const pane = document.createElement('section');
  pane.className = DOCUMENT_SCROLL_HOST_CLASS;
  pane.tabIndex = -1;
  pane.addEventListener('focusin', ({ target }) => rememberPageFocus(target as Element));
  document.body.append(pane);
  const editor = new Editor({
    element: pane,
    extensions: [StarterKit],
    content: '<p>Some words.</p>',
  });
  registerEditor(documentPath, editor);
  publishRenameFocusIdentity({ documentPath, mode: 'wysiwyg' });
  onTestFinished(() => {
    clearRenameFocusIdentity();
    unregisterEditor(documentPath, editor);
    editor.destroy();
    pane.remove();
  });
  return { pane, editor };
}

test.each([
  { page: 'a page somebody was writing in', name: 'two.md', last: 'text', takes: 'text' },
  { page: 'a page somebody only read', name: 'two.md', last: 'nothing', takes: 'page' },
  { page: 'a page with a marked word', name: 'two.md', last: 'marked word', takes: 'page' },
  { page: 'a page in which a button was used last', name: 'two.md', last: 'button', takes: 'page' },
  { page: 'a page behind another tab', name: 'one.md', last: 'text', takes: 'tab' },
])(
  'after $page is renamed from its tab, the $takes has the keyboard',
  async ({ name, last, takes }) => {
    await renderTabWorkspace();
    await openTabs('one.md', 'two.md');
    const { pane, editor } = showPage('two.md');
    if (last !== 'nothing') {
      editor.commands.focus('end');
      await expect.poll(() => document.activeElement).toBe(editor.view.dom);
    }
    if (last === 'marked word') editor.commands.setTextSelection({ from: 1, to: 5 });
    if (last === 'button') pane.appendChild(document.createElement('button')).focus();

    await chooseFromTabMenu(name, 'Rename');
    const newName = page.getByRole('dialog').getByRole('textbox');
    await newName.fill(`new-${name}`);
    await userEvent.keyboard('{Enter}');
    await expect.element(newName).not.toBeInTheDocument();
    const place = { text: editor.view.dom, page: pane, tab: button(name).element() }[takes];
    await expect.poll(() => document.activeElement).toBe(place);
    await userEvent.keyboard('!');

    expect(editor.getText()).toBe(takes === 'text' ? 'Some words.!' : 'Some words.');
  },
);

test('same-name pages show the shortest distinguishing folder in their tabs, in any pane', async () => {
  await renderTabWorkspace();
  await openTabs('start.md', 'east/shared/SPEC.md', 'west/shared/SPEC.md');
  await expectTabs(['start', 'SPEC east/shared', '> SPEC west/shared']);

  await chooseFromTabMenu('west/shared/SPEC.md', 'Move to new pane right');
  await expectTabs(['start', '> SPEC east/shared'], ['> SPEC west/shared']);
  await expect
    .element(page.getByText('Moved west/shared/SPEC.md to a new pane on the right.'))
    .toBeInTheDocument();
  await button('Close west/shared/SPEC.md').click();
  await expectTabs(['start', '> SPEC']);
});

test('in forced colors, the keyboard outlines the open tab and its Close button', async () => {
  await renderTabWorkspace();
  await openTabs('one.md');
  await emulateForcedColors('light');

  const close = button('Close one.md').element();
  if (!(close instanceof HTMLElement)) throw new Error('Close cannot take the focus');
  focusTab('one.md');
  await expectFocusMark(close, () => userEvent.tab());
  await expectFocusMark(tabOf('one.md'), () => userEvent.tab({ shift: true }));
});
