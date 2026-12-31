import { EditorView } from '@codemirror/view';
import { beforeAll, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageEditorAround, readUndoManager } from '@/editor/editor-rig.test-helper';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { LazySessionsHost } from './AgentsPanel';
import { twoFrames } from './file-tree-window.test-helper';
import { openPaneWindow, paneButton, paneUnit, runPaneCommand } from './pane-window.test-helper';
import { sourceUndoManager } from './text-source-collab';

const WIDE = { width: 1440, height: 800 };
const NARROW = { width: 767, height: 800 };

const editorCard = () => page.elementLocator(paneUnit('editor'));
const documentText = (path: string) => `The page called ${path}.`;
const textOf = (path: string) => page.getByText(documentText(path), { exact: true });

beforeAll(() => Promise.all([LazySessionsHost.preload(), import('@/editor/SourceEditor')]));

async function visitAgents() {
  await paneButton('Agents').click();
  await expect.element(editorCard()).not.toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
}

async function expectEditorInFront() {
  await expect.element(editorCard()).toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
}

async function searchFor(path: string) {
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  await page
    .getByRole('dialog', { name: 'Workspace Command Palette' })
    .getByRole('combobox')
    .fill(path);
  await page.getByTestId(`command-palette-nav-file-${path}`).click();
}

test('from Agents in a narrow window, going to a page brings the editor to the front', async () => {
  await openPaneWindow({
    viewport: WIDE,
    documents: ['note.md', 'plan.md', 'guides/one.md'],
    documentText,
  });
  for (const path of ['note.md', 'plan.md']) {
    await page.getByRole('treeitem', { name: path, exact: true }).dblClick();
    await expect.element(textOf(path)).toBeVisible();
  }
  await page.viewport(NARROW.width, NARROW.height);

  await visitAgents();
  await searchFor('plan.md');
  await expectEditorInFront();

  await visitAgents();
  window.history.back();
  await expect.element(textOf('note.md')).toBeVisible();
  await expectEditorInFront();

  await visitAgents();
  await runPaneCommand('Expand all', 'expand-all-tree');
  await expectEditorInFront();

  await visitAgents();
  await runPaneCommand('Skills', 'open-skills');
  await expectEditorInFront();
  await expect.element(page.getByTestId('skills-dock')).toBeVisible();

  await visitAgents();
  await runPaneCommand('Blob Run', 'open-blob-run');
  await expect.element(editorCard()).toBeVisible();
  await expect
    .poll(() => document.querySelector('[data-slot="ok-blob-runner"]')?.checkVisibility())
    .toBe(true);
});

test('visits to Agents in a narrow window leave the wide layout as it was, and the pane last worked in comes first', async () => {
  await openPaneWindow({ viewport: WIDE, documents: ['note.md'], documentText });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
  const agentsCard = page.elementLocator(paneUnit('agents'));
  const askAi = page.getByTestId('bottom-composer').getByRole('textbox', { name: 'Ask AI' });
  const editorTakesAskAiShortcut = () =>
    !document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'L',
        code: 'KeyL',
        ctrlKey: primaryModifierKey() === 'Control',
        metaKey: primaryModifierKey() === 'Meta',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  const scrollsSideways = () => {
    const { scrollWidth, clientWidth } = document.documentElement;
    return scrollWidth > clientWidth;
  };
  await paneButton('Agents').click();
  await expect.element(agentsCard).toBeVisible();
  await textOf('note.md').click();
  const shownPage = textOf('note.md').element();

  await page.viewport(NARROW.width, NARROW.height);
  await expectEditorInFront();
  await expect.element(agentsCard).not.toBeVisible();
  await page.viewport(320, 800);
  await expectEditorInFront();
  await expect.poll(scrollsSideways).toBe(false);
  const selectionBar = page.getByTestId('bubble-menu-bar');
  await textOf('note.md').tripleClick();
  await expect.element(selectionBar).toBeVisible();
  await visitAgents();
  await expect.element(selectionBar).not.toBeInTheDocument();
  await expect.poll(scrollsSideways).toBe(false);
  expect(editorTakesAskAiShortcut()).toBe(false);
  await runPaneCommand('Hide Agents', 'toggle-agent-panel');
  await expectEditorInFront();
  expect(editorTakesAskAiShortcut()).toBe(true);
  await expect.element(askAi).toHaveFocus();

  await page.viewport(WIDE.width, WIDE.height);
  await expect.element(agentsCard).toBeVisible();
  await expect.element(editorCard()).toBeVisible();
  await paneButton('Agents').click();
  await expect.element(agentsCard).not.toBeVisible();
  await textOf('note.md').click();

  await page.viewport(NARROW.width, NARROW.height);
  await runPaneCommand('Show Agents', 'toggle-agent-panel');
  await expect.element(agentsCard).toBeVisible();
  await expect.element(editorCard()).not.toBeVisible();
  await page.viewport(WIDE.width, WIDE.height);
  await expect.element(editorCard()).toBeVisible();
  await expect.element(agentsCard).not.toBeVisible();
  expect(textOf('note.md').element()).toBe(shownPage);
});

