import type { HocuspocusProvider } from '@hocuspocus/provider';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '@/editor/clipboard/clipboard-editor.test-helper';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  answerWithAWebAddress,
  DESKTOP_CLOUD_WEB_ADDRESS,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { toast } from '@/lib/toast';
import { applyTheme } from '../../../tests/foundation/color-contrast.test-helper';
import { DocumentExport } from './PageExportActions';

vi.mock('@/hooks/use-mention-name', () => ({
  useMentionName: () => () => 'Jane Doe',
}));

const BODY = '# Launch plan\n\nShip the Acme beta on Monday.\n';
const MARKDOWN = `---\ntitle: Launch plan\n---\n\n${BODY}`;

afterEach(() => {
  publishStudioPaths(new Set());
  presentPendingBrain(null);
  toast.clearAll();
  cleanup();
  vi.restoreAllMocks();
});

function providerWith(markdown: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return { document, on() {}, off() {} } as unknown as HocuspocusProvider;
}

function mountExport(documentPath = 'launch-plan', { printable = true, source = MARKDOWN } = {}) {
  render(
    <I18nProvider i18n={i18n}>
      <DocumentExport
        documentPath={documentPath}
        provider={providerWith(source)}
        printable={printable}
      />
      <BaseToaster />
    </I18nProvider>,
  );
}

function openEditor(documentPath: string, body: string) {
  const editor = new Editor({
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(body),
  });
  registerEditor(documentPath, editor);
  onTestFinished(() => {
    unregisterEditor(documentPath, editor);
    editor.destroy();
  });
  render(
    <I18nProvider i18n={i18n}>
      <EditorContent editor={editor} />
    </I18nProvider>,
  );
  return editor.view.dom;
}

function catchPrints() {
  const printed: HTMLIFrameElement[] = [];
  const observer = new MutationObserver((records) => {
    for (const { addedNodes } of records)
      for (const node of addedNodes)
        if (
          node instanceof HTMLIFrameElement &&
          node.hasAttribute('data-ok-print-frame') &&
          node.contentWindow !== null
        )
          node.contentWindow.print = () => printed.push(node);
  });
  observer.observe(document.body, { childList: true });
  onTestFinished(() => {
    observer.disconnect();
    for (const frame of printed) frame.remove();
  });
  return printed;
}

async function openExportMenu() {
  await userEvent.click(screen.getByRole('button', { name: 'Copy page' }));
}

async function copyAsMarkdown() {
  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy as Markdown' }));
}

describe('Copy as Markdown in the page export menu', () => {
  test('copies the page source and confirms in a toast that leaves the page out', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    mountExport();

    await copyAsMarkdown();

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'success', title: 'Markdown copied', description: null },
      ]),
    );
    const confirmation = page.getByRole('dialog', { name: 'Markdown copied' });
    expect(confirmation.getByRole('button').elements()).toEqual([
      confirmation.getByRole('button', { name: 'Close toast' }).element(),
    ]);
    expect(written.mock.calls).toEqual([[MARKDOWN]]);
  });

  test('a refused copy says so in a red toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    mountExport();

    await copyAsMarkdown();

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't copy the Markdown", description: null },
      ]),
    );
  });
});

describe('Copy as Markdown on a page with hidden comments', () => {
  const CODE = '```md\n%%shown in code%%\n<!-- shown in code -->\n```\n';
  const SOURCE = `---\ntitle: Launch plan\n---\n\n# Launch plan\n\nShip on Monday%%, ask Kim first%%.\n\n<!-- Budget is not approved -->\n\n${CODE}`;
  const SHARED = `---\ntitle: Launch plan\n---\n\n# Launch plan\n\nShip on Monday.\n\n\n${CODE}`;
  const NOTICE = {
    type: 'success',
    title: 'Markdown copied',
    description: 'Hidden comments are left out in other apps.',
  };

  function recordCopiedFormats(): DataTransfer {
    const copied = new DataTransfer();
    const { setData } = DataTransfer.prototype;
    vi.spyOn(DataTransfer.prototype, 'setData').mockImplementation(function (
      this: DataTransfer,
      format,
      data,
    ) {
      setData.call(this, format, data);
      if (this !== copied) setData.call(copied, format, data);
    });
    return copied;
  }

  test('leaves them out for other apps, says so, and brings them back in an OpenKnowledge page', async () => {
    const copied = recordCopiedFormats();
    mountExport('launch-plan', { source: SOURCE });

    await copyAsMarkdown();

    await vi.waitFor(() => expect(copied.getData('text/plain')).toBe(SHARED));
    await vi.waitFor(() => expect(shownNotices()).toEqual([NOTICE]));
    const editor = await mountClipboardEditor('replace me');
    editor.commands.selectAll();
    dispatchClipboardEvent(editor, 'paste', copied);
    const pasted = markdown.serialize(editor.getJSON());
    expect(pasted).toContain('Ship on Monday%%, ask Kim first%%.');
    expect(pasted).toContain('<!-- Budget is not approved -->');
  });

  test('leaves them out when the browser accepts only plain text', async () => {
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    mountExport('launch-plan', { source: SOURCE });

    await copyAsMarkdown();

    await vi.waitFor(() => expect(written.mock.calls).toEqual([[SHARED]]));
    await vi.waitFor(() => expect(shownNotices()).toEqual([NOTICE]));
  });
});

