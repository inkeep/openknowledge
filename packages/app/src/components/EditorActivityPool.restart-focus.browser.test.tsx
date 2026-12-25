import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getEditorForDoc } from '@/editor/active-editor';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';

const NOTE = 'note.md';
const visualEditor = page.getByRole('textbox', { name: 'Page content', exact: true });
const sourceEditor = page.getByRole('textbox', { name: 'Markdown source', exact: true });

afterEach(() => {
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.removeItem('ok-editor-mode-v1');
});

async function openNote(): Promise<void> {
  await openBrainWindow({ viewport: { width: 1440, height: 900 }, documents: [NOTE] });
  await page.getByRole('treeitem', { name: NOTE, exact: true }).dblClick();
  await expect.element(visualEditor).toHaveTextContent(BRAIN_NOTE_TEXT);
}

function serverRefusesTheOldConnection(): void {
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The open page has no connection to its server');
  emitProviderEvent(provider, 'authenticationFailed', { reason: 'server-instance-mismatch' });
}

function whenRecoveryShows(act: () => void): void {
  const observer = new MutationObserver(() => {
    if (document.querySelector('[data-slot="server-restart-recovery"]') === null) return;
    observer.disconnect();
    act();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
}

test.each([
  ['visual', visualEditor],
  ['Markdown source', sourceEditor],
])(
  'the next key after the server restarts reaches the %s editor that replaced the focused one',
  async (_kind, editor) => {
    await openNote();
    if (editor === sourceEditor)
      await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
    await editor.getByText(BRAIN_NOTE_TEXT).click();
    await userEvent.keyboard('{End}7');
    await expect.element(editor).toHaveTextContent(`${BRAIN_NOTE_TEXT}7`);
    const before = editor.element();

    serverRefusesTheOldConnection();

    await expect.poll(() => before.isConnected, { timeout: 15_000 }).toBe(false);
    await expect.element(editor).toMatchTextContent(/7/);
    expect(document.activeElement).toBe(editor.element());
    await userEvent.keyboard('8');
    await expect.element(editor).toMatchTextContent(/8/);
    const open = window.__activeProvider?.document;
    const kept =
      editor === sourceEditor ? open?.getText('source') : open?.getXmlFragment('default');
    expect(kept?.toString()).toContain('8');
  },
);

test('focus moved to the sidebar while the server restarts stays there', async () => {
  await openNote();
  const newFile = page.getByRole('button', { name: /^New file\b/ });
  await expect.element(newFile).toBeEnabled();
  await visualEditor.getByText(BRAIN_NOTE_TEXT).click();
  const before = visualEditor.element();
  let moved = false;
  whenRecoveryShows(() => {
    (newFile.element() as HTMLElement).focus();
    moved = document.activeElement === newFile.element();
  });

  serverRefusesTheOldConnection();

  await expect.poll(() => before.isConnected, { timeout: 15_000 }).toBe(false);
  await expect.element(visualEditor).toHaveTextContent(BRAIN_NOTE_TEXT);
  expect(moved).toBe(true);
  await expect.element(newFile).toHaveFocus();
});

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
