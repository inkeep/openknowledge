import type { HocuspocusProvider } from '@hocuspocus/provider';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, renderHook, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { setV1CommentDraftRange, V1CommentAnchorLayer } from '@/comments/v1-anchor-decorations';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { LoadingImage } from '@/components/ui/loading-image';
import {
  getEditorForDoc,
  registerEditor,
  unregisterEditor,
  usePagePrint,
} from '@/editor/active-editor';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '@/editor/clipboard/clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from '@/editor/clipboard/comment-scrub';
import { File } from '@/editor/components/File';
import { BareImg } from '@/editor/components/Image';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import { enterBrain, holdShownLocalBrainServer, switchBrainScope } from '@/lib/brain-scope';
import { bytesToBase64 } from '@/lib/bytes-to-base64';
import {
  deadObjectLink,
  onePagePdf,
  PIXEL_PNG,
  showCloudBrainInDesktopWindow,
  stubContentHost,
} from '@/lib/cloud-media-window.test-helper';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  answerWithAWebAddress,
  DESKTOP_CLOUD_WEB_ADDRESS,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import { lightDrawings } from '@/lib/pdf-print-picture';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { DIAGRAM_LIMIT_MS, printPageContent } from '@/lib/print-page';
import { summaryOnDemand } from '@/lib/publish/page-summary-loader';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { toast } from '@/lib/toast';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { replaceEachFrameDocumentAfterItOpens } from '@/test-utils/replaced-frame-document.test-helper';
import { applyTheme } from '../../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DocumentExport } from './PageExportActions';

vi.mock('@/hooks/use-mention-name', () => ({
  useMentionName: () => () => 'Jane Doe',
}));
vi.mock('@/comments/v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/v1-client')>()),
  listCommentThreads: async () => ({ ok: true, value: [] }),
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

function providerWith(markdown: string, synced = true): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return { document, synced, on() {}, off() {} } as unknown as HocuspocusProvider;
}

function mountExport(
  documentPath = 'launch-plan',
  { printable = true, source = MARKDOWN, synced = true } = {},
) {
  const provider = providerWith(source, synced);
  render(
    <I18nProvider i18n={i18n}>
      <DocumentExport documentPath={documentPath} provider={provider} printable={printable} />
      <BaseToaster />
    </I18nProvider>,
  );
  return provider;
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

function catchPrints(onPrint?: () => void) {
  const printed: HTMLIFrameElement[] = [];
  const catchPrint = ({ target }: Event) => {
    if (
      target instanceof HTMLIFrameElement &&
      target.hasAttribute('data-ok-print-frame') &&
      target.contentWindow !== null
    )
      target.contentWindow.print = () => {
        printed.push(target);
        onPrint?.();
      };
  };
  document.addEventListener('load', catchPrint, true);
  onTestFinished(() => {
    document.removeEventListener('load', catchPrint, true);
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

  test('a page that never arrived says so and leaves the clipboard alone', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    mountExport('launch-plan', { source: '', synced: false });

    await copyAsMarkdown();

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't copy the Markdown", description: null },
      ]),
    );
    expect(written).not.toHaveBeenCalled();
  });

  test('words typed on a new page before the server has it are copied', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    openEditor('launch-plan', 'Words typed offline.');
    mountExport('launch-plan', { source: '', synced: false });

    await copyAsMarkdown();

    await vi.waitFor(() => expect(written.mock.calls).toEqual([['Words typed offline.\n']]));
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

  test('leaves every comment of a page with unsaved edits out, beside a percent sign and in a title too', async () => {
    const copied = recordCopiedFormats();
    const saved =
      'Ship %%margin: 50% now%% on Monday%%, ask Kim first%%.\n\n> [!NOTE] Plan %%Kim objects%%\n> Bring cups.\n';
    openEditor('launch-plan', saved);
    const editor = getEditorForDoc('launch-plan');
    if (!editor) throw new Error('The page has no editor');
    mountExport('launch-plan', { source: saved });
    const now = editor.state.doc.textContent.indexOf(' now') + 1;
    editor.commands.deleteRange({ from: now, to: now + ' now'.length });

    await copyAsMarkdown();

    await vi.waitFor(() =>
      expect(copied.getData('text/plain')).toBe(
        'Ship  on Monday.\n\n> [!NOTE] Plan\n> Bring cups.\n',
      ),
    );
    await vi.waitFor(() => expect(shownNotices()).toEqual([NOTICE]));
    const full = copied.getData(OK_INTERNAL_CLIPBOARD_MIME);
    for (const note of ['margin: 50%', 'ask Kim first', 'Kim objects'])
      expect(full).toContain(note);
    expect(full).not.toContain(' now');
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
  expect(within(paper).getByText('macOS')).toBeVisible();
  expect(paper.innerText).toContain('Download the disk image.');
  const guide = within(paper).getByRole('link', { name: 'Guide' });
  expect(guide).toHaveAttribute('href', 'https://example.com/guide');
  expect(getComputedStyle(guide).textDecorationLine).toContain('underline');
  const titles = [...paper.querySelectorAll('h1')];
  expect(titles.map((title) => title.textContent)).toEqual(['Launch plan']);
  expect(titles[0]?.getBoundingClientRect()).toMatchObject({ x: 0, width: 800 });
  expect(content.clientHeight).toBeLessThan(600);
  expect(getComputedStyle(content).color).toBe(ink);
  expect(paper.querySelectorAll('button, [contenteditable]')).toHaveLength(0);

  frame.contentWindow?.dispatchEvent(new Event('afterprint'));
  expect(frame.isConnected).toBe(false);
  expect(screen.getByRole('button', { name: 'Copy page' })).toHaveFocus();
});

test('after an export from the search window the keys go on in the page', async () => {
  const shown = openEditor('launch-plan', BODY);
  const printed = catchPrints();
  const provider = mountExport();
  const { result } = renderHook(() => usePagePrint(provider));
  shown.focus();

  result.current?.();
  await vi.waitFor(() => expect(printed).toHaveLength(1), { timeout: 15_000 });
  printed[0].contentWindow?.dispatchEvent(new Event('afterprint'));

  expect(shown).toHaveFocus();
});

const LONG_TITLE = 'Harbor walk '.repeat(20).trim();

test.each([
  {
    page: 'a logo above its title',
    source: '[Harbor Walkers](https://example.com)\n\n# Deck\n',
    titles: ['Deck'],
  },
  {
    page: 'a logo and its title in a centered block',
    source: `<div align="center">\n\n![Logo](${PIXEL_PNG})\n\n# Deck\n\n</div>\n`,
    titles: ['Deck'],
  },
  {
    page: 'two blanks in the title below a logo',
    source: '[Harbor Walkers](https://example.com)\n\n# Harbor  Deck\n',
    titles: ['Harbor  Deck'],
  },
  {
    page: 'a corrected heading below a logo',
    source: '[Club](https://example.com)\n\n# ~~July~~ August\n',
    titles: ['July August'],
  },
  {
    page: 'a correction beside punctuation in the title below a logo',
    source:
      '[Club](https://example.com)\n\n# Fair ~~July~~, **~~noon~~ evening** (~~hall~~ park)\n',
    titles: ['Fair July, noon evening (hall park)'],
  },
  {
    page: 'a title of more than 200 characters below a logo',
    source: `[Harbor Walkers](https://example.com)\n\n# ${LONG_TITLE}\n`,
    titles: [LONG_TITLE],
  },
  {
    page: 'another heading below its first words',
    frontmatter: '---\ntitle: Deck\n---\n\n',
    source: 'Dear walkers,\n\n# Route\n',
    titles: ['Deck', 'Route'],
  },
])('a page with $page is printed with its title once', async ({ frontmatter, source, titles }) => {
  const printed = catchPrints();
  const content = openEditor('deck', source);
  await expect.element(page.getByRole('heading', { level: 1 })).toBeInTheDocument();
  const { title } = await summaryOnDemand(
    providerWith(`${frontmatter ?? ''}${source}`),
    getEditorForDoc('deck'),
    'deck',
    'Untitled',
    () => 'Jane Doe',
  );
  await printPageContent(content, title, () => null);
  const headings = printed[0].contentDocument?.querySelectorAll('h1') ?? [];
  expect([...headings].map(({ textContent }) => textContent)).toEqual(titles);
});

test('printing keeps ticks and highlights when background printing is off', async () => {
  const editor = openEditor(
    'deck',
    `- [x] Load
- [ ] Depart

> [!WARNING] Before departure
> - [x] Count jackets
> - [ ] Check radio

==Check tide==`,
  );
  const printed = catchPrints();
  await printPageContent(editor, 'Deck', () => null);
  const paper = printed[0].contentDocument;
  if (!paper) throw new Error('Missing print copy');
  const boxes = [...paper.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(boxes.map((box) => box.checked)).toEqual([true, false, true, false]);
  for (const box of boxes.filter((box) => box.checked)) {
    expect(getComputedStyle(box).printColorAdjust).toBe('exact');
  }
  const highlight = within(paper.body).getByText('Check tide');
  expect(getComputedStyle(highlight).printColorAdjust).toBe('exact');
});

test('browser printing borrows the window title only for the call and respects a new app title', async () => {
  const original = document.title;
  onTestFinished(() => {
    document.title = original;
  });
  document.title = 'Library';
  const titles: string[] = [];
  const printed = catchPrints(() => {
    titles.push(document.title);
    if (titles.length === 2) document.title = 'Other page';
  });
  const editor = openEditor('deck', '# Deck');
  await printPageContent(editor, 'Deck', () => null);
  expect(document.title).toBe('Library');
  await printPageContent(editor, 'Sailing', () => null);
  printed[1].contentWindow?.dispatchEvent(new Event('afterprint'));
  expect(document.title).toBe('Other page');
  expect(titles).toEqual(['Deck', 'Sailing']);
});

test('the PDF has the page in it when the browser replaces the first document of the print frame', async () => {
  const opened = replaceEachFrameDocumentAfterItOpens();
  const printed = catchPrints();

  await printPageContent(openEditor('launch-plan', BODY), 'Launch plan', () => null);

  expect(printed).toHaveLength(1);
  expect(opened.map(({ frame }) => frame)).toEqual(printed);
  expect(printed[0].contentDocument).not.toBe(opened[0].firstDocument);
  expect(printed[0].contentDocument?.body.textContent).toContain('Ship the Acme beta on Monday.');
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

function inspectDesktopCopy(inspect: (copy: Document) => void | Promise<void>) {
  if (!window.okDesktop) throw new Error('Missing desktop bridge');
  window.okDesktop.shell.savePagePdf = async () => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
    if (!frame?.contentDocument) throw new Error('Missing print copy');
    await inspect(frame.contentDocument);
    return { status: 'cancelled' };
  };
}

test('the PDF waits for math fonts first used by a late stylesheet', async () => {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  const editor = openEditor('survey', '# Survey\n\n$x^2 + y^2$\n\n$$\nx^2 + y^2\n$$');
  await vi.waitFor(() => expect(editor.querySelectorAll('.katex-html')).toHaveLength(2), {
    timeout: 5_000,
  });

  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: '/survey.css',
    contentType: 'text/css',
    body: { pending: true },
  });
  const initial = document.createElement('style');
  initial.textContent = '.ProseMirror .math { display: none; }';
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = '/survey.css';
  document.head.append(initial, sheet);
  onTestFinished(() => {
    initial.remove();
    sheet.remove();
  });

  inspectDesktopCopy((copy) => {
    const loaded = [...copy.fonts].filter((font) => font.status === 'loaded');
    expect(loaded.map((font) => font.family)).toEqual(
      expect.arrayContaining(['KaTeX_Math', 'KaTeX_Main']),
    );
  });
  const printing = printPageContent(editor, 'Survey', () => null);
  const late = await vi.waitFor(() => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
    const link = frame?.contentDocument?.querySelector<HTMLLinkElement>('link[href="/survey.css"]');
    if (!link) throw new Error('Missing print stylesheet');
    return link;
  });
  await late.ownerDocument.fonts.ready;
  late.href = 'data:text/css,.ProseMirror .math { display: revert; }';
  expect(await printing).toMatchObject({ status: 'cancelled' });
});

