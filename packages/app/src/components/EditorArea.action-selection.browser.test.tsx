import { type ComponentProps, use } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, type Locator, page, userEvent } from 'vitest/browser';
import { appendToParagraph, applyRemoteChange } from '@/editor/pattern-d-provider.test-helper';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';

const renderGate = vi.hoisted(() => ({
  hold: null as { documentPath: string; entered: () => void; release: Promise<void> } | null,
}));

vi.mock(import('./EditorActivityPool'), async (importOriginal) => {
  const original = await importOriginal();
  const Pool = original.EditorActivityPool;
  return {
    ...original,
    EditorActivityPool(props: ComponentProps<typeof Pool>) {
      const hold = renderGate.hold;
      if (hold !== null && props.activePath === hold.documentPath) {
        hold.entered();
        use(hold.release);
      }
      return <Pool {...props} />;
    },
  };
});

const secondText = 'Only the second page has this text.';
const button = (name: string) => page.getByRole('button', { name, exact: true });
const exportButton = { name: 'Copy page', exact: true };
const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });

function pageClipboard() {
  const written = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
  const copyMarkdown = async (exportPage: Locator = button('Copy page')) => {
    written.mockClear();
    await exportPage.click();
    await page.getByRole('menuitem', { name: 'Copy as Markdown', exact: true }).click();
    return written.mock.calls.map(([text]) => text);
  };
  return { copyMarkdown, written };
}

function startIn(mode: EditorModeValue) {
  vi.stubGlobal('__OK_EDITOR_MODE__', mode);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

function shownPage() {
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The page has no collaboration provider');
  return provider;
}

const disconnectPage = () => shownPage().configuration.websocketProvider.disconnect();
const sourceText = () => shownPage().document.getText('source').toString();

async function undo() {
  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);
}

async function openActionPages() {
  startIn('source');
  const { copyMarkdown, written } = pageClipboard();
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['first.md', 'second.md'],
    documentText: (path) => (path === 'second.md' ? secondText : BRAIN_NOTE_TEXT),
    members: { clipboard: { writeText: written, copyImage: vi.fn() } },
  });

  await page.getByRole('treeitem', { name: 'second.md', exact: true }).dblClick();
  await expect.element(source).toHaveTextContent(secondText);

  await page.getByRole('treeitem', { name: 'first.md', exact: true }).dblClick();
  await expect.element(source).toHaveTextContent(BRAIN_NOTE_TEXT);

  return { copyMarkdown, written };
}

