import type { HocuspocusProvider } from '@hocuspocus/provider';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { LoadingImage } from '@/components/ui/loading-image';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '@/editor/clipboard/clipboard-editor.test-helper';
import { File } from '@/editor/components/File';
import { BareImg } from '@/editor/components/Image';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  deadObjectLink,
  PIXEL_PNG,
  showCloudBrainInDesktopWindow,
} from '@/lib/cloud-media-window.test-helper';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  answerWithAWebAddress,
  DESKTOP_CLOUD_WEB_ADDRESS,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { DIAGRAM_LIMIT_MS, printPageContent } from '@/lib/print-page';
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

Download the disk image. [Guide](https://example.com/guide)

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
  const guide = within(paper).getByRole('link', { name: 'Guide' });
  expect(guide).toHaveAttribute('href', 'https://example.com/guide');
  expect(getComputedStyle(guide).textDecorationLine).toContain('underline');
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

test('browser printing waits for a picture that has no image element until the listing arrives', async () => {
  const printed = catchPrints();
  const picture = (listing: boolean) => (
    <I18nProvider i18n={i18n}>
      <LoadingImage
        src={PIXEL_PNG}
        alt="Map"
        loading="lazy"
        version={listing ? { kind: 'awaiting-listing' } : undefined}
      />
    </I18nProvider>
  );
  const view = render(picture(true));
  expect(view.container.querySelector('img')).toBeNull();
  const printing = printPageContent(view.container, 'Notes', () => null);
  await new Promise(requestAnimationFrame);
  view.rerender(picture(false));
  await printing;
  expect(printed[0]?.contentDocument?.images[0]?.naturalWidth).toBeGreaterThan(0);
});

function inspectDesktopCopy(inspect: (copy: Document) => void) {
  if (!window.okDesktop) throw new Error('Missing desktop bridge');
  window.okDesktop.shell.savePagePdf = async () => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
    if (!frame?.contentDocument) throw new Error('Missing print copy');
    inspect(frame.contentDocument);
    return { status: 'cancelled' };
  };
}

test('the PDF reloads a no-store picture after another picture times out', async () => {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  onTestFinished(() => commands.stopServingPathBytes());
  const chart = '/notes/chart.png';
  const stalled = '/notes/stalled.png';
  const png = { contentType: 'image/png', headers: { 'Cache-Control': 'no-store' } };
  await commands.servePathBytes(
    { ...png, pathname: chart, body: { base64: PIXEL_PNG.replace('data:image/png;base64,', '') } },
    { ...png, pathname: stalled, body: { pending: true } },
  );
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <LoadingImage src={chart} alt="Chart" />
      <LoadingImage src={stalled} alt="Map" />
    </I18nProvider>,
  );
  await screen.getByAltText<HTMLImageElement>('Chart').decode();
  await expect.poll(() => commands.servedPathsRequested()).toContain(stalled);
  await expect.poll(() => screen.getAllByRole('status')).toHaveLength(1);
  inspectDesktopCopy((copy) => {
    expect(copy.images[0]?.alt).toBe('Chart');
    expect(copy.images[0]?.naturalWidth).toBe(1);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const printing = printPageContent(container, 'Notes', () => null);
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  expect(await printing).toMatchObject({ status: 'cancelled', missingImages: 1 });
  expect((await commands.servedPathsRequested()).filter((path) => path === chart)).toHaveLength(2);
});

test('the PDF goes out without a picture that stalls only when the copy asks for it again', async () => {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  onTestFinished(() => commands.stopServingPathBytes());
  const chart = {
    pathname: '/notes/chart.png',
    contentType: 'image/png',
    headers: { 'Cache-Control': 'no-store' },
  };
  await commands.servePathBytes({
    ...chart,
    body: { base64: PIXEL_PNG.replace('data:image/png;base64,', '') },
  });
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <LoadingImage src={chart.pathname} alt="Chart" />
    </I18nProvider>,
  );
  await screen.getByAltText<HTMLImageElement>('Chart').decode();
  await commands.servePathBytes({ ...chart, body: { pending: true } });
  inspectDesktopCopy((copy) => expect(copy.images).toHaveLength(0));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const printing = printPageContent(container, 'Notes', () => null);
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  expect(await printing).toMatchObject({ status: 'cancelled', missingImages: 1 });
});