test('links in the PDF lead to headings that are named by the words they show', async () => {
  const links = [
    'costs-ask-ana',
    'fares',
    'dates-old',
    'dates',
    'paid-old',
    'map-old',
    'costs_ask_ana',
    'fares-ask-ana',
    'buses-late',
    'paid',
    'map',
    'trains',
    'draft-notes',
  ];
  openEditor(
    'trip',
    `${links.map((name) => `[to](#${name})`).join(' ')}

<Accordion title="Before" id="fares-ask-ana">

Bus

</Accordion>

## Costs %%ask Ana%%

## Fares %%ask Ana%%

## Dates %%old%%

## Dates

## Paid %%old%% #tag

## ![Map %%old%%](${PIXEL_PNG})

## %%ask Ana%%

<Accordion title="More" id="costs_ask_ana">

Ferry

</Accordion>

## Trains %%ask Ana%%

## Trains %%ask Ana%%

## Trains %%ask Ana 1%%

## Buses %%late%%

## Buses late

%%
## Draft notes
%%`,
  );
  const printed = catchPrints();
  mountExport('trip', { source: '' });
  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Export as PDF' }));
  await vi.waitFor(() => expect(printed).toHaveLength(1), { timeout: 15_000 });

  const paper = printed[0].contentDocument?.body;
  if (!paper) throw new Error('Missing print copy');
  const places = [...paper.querySelectorAll('h2, [id*="ask"]')];
  const opens = [...paper.querySelectorAll('p > a')].map((link) => {
    const href = link.getAttribute('href');
    return href && places.findIndex(({ id }) => href === `#${id}`);
  });
  expect(opens).toEqual([1, 2, 3, 4, 5, 6, 8, 0, 12, 5, 6, 9, null]);
  const names = Array.from(paper.querySelectorAll('h2'), ({ id }) => id);
  expect(names.join()).not.toMatch(/ana|old/);
});

test('in the PDF each link leads to the place it names, when that name holds a percent sign as well', async () => {
  const editor = openEditor(
    'costs',
    'North[^rent%20data] and south[^rent-data], [[#June 25|that day]] or [that month](#June%202025).\n\n## June 25\n\n## June 2025\n\n[^rent%20data]: Paid in May.\n\n[^rent-data]: Paid in June.',
  );
  await expect.poll(() => editor.textContent).toContain('Paid in June.');
  const printed = catchPrints();
  mountExport('costs', { source: '' });
  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Export as PDF' }));
  await vi.waitFor(() => expect(printed).toHaveLength(1), { timeout: 15_000 });
  const paper = printed[0].contentDocument;
  const leadsTo = Array.from(paper?.querySelectorAll('a[href^="#"]') ?? [], (link) => {
    const id = link.getAttribute('href')?.slice(1) ?? '';
    return paper?.querySelector(`[id="${CSS.escape(id)}"]`)?.textContent;
  });
  expect(leadsTo).toEqual([
    'Paid in May.↩',
    'Paid in June.↩',
    'June 25',
    'June 2025',
    '[rent%20data]',
    '[rent-data]',
  ]);
});

test('in the PDF a link within the page jumps to its heading and a name without an address looks like the words around it', async () => {
  const editor = openEditor(
    'trip',
    'Read [[Atlas]] and **[the map](map.md)**, [[#High tide|here]], [there](#High%20tide), [[#Lost]], [gone](#nowhere), #boats or [[https://example.com/tides|the tables]]. [Up](#top) or [again](#).\n\n## High tide',
  );
  await expect.poll(() => editor.textContent).toContain('#boats');
  const printed = catchPrints();
  await printPageContent(editor, 'Trip', () => null);
  const paper = printed[0].contentDocument;
  const line = paper?.querySelector('p');
  if (!paper || !line) throw new Error('Missing print copy');

  expect(line.textContent).toBe(
    'Read Atlas and the map, here, there, Lost, gone, #boats or the tables. Up or again.',
  );
  const heading = `#${paper.querySelector('h2')?.id}`;
  expect(Array.from(paper.links, (link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['here', heading],
    ['there', heading],
    ['the tables', 'https://example.com/tides'],
    ['Up', '#top'],
    ['again', '#'],
  ]);
  const lookOf = (element: Element) => {
    const { color, opacity, textDecorationLine, fontWeight } = getComputedStyle(element);
    return { color, opacity, textDecorationLine, fontWeight };
  };
  const names = [
    ...line.querySelectorAll('[data-link], [data-wiki-link], a:not([href]), .node-tag'),
  ];
  expect(names.map((name) => name.textContent)).toEqual([
    'Atlas',
    'the map',
    'Lost',
    'gone',
    '#boats',
  ]);
  for (const name of names)
    expect(lookOf(name.querySelector('[data-resolution-state]') ?? name), name.textContent).toEqual(
      {
        ...lookOf(name.parentElement ?? line),
        textDecorationLine: 'none',
      },
    );
});

test.each([
  [
    'a Git diagram and a sequence on one page',
    ['gitGraph\n  commit id: "Launch"', 'sequenceDiagram\n  Dock->>Boat: Return at noon'],
  ],
  [
    'a pie with a theme of its own',
    ['---\nconfig:\n  theme: neutral\n---\npie title Cargo\n  "Tea" : 3\n  "Salt" : 5'],
  ],
  ['a Sankey diagram', ['sankey-beta\nRiver,Coast,2\nRail,Coast,3']],
  [
    'a flowchart that keeps its own width',
    ['%%{init: {"flowchart": {"useMaxWidth": false}}}%%\nflowchart LR\n  A[West] --> B[East]'],
  ],
])('the PDF shows %s from the dark look as it does from the light look', async (_kind, charts) => {
  applyTheme('dark');
  onTestFinished(() => applyTheme('light'));
  const fences = charts.map((chart) => `\`\`\`mermaid\n${chart}\n\`\`\``);
  const editor = openEditor('survey', fences.join('\n\n'));
  const lookOf = (svg: Element) => {
    const shapes = Array.from(svg.querySelectorAll('text, path, rect, line, circle'), (shape) => {
      const { fill, stroke, mixBlendMode } = getComputedStyle(shape);
      const colors = `${fill} ${stroke}`.replace(/url\([^)]*\)/g, 'its own gradient');
      const isUnseen = colors === 'none rgba(0, 0, 0, 0)';
      return isUnseen ? '' : [shape.nodeName, shape.textContent, colors, mixBlendMode].join(' ');
    });
    const width = Math.round(svg.getBoundingClientRect().width);
    return [`${width} wide`, ...shapes.filter(Boolean).sort()];
  };
  const looksOn = (root: ParentNode | null | undefined) =>
    Array.from(root?.querySelectorAll('.mw-svg-host > svg') ?? [], lookOf);
  await expect
    .poll(() => editor.querySelectorAll('.mermaid-ready').length, { timeout: 15_000 })
    .toBe(charts.length);
  const dark = looksOn(editor);
  const printed = catchPrints();
  await printPageContent(editor, 'Survey', () => null);
  const fromDark = looksOn(printed[0].contentDocument);
  expect(looksOn(editor)).toEqual(dark);

  applyTheme('light');
  await expect
    .poll(() => looksOn(editor).filter((look, i) => look.join() === dark[i].join()))
    .toEqual([]);
  await printPageContent(editor, 'Survey', () => null);

  expect(fromDark).toEqual(looksOn(printed[1].contentDocument));
});