const LAST_LINE = 'Paragraph 59';

function undoHistoryOf(content: HTMLElement) {
  const markdown = EditorView.findFromDOM(content);
  const history = markdown
    ? sourceUndoManager(markdown)
    : readUndoManager(pageEditorAround(content));
  if (!history) throw new Error('The editor has no Undo');
  return history;
}

function scrollport(content: Element): HTMLElement {
  for (let node = content.parentElement; node !== null; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (/auto|scroll/.test(overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
  }
  throw new Error('Nothing around the page scrolls');
}

test('a visit to Agents in a narrow window gives the page back where it was read, with its caret and undo', async () => {
  const text = Array.from({ length: 60 }, (_, index) => `Paragraph ${index}`).join('\n\n');
  const { served } = await openPaneWindow({
    viewport: WIDE,
    documents: ['long.md'],
    documentText: () => text,
  });
  await page.getByRole('treeitem', { name: 'long.md', exact: true }).dblClick();
  await page.viewport(NARROW.width, NARROW.height);
  const markdownMode = page.getByRole('button', { name: 'Markdown editor', exact: true });

  for (const mode of ['visual', 'markdown'] as const) {
    if (mode === 'markdown') await markdownMode.click();
    await expect.element(markdownMode).toHaveAttribute('aria-pressed', String(mode === 'markdown'));
    const content = () => {
      const shown = paneUnit('editor').querySelector<HTMLElement>(
        mode === 'markdown' ? '.cm-content' : '.ProseMirror:not(.composer-prosemirror)',
      );
      if (shown === null) throw new Error(`The ${mode} editor is missing`);
      return shown;
    };
    await expect.poll(() => content().textContent).toContain('Paragraph 0');
    const surface = page.elementLocator(content());
    if (mode === 'markdown') {
      content().focus();
      await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
    } else await surface.getByText(LAST_LINE, { exact: true }).click();
    undoHistoryOf(content()).captureTimeout = Number.POSITIVE_INFINITY;
    await userEvent.keyboard('{End} edited');
    const lastLine = surface.getByText(`${LAST_LINE} edited`, { exact: true });
    await expect.element(lastLine).toBeInTheDocument();
    const editor = content();
    const port = scrollport(editor);
    await twoFrames();
    port.scrollTop = port.scrollHeight - port.clientHeight - 20;
    const readingPlace = () => lastLine.element().getBoundingClientRect().top;
    const before = readingPlace();
    expect(port.scrollTop).toBeGreaterThan(0);
    const document = [...served.documents.values()].find((held) =>
      held.getText('source').toString().includes('Paragraph 0'),
    );
    if (document === undefined) throw new Error('The server holds no such page');
    const written =
      mode === 'markdown' ? document.getText('source') : document.getXmlFragment('default');
    await expect.poll(() => written.toString()).toContain(`${LAST_LINE} edited`);
    const writes = vi.fn();
    document.on('update', writes);

    await visitAgents();
    await paneButton('Editor').click();
    await expectEditorInFront();
    await twoFrames();
    document.off('update', writes);
    expect(writes, 'a visit writes nothing to the page').not.toHaveBeenCalled();

    expect(content()).toBe(editor);
    await expect.element(markdownMode).toHaveAttribute('aria-pressed', String(mode === 'markdown'));
    await expect.poll(() => Math.abs(readingPlace() - before)).toBeLessThanOrEqual(2);
    editor.focus();
    await userEvent.keyboard('!');
    await expect.element(surface.getByText(`${LAST_LINE} edited!`, { exact: true })).toBeVisible();
    await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');
    await expect.element(surface.getByText(LAST_LINE, { exact: true })).toBeInTheDocument();
  }
});