test('an export ends once no diagram has finished for the whole limit, and only one that does starts it anew', async () => {
  const unfinishedDiagram = () => {
    const diagram = document.createElement('div');
    diagram.className = 'mermaid-rendering';
    diagram.dataset.componentType = 'mermaid';
    return diagram;
  };
  const [first, second] = [unfinishedDiagram(), unfinishedDiagram()];
  const content = document.createElement('div');
  content.append('Notes', first, second, unfinishedDiagram());
  document.body.append(content);
  onTestFinished(() => content.remove());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const ended = vi.fn();
  void printPageContent(content, 'Notes', () => null).then(ended, ended);

  await vi.advanceTimersByTimeAsync(DIAGRAM_LIMIT_MS - 1);
  first.className = '';
  content.append(unfinishedDiagram());
  await vi.advanceTimersByTimeAsync(DIAGRAM_LIMIT_MS - 2);
  second.remove();
  await vi.advanceTimersByTimeAsync(1);
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);

  expect(ended.mock.calls).toEqual([[new Error('Diagrams not drawn in time: 2')]]);
});

test('export retries distant Cloud images and counts only the one still unavailable', async () => {
  const cloud = showCloudBrainInDesktopWindow();
  cloud.answerLinks((path, read) =>
    path === 'notes/chart.png' && read > 1 ? PIXEL_PNG : deadObjectLink(),
  );
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <div style={{ marginTop: 10000 }}>
        <BareImg src="/notes/chart.png" alt="Chart" />
        <BareImg src="/notes/map.png" alt="Map" />
      </div>
    </I18nProvider>,
  );
  await vi.waitFor(() => expect(container.querySelector('img')?.src).toMatch(/^blob:/));
  expect(container.querySelector('img')?.complete).toBe(false);
  inspectDesktopCopy((copy) => {
    expect(copy.images[0]?.alt).toBe('Chart');
    expect(copy.images[0]?.naturalWidth).toBeGreaterThan(0);
    expect(copy.body.innerText).toContain("Couldn't load this media.");
  });
  expect(await printPageContent(container, 'Notes', () => null)).toMatchObject({
    status: 'cancelled',
    missingImages: 1,
  });
  expect(cloud.linkReadsOf('notes/chart.png')).toBe(2);
});

test('the print copy keeps public file links but no address of a Cloud file, signed or not', async () => {
  const cloud = showCloudBrainInDesktopWindow();
  const link = `https://content.example/v1/brain/upload-1.pdf?e=1800000000&k=test&n=plan.pdf&d=a&s=${'x'.repeat(43)}`;
  const website = 'https://example.com/spec.pdf';
  cloud.answerLinks((path) => (path === 'notes/unsigned.pdf' ? null : link));
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <File src="/notes/plan.pdf" />
      <File src="/notes/unsigned.pdf" />
      <File src={website} />
      <a href={link}>Read it</a>
    </I18nProvider>,
  );
  await vi.waitFor(() => expect(container.querySelector('a')?.href).toBe(link));
  await vi.waitFor(() =>
    expect(container.querySelectorAll('a')[1]?.pathname).toMatch(/\/assets\/download$/),
  );
  inspectDesktopCopy((copy) => {
    expect(copy.body.textContent).toContain('plan.pdf');
    expect(copy.body.textContent).toContain('unsigned.pdf');
    expect(copy.body.textContent).toContain('Read it');
    expect(Array.from(copy.links, (anchor) => anchor.href)).toEqual([website]);
  });
  expect(await printPageContent(container, 'Notes', () => null)).toMatchObject({
    status: 'cancelled',
  });
  expect(container.querySelector('a')?.href).toBe(link);
});