test('Copy page exports the selected tab while its editor is still loading, then the page of the pane it sits in', async () => {
  const { copyMarkdown, written } = await openActionPages();
  const exportPage = button('Copy page');
  const entered = vi.fn();
  const release = Promise.withResolvers<void>();
  renderGate.hold = { documentPath: 'second.md', entered, release: release.promise };
  onTestFinished(() => {
    renderGate.hold = null;
    release.resolve();
  });
  await button('second.md').click();
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0);
  expect(button('second.md').element().closest('[aria-current="page"]')).not.toBeNull();
  expect(source.element()).toHaveTextContent(BRAIN_NOTE_TEXT);
  if (exportPage.query() !== null) expect(await copyMarkdown()).toEqual([secondText]);

  release.resolve();
  await expect.element(source).toHaveTextContent(secondText);
  expect(await copyMarkdown()).toEqual([secondText]);

  const toolbars = page.getByTestId('editor-toolbar');
  await expect.element(toolbars).toHaveLength(1);
  await button('second.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();

  const first = page.getByRole('region', { name: 'pane 1', exact: true });
  const second = page.getByRole('region', { name: 'pane 2', exact: true });
  const firstActions = page.getByRole('group', { name: 'pane 1 first', exact: true });
  const secondActions = page.getByRole('group', { name: 'pane 2 second', exact: true });
  await expect.element(toolbars).toHaveLength(2);
  await button('first.md').click();
  expect(await copyMarkdown(firstActions.getByRole('button', exportButton))).toEqual([
    BRAIN_NOTE_TEXT,
  ]);
  await expect.element(first).toHaveAttribute('aria-current', 'true');
  const download = secondActions.getByRole('button', exportButton);
  const footer = page.getByRole('region', { name: /Document statistics|Editor status bar/ });
  const footerBeforeClick = footer.element().getBoundingClientRect().left;
  let focusedOnRelease = false;
  download.element().addEventListener(
    'pointerup',
    () => {
      focusedOnRelease = first.element().getAttribute('aria-current') === 'true';
    },
    { once: true },
  );
  written.mockClear();
  await download.click();
  expect(focusedOnRelease).toBe(true);
  await expect.element(page.getByRole('menuitem', { name: 'Copy as Markdown' })).toBeVisible();
  await expect
    .poll(() => footer.element().getBoundingClientRect().left)
    .toBeGreaterThan(footerBeforeClick);
  await page.getByRole('menuitem', { name: 'Copy as Markdown' }).click();
  expect(written.mock.calls).toEqual([[secondText]]);

  await expect.element(second).toHaveAttribute('aria-current', 'true');
  await page.viewport(590, 900);
  const picker = page.getByRole('combobox', { name: 'Editor pane' });
  await expect.element(picker).toHaveTextContent('Pane 2');
  expect(toolbars.elements()).toEqual([secondActions.element()]);
  await picker.click();
  await page.getByRole('option', { name: 'Pane 1' }).click();
  await expect.element(picker).toHaveTextContent('Pane 1');
  expect(toolbars.elements()).toEqual([firstActions.element()]);
  expect(await copyMarkdown(firstActions.getByRole('button', exportButton))).toEqual([
    BRAIN_NOTE_TEXT,
  ]);

  await page.viewport(1440, 900);
  await expect.element(secondActions).toBeVisible();
  const panel = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
  await expect.element(panel).toBeVisible();
  await button('New tab').first().click();
  await expect.element(button('Activate new tab')).toBeVisible();
  await expect.element(panel).not.toBeInTheDocument();
  expect(toolbars.elements()).toEqual([secondActions.element()]);
});

async function openPicnicOffline(original: string) {
  startIn('wysiwyg');
  const { copyMarkdown, written } = pageClipboard();
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['picnic.md'],
    documentText: () => original,
    members: { clipboard: { writeText: written, copyImage: vi.fn() } },
  });
  await page.getByRole('treeitem', { name: 'picnic.md', exact: true }).dblClick();
  const content = page.getByRole('textbox', { name: 'Page content' });
  await content.getByText('Meet at noon.').click();
  disconnectPage();
  await userEvent.keyboard('{End}');
  await cdp().send('Input.insertText', { text: ' Bring cups.' });
  await expect.element(content).toHaveTextContent('Meet at noon. Bring cups.');
  return { content, copyMarkdown };
}

test('Copy as Markdown includes offline page edits and keeps the original spelling after Undo', async () => {
  const head = '---\ntitle: Picnic\n---\n\n';
  const original = `${head}Meet at noon.`;
  const { content, copyMarkdown } = await openPicnicOffline(original);
  expect(await copyMarkdown()).toEqual([`${head}Meet at noon. Bring cups.\n`]);

  await content.click();
  await undo();
  await expect.element(content.getByText('Meet at noon.', { exact: true })).toBeVisible();
  expect(await copyMarkdown()).toEqual([original]);
});

test('Copy as Markdown holds both the words typed on the page and the property changed beside them, offline', async () => {
  const { copyMarkdown } = await openPicnicOffline('---\nplace: Park\n---\n\nMeet at noon.');
  const place = page.getByRole('textbox', { name: 'place value', exact: true });
  await place.fill('Beach');
  await userEvent.keyboard('{Enter}');
  await expect.poll(sourceText).toContain('place: Beach');

  expect(await copyMarkdown()).toEqual(['---\nplace: Beach\n---\n\nMeet at noon. Bring cups.\n']);
});