function shownBoard() {
  const { container } = render(
    <div className="ProseMirror">
      <div className="excalidraw-embed" data-component-type="excalidraw">
        <img src={PIXEL_PNG} alt="Map %%ask Ana%%" />
      </div>
    </div>,
  );
  const content = container.querySelector<HTMLElement>('.ProseMirror');
  const shown = content?.querySelector('img');
  if (!content || !shown) throw new Error('Missing board');
  return { content, shown };
}

test.each([
  ['as it looks in light ones, without the notes in its title', async () => inLightColors(), 40],
  ['as the page shows it when it cannot be drawn anew', () => Promise.reject(new Error('No')), 1],
])('a board that the page shows in dark colors goes into the PDF %s', async (_how, draw, width) => {
  const { content, shown } = shownBoard();
  lightDrawings.set(shown, draw);
  const printed = catchPrints();
  await printPageContent(content, 'Map', () => null);

  const pictures = [...(printed[0].contentDocument?.images ?? [])];
  expect(pictures.map(({ alt, naturalWidth }) => [alt, naturalWidth])).toEqual([['Map', width]]);
  expect(content.querySelector('img')).toBe(shown);
});

test('a diagram whose link changes right then goes into the PDF with the link that the page shows', async () => {
  const planFor = (day: string) => {
    const plan = document.createElement('div');
    plan.className = 'mw-svg-host';
    plan.innerHTML = `<svg><a href="https://example.com/${day}"><text>${day}</text></a></svg>`;
    return plan;
  };
  const content = document.createElement('div');
  const diagram = document.createElement('div');
  diagram.className = 'ok-mermaid-svg';
  diagram.append(planFor('Monday'));
  content.append(diagram);
  lightDrawings.set(diagram, async () => planFor('Friday').firstElementChild);
  const printed = catchPrints();
  await printPageContent(content, 'Trip', () => null);

  const link = printed[0].contentDocument?.querySelector('a');
  expect([link?.textContent, link?.getAttribute('href')]).toEqual([
    'Monday',
    'https://example.com/Monday',
  ]);
});

test('a board whose light drawing never comes does not hold up the PDF', async () => {
  const { content, shown } = shownBoard();
  await shown.decode();
  const asked = Promise.withResolvers<void>();
  lightDrawings.set(shown, () => {
    asked.resolve();
    return new Promise<never>(() => {});
  });
  const printed = catchPrints();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const printing = printPageContent(content, 'Map', () => null);
  await asked.promise;
  const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
  await expect.poll(() => frame?.contentDocument?.images[0]?.naturalWidth).toBe(1);
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  await printing;
  expect(printed[0].contentDocument?.images).toHaveLength(1);
});

function inLightColors() {
  const light = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  light.setAttribute('width', '40');
  light.setAttribute('height', '30');
  return light;
}

test('a PDF shows the page as it was when one asked for it, also when it changes while its diagrams are drawn', async () => {
  applyTheme('dark');
  onTestFinished(() => applyTheme('light'));
  const plan = (day: string, name: string) => `[Budget](#costs-ask-${name.toLowerCase()}) for ${day}

## Costs %%ask ${name}%%

\`\`\`mermaid
flowchart LR
  A[${day}] --> B[Ferry]
  click A "#costs-ask-${name.toLowerCase()}"
  click B "https://example.com/ferry"
\`\`\``;
  const shown = openEditor('trip', plan('Monday', 'Ana'));
  await expect
    .poll(() => shown.querySelector('.mermaid-ready'), { timeout: 15_000 })
    .not.toBeNull();
  const diagram = shown.querySelector('.ok-mermaid-svg');
  const draw = diagram && lightDrawings.get(diagram);
  if (!diagram || !draw) throw new Error('Missing diagram');
  const asked = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<void>();
  lightDrawings.set(diagram, async () => {
    const drawing = draw();
    asked.resolve();
    await changed.promise;
    return drawing;
  });
  const printed = catchPrints();
  mountExport('trip', { source: '' });
  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Export as PDF' }));
  await asked.promise;
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  getEditorForDoc('trip')?.commands.setContent(manager.parse(plan('Friday', 'Ben')));
  expect(shown.textContent).toContain('for Friday');
  changed.resolve();
  await vi.waitFor(() => expect(printed).toHaveLength(1), { timeout: 15_000 });

  const paper = printed[0].contentDocument;
  expect(paper?.querySelector('p')?.textContent).toBe('Budget for Monday');
  expect(paper?.querySelector('h2')?.id).toBe('costs');
  const svg = paper?.querySelector('.mw-svg-host > svg');
  expect(svg?.id).toContain('light');
  expect(svg?.textContent).toContain('Monday');
  expect(
    Array.from(paper?.querySelectorAll('a[href]') ?? [], (link) => link.getAttribute('href')),
  ).toEqual(['#costs', '#costs', 'https://example.com/ferry']);
});

test('the PDF opens folded sections and labels every tab without changing the editor', async () => {
  const editor = openEditor(
    'survey',
    `<details>
<summary>Field notes</summary>

Moved the gauge. %%Private reading%%

<!-- Internal draft -->

- [ ] Read it again %%Private reading%%

</details>

<Accordion title="North" name="stations">

North fence.

</Accordion>

<Accordion title="South" name="stations" defaultOpen>

South fence.

</Accordion>

> [!tip]- Reading the scale
> Round up.

> [!warning]-
> Rinse before use.

<Tabs>
<Tab label="Ridge">

Highest rainfall.

</Tab>
<Tab label="Valley">

Lowest rainfall.

</Tab>
<Tab label="Coast">

Steady rain.

</Tab>
</Tabs>`,
  );
  await userEvent.click(await within(editor).findByRole('tab', { name: 'Valley' }));
  const before = editor.innerText;
  expect(before).toContain('Lowest rainfall.');
  expect(before).not.toMatch(
    /Moved the gauge|North fence|Round up|Rinse before|Highest rainfall|Steady rain/,
  );
  const printed = catchPrints();
  await printPageContent(editor, 'Survey', () => null);
  const paper = printed[0].contentDocument?.body;
  if (!paper) throw new Error('Missing print copy');
  expect.soft(paper.innerText).toContain('Moved the gauge.');
  expect.soft(paper.innerText).toContain('North fence.');
  expect.soft(paper.innerText).toContain('South fence.');
  expect.soft(paper.innerText).toContain('Round up.');
  expect.soft(paper.innerText.replace(/\s+/g, ' ')).toContain('Warning Rinse before use.');
  expect
    .soft(paper.innerText.replace(/\s+/g, ' '))
    .toContain('Ridge Highest rainfall. Valley Lowest rainfall. Coast Steady rain.');
  expect(within(paper).getByRole('checkbox')).toHaveAccessibleName('Read it again');
  expect(paper.innerHTML).not.toMatch(/Private reading|Internal draft/);
  expect(editor.innerText).toBe(before);
});