describe('Copy as Markdown while the Brain is being set up', () => {
  test('is held with the setup reason and copies nothing, then copies once setup finishes', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    presentPendingBrain('brain-being-set-up');
    mountExport();

    await openExportMenu();
    const item = await screen.findByRole('menuitem', { name: 'Copy as Markdown' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item).toHaveAccessibleDescription('Available when setup finishes.');
    await userEvent.click(item, { force: true });
    expect(item).toBeVisible();
    expect(written).not.toHaveBeenCalled();
    expect(shownNotices()).toEqual([]);

    presentPendingBrain(null);
    await vi.waitFor(() => expect(item.getAttribute('aria-disabled')).toBeNull());
    await userEvent.click(item);
    await vi.waitFor(() => expect(written.mock.calls).toEqual([[MARKDOWN]]));
  });
});

test('Export as PDF prints the page alone, in light colors and from the edge of the paper', async () => {
  const shown = openEditor(
    'launch-plan',
    `${BODY}
<Tabs>

<Tab label="macOS">

Download the disk image.

</Tab>

</Tabs>
`,
  );
  await vi.waitFor(() =>
    expect(within(shown).getByRole('button', { name: 'Add tab' })).toBeVisible(),
  );
  const ink = getComputedStyle(shown).color;
  applyTheme('dark');
  onTestFinished(() => applyTheme('light'));
  expect(getComputedStyle(shown).color).not.toBe(ink);
  const printed = catchPrints();
  mountExport();

  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Export as PDF' }));
  await vi.waitFor(() => expect(printed).toHaveLength(1), { timeout: 15_000 });

  const [frame] = printed;
  const paper = frame.contentDocument?.body;
  const content = paper?.querySelector<HTMLElement>('.ProseMirror');
  if (paper === undefined || !content) throw new Error('The page was not printed');
  frame.style.cssText = 'position: fixed; inset: 0; width: 800px; height: 600px;';
  expect(paper.innerText).toContain('Ship the Acme beta on Monday.');
  expect(within(paper).getByRole('tab')).toHaveTextContent('macOS');
  expect(paper.innerText).toContain('Download the disk image.');
  const titles = [...paper.querySelectorAll('h1')];
  expect(titles.map((title) => title.textContent)).toEqual(['Launch plan']);
  expect(titles[0]?.getBoundingClientRect()).toMatchObject({ x: 0, width: 800 });
  expect(content.clientHeight).toBeLessThan(600);
  expect(getComputedStyle(content).color).toBe(ink);
  expect(paper.querySelectorAll('button:not([role="tab"]), [contenteditable]')).toHaveLength(0);

  frame.contentWindow?.dispatchEvent(new Event('afterprint'));
  expect(frame.isConnected).toBe(false);
  expect(screen.getByRole('button', { name: 'Copy page' })).toHaveFocus();
});

describe('Where the page export menu shows', () => {
  test('offers the link, the path, the Markdown and the PDF of a page on a Cloud brain', async () => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());
    mountExport();

    await openExportMenu();

    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Copy link',
      'Copy relative path',
      'Copy as Markdown',
      'Export as PDF',
    ]);
  });

  test.each([
    ['a managed skill', '__skill__/project/release-notes'],
    ['an external skill', '__extskill__/release-notes'],
    ['a Mermaid diagram', 'flows/checkout.mmd'],
    ['an Excalidraw drawing', 'sketches/board.excalidraw'],
    ['a code file', 'scripts/build.py'],
  ])('is hidden on %s', (_kind, documentPath) => {
    mountExport(documentPath);
    expect(screen.queryByRole('button', { name: 'Copy page' })).toBeNull();
  });

  test("is hidden on a skill's SKILL.md in the Studio view and offered in its plain view", () => {
    publishStudioPaths(new Set(['.agents/skills/release-notes/SKILL']));
    mountExport('.agents/skills/release-notes/SKILL');
    expect(screen.queryByRole('button', { name: 'Copy page' })).toBeNull();
    cleanup();

    publishStudioPaths(new Set());
    mountExport('.agents/skills/release-notes/SKILL');
    expect(screen.getByRole('button', { name: 'Copy page' })).toBeVisible();
  });

  test("is offered on a skill's reference file", () => {
    mountExport('.agents/skills/release-notes/references/style');
    expect(screen.getByRole('button', { name: 'Copy page' })).toBeVisible();
  });

  test('offers only Copy as Markdown when the doc has no page to print', async () => {
    mountExport('launch-deck', { printable: false });

    await openExportMenu();

    expect(await screen.findByRole('menuitem', { name: 'Copy as Markdown' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Export as PDF' })).toBeNull();
  });
});

test('Copy link and Copy relative path in the page menu copy the web address and the path of the page', async () => {
  const host = installDesktopCloudHost({
    bound: false,
    endpoint: answerWithAWebAddress(answerAsAnEmptyCloudBrain(createLocalEndpointStandIn())),
  });
  onTestFinished(() => host.uninstall());
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  mountExport('plans/launch plan.md');

  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }));
  await vi.waitFor(() =>
    expect(copied).toHaveBeenLastCalledWith(`${DESKTOP_CLOUD_WEB_ADDRESS}~/plans/launch%20plan.md`),
  );
  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy relative path' }));
  await vi.waitFor(() => expect(copied).toHaveBeenLastCalledWith('plans/launch plan.md'));
});