test('desktop exports keep their own frame and leave focus in the editor', async () => {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  const editor = openEditor('launch-plan', BODY);
  mountExport();
  const trigger = () => screen.getByRole('button', { name: 'Copy page' });
  const titles: (string | undefined)[] = [];
  const finish = Promise.withResolvers<void>();
  if (!window.okDesktop) throw new Error('Missing desktop bridge');
  window.okDesktop.shell.savePagePdf = async (title, frameId) => {
    const frame = document.querySelector<HTMLIFrameElement>(
      `iframe[data-ok-print-frame="${frameId}"]`,
    );
    titles.push(frame?.contentDocument?.title);
    if (title === 'First') await finish.promise;
    return { status: 'cancelled' };
  };
  const first = printPageContent(editor, 'First', trigger);
  await vi.waitFor(() => expect(titles).toHaveLength(1), { timeout: 15_000 });
  const frame = document.querySelector('iframe[data-ok-print-frame]');
  editor.focus();
  await printPageContent(editor, 'Second', trigger);
  expect.soft(titles).toEqual(['First', 'Second']);
  expect.soft(frame?.isConnected).toBe(true);
  finish.resolve();
  await first;
  expect(document.querySelector('iframe[data-ok-print-frame]')).toBeNull();
  expect(editor).toHaveFocus();
});

test.each(['saved', 'incomplete', 'cancelled', 'failed', 'broken off'] as const)(
  'desktop PDF export reports the save dialog outcome (%s)',
  async (status) => {
    const host = installDesktopCloudHost({ bound: false, platform: 'linux' });
    onTestFinished(() => host.uninstall());
    const printed = catchPrints();
    const titles: string[] = [];
    const revealed: string[] = [];
    if (!window.okDesktop) throw new Error('Missing desktop bridge');
    Object.assign(window.okDesktop.shell, {
      savePagePdf: async (title) => {
        titles.push(title);
        if (status === 'broken off') throw new Error('The export broke off');
        return status === 'saved' || status === 'incomplete'
          ? { status: 'saved', name: 'Monday.pdf', id: 'receipt' }
          : { status };
      },
      revealPagePdf: async (id) => {
        revealed.push(id);
      },
    } satisfies Pick<typeof window.okDesktop.shell, 'savePagePdf' | 'revealPagePdf'>);
    openEditor(
      'launch-plan',
      status === 'incomplete'
        ? `${BODY}\n![Plan](${deadObjectLink()})\n\n![Map](${deadObjectLink()})`
        : BODY,
    );
    mountExport();

    await openExportMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Export as PDF' }));
    await vi.waitFor(() => expect(titles.length + printed.length).toBe(1), { timeout: 15_000 });
    expect(printed).toHaveLength(0);
    expect(titles).toEqual(['Launch plan']);
    expect(document.querySelector('iframe[data-ok-print-frame]')).toBeNull();
    await expect.element(page.getByRole('button', { name: 'Copy page' })).toHaveFocus();
    if (status === 'cancelled') {
      expect(shownNotices()).toEqual([]);
    } else if (status === 'failed' || status === 'broken off') {
      expect(
        await screen.findByRole('heading', { name: "Couldn't save the PDF. Try again." }),
      ).toBeVisible();
    } else {
      const incomplete = status === 'incomplete';
      const title = incomplete ? 'PDF saved without 2 images' : 'PDF saved';
      expect(await screen.findByRole('heading', { name: title })).toBeVisible();
      expect(shownNotices()[0]?.type).toBe(incomplete ? 'warning' : 'success');
      expect(screen.getByText('Monday.pdf')).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Open containing folder' }));
      expect(revealed).toEqual(['receipt']);
    }
  },
);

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