test('the PDF describes a picture without the private notes in its description', async () => {
  const printed = catchPrints();
  const { container } = render(
    <img src={PIXEL_PNG} alt="Map of the harbor %%check `the scale`%% {/* ask Ben */}" />,
  );
  await printPageContent(container, 'Survey', () => null);
  expect(printed[0].contentDocument?.images[0]?.alt).toBe('Map of the harbor');
});

test('the PDF waits for formulas still showing their source', async () => {
  const printed = catchPrints();
  const empty = <span className="math math-placeholder math-placeholder-empty">f(x)</span>;
  const view = render(<div className="math math-placeholder">x^2</div>);
  const printing = printPageContent(view.container, 'Survey', () => null);
  await new Promise(requestAnimationFrame);
  view.rerender(
    <>
      <div className="math math-display">
        x<sup>2</sup>
      </div>
      {empty}
    </>,
  );
  await new Promise(requestAnimationFrame);
  expect(document.querySelector('iframe[data-ok-print-frame]')).toBeTruthy();
  await printing;
  expect(printed[0].contentDocument?.querySelector('sup')?.textContent).toBe('2');
});

test('a board in a folded section finishes drawing before the print copy is taken', async () => {
  const printed = catchPrints();
  const board = (busy: boolean) => (
    <details>
      <summary>Route</summary>
      <div className="excalidraw-embed" data-component-type="excalidraw" aria-busy={busy}>
        {busy ? null : (
          <svg>
            <title>Map</title>
          </svg>
        )}
        <a href="#/route.excalidraw">Open board</a>
      </div>
    </details>
  );
  const view = render(board(true));
  const printing = printPageContent(view.container, 'Route', () => null);
  await new Promise(requestAnimationFrame);
  view.rerender(board(false));
  await printing;
  const section = printed[0].contentDocument?.querySelector('details');
  expect(section?.querySelector('svg title')?.textContent).toBe('Map');
  expect(section?.textContent).not.toContain('Open board');
});

test('narrow screen cell sizes do not set the print scale', async () => {
  const mobile = document.createElement('style');
  mobile.textContent =
    '@media (width < 40rem) { .ProseMirror td > p { max-inline-size: 0 !important; } }';
  document.head.append(mobile);
  onTestFinished(() => mobile.remove());
  const row = (value: string) => `|${` ${value} |`.repeat(6)}`;
  const editor = openEditor('keys', [row('Key'), row('---'), row('MOUNTAINRIDGE14')].join('\n'));
  const printed = catchPrints();
  await printPageContent(editor, 'Keys', () => null);
  const frame = printed[0];
  frame.style.width = '672px';
  const table = frame.contentDocument?.querySelector('table');
  expect(table?.getBoundingClientRect().right).toBeLessThanOrEqual(672);
});

test('a table exported on a touch screen keeps its last column on small paper', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  const row = (value: string) => `|${` ${value} |`.repeat(6)}`;
  const editor = openEditor('counts', [row('Qty'), row('---'), row('14')].join('\n'));
  const printed = catchPrints();
  await printPageContent(editor, 'Counts', () => null);
  const frame = printed[0];
  frame.style.width = '438px';
  const wrapper = frame.contentDocument?.querySelector('.tableWrapper');
  if (!wrapper) throw new Error('Missing table');
  expect(wrapper.scrollWidth).toBe(wrapper.clientWidth);
});

test('a long key in a folded section wraps without shrinking the table', async () => {
  const key = 'Q'.repeat(150);
  const editor = openEditor(
    'keys',
    `<Accordion title="Keys">\n\n| Label | Key |\n| --- | --- |\n| Wind | ${key} |\n\n</Accordion>`,
  );
  editor.style.overflowWrap = 'normal';
  await vi.waitFor(() => expect(editor.querySelector('details table')).toBeTruthy(), {
    timeout: 5_000,
  });
  const printed = catchPrints();
  await printPageContent(editor, 'Keys', () => null);
  const frame = printed[0];
  frame.style.width = '672px';
  const table = frame.contentDocument?.querySelector('details table');
  if (!table) throw new Error('Missing table');
  expect(getComputedStyle(table).zoom).toBe('1');
  expect(table.getBoundingClientRect().right).toBeLessThanOrEqual(672);
  const printedKey = table.querySelector('td:last-child p');
  if (!printedKey) throw new Error('Missing key');
  const lines = table.ownerDocument.createRange();
  lines.selectNodeContents(printedKey);
  expect(lines.getClientRects().length).toBeGreaterThan(1);
});

test.each(['\\\\', '\\newline'])(
  'display math measures each line separately at %s',
  async (breakAt) => {
    const line = Array(7).fill('1200').join(' + ');
    const editor = openEditor('lines', `$$\n${line} ${breakAt} ${line}\n$$`);
    await vi.waitFor(() => expect(editor.querySelector('.katex-html')).toBeTruthy(), {
      timeout: 5_000,
    });
    const printed = catchPrints();
    await printPageContent(editor, 'Lines', () => null);
    const frame = printed[0];
    frame.style.width = '672px';
    const formula = frame.contentDocument?.querySelector('.katex-html');
    if (!formula?.parentElement) throw new Error('Missing equation');
    expect(getComputedStyle(formula).fontSize).toBe(
      getComputedStyle(formula.parentElement).fontSize,
    );
  },
);

test('printing drops blank paragraphs after the last words and keeps the ones between them', async () => {
  const editor = openEditor('end', 'First\n\n<br />\n\nLast<br />\n\n<br />');
  const printed = catchPrints();
  await printPageContent(editor, 'End', () => null);
  const paragraphs = printed[0].contentDocument?.querySelectorAll('.ProseMirror > p');
  if (!paragraphs) throw new Error('Missing page');
  expect([...paragraphs].map((p) => p.textContent)).toEqual(['First', '', 'Last']);
});

const HALF_BLACK_JPEG =
  'ffd8ffe000104a46494600010100000100010000ffdb004300100b0c0e0c0a100e0d0e1211101318281a1816161831' +
  '23251d283a333d3c3933383740485c4e404457453738506d51575f626768673e4d71797064785c656763ffc0000b08' +
  '0008001001011100ffc40014000100000000000000000000000000000007ffc4001410010000000000000000000000' +
  '0000000000ffdd00040001ffda0008010100003f003f7fffd0407fffd9';
const DARKENING_PROFILE = [
  'ffe200b04943435f50524f46494c45000101',
  '000000a0000000000400000073636e724752415958595a20',
  '00'.repeat(12),
  '61637370',
  '00'.repeat(28),
  '0000f6d6000100000000d32d',
  '00'.repeat(48),
  '000000016b545243000000900000001063757276000000000000000200004000',
].join('');
const GPS_EXIF =
  'ffe100e04578696600004d4d002a000000080006011200030000000100060000011a00050000000100000056' +
  '011b0005000000010000005e0128000300000001000100000213000300000001000100008825000400000001' +
  '0000006600000000000000010000000100000001000000010005000000010000000402030000000100020000' +
  '0002530000000002000500000003000000a80003000200000002570000000004000500000003000000c00000' +
  '0000000000000000000100000007000000010000001e0000000100000000000000010000000f000000010000000000000001';

const DETAILS = [
  [0xe1, 'http://ns.adobe.com/xap/1.0/\0<photoshop:City>Blue Shoal</photoshop:City>'],
  [0xed, 'Photoshop 3.0\x008BIM\x04\x04\0\0\0\0\0\x0d\x1c\x02Z\0\x08Sea Test\0'],
  [0xed, 'Adobe_Photoshop2.5:8BIM\x04\x04\0\0\0\0\0\x0e\x1c\x02Z\0\x09Reef Town'],
  [0xfe, 'Kelp Pier'],
] as const;
const PLACES = /\uf788%|Blue Shoal|Sea Test|Reef Town|Kelp Pier/;

function taggedPhoto(picture = HALF_BLACK_JPEG) {
  const jpeg = Uint8Array.fromHex(picture);
  const details = DETAILS.flatMap(([marker, text]) => [
    new Uint8Array([0xff, marker, 0, text.length + 2]),
    text,
  ]);
  const photo = new Blob(
    [jpeg.slice(0, 2), Uint8Array.fromHex(GPS_EXIF), ...details, jpeg.slice(2)],
    { type: 'image/jpeg' },
  );
  return { jpeg, photo };
}

async function printedBytes(copy: HTMLImageElement) {
  const bytes = new Uint8Array(await (await fetch(copy.currentSrc)).arrayBuffer());
  return { bytes, text: new TextDecoder('x-user-defined').decode(bytes) };
}

function pixels(image: HTMLImageElement) {
  const { naturalWidth: width, naturalHeight: height } = image;
  const context = new OffscreenCanvas(width, height).getContext('2d');
  if (!context) throw new Error('Missing canvas');
  context.drawImage(image, 0, 0);
  return { width, height, data: [...context.getImageData(0, 0, width, height).data] };
}