test('Copy as Markdown follows a peer’s edit in the page and my edit in Markdown', async () => {
  const { copyMarkdown } = await openActionPages();
  await button('Markdown editor').click();
  const content = page.getByRole('textbox', { name: 'Page content' });
  await expect.element(content).toHaveTextContent(BRAIN_NOTE_TEXT);
  applyRemoteChange(shownPage().document, (remote) =>
    appendToParagraph(remote.getXmlFragment('default'), 0, ' From Lee.'),
  );
  await expect.element(content).toHaveTextContent(`${BRAIN_NOTE_TEXT} From Lee.`);
  expect(await copyMarkdown()).toEqual([`${BRAIN_NOTE_TEXT} From Lee.\n`]);

  await button('Markdown editor').click();
  await source.getByText(BRAIN_NOTE_TEXT).click();
  await userEvent.keyboard('{End} From me.');
  await expect.element(source).toHaveTextContent(`${BRAIN_NOTE_TEXT} From me.`);
  expect(await copyMarkdown()).toEqual([`${BRAIN_NOTE_TEXT} From me.`]);
});

test('Copy as Markdown keeps what I typed offline in Markdown after I go to the page, type there and undo it', async () => {
  const { copyMarkdown } = await openActionPages();
  disconnectPage();
  await source.getByText(BRAIN_NOTE_TEXT).click();
  await userEvent.keyboard('{End} From me.');
  await expect.element(source).toHaveTextContent(`${BRAIN_NOTE_TEXT} From me.`);
  const typed = [`${BRAIN_NOTE_TEXT} From me.`];

  await button('Markdown editor').click();
  const content = page.getByRole('textbox', { name: 'Page content' });
  await expect.element(content).toHaveTextContent(BRAIN_NOTE_TEXT);
  expect(await copyMarkdown()).toEqual(typed);

  await content.getByText(BRAIN_NOTE_TEXT).click();
  await userEvent.keyboard('{End}');
  await cdp().send('Input.insertText', { text: ' On the page.' });
  await expect.element(content).toHaveTextContent(`${BRAIN_NOTE_TEXT} On the page.`);
  expect(await copyMarkdown()).toEqual(typed);

  await content.click();
  await undo();
  await expect.element(content.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();
  expect(await copyMarkdown()).toEqual(typed);
});

test('Copy as Markdown copies a page nobody changed byte for byte', async () => {
  startIn('wysiwyg');
  const { copyMarkdown, written } = pageClipboard();
  const words = (marked: string) => `Meet at <mark color="red">${marked}</mark>.`;
  const pages: Record<string, string> = {
    'byte-order-mark.md': `\uFEFF${words('noon')}`,
    'blank-line-first.md': `\n${words('dusk')}`,
    'blank-lines-below-properties.md': `---\ntitle: Picnic\n---\n\n\n${words('dawn')}`,
    'windows-line-ends.md': `\r\n\r\n${words('night')}\r\n\r\nBring cups.\r\n`,
  };
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: Object.keys(pages),
    documentText: (path) => pages[path] ?? '',
    members: { clipboard: { writeText: written, copyImage: vi.fn() } },
  });
  const content = page.getByRole('textbox', { name: 'Page content' });
  const copied: Record<string, string[]> = {};
  for (const [name, text] of Object.entries(pages)) {
    await page.getByRole('treeitem', { name, exact: true }).dblClick();
    const pane = page.getByRole('group', {
      name: `pane 1 ${name.replace('.md', '')}`,
      exact: true,
    });
    await expect.element(pane).toBeVisible();
    const marked = /<mark[^>]*>(\w+)/.exec(text)?.[1] ?? expect.unreachable('a marked word');
    await expect.element(content.getByText(marked)).toBeVisible();
    copied[name] = await copyMarkdown();
  }
  expect(copied).toEqual(
    Object.fromEntries(Object.entries(pages).map(([name, text]) => [name, [text]])),
  );
});