test('Export as PDF keeps a JPEG turned and its scan intact in both places, without the GPS directory or the second photo', async () => {
  const { jpeg, photo } = taggedPhoto();
  const source = URL.createObjectURL(new Blob([photo, photo], { type: photo.type }));
  onTestFinished(() => URL.revokeObjectURL(source));
  const { container } = render(
    <>
      <img alt="Buoy" src={source} />
      <img alt="Same buoy" src={source} />
    </>,
  );
  const original = screen.getByAltText<HTMLImageElement>('Buoy');
  await original.decode();
  const printed = catchPrints();
  await printPageContent(container, 'Sea', () => null);
  const copy = printed[0].contentDocument?.images[0];
  if (!copy) throw new Error('Missing printed photo');
  expect.soft(printed[0].contentDocument?.images[1]?.currentSrc).toBe(copy.currentSrc);
  const { bytes, text } = await printedBytes(copy);
  expect.soft(text).not.toMatch(PLACES);
  expect.soft(bytes.filter((byte, i) => byte === 0xff && bytes[i + 1] === 0xd8)).toHaveLength(1);
  expect.soft([copy.naturalWidth, copy.naturalHeight]).toEqual([8, 16]);
  expect.soft(pixels(copy)).toEqual(pixels(original));
  const scan = jpeg.findIndex((byte, i) => byte === 0xff && jpeg[i + 1] === 0xda);
  expect.soft(bytes.slice(scan - jpeg.length)).toEqual(jpeg.slice(scan));
  expect.soft(original.currentSrc).toBe(source);
});

test.each([
  ['breaks off after its picture', HALF_BLACK_JPEG.slice(0, -4)],
  ['pads its restart markers', HALF_BLACK_JPEG.replace('ffd0', 'ffffd0')],
  ['has stray bytes between its segments', HALF_BLACK_JPEG.replace('ffdb', '0000ffdb')],
  [
    'names a place in the preview of its header',
    HALF_BLACK_JPEG.replace(
      '00104a46494600010100000100010000',
      '00194a464946000101000001000103014b656c702050696572',
    ),
  ],
  ['brings its own colors', HALF_BLACK_JPEG.replace('ffdb', `${DARKENING_PROFILE}ffdb`)],
])('a JPEG that %s prints as the page shows it, without its place', async (_flaw, picture) => {
  const src = URL.createObjectURL(taggedPhoto(picture).photo);
  onTestFinished(() => URL.revokeObjectURL(src));
  const { container } = render(
    <>
      <img src={src} alt="Buoy" />
      <img src={src} alt="Same buoy" />
    </>,
  );
  const original = screen.getByAltText<HTMLImageElement>('Same buoy');
  await original.decode();
  const printed = catchPrints();
  await printPageContent(container, 'Sea', () => null);
  const copy = printed[0].contentDocument?.images[0];
  if (!copy) throw new Error('Missing printed photo');
  expect.soft(pixels(copy)).toEqual(pixels(original));
  expect((await printedBytes(copy)).text).not.toMatch(PLACES);
});

test.each([
  ['is connected', false],
  ['reconnects', true],
])(
  'a photo in a local brain prints without its place while the desktop app %s',
  async (_state, held) => {
    const host = installDesktopCloudHost({ bound: false });
    onTestFinished(() => host.uninstall());
    onTestFinished(() => commands.stopServingPathBytes());
    const server = 'http://127.0.0.1:8080';
    const { photo } = taggedPhoto();
    await commands.servePathBytes({
      origin: server,
      pathname: '/buoy.jpg',
      contentType: 'image/jpeg',
      headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
      body: { base64: bytesToBase64(new Uint8Array(await photo.arrayBuffer())) },
    });
    const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    if (!brainId) throw new Error('Refused brain id');
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    enterBrain({ brain: { host: 'device', brainId }, server });
    if (held) onTestFinished(holdShownLocalBrainServer());
    const { container } = render(
      <>
        <img src={`${server}/buoy.jpg`} alt="Buoy" />
        <img src={`${server}/buoy.jpg`} alt="Same buoy" />
      </>,
    );
    await screen.getByAltText<HTMLImageElement>('Same buoy').decode();
    let printed = '';
    inspectDesktopCopy(async (copy) => {
      printed = (await printedBytes(copy.images[0])).text;
    });
    expect(await printPageContent(container, 'Sea', () => null)).toMatchObject({
      missingImages: 0,
    });
    expect.soft(printed).toContain('JFIF');
    expect.soft(printed).not.toMatch(PLACES);
  },
);

test('the PDF shows the part of a drawing that its address names', async () => {
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: '/notes/route.svg',
    contentType: 'image/svg+xml',
    headers: { 'cache-control': 'no-store' },
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 2 2"><rect width="1" height="2"/><view id="end" viewBox="1 0 1 1"/></svg>',
  });
  const { container } = render(<img src="/notes/route.svg#end" alt="Route" />);
  const original = screen.getByAltText<HTMLImageElement>('Route');
  await original.decode();
  const printed = catchPrints();
  await printPageContent(container, 'Route', () => null);
  const copy = printed[0].contentDocument?.images[0];
  if (!copy) throw new Error('Missing printed drawing');
  expect(pixels(copy)).toEqual(pixels(original));
});

test('when only the browser can read the bytes, a public picture prints but a signed brain photo stays out', async () => {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  onTestFinished(() => commands.stopServingPathBytes());
  const { photo } = taggedPhoto();
  const jpeg = {
    contentType: 'image/jpeg',
    headers: { 'access-control-allow-origin': 'https://elsewhere.example' },
    body: { base64: bytesToBase64(new Uint8Array(await photo.arrayBuffer())) },
  };
  await commands.servePathBytes(
    { ...jpeg, origin: 'http://127.0.0.1:8080', pathname: '/v1/brain/photo.jpg' },
    { ...jpeg, origin: 'http://127.0.0.1:8080', pathname: '/sea.jpg' },
  );
  const { container } = render(
    <>
      <img src="http://127.0.0.1:8080/v1/brain/photo.jpg?e=1&k=test&s=signed" alt="Private" />
      <img src="http://127.0.0.1:8080/sea.jpg" alt="Public" />
    </>,
  );
  await Promise.all(Array.from(container.querySelectorAll('img'), (image) => image.decode()));
  inspectDesktopCopy((copy) =>
    expect.soft(Array.from(copy.images, (image) => image.alt)).toEqual(['Public']),
  );
  expect(await printPageContent(container, 'Sea', () => null)).toMatchObject({ missingImages: 1 });
});

const picture = (width: number, height: number) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`;

test('a picture taller than the paper is printed whole on one sheet, a very long one at its own size', async () => {
  const poster = picture(1080, 1920);
  const { container: editor } = render(
    <I18nProvider i18n={i18n}>
      <p>
        <LoadingImage src={poster} alt="Poster" />
      </p>
      <div className="jsx-component-wrapper">
        <LoadingImage src={poster} alt="Poster" width={600} />
      </div>
      <div className="jsx-component-wrapper">
        <LoadingImage src={poster} alt="Poster" width={600} height={1067} />
      </div>
      <p>
        <LoadingImage src={picture(400, 3200)} alt="Chat" />
      </p>
    </I18nProvider>,
  );
  editor.className = 'ProseMirror';
  const printed = catchPrints();
  await printPageContent(editor, 'Poster', () => null);
  const [frame] = printed;
  frame.style.width = '690px';
  frame.style.height = '1000px';
  const [free, withWidth, withBoth, chat] = frame.contentDocument?.images ?? [];
  for (const image of [free, withWidth, withBoth]) {
    const { height } = image.getBoundingClientRect();
    expect(height).toBeLessThan(1000);
    expect(height).toBeGreaterThan(900);
    expect(getComputedStyle(image).objectFit).toBe('contain');
  }
  const { width, height } = free.getBoundingClientRect();
  expect(width / height).toBeCloseTo(1080 / 1920, 1);
  expect(withBoth.closest('.ok-image-slot')?.getBoundingClientRect().height).toBe(
    withBoth.getBoundingClientRect().height,
  );
  expect(chat.getBoundingClientRect().height).toBe(3200);

  frame.style.height = '0';
  expect(withBoth.getBoundingClientRect().height).toBeCloseTo((600 * 1920) / 1080, 0);
});

test('tall pictures in one paragraph follow each other sheet by sheet', async () => {
  const poster = `![Poster](${picture(1080, 1920)})`;
  const editor = await mountClipboardEditor(`${poster} ${poster}`);
  const content = editor.view.dom;
  await expect.poll(() => content.querySelectorAll('.ok-image-slot img')).toHaveLength(2);
  const printed = catchPrints();
  await printPageContent(content, 'Posters', () => null);
  const [frame] = printed;
  frame.style.width = '690px';
  frame.style.height = '1000px';
  const [first, second] = Array.from(frame.contentDocument?.images ?? [], (image) =>
    image.getBoundingClientRect(),
  );
  expect(first.height).toBeGreaterThan(900);
  expect(second.top - first.top).toBeGreaterThan(first.height);
  expect(second.top - first.top).toBeLessThanOrEqual(1000);
});

test('a printed picture ends at the edge of the image', async () => {
  const { container: editor } = render(
    <div className="jsx-component-wrapper">
      <I18nProvider i18n={i18n}>
        <LoadingImage src={PIXEL_PNG} alt="Map" />
      </I18nProvider>
    </div>,
  );
  editor.className = 'ProseMirror';
  const printed = catchPrints();
  await printPageContent(editor, 'Map', () => null);
  const image = printed[0].contentDocument?.images[0];
  const slot = image?.closest('.ok-image-slot');
  if (!slot || !image) throw new Error('Missing picture');
  expect.soft(slot.getBoundingClientRect().height).toBe(image.getBoundingClientRect().height);
  const sheet = image.ownerDocument.documentElement;
  expect.soft(sheet.scrollWidth).toBe(sheet.clientWidth);
});

test.each([
  ['on its own', (pdf: string) => pdf],
  ['inside a sentence', (pdf: string) => `See ${pdf} before the visit.`],
  ['at the end of a callout', (pdf: string) => `<Callout>\n\n${pdf}\n\n</Callout>`],
  ['in a centered block', (pdf: string) => `<div align="center">\n\n${pdf}\n\n</div>`],
])('an embedded PDF %s fits one sheet with its file name', async (_place, write) => {
  const survey = stubContentHost().link(
    onePagePdf().replace('72 72]', '72 99]'),
    'application/pdf',
  );
  const editor = openEditor('survey', write(`<Pdf src="${survey}" title="Survey.pdf" />`));
  await expect.element(page.getByLabelText('Page 1', { exact: true })).toBeInTheDocument();
  const printed = catchPrints();
  await printPageContent(editor, 'Survey', () => null);
  const [frame] = printed;
  const picture = frame.contentDocument?.querySelector('img');
  const snapshot = picture?.parentElement;
  if (!picture || !snapshot?.firstChild) throw new Error('Missing PDF');
  const name = snapshot.ownerDocument.createRange();
  name.selectNode(snapshot.firstChild);
  for (const height of [1000, 670]) {
    frame.style.height = `${height}px`;
    const sheetEnd = snapshot.getBoundingClientRect().top + height;
    expect
      .soft(snapshot.ownerDocument.documentElement.scrollHeight)
      .toBeLessThanOrEqual(Math.ceil(sheetEnd));
    expect
      .soft(picture.getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(Math.floor(name.getBoundingClientRect().bottom));
    const longest = (210 / 25.4) * 96;
    expect.soft(picture.getBoundingClientRect().height).toBeLessThanOrEqual(longest);
    expect
      .soft(snapshot.getBoundingClientRect().height)
      .toBeGreaterThan(Math.min(height, longest) - 36);
  }
});

test.each([
  ['the page', '', ''],
  ['a callout', '<Callout>', '</Callout>'],
  ['an accordion', '<Accordion title="Route" defaultOpen={true}>', '</Accordion>'],
  ['a tab', '<Tabs>\n\n<Tab label="Route">', '</Tab>\n\n</Tabs>'],
])('a tall diagram at the end of %s leaves no sheet behind it', async (_place, open, close) => {
  const steps = Array.from({ length: 30 }, (_, i) => `S${i}[Station ${i}]`);
  const editor = openEditor(
    'route',
    [open, '', '```mermaid', 'flowchart TD', steps.join(' --> '), '```', '', close].join('\n'),
  );
  const station = page.getByText('Station 29', { exact: true });
  await expect.element(station).toBeInTheDocument();
  const original = station.element().closest('svg');
  if (!original) throw new Error('Missing route');
  original.style.transform = 'scale(1.5)';
  const printed = catchPrints();
  await printPageContent(editor, 'Route', () => null);
  const [frame] = printed;
  const chart = frame.contentDocument?.querySelector('[data-component-type="mermaid"]');
  const drawing = chart?.querySelector('svg');
  if (!chart || !drawing) throw new Error('Missing diagram');
  for (const height of [1000, 670]) {
    frame.style.height = `${height}px`;
    expect.soft(chart.getBoundingClientRect().height).toBeLessThanOrEqual(height);
    const sheetEnd = chart.getBoundingClientRect().top + height;
    expect
      .soft(chart.ownerDocument.documentElement.scrollHeight)
      .toBeLessThanOrEqual(Math.ceil(sheetEnd));
    const drawnHeight = drawing.getBoundingClientRect().height;
    expect.soft(drawnHeight).toBeLessThanOrEqual(height);
    expect.soft(drawnHeight).toBeGreaterThan(height - 36);
  }
  frame.style.height = '0';
  expect.soft(drawing.getBoundingClientRect().height).toBeGreaterThan(600);
});

test.each(['light', 'dark'] as const)(
  'a PDF from the %s look fits task names and keeps dates apart in a tab that has not been opened',
  async (look) => {
    applyTheme(look);
    onTestFinished(() => applyTheme('light'));
    const name = 'Coordinate field inspections and arrange transport for all regional survey crews';
    const editor = openEditor(
      'visits',
      `<Tabs>

<Tab label="Summary">

Upcoming visits

</Tab>

<Tab label="Plan">

\`\`\`mermaid
gantt
  ${name} :2027-01-01, 1d
  Visits :2027-01-02, 30d
\`\`\`

</Tab>

</Tabs>`,
    );
    await expect.element(page.getByText(name, { exact: true })).toBeInTheDocument();
    const printed = catchPrints();
    await printPageContent(editor, 'Visits', () => null);
    const frame = printed[0];
    frame.style.height = '800px';
    const chart = frame.contentDocument?.querySelector('[data-component-type="mermaid"]');
    const label = chart?.querySelector('text[class*="taskText"]');
    if (!chart || !label) throw new Error('Missing printed task');
    expect(label.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      chart.getBoundingClientRect().left,
    );
    const dates = [...chart.querySelectorAll('.tick text')]
      .filter((date) => date.checkVisibility({ visibilityProperty: true }))
      .map((date) => date.getBoundingClientRect());
    expect(dates.length).toBeGreaterThan(2);
    for (const [i, date] of dates.slice(1).entries()) {
      expect(date.left).toBeGreaterThan(dates[i].right);
    }
  },
);

test('a twenty-column table fits including its outside border', async () => {
  const row = (value: string) => `|${` ${value} |`.repeat(20)}`;
  const editor = openEditor('counts', [row('Qty'), row('---'), row('1,456')].join('\n'));
  const printed = catchPrints();
  await printPageContent(editor, 'Counts', () => null);
  const frame = printed[0];
  const wrapper = frame.contentDocument?.querySelector('.tableWrapper');
  if (!wrapper) throw new Error('Missing table');
  const table = wrapper.querySelector('table');
  if (!table) throw new Error('Missing table');
  frame.style.width = '438px';
  expect.soft(wrapper.scrollWidth).toBe(wrapper.clientWidth);
  expect.soft(table.getBoundingClientRect().width).toBeGreaterThan(438 * 0.95);
  for (const width of [673, 695, 935, 1002]) {
    frame.style.width = `${width}px`;
    expect.soft(wrapper.scrollWidth).toBe(wrapper.clientWidth);
    expect.soft(table.getBoundingClientRect().width).toBeGreaterThan(width * 0.98);
  }
});

test('the PDF scales the whole table when fractions push it past the margin', async () => {
  const fraction = '$\\frac{1200+1300+1400+1500+1600+1700+1800}{12}$';
  const editor = openEditor(
    'survey',
    `| Estimate | Jan | Feb | Mar | Apr | May | Jun |
| --- | --- | --- | --- | --- | --- | --- |
| ${fraction} | 1 | 2 | 3 | 4 | 5 | 6 |

| North | South | West |
| --- | --- | --- |
| ${fraction} | ${fraction} | ${fraction} |

| Value | Site |
| --- | --- |
| $\\frac{${'1200+'.repeat(15)}1300}{12}$ | Lake |`,
  );
  await vi.waitFor(() => expect(editor.querySelectorAll('.katex-html')).toHaveLength(5), {
    timeout: 5_000,
  });
  const printed = catchPrints();
  await printPageContent(editor, 'Survey', () => null);
  const frame = printed[0];
  frame.style.width = '672px';
  const copy = frame.contentDocument;
  if (!copy) throw new Error('Missing print copy');
  const tables = copy.querySelectorAll('table');
  expect(tables).toHaveLength(3);
  expect(copy.querySelectorAll('td .katex-html')).toHaveLength(5);
  for (const table of tables) {
    expect.soft(table.getBoundingClientRect().right).toBeLessThanOrEqual(672);
    for (const fraction of table.querySelectorAll('.katex-html')) {
      const cell = fraction.closest('td');
      if (!cell) throw new Error('Missing cell');
      expect
        .soft(fraction.getBoundingClientRect().right)
        .toBeLessThanOrEqual(cell.getBoundingClientRect().right);
    }
  }
});

test('display equations shrink before wrapping and leave room for the number', async () => {
  const terms = Array.from({ length: 12 }, (_, i) => 1200 + i * 100).join(' + ');
  const editor = openEditor('survey', `$$\n\\bar{x} = \\frac{${terms}}{12} = 1750 \\tag{1}\n$$`);
  await vi.waitFor(() => expect(editor.querySelector('.katex-html')).toBeTruthy(), {
    timeout: 5_000,
  });
  const printed = catchPrints();
  await printPageContent(editor, 'Survey', () => null);
  const frame = printed[0];
  frame.style.width = '672px';
  const formula = frame.contentDocument?.querySelector('.katex-html');
  const tag = formula?.querySelector('.katex-tag');
  if (!formula || !tag) throw new Error('Missing numbered equation');
  const termsOnPaper = Array.from(formula.querySelectorAll(':scope > .katex-base'), (part) =>
    part.getBoundingClientRect(),
  );
  expect.soft(termsOnPaper.at(-1)?.left).toBeGreaterThanOrEqual(termsOnPaper[1].right);
  for (const width of [672, 480]) {
    frame.style.width = `${width}px`;
    for (const part of formula.querySelectorAll(':scope > .katex-base')) {
      expect
        .soft(part.getBoundingClientRect().right)
        .toBeLessThan(tag.getBoundingClientRect().left);
    }
  }
});

test('the PDF keeps grouped digits together across marks and leaves code untouched', async () => {
  const printed = catchPrints();
  const view = render(
    <table>
      <tbody>
        <tr>
          <td>
            <strong>12</strong> 345 678,90
          </td>
          <td>
            12 <span className="collaboration-cursor__selection">345</span> 678,90
          </td>
          <td>
            <code>seq 1 100</code>
          </td>
          <td>
            <p>
              1 200
              <br />3 400
            </p>
            <p>56</p>
          </td>
        </tr>
      </tbody>
    </table>,
  );
  await printPageContent(view.container, 'Amounts', () => null);
  const cells = printed[0].contentDocument?.querySelectorAll('td');
  expect.soft(cells?.[0].textContent).toBe('12\u00a0345\u00a0678,90');
  expect.soft(cells?.[1].textContent).toBe('12\u00a0345\u00a0678,90');
  expect.soft(cells?.[2].textContent).toBe('seq 1 100');
  expect.soft(cells?.[3].textContent).toBe('1\u00a02003\u00a040056');
});

test('the PDF fits every column and both ends of wide formulas to the paper', async () => {
  const months = 'Site Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
  const table = [
    months,
    months.map(() => '---'),
    ['Lake', ...months.slice(1).map(() => '1,456')],
    ['Hill', ...months.slice(1).map(() => '$12,345.67')],
    ['River', ...months.slice(1).map(() => '12 345 678,90')],
  ]
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n');
  const sum = Array.from({ length: 24 }, (_, i) => `r_{${i + 1}}`).join(' + ');
  const editor = openEditor(
    'survey',
    `${table}\n\n$$\n${sum}\n$$\n\nTotal $\\left(${sum}\\right)$.`,
  );
  await vi.waitFor(() => expect(editor.querySelectorAll('.katex-html')).toHaveLength(2), {
    timeout: 5_000,
  });
  const printed = catchPrints();
  await printPageContent(editor, 'Survey', () => null);
  const frame = printed[0];
  const copy = frame.contentDocument;
  if (!copy) throw new Error('Missing print copy');
  const headers = [...copy.querySelectorAll('th')];
  expect(headers.map((header) => header.textContent)).toEqual(months);
  const formulas = copy.querySelectorAll('.katex-html');
  expect(formulas).toHaveLength(2);
  const amounts = copy.querySelectorAll('td:not(:first-child) p');
  expect(amounts).toHaveLength(36);
  expect(Array.from(amounts, (amount) => amount.textContent.replaceAll('\u00a0', ' '))).toEqual(
    Array.from(editor.querySelectorAll('td:not(:first-child) p'), (amount) => amount.textContent),
  );
  for (const width of [672, 696]) {
    frame.style.width = `${width}px`;
    expect.soft(headers.at(-1)?.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    for (const amount of amounts) {
      const line = copy.createRange();
      line.selectNodeContents(amount);
      expect.soft(line.getClientRects()).toHaveLength(1);
    }
    for (const formula of formulas) {
      const range = copy.createRange();
      range.selectNodeContents(formula);
      const bounds = range.getBoundingClientRect();
      expect.soft(bounds.width).toBeGreaterThan(0);
      expect.soft(bounds.left).toBeGreaterThanOrEqual(0);
      expect.soft(bounds.right).toBeLessThanOrEqual(width);
    }
  }
});

test('the PDF keeps the words another person selected without their highlight or cursor', async () => {
  const { container } = render(
    <p>
      Rain at <span className="collaboration-cursor__selection">the ridge</span>
      <span className="collaboration-cursor__caret">Guest</span>
    </p>,
  );
  const printed = catchPrints();
  await printPageContent(container, 'Weather', () => null);
  const paragraph = printed[0].contentDocument?.querySelector('p');
  expect(paragraph?.innerText).toBe('Rain at the ridge');
  expect(paragraph?.querySelector('.collaboration-cursor__selection')).toBeNull();
});

describe('what the editor marks on the screen stays out of the PDF', () => {
  const PAGE = `==08:45== and 09:30\n\n| Item | Price |\n|---|---|\n| Soup | 5 |\n\n<Callout>\n\nReturn the keys.\n\n</Callout>\n\n<img src="${PIXEL_PNG}" alt="Map" />\n\n$$\nx^2\n$$\n\nLast`;

  function rangeOf(editor: Editor, wanted: (node: PmNode) => boolean) {
    let range: { from: number; to: number } | undefined;
    editor.state.doc.descendants((node, from) => {
      if (wanted(node)) range ??= { from, to: from + node.nodeSize };
    });
    if (!range) throw new Error('Missing node');
    return range;
  }

  const component = (name: string) => (node: PmNode) => node.attrs.componentName === name;

  function paint(content: Element | null | undefined) {
    const view = content?.ownerDocument.defaultView;
    if (!content || !view) throw new Error('Missing page');
    return [...content.querySelectorAll('*')].flatMap((element) =>
      ['', '::after'].flatMap((part) => {
        const style = view.getComputedStyle(element, part);
        const { backgroundColor, borderColor, boxShadow, outlineColor, outlineStyle } = style;
        if (part && (style.content === 'none' || style.opacity === '0')) return [];
        if (
          !part &&
          backgroundColor === 'rgba(0, 0, 0, 0)' &&
          boxShadow === 'none' &&
          outlineStyle === 'none'
        )
          return [];
        return [
          [element.textContent, part, backgroundColor, borderColor, boxShadow, outlineStyle].join(
            '|',
          ) + outlineColor,
        ];
      }),
    );
  }

  test.each<[string, (editor: Editor) => void]>([
    ['a search', (editor) => editor.commands.setFindQuery('09:30')],
    [
      'marked cells',
      (editor) => {
        const { from } = rangeOf(editor, (node) => node.type.name === 'tableCell');
        editor.commands.setCellSelection({ anchorCell: from, headCell: from });
      },
    ],
    [
      'a selected note',
      (editor) => editor.commands.setNodeSelection(rangeOf(editor, component('Callout')).from),
    ],
    ['selecting the whole page', (editor) => editor.commands.selectAll()],
    [
      'a comment on words',
      (editor) =>
        setV1CommentDraftRange(
          editor,
          rangeOf(editor, (node) => node.isText),
        ),
    ],
    [
      'a comment on a picture',
      (editor) => setV1CommentDraftRange(editor, rangeOf(editor, component('img'))),
    ],
    [
      'a comment on an equation',
      (editor) => setV1CommentDraftRange(editor, rangeOf(editor, component('DollarMath'))),
    ],
  ])('%s', async (_mark, mark) => {
    const editor = await mountClipboardEditor(PAGE);
    renderWithI18n(<V1CommentAnchorLayer editor={editor} docId="doc_01m7p56r9wf3jtg6dpvx1et073" />);
    const printed = catchPrints();
    const printedPaint = async () => {
      await printPageContent(editor.view.dom, 'Times', () => null);
      return paint(printed.at(-1)?.contentDocument?.querySelector('.ProseMirror'));
    };
    const plain = await printedPaint();
    const unmarked = paint(editor.view.dom);

    mark(editor);

    await expect.poll(() => paint(editor.view.dom)).not.toEqual(unmarked);
    expect(await printedPaint()).toEqual(plain);
  });
});

test('the headings of a table are printed on every sheet', async () => {
  const content = openEditor('runs', '| Run | Adults |\n|---|---|\n| V1 | 7 |\n| V2 | 2 |\n');
  const printed = catchPrints();
  await printPageContent(content, 'Runs', () => null);
  const table = printed[0].contentDocument?.querySelector('table');
  expect(table?.tHead?.innerText.trim().split(/\s+/)).toEqual(['Run', 'Adults']);
  expect(table?.tBodies[0].rows).toHaveLength(2);
});

test('a heading that reaches into the next row is printed together with that row', async () => {
  const { container: content } = render(
    <div className="tableWrapper">
      <table>
        <tbody>
          <tr>
            <th rowSpan={2}>Run</th>
            <th>May</th>
          </tr>
          <tr>
            <th>Adults</th>
          </tr>
        </tbody>
      </table>
    </div>,
  );
  content.className = 'ProseMirror';
  const printed = catchPrints();
  await printPageContent(content, 'Runs', () => null);
  const table = printed[0].contentDocument?.querySelector('table');
  expect(
    Array.from(table?.tBodies[0].rows ?? [], (row) => row.innerText.trim().split(/\s+/)),
  ).toEqual([['Run', 'May'], ['Adults']]);
});

test('tables keep their natural size and resized columns scale only when the paper is narrower', async () => {
  const content = openEditor(
    'routes',
    `| No. | Description |
| --- | --- |
| 1 | Replace the gauge after the first frost. |

| Site | Directions | Gate |
| --- | --- | --- |
| Ridge | Take the path behind the fence. | Open |`,
  );
  const editor = getEditorForDoc('routes');
  if (!editor) throw new Error('Missing editor');
  const saved = [160, 480, 160];
  const { tr } = editor.state;
  editor.state.doc.descendants((node, pos, parent, index) => {
    if (parent?.childCount === saved.length && node.type.spec.tableRole?.endsWith('cell')) {
      tr.setNodeAttribute(pos, 'colwidth', [saved[index]]);
    }
  });
  editor.view.dispatch(tr);
  const wrapper = content.parentElement;
  if (!wrapper) throw new Error('Missing editor wrapper');
  wrapper.classList.add('tiptap-editor');
  wrapper.style.width = '900px';
  const widths = (table: HTMLTableElement) =>
    Array.from(table.rows[0].cells, (cell) => cell.getBoundingClientRect().width);
  await document.fonts.ready;
  const original = Array.from(content.querySelectorAll('table'), widths);
  const printed = catchPrints();
  await printPageContent(content, 'Routes', () => null);
  const frame = printed[0];
  const copy = frame.contentDocument;
  if (!copy) throw new Error('Missing print copy');
  const [small, resized] = copy.querySelectorAll('table');
  frame.style.width = '900px';
  expect.soft(widths(small)).toEqual(original[0]);
  expect.soft(widths(resized)).toEqual(original[1]);
  frame.style.width = '640px';
  expect.soft(Math.ceil(resized.getBoundingClientRect().width)).toBe(640);
  const [site, directions, gate] = widths(resized);
  expect.soft(Math.abs(directions - 3 * site)).toBeLessThan(2);
  expect.soft(Math.abs(directions - 3 * gate)).toBeLessThan(2);
});

test.each(['page', 'section'])(
  'wide tables give text more room and keep formulas and pictures visible (%s)',
  async (place) => {
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({
      pathname: '/notes/peak.png',
      contentType: 'image/png',
      body: { base64: PIXEL_PNG.replace('data:image/png;base64,', '') },
    });
    const table = `| $x$ | ![Peak](${PIXEL_PNG}) | Description | Jan | Feb | Mar | Apr | May | Jun | Jul |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| $x^3$ | <img src="/notes/peak.png" alt="Peak" width="160" height="120" /> | The volume of the cube, in cubic metres. | 1 | 2 | 3 | 4 | 5 | 6 | 7 |`;
    const editor = openEditor(
      'volumes',
      place === 'page' ? table : `<details>\n<summary>Data</summary>\n\n${table}\n\n</details>`,
    );
    await vi.waitFor(() => expect(editor.querySelectorAll('.katex-html')).toHaveLength(2), {
      timeout: 5_000,
    });
    const printed = catchPrints();
    await printPageContent(editor, 'Volumes', () => null);
    const frame = printed[0];
    frame.style.width = '672px';
    const row = frame.contentDocument?.querySelector('table')?.rows[1];
    if (!row) throw new Error('Missing table');
    expect
      .soft(row.cells[0].querySelector('.katex-html')?.getBoundingClientRect().width)
      .toBeGreaterThan(0);
    const picture = row.cells[1].querySelector('img')?.getBoundingClientRect();
    const slot = row.cells[1].querySelector('.ok-image-slot')?.getBoundingClientRect();
    expect.soft(picture?.width).toBeGreaterThan(0);
    expect.soft(picture?.width).toBeLessThan(160);
    expect.soft(slot?.width).toBe(picture?.width);
    expect.soft(row.cells[2].offsetWidth).toBeGreaterThan(row.cells[3].offsetWidth);
    expect.soft(row.getBoundingClientRect().right).toBeLessThanOrEqual(672);
  },
);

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

test('the PDF keeps a loaded picture inside a diagram, and waits for and counts one that never loads', async () => {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  onTestFinished(() => commands.stopServingPathBytes());
  const pathname = '/notes/stalled.png';
  await commands.servePathBytes({
    pathname,
    contentType: 'image/png',
    headers: { 'Cache-Control': 'no-store' },
    body: { pending: true },
  });
  const editor = openEditor(
    'map',
    `\`\`\`mermaid\nflowchart LR\n  A@{ img: "${pathname}", label: "Map", w: 60, h: 60 }\n  B@{ img: "${PIXEL_PNG}", label: "Key", w: 60, h: 60 }\n\`\`\``,
  );
  await expect.poll(() => commands.servedPathsRequested(), { timeout: 20_000 }).toContain(pathname);
  await expect.element(page.getByText('Map', { exact: true })).toBeVisible();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  let kept: (string | null)[] = [];
  inspectDesktopCopy((copy) => {
    kept = [...copy.querySelectorAll('.mw-svg-host > svg image')].map((image) =>
      image.getAttribute('href'),
    );
  });
  let ended: unknown;
  const printing = printPageContent(editor, 'Notes', () => null).then((result) => {
    ended = result;
  });
  await expect
    .poll(() =>
      document
        .querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]')
        ?.contentDocument?.querySelector('.mw-svg-host > svg image'),
    )
    .toBeTruthy();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(ended).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1_000);
  await printing;
  expect(ended).toMatchObject({ status: 'cancelled', missingImages: 1 });
  expect(kept).toEqual([PIXEL_PNG]);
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

test('exporting again while a diagram is still drawing prints the page once and reports no failure', async () => {
  const printed = catchPrints();
  const { container } = render(<div className="mermaid-rendering" data-component-type="mermaid" />);
  const exports = [1, 2].map(() => printPageContent(container, 'Notes', () => null));

  container.firstElementChild?.removeAttribute('class');

  expect(await Promise.all(exports)).toEqual([undefined, undefined]);
  expect(printed).toHaveLength(1);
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

test.each([
  { file: 'the same file', etag: '"shown"', printed: 1 },
  { file: 'a file replaced meanwhile', etag: '"replaced"', printed: 0 },
])(
  'after the link of a Cloud image on the page expires, a new link to $file prints $printed images',
  async ({ etag, printed }) => {
    const cloud = showCloudBrainInDesktopWindow();
    const pathname = '/v1/notes/map.png';
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({
      pathname,
      contentType: 'image/png',
      headers: { 'Cache-Control': 'no-store' },
      body: { base64: PIXEL_PNG.split(',')[1] },
    });
    let answer = { link: new URL(pathname, location.origin).href, etag: '"shown"' };
    cloud.endpoint.answerCloud('brains.assets.lookup', () =>
      assetItem('notes/map.png', {
        ...answer,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const { container } = renderWithI18n(<BareImg src="/notes/map.png" alt="Map" />);
    await expect
      .poll(() => container.querySelector('img')?.naturalWidth, { timeout: 5_000 })
      .toBe(1);
    await commands.servePathBytes({
      pathname,
      status: 403,
      contentType: 'text/plain',
      body: 'expired',
    });
    answer = { link: PIXEL_PNG, etag };
    let widths: number[] | undefined;
    inspectDesktopCopy((copy) => {
      widths = Array.from(copy.images, (image) => image.naturalWidth);
    });
    expect(await printPageContent(container, 'Atlas', () => null)).toMatchObject({
      missingImages: 1 - printed,
    });
    expect(widths).toEqual(Array(printed).fill(1));
  },
);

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
