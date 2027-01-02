import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  destinationMessage,
  validateDestinationPath,
} from '@inkeep/openknowledge-core/util/doc-name';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { setCommentsAvailable } from '@/comments/provider';
import { subscribeStartComment } from '@/comments/thread-bus';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { dynamicActivate } from '@/lib/activate-locale';
import { pushRoute } from '@/lib/app-route';
import { claimArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  brainScopeFromPath,
  enterBrain,
  getBrainScope,
  initializeBrainScope,
  switchBrainScope,
} from '@/lib/brain-scope';
import type { CreatePageError } from '@/lib/create-page-request';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { docPathFromHash, hashFromStudioPath } from '@/lib/doc-hash';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { toast } from '@/lib/toast';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { documentContent } from '@/test-utils/document-versions-fetch.test-helper';
import { openPageOnScreen } from '@/test-utils/page-on-screen.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { DOCUMENT_SCROLL_HOST_CLASS } from '../document-scrollports';
import { EditorContent } from '../EditorContent';
import { joinQuickChangesIntoOneUndoStep } from '../editor-rig.test-helper';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import { HOVER_CLOSE_DELAY, InteractionLayerView } from '../interaction-layer';
import { getInteractionLayer } from '../interaction-layer-host';
import { recordLinkActivations } from '../link-activation-recorder.test-helper';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { InternalLink } from './internal-link';
import { setPendingLinkEdit } from './link-edit-autoopen';
import { openPropertyPage } from './property-page.test-helper';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';
import { toWikiLinkSlug } from './wiki-link-helpers';

const listed = vi.hoisted(() => ({ pageList: undefined as PageList | undefined }));

vi.mock('../../components/PageListContext', () => ({
  usePageList: () => listed.pageList,
  useOptionalPageList: () => listed.pageList,
}));

const headingsRead = vi.hoisted(() => vi.fn<() => Promise<HeadingEntry[]>>());
vi.mock(import('@/lib/document-versions-client'), async (load) => ({
  ...(await load()),
  listDocumentHeadings: headingsRead,
  listWikiLinkTargetHeadings: headingsRead,
}));

const creating = vi.hoisted(() => ({
  path: '',
  refusal: null as CreatePageError | null,
  answer: null as Promise<void> | null,
  answered: false,
}));
vi.mock(import('@/lib/create-page-request'), async (load) => ({
  ...(await load()),
  createPageRequest: async (asked) => {
    await creating.answer;
    creating.answered = true;
    if (creating.refusal !== null) return { ok: false, error: creating.refusal };
    const path = storedDocumentPath(creating.path || asked.path);
    const checked = validateDestinationPath(path);
    return checked.ok
      ? { ok: true, path }
      : { ok: false, error: { kind: 'http', status: 400, title: destinationMessage(checked) } };
  },
}));

const NOTE = 'trip-notes.md';
const NOTE_HASH = `#/${NOTE}`;
const POPOVER_LINK_NAME = '[data-slot$="-prop-panel-text"]';
const LAUNCH_DOCUMENT_ID = generateResourceId('document');

function launchDocument(path: string | null) {
  return {
    kind: 'document',
    id: LAUNCH_DOCUMENT_ID,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
    path,
    title: 'launch',
    documentType: 'markdown',
    size: 0,
    version: 'e1.1',
    executable: false,
    createdAt: '2026-10-07T00:00:00.000Z',
    updatedAt: '2026-10-07T00:00:00.000Z',
  };
}
const liveEditors = new Set<Editor>();

function listPages(
  names: readonly string[],
  { folders = [], files = [] }: { folders?: readonly string[]; files?: readonly string[] } = {},
): void {
  const pages = createTargetNamespace('document', names);
  const folderPaths = createTargetNamespace('folder', folders);
  const assetPaths = createTargetNamespace('file', files);
  const pagesBySlug = buildPagesBySlugIndex(pages, toWikiLinkSlug);
  const pagesByBasename = buildPagesByBasenameIndex(pages, toWikiLinkSlug);
  setPageListCache({
    pages,
    documentIndex: documentIndexOf(new Set(names.map(storedDocumentPath)), true),
    folderPaths,
    assetPaths,
    filePaths: assetPaths,
    pagesBySlug,
    pagesByBasename,
  });
  listed.pageList = pageListDouble({
    pages,
    folderPaths,
    assetPaths,
    filePaths: assetPaths,
    pagesBySlug,
    pagesByBasename,
  });
}

function preferMotion(value: 'reduce' | 'no-preference') {
  return cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
}

beforeEach(async () => {
  await preferMotion('reduce');
  serveLocalBrainBootstrap();
  stubApiRoutes({
    '/v1/brains/local/documents/content': () =>
      Response.json(documentContent('guides/install.md', 'Preview content.')),
    '/v1/brains/local/links/backlink-counts': () => Response.json({ counts: {} }),
  });
  __resetPageListCacheForTests();
  listPages([NOTE]);
  window.location.hash = NOTE_HASH;
});

afterEach(async () => {
  await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  listed.pageList = undefined;
  Object.assign(creating, { path: '', refusal: null, answer: null, answered: false });
  setBrainOpenState(BRAIN_OPEN);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = '';
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

const markdownLink = (href: string) => `[the link](${href})`;
const wikiLink = (target: string) => `[[${target}]]`;

interface NoteOptions {
  readonly documentPath?: string;
  readonly editable?: boolean;
  readonly formatting?: boolean;
  readonly fileAccess?: FileAccess;
  readonly opensFileUrlLinks?: boolean;
}

function mountNote(
  markdown: string,
  {
    documentPath = NOTE,
    editable = true,
    formatting = false,
    fileAccess,
    opensFileUrlLinks = true,
  }: NoteOptions = {},
): { host: HTMLElement; editor: Editor } {
  const scroller = document.body.appendChild(document.createElement('div'));
  scroller.className = `${DOCUMENT_SCROLL_HOST_CLASS} h-dvh overflow-y-auto`;
  const host = scroller.appendChild(document.createElement('div'));
  host.className = 'tiptap-editor';
  const extensions = scopeExtensionsToDocument(sharedExtensions, documentPath).map((extension) =>
    extension.name === InternalLink.name
      ? InternalLink.configure({ documentPath, opensFileUrlLinks })
      : extension,
  );
  const editor = new Editor({ element: host, extensions, editable });
  liveEditors.add(editor);
  editor.commands.setContent(
    new MarkdownManager({ extensions }).parse(markdown, { sourcePath: documentPath }) as object,
  );
  renderWithI18n(
    <FileAccessContext value={fileAccess ?? null}>
      <SingleFileModeProvider>
        <BaseToaster />
        <InteractionLayerView store={getInteractionLayer(editor).store} />
        {formatting && <BubbleMenuBar editor={editor} />}
      </SingleFileModeProvider>
    </FileAccessContext>,
  );
  return { host, editor };
}

function savedText(editor: Editor): string {
  const { extensions } = editor.extensionManager;
  return new MarkdownManager({ extensions }).serialize(editor.getJSON()).trimEnd();
}

function linkIds(editor: Editor): string[] {
  const links = editor.view.dom.querySelectorAll<HTMLElement>('[data-node-id], [data-mark-id]');
  return [...new Set(Array.from(links, ({ dataset }) => dataset.nodeId ?? dataset.markId ?? ''))];
}

function activate(editor: Editor, id: string | null = linkIds(editor)[0] ?? null): void {
  act(() => getInteractionLayer(editor).setActiveNode(id));
}

function toolbarClosed(): Promise<void> {
  return waitFor(() => expect(document.querySelector('[data-ok-prop-panel]')).toBeNull());
}

function closeToolbar(editor: Editor): Promise<void> {
  activate(editor, null);
  return toolbarClosed();
}

function showLinkToolbar(editor: Editor): Promise<HTMLAnchorElement> {
  activate(editor);
  return waitFor(() => {
    const name = document.querySelector(POPOVER_LINK_NAME);
    if (!(name instanceof HTMLAnchorElement)) throw new Error('the popover shows no link name yet');
    return name;
  });
}

function openedLinkName(markdown: string, editable = true): Promise<HTMLAnchorElement> {
  return showLinkToolbar(mountNote(`See ${markdown} today`, { editable }).editor);
}

const middleClick = { button: 'middle' } as const;
const cmdClick = { modifiers: ['ControlOrMeta'] satisfies ['ControlOrMeta'] } as const;

async function releasePendingLinkOpens(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('blur'));
  });
}

function desktopSingleFileWindow() {
  const desktop = installDesktopBridgeStandIn({
    windowKind: 'lone-file',
    answers: { openLink: () => 'opened' },
  });
  onTestFinished(releasePendingLinkOpens);
  return desktop;
}

describe('the link name in a popover in a desktop single-file window', () => {
  test.each([
    {
      link: 'a sibling Markdown link',
      markdown: markdownLink('packing-list.md'),
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      link: 'a wiki link',
      markdown: wikiLink('packing-list'),
      sent: { text: 'packing-list', kind: 'wiki' },
    },
  ] as const)(
    'every way to click the name of $link opens the file once and leaves the window on the note',
    async ({ markdown, sent }) => {
      const desktop = desktopSingleFileWindow();
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const { editor } = mountNote(`See ${markdown} today`);
      const activations = recordLinkActivations(POPOVER_LINK_NAME);
      const presses = {
        click: recordPressCounts('click'),
        auxclick: recordPressCounts('auxclick'),
      };

      const gestures = [
        { gesture: 'a click', click: {}, fires: 'click' },
        { gesture: 'a Cmd/Ctrl-click', click: cmdClick, fires: 'click' },
        { gesture: 'a middle-click', click: middleClick, fires: 'auxclick' },
        { gesture: 'a Cmd/Ctrl double-click', click: cmdClick, fires: 'click', twice: true },
        { gesture: 'a middle double-click', click: middleClick, fires: 'auxclick', twice: true },
      ] as const;

      for (const row of gestures) {
        const { gesture, click, fires } = row;
        const twice = 'twice' in row;
        const before = {
          sent: desktop.requests.openLink.length,
          activations: activations().length,
          presses: presses[fires]().length,
        };
        await closeToolbar(editor);

        await userEvent[twice ? 'dblClick' : 'click'](await showLinkToolbar(editor), click);

        await waitFor(() =>
          expect(presses[fires]().slice(before.presses), gesture).toEqual(twice ? [1, 2] : [1]),
        );
        await releasePendingLinkOpens();
        expect(desktop.requests.openLink.slice(before.sent), gesture).toEqual([sent]);
        expect(
          activations()
            .slice(before.activations)
            .map(({ defaultPrevented }) => defaultPrevented),
          `${gesture}: the browser is kept from opening it too`,
        ).toEqual(twice ? [true, true] : [true]);
        if (gesture === 'a click') await toolbarClosed();
      }
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test('a right-click on a sibling Markdown link sends nothing to desktop', async () => {
    const desktop = desktopSingleFileWindow();
    const name = await openedLinkName(markdownLink('packing-list.md'));
    const activations = recordLinkActivations(POPOVER_LINK_NAME);

    await userEvent.click(name, { button: 'right' });

    await waitFor(() =>
      expect(activations()).toEqual([{ type: 'auxclick', button: 2, defaultPrevented: false }]),
    );
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([]);
  });
});

test('a same-page heading link in Skills Studio gives its popover name the Studio address', async () => {
  window.location.hash = hashFromStudioPath(NOTE);
  const name = await openedLinkName(markdownLink('#details'));

  expect(name.getAttribute('href')).toBe(hashFromStudioPath(NOTE, 'details'));
});

test('a plain click on a same-page heading link while another page is shown opens the link page at the heading', async () => {
  window.location.hash = '#/plan';
  const name = await openedLinkName(markdownLink('#details'));

  await userEvent.click(name);

  await waitFor(() => expect(window.location.hash).toBe(`#/${NOTE}#details`));
});

test.each([markdownLink('#details'), wikiLink('#details')])(
  'a same-page heading link %s on a Cloud page address gives its popover name the page address',
  async (source) => {
    initializeBrainScope(brainScopeFromPath('/acme/handbook'));
    onTestFinished(() => initializeBrainScope({ brainPath: null }));
    const name = await openedLinkName(source);

    expect(name.getAttribute('href')).toBe('/acme/handbook/~/trip-notes.md#details');
  },
);

describe('the link name in a popover in a brain window', () => {
  test.each([
    { name: 'a Markdown link', markdown: markdownLink('packing-list.md') },
    { name: 'a wiki link', markdown: wikiLink('packing-list') },
  ])(
    'a middle-click on $name is left to the browser and sends nothing to desktop',
    async ({ markdown }) => {
      const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
      listPages([NOTE, 'packing-list.md']);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const name = await openedLinkName(markdown);
      const activations = recordLinkActivations(POPOVER_LINK_NAME);

      await userEvent.click(name, middleClick);

      await waitFor(() =>
        expect(activations()).toEqual([{ type: 'auxclick', button: 1, defaultPrevented: false }]),
      );
      expect(name.getAttribute('href')).toBe('#/packing-list.md');
      expect(desktop.requests.openLink).toEqual([]);
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );
});

test.each([
  { form: 'Markdown', markup: markdownLink, editable: true },
  { form: 'read-only wiki', markup: wikiLink, editable: false },
])(
  'an absolute $form page link previews the authorized destination heading and keeps its URL',
  async ({ markup, editable }) => {
    const origin = pageCloudServer();
    installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
    bindPageAccount('mira');
    onTestFinished(resetPageAccountForTests);
    const beneath = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname !== '/v1/workspaces/studio/brains/destination/documents/content')
        return beneath(input, init);
      const path = url.searchParams.get('path');
      if (
        url.origin !== origin ||
        request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) !== 'mira' ||
        (path !== 'guides/launch.md' && path !== 'guides/launch.mdx')
      )
        return Promise.resolve(new Response(null, { status: 403 }));
      if (path === 'guides/launch.md')
        return Promise.resolve(
          Response.json(
            {
              code: 'NOT_FOUND',
              message: 'Document not found',
              data: { resource: 'document' },
            },
            { status: 404 },
          ),
        );
      return Promise.resolve(
        Response.json({
          document: launchDocument(path),
          etag: '"sha256-1"',
          content:
            '---\ntitle: Launch checklist\ntags: [release]\n---\n# Launch\n\nOpening paragraph.\n\n## Checks\n\nConfirm the release date with the team.',
        }),
      );
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const href = `${origin}/studio/destination/~/guides/launch.mdx#checks`;
    const name = await openedLinkName(markup(href), editable);
    expect(name.getAttribute('href')).toBe(href);
    const card = () => document.querySelector('[data-slot="internal-doc-preview-card"]');
    await expect.element(page.getByText(/Confirm the release date with the team\./)).toBeVisible();
    expect(card()?.textContent).toContain('Launch checklist');
    expect(card()?.querySelector('[data-slot="internal-doc-preview-tags"]')?.textContent).toBe(
      'release',
    );
    expect(card()?.textContent).not.toMatch(/backlinks?|Edited /);
  },
);

test.each([
  {
    form: 'Markdown',
    markup: (href: string) => `[first](${href}) and [second](${href})`,
    id: 'markId',
  },
  {
    form: 'wiki',
    markup: (href: string) => `${wikiLink(`${href}|first`)} and ${wikiLink(`${href}|second`)}`,
    id: 'nodeId',
  },
] as const)(
  'moving straight between two $form links to the same page reads the destination afresh for the second link',
  async ({ markup, id }) => {
    const origin = pageCloudServer();
    installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
    bindPageAccount('mira');
    onTestFinished(resetPageAccountForTests);
    const beneath = globalThis.fetch;
    let reads = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname !== '/v1/workspaces/studio/brains/destination/documents/content')
        return beneath(input, init);
      reads += 1;
      return Promise.resolve(
        Response.json({
          document: launchDocument(url.searchParams.get('path')),
          etag: '"sha256-1"',
          content:
            reads === 1
              ? '# Launch\n\nConfirm the release date with the team.'
              : '# Launch\n\nConfirm the venue with the team.',
        }),
      );
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const href = `${origin}/studio/destination/~/guides/launch.md`;
    await commands.parkPointerOutsideViewport();
    const { host, editor } = mountNote(`See ${markup(href)} today`);
    const [first, second] = host.querySelectorAll<HTMLElement>(
      id === 'markId' ? '[data-mark-id]' : '[data-node-id]',
    );
    if (first === undefined || second === undefined) throw new Error('setup: two links expected');
    expect(first.dataset[id]).not.toBe(second.dataset[id]);
    const store = getInteractionLayer(editor).store;

    for (const opening of [
      { link: first, reads: 1, excerpt: /Confirm the release date with the team\./ },
      { link: second, reads: 2, excerpt: /Confirm the venue with the team\./ },
    ]) {
      await userEvent.hover(opening.link);
      const excerpt = page.getByRole('dialog').getByText(opening.excerpt);
      await expect.element(host).toSatisfy(() => {
        const activeNode = store.getActiveNode();
        expect({ reads, activeNode }).toEqual({
          reads: opening.reads,
          activeNode: opening.link.dataset[id],
        });
        const renderedExcerpt = excerpt.query();
        const previewMessage = `Expected ${opening.excerpt} for ${activeNode} after ${reads} read(s)`;
        expect(renderedExcerpt, previewMessage).not.toBeNull();
        expect(renderedExcerpt, previewMessage).toBeVisible();
        return true;
      });
    }
  },
);

test('a link toolbar opens right beside its link after the page has scrolled', async () => {
  const filler = Array.from({ length: 40 }, (_, line) => `Filler line ${line}.`).join('\n\n');
  const { host } = mountNote(
    `${filler}\n\nFar down: ${markdownLink('packing-list.md')}\n\nThen: ${wikiLink('Roadmap 2024')}`,
  );
  const links = [
    { kind: 'internal-link', link: host.querySelector('[data-link]') },
    { kind: 'wiki-link', link: host.querySelector('[data-node-id]') },
  ];

  for (const { kind, link } of links) {
    if (link === null) throw new Error(`setup: no ${kind} on the page`);
    await userEvent.hover(link);
    const panel = page.elementLocator(document.body).getByRole('dialog');
    await expect.element(panel).toHaveAttribute('data-ok-prop-panel', kind);
    await expect.element(panel).toBeInViewport({ ratio: 1 });

    const beside = panel.element().getBoundingClientRect();
    const anchor = link.getBoundingClientRect();
    const gap = Math.max(beside.top - anchor.bottom, anchor.top - beside.bottom);
    expect(gap, `${kind}: beside its link, not over it`).toBeGreaterThanOrEqual(0);
    expect(gap, `${kind}: next to its link`).toBeLessThanOrEqual(anchor.height);
    expect(beside.left, kind).toBeLessThan(anchor.right);
    expect(beside.right, kind).toBeGreaterThan(anchor.left);
  }
});

function textIsReadable(element: Element): boolean {
  const range = document.createRange();
  range.selectNodeContents(element);
  return [...range.getClientRects()].every((box) => {
    const middle = box.top + box.height / 2;
    for (let x = Math.ceil(box.left); x < box.right; x++) {
      if (!element.contains(document.elementFromPoint(x, middle))) return false;
    }
    return true;
  });
}

test('Tab from a clicked missing wiki link reaches its actions and Remove works from the keyboard', async () => {
  const { editor } = mountNote('Review [[Budget]] on Friday.', { formatting: true });
  await page.getByRole('button', { name: 'Wiki link: Budget' }).click();
  const create = page.getByRole('button', { name: 'Create page', exact: true });
  await expect.element(create).toBeVisible();
  const text = page.getByRole('button', { name: 'Text', exact: true });
  await expect.element(text).toBeVisible();
  await userEvent.tab();
  await expect.element(text).toHaveFocus();
  await userEvent.tab();
  await expect.element(create).toHaveFocus();
  await userEvent.keyboard('{Tab}{Tab}{Tab}');
  await expect.element(page.getByRole('button', { name: 'Remove', exact: true })).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(savedText(editor)).toBe('Review  on Friday.');
});

test('both toolbars of a clicked missing link leave the text around it readable, and Bold and Comment act on the link', async () => {
  await page.viewport(1920, 1053);
  const around = ['Deep reference: Architecture and data flow', 'Area', 'Owner', 'Status'];
  const { host, editor } = mountNote(
    [
      '# Planning',
      'Links for the next meeting:',
      `- ${around[0]}\n- Old link that should be broken: [[Roadmap 2024]]`,
      '| Area | Owner | Status |\n| --- | --- | --- |\n| Search | Team | Ready |',
    ].join('\n\n'),
    { formatting: true },
  );
  const covered = () =>
    around.filter((text) => !textIsReadable(within(host).getByText(text, { exact: true })));
  expect(covered()).toEqual([]);

  await page.getByRole('button', { name: 'Wiki link: Roadmap 2024' }).click();
  const create = page.getByRole('button', { name: 'Create page', exact: true });
  const formatting = page.getByTestId('bubble-menu-bar');
  act(() => setCommentsAvailable(true));
  onTestFinished(() => setCommentsAvailable(false));
  await expect.element(create).toBeInViewport({ ratio: 1 });
  await expect.element(formatting).toBeInViewport({ ratio: 1 });
  let settledAt = '';
  await expect
    .poll(async () => {
      await new Promise(requestAnimationFrame);
      const at = JSON.stringify(formatting.element().getBoundingClientRect());
      const settled = at === settledAt;
      settledAt = at;
      return settled;
    })
    .toBe(true);
  expect(covered()).toEqual([]);

  const commentedOn: string[] = [];
  onTestFinished(
    subscribeStartComment(editor, () => {
      const { from, to } = editor.state.selection;
      commentedOn.push(editor.state.doc.nodeAt(from)?.attrs.target ?? `${from}-${to}`);
    }),
  );
  const comment = formatting.getByRole('button', { name: 'Comment' });
  await comment.hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await comment.click();
  expect(commentedOn).toEqual(['Roadmap 2024']);

  const bold = formatting.getByRole('button', { name: 'Bold', exact: true });
  await expect.element(bold).toHaveAttribute('aria-pressed', 'false');
  await bold.click();
  await expect.element(bold).toHaveAttribute('aria-pressed', 'true');
  expect(host.querySelector('strong')?.textContent).toContain('Roadmap 2024');
});

test('the toolbar of an embed shows while the keyboard is on its link', async () => {
  const editor = new Editor({
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(
      '<Embed src="http://127.0.0.1:9/embedded" />',
    ),
  });
  liveEditors.add(editor);
  renderWithI18n(
    <>
      <EditorDocumentActivityProvider active documentPath={NOTE}>
        <EditorContent editor={editor} />
      </EditorDocumentActivityProvider>
      <button type="button">After the page</button>
    </>,
  );
  const link = page.getByRole('link', {
    name: 'Open embedded URL in a new tab or window',
    includeHidden: true,
  });
  await expect.element(link).toBeInTheDocument();
  const toolbar = link.element().closest<HTMLElement>('.jsx-component-chrome');
  if (toolbar === null) throw new Error('setup: the link is not in the toolbar of its embed');
  await commands.parkPointerOutsideViewport();
  await expect.element(toolbar).toHaveStyle({ opacity: '0' });

  await userEvent.click(page.getByRole('button', { name: 'After the page' }));
  for (let press = 0; press < 12 && document.activeElement !== link.element(); press += 1) {
    await userEvent.tab({ shift: true });
  }

  expect(link.element()).toHaveFocus();
  expect(toolbar).toHaveStyle({ opacity: '1' });
});

const BROWSER_NOTE = "This link won't open in the browser.";
const EDITABLE = ['Edit', 'Copy link', 'Remove'];

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath(NOTE),
  documentPath: NOTE,
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

interface Toolbar {
  readonly name: string;
  readonly follows: boolean;
  readonly offers: readonly string[];
  readonly says: string | null;
}

async function readToolbars(editor: Editor): Promise<Toolbar[]> {
  const toolbars: Toolbar[] = [];
  for (const id of linkIds(editor)) {
    await closeToolbar(editor);
    activate(editor, id);
    const panel = await page.getByRole('dialog').findElement();
    const reason = panel.getAttribute('aria-describedby');
    toolbars.push({
      name: panel.getAttribute('aria-label') ?? '',
      follows: panel.querySelector(POPOVER_LINK_NAME)?.matches('a[href]') === true,
      offers: Array.from(
        panel.querySelectorAll('button'),
        (button) => button.getAttribute('aria-label') ?? button.textContent ?? '',
      ),
      says: reason && (document.getElementById(reason)?.textContent ?? null),
    });
  }
  return toolbars;
}

describe('what the toolbar of a link calls it and offers', () => {
  type Row = readonly [link: string, name: string, more?: Partial<Toolbar>];

  function mountRows(rows: readonly Row[], options?: NoteOptions): Editor {
    return mountNote(rows.map(([link]) => `See ${link}`).join('\n\n'), options).editor;
  }

  function expectedOf(rows: readonly Row[]): Toolbar[] {
    return rows.map(([, name, more]) => ({
      name,
      follows: true,
      offers: EDITABLE,
      says: null,
      ...more,
    }));
  }

  test('in a desktop single-file window: another file is a page link, and no page is offered to create', async () => {
    desktopSingleFileWindow();
    const rows: readonly Row[] = [
      [markdownLink('packing-list.md'), 'Page link: packing-list'],
      [markdownLink('drafts/day-one.md'), 'Page link: drafts/day-one'],
      [markdownLink('packing-list.md#gear'), 'Page link: packing-list#gear'],
      [markdownLink('setup'), 'Page link: setup'],
      [markdownLink('drafts/'), 'Page link: drafts'],
      [markdownLink('../budget.md'), 'Page link: ../budget.md'],
      [markdownLink('<C:\\notes\\trip(final).pdf>'), 'Page link: C:\\notes\\trip(final).pdf'],
      [
        '[the link][list]\n\n[list]: packing-list.md',
        'Page link: packing-list',
        {
          offers: ['Copy link', 'Remove'],
        },
      ],
      [markdownLink('photo.jpg'), 'Asset reference: photo.jpg'],
      [markdownLink('#gear'), 'Anchor in this page: #gear'],
      [markdownLink('https://example.com/guide'), 'External link: https://example.com/guide'],
      [
        markdownLink('//cdn.example.com/lib.js'),
        'External link: //cdn.example.com/lib.js',
        { follows: false },
      ],
      [wikiLink('Packing List'), 'Wiki link: Packing List'],
      [wikiLink('packing-list#gear'), 'Wiki link: packing-list#gear'],
      [wikiLink('../parent'), 'Wiki link: ../parent'],
      [wikiLink('photo.jpg'), 'Asset: photo.jpg'],
    ];
    expect(await readToolbars(mountRows(rows))).toEqual(expectedOf(rows));
  });

  test('in a browser single-file session: a link to another file says it will not open, and is no link', async () => {
    serveLocalBrainBootstrap({ singleFile: true });
    const closed = { follows: false, says: BROWSER_NOTE };
    const rows: readonly Row[] = [
      [markdownLink('packing-list.md'), 'Page link: packing-list', closed],
      [markdownLink('../budget.md'), 'Page link: ../budget.md', closed],
      [markdownLink('photo.jpg'), 'Asset reference: photo.jpg', closed],
      [wikiLink('packing-list'), 'Wiki link: packing-list', closed],
      [wikiLink('photo.jpg'), 'Asset: photo.jpg', closed],
      [markdownLink('https://example.com/guide'), 'External link: https://example.com/guide'],
      [markdownLink('#gear'), 'Anchor in this page: #gear'],
    ];
    const editor = mountRows(rows);
    await waitFor(() => expect(readLocalSingleFileHost()).toBe('browser'));
    expect(await readToolbars(editor)).toEqual(expectedOf(rows));

    await act(() => dynamicActivate('fr'));
    const [french] = await readToolbars(editor);
    expect(french?.says).toBe("Ce lien ne s'ouvrira pas dans le navigateur.");
  });

  test('in a Cloud file share: a file keeps its own name, with no note about a browser', async () => {
    const editor = mountRows(
      [
        [markdownLink('../budget.md'), 'Unrecognized link: ../budget.md'],
        [markdownLink('photo.jpg'), 'Asset reference: photo.jpg'],
        [wikiLink('photo.jpg'), 'Asset: photo.jpg'],
      ],
      { fileAccess: SHARED_FILE },
    );
    expect((await readToolbars(editor)).map(({ name, says }) => ({ name, says }))).toEqual([
      { name: 'Unrecognized link: ../budget.md', says: null },
      { name: 'Asset reference: photo.jpg', says: null },
      { name: 'Asset: photo.jpg', says: null },
    ]);
  });

  test('only the address inside the HTML tag leaves out Edit and Remove', async () => {
    const url = 'https://garden.example/fern';
    const components = '<Highlight>x</Highlight> '.repeat(20);
    const { editor } = mountNote(`${components}Photo <img src="${url}" width="40"> from ${url}`);
    const { firstChild } = editor.state.doc;
    expect(firstChild?.firstChild?.type.name).toBe('jsxInline');
    const name = `External link: ${url}`;
    expect(await readToolbars(editor)).toEqual([
      { name, follows: true, offers: ['Copy link'], says: null },
      { name, follows: true, offers: EDITABLE, says: null },
    ]);
  });

  test('in a brain: a missing page can be created', async () => {
    const missing = { follows: false, offers: ['Create page', ...EDITABLE] };
    const rows: readonly Row[] = [
      [markdownLink('packing-list.md'), 'Page not found: packing-list', missing],
      [wikiLink('packing-list'), 'Page not found: packing-list', missing],
      [markdownLink('../budget.md'), 'Unrecognized link: ../budget.md', { follows: false }],
    ];
    expect(await readToolbars(mountRows(rows))).toEqual(expectedOf(rows));
  });

  test('to a person who only reads the brain: nothing but Copy link', async () => {
    stubApiRoutes({ '/v1/brains/local/bootstrap': () => new Promise<Response>(() => {}) });
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
    bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
    const reading = { follows: false, offers: ['Copy link'] };
    const rows: readonly Row[] = [
      [markdownLink('packing-list.md'), 'Page not found: packing-list', reading],
      [wikiLink('packing-list'), 'Page not found: packing-list', reading],
    ];
    expect(await readToolbars(mountRows(rows))).toEqual(expectedOf(rows));
  });
});

test('the name of a link in its toolbar leads to the page, section or file the link resolves to, and a page shows how it opens', async () => {
  stubApiRoutes({
    '/v1/brains/local/documents/content': ({ searchParams }) => {
      const path = searchParams.get('path') ?? '';
      if (path === 'notes/roadmap.md') {
        return Response.json(
          documentContent(
            path,
            'Introduction.\n\n## Next steps\n\nPick a date.\n\n## Café\n\nGround floor.\n\n## Café\n\nUpstairs.',
          ),
        );
      }
      return Response.json(documentContent(path, `Opening words of ${path}.`));
    },
  });
  listPages([NOTE, 'notes/acp.daemon.md', 'notes/roadmap.md', 'targets/Case Sensitive.md'], {
    folders: ['notes', 'targets', 'files'],
    files: ['files/meeting.pdf'],
  });
  const rows = [
    [
      markdownLink('targets/case-sensitive'),
      '#/targets/Case%20Sensitive.md',
      'Opening words of targets/Case Sensitive.md.',
    ],
    [
      markdownLink('notes/roadmap.md#launch'),
      '#/notes/roadmap.md#launch',
      'No headings match "launch"',
    ],
    [
      markdownLink('notes/roadmap.md#caf%C3%A9-1'),
      '#/notes/roadmap.md#caf%C3%A9-1',
      'Café Upstairs.',
    ],
    [wikiLink('acp.daemon'), '#/notes/acp.daemon.md', 'Opening words of notes/acp.daemon.md.'],
    [wikiLink('roadmap#launch'), '#/notes/roadmap.md#launch', 'No headings match "launch"'],
    [
      wikiLink('roadmap#Next%20steps'),
      '#/notes/roadmap.md#Next%2520steps',
      'No headings match "Next%20steps"',
    ],
    [wikiLink('#Early trains'), '#/trip-notes.md#Early%20trains'],
    ['![[roadmap#Next steps|start]]', '#/notes/roadmap.md#Next%20steps', 'Next steps Pick a date.'],
    [wikiLink('meeting.pdf'), '#/__asset__/files/meeting.pdf'],
    [wikiLink('absent.pdf'), '#/__asset__/absent.pdf'],
  ] as const;
  const { editor } = mountNote(rows.map(([link]) => `See ${link} today`).join('\n\n'));

  for (const [index, [link, address, opening]] of rows.entries()) {
    activate(editor, linkIds(editor)[index]);
    await waitFor(() =>
      expect(document.querySelector(POPOVER_LINK_NAME)?.getAttribute('href'), link).toBe(address),
    );
    if (opening !== undefined)
      await expect.element(page.getByRole('dialog').getByText(opening)).toBeVisible();
    expect(page.getByRole('button', { name: 'Create page' }).query(), link).toBeNull();
  }
});

test('a toolbar opened before the session is known to be a single file turns into its single-file form', async () => {
  const session = Promise.withResolvers<Response>();
  stubApiRoutes({ '/v1/brains/local/bootstrap': () => session.promise });
  const { editor } = mountNote(`See ${markdownLink('packing-list.md')} today`);
  activate(editor);
  await expect
    .element(page.getByRole('dialog', { name: 'Page not found: packing-list' }))
    .toBeVisible();

  session.resolve(Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile: true }));

  const known = page.getByRole('dialog', { name: 'Page link: packing-list' });
  await expect.element(known).toHaveAccessibleDescription(BROWSER_NOTE);
  expect(known.getByRole('button', { name: 'Create page' }).query()).toBeNull();
});

test.each([
  { form: 'Markdown', markup: markdownLink('packing-list.md'), kind: 'Page link' },
  { form: 'wiki', markup: wikiLink('packing-list'), kind: 'Wiki link' },
])(
  'the toolbar of a $form link stays open while a tooltip opens over the pointer on its icon, name or a button',
  async ({ markup, kind }) => {
    await preferMotion('no-preference');
    makeTimeSkippable();
    desktopSingleFileWindow();
    const { host } = mountNote(`See ${markup} today`);
    const link = host.querySelector('[data-node-id], [data-link]');
    if (link === null) throw new Error('setup: the page shows no link');
    await commands.parkPointerOutsideViewport();
    await userEvent.hover(link);
    const toolbar = page.getByRole('dialog', { name: `${kind}: packing-list` });
    await expect.element(toolbar).toBeVisible();
    const shown = toolbar.element();
    await Promise.all(shown.getAnimations().map(({ finished }) => finished));
    const part = (slot: string) =>
      shown.querySelector(`[data-slot$="-prop-panel-${slot}"]`) ?? expect.unreachable(slot);

    for (const { control, reads } of [
      { control: part('icon-trigger'), reads: kind },
      { control: part('text'), reads: 'packing-list' },
      { control: toolbar.getByRole('button', { name: 'Copy link' }), reads: 'Copy link' },
      { control: part('remove'), reads: 'Remove' },
    ]) {
      await userEvent.hover(control, { position: { x: 4, y: 1 } });
      const tooltip = await vi.waitFor(() => {
        const open = [...document.querySelectorAll('[data-slot="tooltip-content"][data-open]')];
        expect(open.map((popup) => popup.textContent)).toEqual([reads]);
        return open[0] ?? expect.unreachable(reads);
      });
      await Promise.allSettled(tooltip.getAnimations().map(({ finished }) => finished));
      const { left, top, width, height } = tooltip.getBoundingClientRect();
      const under = document.elementFromPoint(left + width / 2, top + height / 2);
      expect(tooltip.contains(under), `the tooltip "${reads}" takes the pointer`).toBe(false);

      await advanceTime(HOVER_CLOSE_DELAY * 2);
      expect(shown.isConnected, `the toolbar is open under "${reads}"`).toBe(true);
    }
  },
);

test.each([
  ['names the page', 'plans/Desk.md', '[[plans/Desk#Costs]]'],
  ['stays as written when a wiki link cannot hold the name', 'plans/Q1#2.md', '[[#Costs]]'],
])(
  'Copy link on a link to a heading of its own page %s',
  async (_outcome, documentPath, copied) => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const { editor } = mountNote('Rates [[#Costs]]\n\n## Costs', { documentPath });

    activate(editor);
    await page.getByRole('button', { name: 'Copy link' }).click();

    expect(write).toHaveBeenLastCalledWith(copied);
  },
);

test('Copy link in the open wiki link toolbar follows Undo of an edit', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const original = 'Order [[Orders]] today.\n';
  const { editor, saved } = openPropertyPage(NOTE, original);
  renderWithI18n(
    <SingleFileModeProvider>
      <InteractionLayerView store={getInteractionLayer(editor).store} />
    </SingleFileModeProvider>,
  );

  await page.getByText('Orders', { exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('combobox', { name: /^Page/ }).fill('Tickets');
  await userEvent.keyboard('{Enter}');
  expect(saved()).toBe('Order [[Tickets]] today.\n');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await page.elementLocator(editor.view.dom).getByText('Tickets', { exact: true }).click();
  await expect.element(page.getByRole('dialog', { name: /Tickets$/ })).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(saved()).toBe(original);
  await page.getByRole('button', { name: 'Copy link' }).click();
  expect(write).toHaveBeenLastCalledWith('[[Orders]]');
});

test('Copy link in the toolbar copies a Markdown address or the whole wiki link', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const { editor } = mountNote(
    `See ${markdownLink('https://example.com/plan')} and ${wikiLink('guides/install#cli|Install guide')}`,
  );

  for (const [index, copied] of [
    'https://example.com/plan',
    '[[guides/install#cli|Install guide]]',
  ].entries()) {
    activate(editor, linkIds(editor)[index]);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect.element(page.getByRole('status').first()).toMatchTextContent('Copied');
    expect(write).toHaveBeenLastCalledWith(copied);
    await closeToolbar(editor);
  }
});

describe('the name of a link that leaves the app, in a desktop brain window', () => {
  const REPORT = 'file:///Users/ana/Documents/report.pdf';

  function desktopBrainWindow() {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { openFileLink: () => 'opened', openExternal: () => undefined },
    });
    enterBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('22222222-2222-4222-8222-222222222222') ??
          expect.unreachable('a brain ID'),
      },
      server: location.origin,
    });
    return desktop;
  }

  test('hands a file: or mail address to desktop on a click and on a middle-click', async () => {
    const desktop = desktopBrainWindow();
    const file = mountNote(`See ${markdownLink(REPORT)} today`).editor;
    await userEvent.click(await showLinkToolbar(file));
    await userEvent.click(await showLinkToolbar(file), middleClick);
    await waitFor(() => expect(desktop.requests.openFileLink).toEqual([REPORT, REPORT]));
    await closeToolbar(file);

    const mail = await openedLinkName(markdownLink('mailto:team@example.com'));
    await userEvent.click(mail, middleClick);

    await waitFor(() => expect(desktop.requests.openExternal).toEqual(['mailto:team@example.com']));
  });

  test.each([
    { place: 'an editor that does not open file: links, such as a skill view', skill: true },
    { place: 'the browser', skill: false },
  ])('is no link to a file: address in $place', async ({ skill }) => {
    if (skill) desktopBrainWindow();
    const { editor } = mountNote(`See ${markdownLink(REPORT)} today`, {
      opensFileUrlLinks: !skill,
    });
    expect(await readToolbars(editor)).toEqual([
      { name: `External link: ${REPORT}`, follows: false, offers: EDITABLE, says: null },
    ]);
  });
});

test.each([
  ['[[Budget]]', 'Travel plans', '[[Budget|Travel plans]]'],
  ['[Budget](./Budget.md)', 'Travel plans', '[Travel plans](./Budget.md)'],
  ['[Budget](./Budget.md)', '', '[Budget](./Budget.md)'],
  ['![[Budget]]', 'Travel plans', '![[Budget|Travel plans]]'],
])(
  'typing after saving %s with the label "%s" leaves an earlier selection alone',
  async (link, label, saved) => {
    headingsRead.mockReset().mockResolvedValue([]);
    listPages([NOTE, 'Budget.md']);
    const { editor } = mountNote(`Confirm supplies.\n\nReview ${link} on Friday.`);
    await page.getByText('Confirm supplies.').click();
    await userEvent.keyboard('{End}{Shift>}{Home}{/Shift}');
    expect(window.getSelection()?.toString()).toBe('Confirm supplies.');

    await page.getByText('Budget', { exact: true }).hover();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('textbox', { name: /^Label/ }).fill(label);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.element(page.getByRole('textbox', { name: /^Label/ })).not.toBeInTheDocument();
    await userEvent.keyboard(' now');
    expect(savedText(editor)).toBe(`Confirm supplies.\n\nReview ${saved} now on Friday.`);
  },
);

test('one types on behind a link whose label one has just typed anew, after saving its address', async () => {
  headingsRead.mockReset().mockResolvedValue([]);
  listPages([NOTE, 'Budget.md', 'Travel.md']);
  const { editor } = mountNote('Confirm supplies.\n\nReview [Budget](./Budget.md) on Friday.');
  const saved = () => savedText(editor).replace('Confirm supplies.\n\n', '');
  await page.getByText('Budget', { exact: true }).dblClick();
  await userEvent.keyboard('Plans');
  expect(saved()).toBe('Review [Plans](./Budget.md) on Friday.');

  await page.getByText('Confirm supplies.').hover();
  await page.getByText('Plans', { exact: true }).hover();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('combobox', { name: /^Page/ }).fill('Travel.md');
  await userEvent.tab();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.element(page.getByRole('textbox', { name: /^Label/ })).not.toBeInTheDocument();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard(' now');
  expect(saved()).toBe('Review [Plans](./Travel.md) now on Friday.');
});

test.each([
  ['[[Budget]]', '[[Budget|Travel]]'],
  ['[Budget](./Budget.md)', '[Travel](./Budget.md)'],
  ['![[Budget]]', '![[Budget|Travel]]'],
])('saving %s from the keyboard returns typing to the page behind it', async (link, saved) => {
  headingsRead.mockReset().mockResolvedValue([]);
  listPages([NOTE, 'Budget.md']);
  const { editor } = mountNote(`See ${link} today.`);
  page
    .getByRole(link === '[[Budget]]' ? 'button' : 'link', { name: /Budget/ })
    .element()
    .focus();
  const edit = page.getByRole('button', { name: 'Edit', exact: true });
  await expect.element(edit).toBeVisible();
  await userEvent.keyboard('{Tab}{Tab}');
  await expect.element(edit).toHaveFocus();
  useControlledTime();
  await userEvent.keyboard('{Enter}');
  await page.getByRole('textbox', { name: /^Label/ }).fill('Travel');
  await advanceTime(HOVER_CLOSE_DELAY);
  vi.useRealTimers();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('textbox', { name: /^Label/ })).not.toBeInTheDocument();
  await userEvent.keyboard(' now');
  expect(savedText(editor)).toBe(`See ${saved} now today.`);
});

test.each([
  ['[[Budget]]', 'costs'],
  ['[Budget](./Budget.md)', 'Budgetcosts'],
  ['![[Budget]]', 'Budgetcosts'],
])(
  'typing after Remove on %s leaves the earlier selection and any plain label alone',
  async (link, words) => {
    listPages([NOTE, 'Budget.md']);
    const { editor } = mountNote(`Confirm supplies.\n\nReview ${link} on Friday.`);
    await page.getByText('Confirm supplies.').click();
    await userEvent.keyboard('{End}{Shift>}{Home}{/Shift}');
    expect(window.getSelection()?.toString()).toBe('Confirm supplies.');

    await page.getByText('Budget', { exact: true }).hover();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await userEvent.keyboard('costs');
    expect(savedText(editor)).toBe(`Confirm supplies.\n\nReview ${words} on Friday.`);
  },
);

test.for(
  ['[[Budget]]', '[Budget](./Budget.md)', '![[Budget]]'].flatMap((link) =>
    ['Remove', 'Save'].map((step) => ({ link, step })),
  ),
)(
  'typing after undoing $step goes behind the restored $link, not over an earlier selection',
  async ({ link, step }) => {
    headingsRead.mockReset().mockResolvedValue([]);
    listPages([NOTE, 'Budget.md']);
    const { editor, saved } = openPropertyPage(NOTE, `Confirm supplies.\n\nOrder ${link} today.\n`);
    renderWithI18n(
      <SingleFileModeProvider>
        <InteractionLayerView store={getInteractionLayer(editor).store} />
      </SingleFileModeProvider>,
    );
    await page.getByText('Confirm supplies.').click();
    await userEvent.keyboard('{End}{Shift>}{Home}{/Shift}');
    await page.getByText('Budget', { exact: true }).hover();
    await page
      .getByRole('button', { name: step === 'Remove' ? step : 'Edit', exact: true })
      .click();
    if (step === 'Save') {
      await page.getByRole('textbox', { name: /^Label/ }).fill('Travel plans');
      await page.getByRole('button', { name: step }).click();
      await expect.element(page.getByRole('textbox', { name: /^Label/ })).not.toBeInTheDocument();
    }
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    expect(saved()).not.toContain(link);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta} now');
    expect(saved()).toBe(`Confirm supplies.\n\nOrder ${link} now today.\n`);
  },
);

test.for(['[[Budget]]', '[Budget](./Budget.md)'])(
  'dismissing Edit for %s on the backdrop resumes typing at the old caret',
  async (link) => {
    const { editor } = mountNote(`Confirm supplies.\n\nReview ${link} on Friday.`);
    await page.getByText('Confirm supplies.').click();
    await userEvent.keyboard('{End}');
    await page.getByText('Budget', { exact: true }).hover();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('textbox', { name: /^Label/ }).fill('Travel plans');
    const backdrop = document.querySelector('[data-slot="dialog-overlay"]');
    if (!backdrop) throw new Error('Dialog backdrop missing');
    await userEvent.click(backdrop, { position: { x: 8, y: 8 } });
    await expect.element(page.getByRole('textbox', { name: /^Label/ })).not.toBeInTheDocument();
    await userEvent.keyboard(' Now');
    expect(savedText(editor)).toBe(`Confirm supplies. Now\n\nReview ${link} on Friday.`);
  },
);

test('Undo and Redo of Remove on a wiki link leave typing before and after it alone', async () => {
  const link = '[[Orders|blue tickets]]';
  const { editor, saved } = openPropertyPage(NOTE, `Confirm supplies.\n\nOrder ${link} today.\n`);
  renderWithI18n(
    <SingleFileModeProvider>
      <InteractionLayerView store={getInteractionLayer(editor).store} />
    </SingleFileModeProvider>,
  );

  joinQuickChangesIntoOneUndoStep(editor);
  await page.getByText('Confirm supplies.').click();
  await userEvent.keyboard('{End} Call Jo.');
  const before = `Confirm supplies. Call Jo.\n\nOrder ${link} today.\n`;
  const removed = 'Confirm supplies. Call Jo.\n\nOrder  today.\n';
  expect(saved()).toBe(before);

  await page.getByText('blue tickets').click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  expect(saved()).toBe(removed);
  expect(editor.view.hasFocus()).toBe(true);

  await userEvent.keyboard('tea');
  expect(saved()).toBe(removed.replace('Order  today', 'Order tea today'));
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(saved()).toBe(removed);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(saved()).toBe(before);
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  expect(saved()).toBe(removed);
});

test('while a brain is not open, a toolbar holds Create page, Edit and Remove and says why, then Remove takes its own link, also after someone else wrote above it', async () => {
  const { editor } = mountNote(
    `See ${markdownLink('./launch-plan.md')} and ${wikiLink('launch-plan')} today`,
  );
  const states = [
    [{ phase: 'checking', done: 1, total: 10 }, 'You can edit once this brain has opened.'],
    [
      {
        phase: 'failed',
        failures: [{ file: 'notes/source.md', mismatch: 'stored-copy' }],
        failureCount: 1,
      },
      "This brain couldn't finish opening, so editing is off.",
    ],
  ] as const satisfies readonly (readonly [BrainOpenState, string])[];
  const before = editor.getJSON();

  for (const id of linkIds(editor)) {
    activate(editor, id);
    for (const [state, reason] of states) {
      act(() => setBrainOpenState(state));
      await expect.element(page.getByText(reason)).toBeVisible();
      for (const name of ['Create page', 'Edit', 'Remove']) {
        const control = page.getByRole('button', { name });
        await expect.element(control).toHaveAttribute('aria-disabled', 'true');
        await expect.element(control).toHaveAccessibleDescription(reason);
        await control.click({ force: true });
      }
      expect(page.getByRole('dialog').elements()).toHaveLength(1);
      expect(editor.getJSON()).toEqual(before);
    }
    act(() => setBrainOpenState(BRAIN_OPEN));
  }

  useControlledTime();
  for (const [label, left] of [
    ['launch-plan', 'Above. See [the link](./launch-plan.md) and  today'],
    ['the link', 'Above. Above. See the link and  today'],
  ]) {
    await page.elementLocator(editor.view.dom).getByText(label, { exact: true }).click();
    const remove = page.getByRole('button', { name: 'Remove' });
    await remove.hover();
    await advanceTime(HOVER_CLOSE_DELAY);
    act(() => void editor.commands.insertContentAt(1, 'Above. '));
    await remove.click();
    expect(savedText(editor)).toBe(left);
    expect(getInteractionLayer(editor).getActiveNode()).toBeNull();
  }
});

test('a new label for the last link of a hidden note stays in the note', async () => {
  const { editor } = mountNote('Price. %%see [plan](https://a.test/x)%% end.');
  activate(editor);
  await page.getByRole('button', { name: 'Edit' }).click();

  await page.getByRole('textbox', { name: /^Label/ }).fill('secret plan');
  await page.getByRole('button', { name: 'Save' }).click();

  expect(savedText(editor)).toBe('Price. %%see [secret plan](https://a.test/x)%% end.');
});

test.each([
  ['https://new.example', '[https://old.example](https://new.example)'],
  ['https://old.example', 'https://old.example'],
  ['slack:channel', 'https://old.example'],
])(
  'a bare address given the destination %s in the text toolbar is in the file as %s',
  async (destination, saved) => {
    const { editor } = mountNote('See https://old.example today', { formatting: true });
    act(() => void editor.chain().focus().setTextSelection({ from: 5, to: 24 }).run());

    const formatting = page.getByTestId('bubble-menu-bar');
    await formatting.getByRole('button', { name: 'Insert link' }).click();
    await formatting.getByRole('combobox').fill(destination);
    await userEvent.keyboard('{Enter}');

    expect(savedText(editor)).toBe(`See ${saved} today`);
  },
);

test('the text toolbar leaves out Insert link over part of an HTML address', async () => {
  const text = "See <a\nhref = 'https://garden.example/fern' title='Plant'>Fern</a>";
  const { editor } = mountNote(text, { formatting: true });
  const from = text.indexOf('garden') + 1;
  act(
    () =>
      void editor
        .chain()
        .focus()
        .setTextSelection({ from, to: from + 6 })
        .run(),
  );

  const formatting = page.getByTestId('bubble-menu-bar');
  await expect.element(formatting.getByRole('button', { name: 'Bold' })).toBeVisible();
  expect(formatting.getByRole('button', { name: 'Insert link' }).query()).toBeNull();
});

async function linkWordsInTextToolbar(typed: string): Promise<string> {
  const { editor } = mountNote('See hours today', { formatting: true });
  act(() => void editor.chain().focus().setTextSelection({ from: 5, to: 10 }).run());
  const formatting = page.getByTestId('bubble-menu-bar');
  await formatting.getByRole('button', { name: 'Insert link' }).click();
  const address = formatting.getByRole('combobox');
  await expect.element(address).toHaveFocus();
  await address.fill(typed);
  await userEvent.tab();
  await formatting.getByRole('button', { name: 'Apply link' }).click();
  return savedText(editor);
}

test.each([
  ['garden.example', 'https://garden.example'],
  ['www.garden.example/map.html', 'https://www.garden.example/map.html'],
  ['mail@garden.example', 'mailto:mail@garden.example'],
  ['garden.pl/rosliny', 'https://garden.pl/rosliny'],
  ['garden.sh', 'https://garden.sh'],
  ['garden.com.py', 'https://garden.com.py'],
  ['www.garden.md', 'https://www.garden.md'],
  ['mail@garden.rs', 'mailto:mail@garden.rs'],
  ['water.sh', 'water.sh'],
  ['main.py', 'main.py'],
  ['Plan.MD', 'Plan.MD'],
  ['budget.csv', 'budget.csv'],
  ['photo.png', 'photo.png'],
  ['photo@2x.png', 'photo@2x.png'],
  ['v1.2', 'v1.2'],
  ['notes/plan.md', 'notes/plan.md'],
  ['local.example', 'local.example'],
  ['files.example/map.html', 'files.example/map.html'],
  ['design.example', 'design.example'],
])('the text toolbar saves %s as %s', async (typed, saved) => {
  listPages([NOTE, 'local.example.md'], {
    folders: ['files.example'],
    files: ['design.example', 'water.sh'],
  });
  expect(await linkWordsInTextToolbar(typed)).toBe(`See [hours](${saved}) today`);
});

test.each([
  ['a page whose name only looks alike', NOTE, 'Harbor Example.md'],
  ['a page of that name in another folder', NOTE, 'companies/harbor.example.md'],
  ['a page of that name above the folder of this page', 'notes/plan.md', 'harbor.example.md'],
])('the text toolbar links to a website beside %s', async (_, from, held) => {
  listPages([from, held], { folders: ['companies', 'notes'] });
  window.location.hash = `#/${from}`;
  expect(await linkWordsInTextToolbar('harbor.example')).toBe(
    'See [hours](https://harbor.example) today',
  );
});

test('the text toolbar keeps the path of a page in the same folder', async () => {
  const from = 'notes/plan.md';
  listPages([from, 'notes/harbor.example/handbook.md'], {
    folders: ['notes', 'notes/harbor.example'],
  });
  window.location.hash = `#/${from}`;
  expect(await linkWordsInTextToolbar('harbor.example/handbook')).toBe(
    'See [hours](harbor.example/handbook) today',
  );
});

test('typing goes on behind words that were given an address in the text toolbar', async () => {
  const { editor } = mountNote('See plan today', { formatting: true });
  act(() => void editor.chain().focus().setTextSelection({ from: 5, to: 9 }).run());

  const formatting = page.getByTestId('bubble-menu-bar');
  await formatting.getByRole('button', { name: 'Insert link' }).click();
  await formatting.getByRole('combobox').fill('https://example.com');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard(' now');

  expect(savedText(editor)).toBe('See [plan](https://example.com) now today');
});

describe('Create page in the toolbar of a link', () => {
  test('a missing link on the first line leaves all four actions clickable beside the formatting toolbar', async () => {
    mountNote('[[Fog bank]] and [[Temperature map]]', { formatting: true });
    await page.getByRole('button', { name: 'Wiki link: Fog bank' }).click();
    await expect.element(page.getByRole('button', { name: 'Bold', exact: true })).toBeVisible();

    const card = page.getByRole('dialog', { name: 'Page not found: Fog bank' });
    for (const name of EDITABLE) {
      await card.getByRole('button', { name, exact: true }).click({ trial: true });
    }
    await card.getByRole('button', { name: 'Create page' }).click();
    await expect.poll(() => docPathFromHash(window.location.hash)).toBe('Fog bank.md');
  });

  test('writes the new page address from the note holding the link even after navigation', async () => {
    const source = 'notes/Desk.md';
    listPages([source, NOTE]);
    window.location.hash = `#/${source}`;
    creating.path = 'notes/Board.md';
    const { editor } = mountNote('See [route](Board.md#map) today', { documentPath: source });
    activate(editor);
    const create = page.getByRole('button', { name: 'Create page' });
    await expect.element(create).toBeVisible();
    window.location.hash = NOTE_HASH;
    await create.click();
    await toolbarClosed();

    expect(savedText(editor)).toBe('See [route](./Board.md#map) today');
  });

  test.each([
    { form: 'Markdown', markup: markdownLink('packing-list.md') },
    { form: 'wiki', markup: wikiLink('packing-list') },
  ])(
    'what is typed after Create page on a $form link is in the page once it is up',
    async ({ markup }) => {
      const answer = Promise.withResolvers<void>();
      creating.answer = answer.promise;
      const { editor } = mountNote(`See ${markup} today`);
      activate(editor);
      await page.getByRole('button', { name: 'Create page' }).click();
      await userEvent.keyboard('150 ');
      answer.resolve();
      await toolbarClosed();
      await userEvent.keyboard('rolls');

      expect(openPageOnScreen('packing-list.md').getText()).toBe('150 rolls');
      expect(savedText(editor)).toContain('See ');
      expect(savedText(editor)).not.toContain('rolls');
    },
  );

  describe.each([
    {
      form: 'Markdown',
      markup: markdownLink('packing-list.md'),
      saved: markdownLink('./lists/packing-list.md'),
    },
    {
      form: 'wiki',
      markup: wikiLink('packing-list'),
      saved: '[[lists/packing-list|packing-list]]',
    },
  ])('from a $form link, while the page is being made', ({ markup, saved }) => {
    async function createPageSlowly() {
      const answer = Promise.withResolvers<void>();
      creating.answer = answer.promise;
      creating.path = 'lists/packing-list.md';
      const { editor } = mountNote(`See ${markup} today`);
      editor.commands.setTextSelection(editor.state.doc.content.size);
      activate(editor);
      await page.getByRole('button', { name: 'Create page' }).click();
      const arrive = () => {
        answer.resolve();
        return toolbarClosed();
      };
      return { editor, arrive };
    }

    test('who has gone to another page stays there, and the link leads to the new one', async () => {
      const { editor, arrive } = await createPageSlowly();
      pushRoute('#/rates.md');
      await arrive();

      expect(creating.answered).toBe(true);
      expect(docPathFromHash(window.location.hash)).toBe('rates.md');
      expect(savedText(editor)).toBe(`See ${saved} today`);
    });

    test('who comes back from there later types on where the caret was', async () => {
      const { editor, arrive } = await createPageSlowly();
      pushRoute('#/rates.md');
      await arrive();
      pushRoute(NOTE_HASH);
      editor.commands.focus();
      await expect.poll(() => editor.view.hasFocus()).toBe(true);
      await userEvent.keyboard(' at noon');

      expect(savedText(editor)).toBe(`See ${saved} today at noon`);
    });

    test.each([
      { meanwhile: 'jumped to a section', routes: [`${NOTE_HASH}#hotels`] },
      { meanwhile: 'looked at another page', routes: ['#/rates.md', NOTE_HASH] },
    ])('the new page opens for who has only $meanwhile', async ({ routes }) => {
      const { arrive } = await createPageSlowly();
      for (const route of routes) pushRoute(route);
      await arrive();

      expect(docPathFromHash(window.location.hash)).toBe('lists/packing-list.md');
    });

    test('the new page opens with the words typed for it before one left', async () => {
      const { arrive } = await createPageSlowly();
      await userEvent.keyboard('150 rolls');
      pushRoute('#/rates.md');
      await arrive();

      expect(docPathFromHash(window.location.hash)).toBe('lists/packing-list.md');
      expect(openPageOnScreen('lists/packing-list.md').getText()).toBe('150 rolls');
    });
  });

  test('a section cleared before creating an embedded page stays cleared', async () => {
    const { editor } = mountNote('See ![[Board#Map]] today');
    creating.path = 'Board.md';
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();
    const section = page.getByRole('combobox', { name: /^Section/ });
    await expect.element(section).toHaveValue('Map');
    await section.fill('');
    await page.getByRole('button', { name: 'Save' }).click();
    await toolbarClosed();
    await userEvent.hover(page.getByRole('link', { name: 'Board' }));
    await page.getByRole('button', { name: 'Create page' }).click();
    await toolbarClosed();

    listPages([NOTE, creating.path]);
    expect((await showLinkToolbar(editor)).getAttribute('href')).toBe('#/Board.md');
  });

  test('opens the created page, past any # in its name, and points the link at it, section and all', async () => {
    const { editor } = mountNote(
      `See ${markdownLink('ghost/tokens.md#sizes')} and ${wikiLink('ghost/colors#dark')} today`,
    );
    for (const [index, path] of ['ghost/# 2 - Tokens.md', 'ghost/# 3 - Colors.md'].entries()) {
      creating.path = path;
      activate(editor, linkIds(editor)[index]);
      await page.getByRole('button', { name: 'Create page' }).click();
      await waitFor(() => expect(docPathFromHash(window.location.hash)).toBe(path));
      expect(getInteractionLayer(editor).getActiveNode()).toBeNull();
      const { brainPath } = getBrainScope();
      expect(
        claimArrivalEditorFocus(brainPath, path),
        'the new page gets the keyboard',
      ).not.toBeNull();
    }
    expect(editor.view.dom.querySelector('[data-link]')?.getAttribute('href')).toBe(
      './ghost/%23%202%20-%20Tokens.md#sizes',
    );
    expect(editor.view.dom.querySelector('[data-wiki-link]')?.getAttribute('data-target')).toBe(
      'ghost/# 3 - Colors',
    );
    expect(editor.view.dom.querySelector('[data-wiki-link]')?.getAttribute('data-anchor')).toBe(
      'dark',
    );
  });

  test.for([
    {
      place: 'a brain that is no longer shown',
      leave: () => switchBrainScope({ brainPath: '/other' }),
      shown: NOTE,
    },
    {
      place: 'an editor that became read-only',
      leave: (editor: Editor) => editor.setEditable(false),
      shown: 'Board.md',
    },
    {
      place: 'an editor that is gone',
      leave: (editor: Editor) => editor.destroy(),
      shown: 'Board.md',
    },
  ])('a late answer leaves the link alone in $place', async ({ leave, shown }, { signal }) => {
    const answer = Promise.withResolvers<void>();
    creating.answer = answer.promise;
    const { editor } = mountNote('See [route](Board.md) today');
    const written = editor.getJSON();
    activate(editor);
    await page.getByRole('button', { name: 'Create page' }).click();
    signal.throwIfAborted();
    act(() => void leave(editor));
    answer.resolve();
    await vi.waitFor(() => expect(creating.answered).toBe(true));

    expect(editor.getJSON()).toEqual(written);
    expect(docPathFromHash(window.location.hash)).toBe(shown);
  });

  test.each([
    ['forecast', NOTE, 'forecast.md'],
    ['guides/Guide', 'notes/Source.md', 'guides/Guide.md'],
    ['./Guide', 'notes/Source.md', 'notes/Guide.md'],
    ['../Forecast', 'notes/Source.md', 'Forecast.md'],
  ])('an embed of %s in %s keeps its heading after Create page', async (name, source, created) => {
    listPages([source]);
    window.location.hash = `#/${source}`;
    const { editor } = mountNote(`See ![[${name}#Next week]] today`, { documentPath: source });
    activate(editor);
    await page.getByRole('button', { name: 'Create page' }).click();
    await toolbarClosed();

    listPages([source, created]);
    window.location.hash = `#/${source}`;
    const link = await showLinkToolbar(editor);
    const address = link.getAttribute('href') ?? '';
    expect(docPathFromHash(address)).toBe(created);
    expect(address).toMatch(/#Next%20week$/);
    expect(link.textContent).toContain('#Next week');
    expect(savedText(editor)).toBe(`See ![[${name}#Next week]] today`);
  });

  test('says when the workspace is out of storage', async () => {
    creating.refusal = { kind: 'http', status: 507, outOfStorage: true };
    const { editor } = mountNote(`See ${markdownLink('ghost/tokens.md')} today`);
    activate(editor);

    await page.getByRole('button', { name: 'Create page' }).click();

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        'This workspace is out of storage',
      ]),
    );
  });
});

describe('the edit dialog of a link', () => {
  const dialog = () => page.getByRole('dialog', { name: 'Edit markdown link' });

  function mountNewLink(): Editor {
    const { editor } = mountNote('See today');
    editor.commands.insertContentAt('See '.length + 1, {
      type: 'text',
      text: 'link ',
      marks: [{ type: 'link', attrs: { href: '' } }],
    });
    return editor;
  }

  test('leaving before the toolbar opens does not edit a link in the next brain', async () => {
    switchBrainScope({ brainPath: '/team/a' });
    const first = mountNewLink();
    const id = linkIds(first)[0] ?? '';
    expect(id).not.toBe('');
    setPendingLinkEdit(id);
    cleanup();
    first.destroy();
    liveEditors.delete(first);

    switchBrainScope({ brainPath: '/team/b' });
    const { editor } = mountNote(markdownLink('https://example.com/plan'));
    await showLinkToolbar(editor);
    expect(dialog().query()).toBeNull();
  });

  test('opens for a link that asked for it, and only the first time its toolbar shows', async () => {
    const { editor } = mountNote(`See ${markdownLink('https://example.com/plan')} today`);
    const toolbar = page.getByRole('dialog', { name: 'External link: https://example.com/plan' });
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    await dialog().getByRole('button', { name: 'Cancel' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(editor.getText()).toBe('See the link today');

    await toolbarClosed();
    activate(editor);

    await expect.element(toolbar).toBeVisible();
    expect(dialog().query()).toBeNull();
  });

  test('gives a new link its address, and shows nothing for a new link that did not ask', async () => {
    const editor = mountNewLink();
    activate(editor);
    expect(page.getByRole('dialog').query()).toBeNull();
    await closeToolbar(editor);

    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    await dialog().getByRole('combobox', { name: 'Link target' }).fill('https://example.com');
    await dialog().getByRole('button', { name: 'Save' }).click();

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(editor.getText()).toBe('See link today');
    expect(editor.view.dom.querySelector('[data-link]')?.getAttribute('href')).toBe(
      'https://example.com',
    );
  });

  test.each([
    ['address', 'Link target', 'https://b.example', '[the link](https://b.example)'],
    ['words', /^Label/, 'the plan', '[the plan](https://a.example)'],
  ])('typing goes on behind a link whose %s it changed', async (_what, name, text, saved) => {
    const { editor } = mountNote(`See ${markdownLink('https://a.example')} today`);
    act(() => void editor.commands.setTextSelection('See the'.length));
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);

    await dialog()
      .getByRole(name === 'Link target' ? 'combobox' : 'textbox', { name })
      .fill(text);
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    editor.view.focus();
    await userEvent.keyboard(' now');

    expect(savedText(editor)).toBe(`See ${saved} now today`);
  });

  test.each([
    ['a formula', '[Area $x$ now](https://a.example)'],
    ['a picture', '[A ![Map](map.png) here](https://a.example)'],
    ['an embedded picture', '[See ![[map.png]] here](https://a.example)'],
    ['an unknown tag', '[See <Unregistered /> here](https://a.example)'],
    ['a page name', '[See [[Budget]] now](https://a.example)'],
    ['a hidden note', '[Plan %%draft%% two](https://a.example)'],
  ])('leaves the words of a link alone that hold %s', async (_what, link) => {
    const { editor } = mountNote(`See ${link} today`);
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    const target = dialog().getByRole('combobox', { name: 'Link target' });
    await expect.element(target).toBeVisible();
    expect(
      dialog()
        .getByRole('textbox', { name: /^Label/ })
        .query(),
    ).toBeNull();

    await target.fill('https://b.example');
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();

    expect(savedText(editor)).toBe(`See ${link.replace('a.example', 'b.example')} today`);
    expect(editor.getJSON()).toEqual(mountNote(savedText(editor)).editor.getJSON());
  });

  test('keeps a formula that comes into a link while its dialog is open', async () => {
    const { editor } = mountNote('See [Area now](https://a.example) today');
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    await dialog()
      .getByRole('textbox', { name: /^Label/ })
      .fill('Areas now');
    const { doc, schema, tr } = editor.state;
    const attrs = { formula: 'x', sourceDelimiter: '$' };
    const formula = schema.nodes.mathInline.create(attrs, null, doc.resolve(7).marks());
    editor.view.dispatch(tr.insert(10, formula));
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();

    expect(savedText(editor)).toBe('See [Area $x$now](https://a.example) today');
  });

  test('shows the words of a link over two lines with a space between them', async () => {
    const { editor } = mountNote('See [quarterly\nbudget](https://a.example) today');
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    const label = dialog().getByRole('textbox', { name: /^Label/ });
    await expect.element(label).toHaveValue('quarterly budget');

    await label.fill('quarterly budgets');
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();

    expect(savedText(editor)).toBe('See [quarterly budgets](https://a.example) today');
  });

  test('keeps a link over two lines so when only its address changes', async () => {
    const { editor } = mountNote('See [quarterly\nbudget](https://a.example) today');
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    const target = dialog().getByRole('combobox', { name: 'Link target' });
    await target.fill('https://b.example');
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();

    expect(savedText(editor)).toBe('See [quarterly\nbudget](https://b.example) today');
  });

  test('takes a new link away again on Cancel', async () => {
    const editor = mountNewLink();
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);

    await dialog().getByRole('button', { name: 'Cancel' }).click();

    await waitFor(() => expect(editor.getText()).toBe('See today'));
    expect(getInteractionLayer(editor).getActiveNode()).toBeNull();

    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    await userEvent.keyboard('plan ');
    expect(savedText(editor)).toBe('See plan today');
  });

  test('closes when someone else removes the link, and leaves their text alone', async () => {
    const editor = mountNewLink();
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    await expect.element(dialog()).toBeVisible();

    act(() => {
      editor.commands.setContent('<p>Rewritten</p>');
    });

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(editor.getText()).toBe('Rewritten');
  });

  async function saveDestination(editor: Editor, destination?: string): Promise<string> {
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    if (destination) {
      await dialog().getByRole('combobox').first().fill(destination);
      await userEvent.tab();
    }
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    await new Promise(requestAnimationFrame);
    await closeToolbar(editor);
    return savedText(editor);
  }

  test.each([{ loading: true }, { error: 'offline' }, { savedListing: true }])(
    'does not infer a website from a page name without a current listing (%j)',
    async (state) => {
      listed.pageList = pageListDouble(state);
      const { editor } = mountNote('See [hours](./visits.md) today');
      setPendingLinkEdit(linkIds(editor)[0] ?? '');
      activate(editor);
      await dialog().getByRole('combobox').first().fill('garden.example');
      await userEvent.keyboard('{Enter}');
      expect(savedText(editor)).toBe('See [hours](./garden.example) today');
    },
  );

  test.each([
    ['draft', 'notes/Map.md', 'Stops', 'draft', '![[notes/Map.md#Stops]]'],
    ['draft#Stops|Trip', 'notes/Map.mdx', '', 'Trip', '![[notes/Map.mdx|Trip]]'],
    ['draft#Stops', 'draft.md', 'Times', 'Schedule', '![[draft#Times|Schedule]]'],
    ['draft#Stops|Trip', 'draft.md', '', '', '![[draft]]'],
  ])(
    'edits the embed %s to %s with section "%s" and label "%s"',
    async (before, path, section, label, after) => {
      listPages([NOTE, 'draft.md', 'notes/Map.md', 'notes/Map.mdx']);
      headingsRead.mockReset().mockResolvedValue([]);
      const { editor } = mountNote(`See ![[${before}]] today`);
      const textAfterCursor = () => {
        const { doc, selection } = editor.state;
        return doc.textBetween(selection.to, doc.content.size);
      };
      editor.commands.setTextSelection(editor.state.doc.content.size - 1 - 'ay'.length);
      expect(textAfterCursor()).toBe('ay');
      activate(editor);
      await page.getByRole('button', { name: 'Edit' }).click();
      await dialog().getByRole('combobox', { name: 'Page' }).fill(path);
      await userEvent.tab();
      await dialog()
        .getByRole('combobox', { name: /^Section/ })
        .fill(section);
      await dialog()
        .getByRole('textbox', { name: /^Label/ })
        .fill(label);
      await dialog().getByRole('button', { name: 'Save' }).click();
      expect(savedText(editor)).toBe(`See ${after} today`);
      expect(editor.state.selection.empty).toBe(true);
      expect(textAfterCursor()).toBe(' today');
    },
  );

  test.each([
    ['notes/Board.md', '![[notes/Board]]', 'notes/Board.md'],
    ['Board.md', '![[/Board]]', 'Board.md'],
    ['projects/Board.md', '![[projects/Board.md]]', 'projects/Board.md'],
  ])(
    'an embed pointed at the missing page %s saves %s, and Create page makes %s',
    async (typed, saved, created) => {
      const documentPath = 'notes/Desk.md';
      listPages([documentPath], { folders: ['notes', 'projects', 'projects/Board'] });
      const { editor } = mountNote('See ![[draft]] today', { documentPath });
      expect(await saveDestination(editor, typed)).toBe(`See ${saved} today`);

      await userEvent.hover(page.getByRole('link', { name: saved.slice(3, -2) }));
      await page.getByRole('button', { name: 'Create page' }).click();
      await toolbarClosed();
      expect(docPathFromHash(window.location.hash)).toBe(created);
    },
  );

  test.each([
    ['![[Why? Part 2#Next week]]', undefined, '![[Why? Part 2#Next week]]'],
    ['![[draft]]', 'Why? Part 2', '![[/Why? Part 2]]'],
  ])(
    'Create page for %s, pointed at %s, gives the reason the name is refused',
    async (before, typed, saved) => {
      const documentPath = 'notes/Desk.md';
      listPages([documentPath, 'notes/Why.md']);
      const { editor } = mountNote(`See ${before} today`, { documentPath });
      if (typed) await saveDestination(editor, typed);
      expect(savedText(editor)).toBe(`See ${saved} today`);
      await userEvent.hover(page.getByRole('link', { name: saved.slice(3, -2) }));
      await page.getByRole('button', { name: 'Create page' }).click();

      await waitFor(() =>
        expect(shownNotices().map(({ title }) => title)).toEqual([
          'Invalid path component "Why? Part 2.md". Remove any of < > : " \\ | ? * from the name.',
        ]),
      );
      expect(savedText(editor)).toBe(`See ${saved} today`);
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test.each(['projects/Board', 'Why? Part 2'])(
    'a new label leaves the missing page %s of an embed as it was',
    async (target) => {
      const documentPath = 'notes/Desk.md';
      listPages([documentPath, 'notes/Why.md']);
      const { editor } = mountNote(`See ![[${target}]] today`, { documentPath });
      activate(editor);
      await page.getByRole('button', { name: 'Edit' }).click();
      await dialog()
        .getByRole('textbox', { name: /^Label/ })
        .fill('New');
      await dialog().getByRole('button', { name: 'Save' }).click();
      expect(savedText(editor)).toBe(`See ![[${target}|New]] today`);
    },
  );

  test('a partly bold label gets its new page as a whole, and its new words', async () => {
    listPages([NOTE, 'draft.md', 'notes/Map.md']);
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See ![[draft|Trip]] today');
    editor.chain().setTextSelection({ from: 7, to: 9 }).toggleBold().run();
    await saveDestination(editor, 'notes/Map.md');
    const targets: unknown[] = [];
    editor.state.doc.descendants(({ marks }) => {
      for (const { type, attrs } of marks) if (type.name === 'link') targets.push(attrs.target);
    });
    expect(targets).toEqual(['notes/Map', 'notes/Map']);

    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    const label = dialog().getByRole('textbox', { name: /^Label/ });
    await expect.element(label).toHaveValue('Trip');
    await label.fill('Train');
    await dialog().getByRole('button', { name: 'Save' }).click();
    expect(savedText(editor)).toBe('See ![[notes/Map|Train]] today');
  });

  test('an embed that becomes an ordinary link keeps its section', async () => {
    listPages([NOTE, 'Guide.md']);
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See ![[Guide#Code %41|Trip]] today');
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();
    await dialog()
      .getByRole('textbox', { name: /^Label/ })
      .fill('Trip [map]');
    await dialog().getByRole('button', { name: 'Save' }).click();
    expect(savedText(editor)).toBe('See [Trip \\[map\\]](./Guide.md#Code%20%2541) today');
  });

  test('picking the root page keeps it distinct from the page beside this note', async () => {
    const documentPath = 'notes/Desk.md';
    listPages([documentPath, 'Guide.md', 'notes/Guide.md']);
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See ![[draft]] today', { documentPath });
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();
    await dialog().getByRole('combobox', { name: 'Page' }).fill('Guide.md');
    await userEvent.tab();
    await dialog().getByRole('button', { name: 'Save' }).click();
    await toolbarClosed();
    expect((await showLinkToolbar(editor)).getAttribute('href')).toBe('#/Guide.md');
  });

  test('a label edited while the dialog is open survives conversion to a web link', async () => {
    const { editor } = mountNote('See ![[draft|Trip]] today');
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();
    await dialog().getByRole('combobox').first().fill('https://garden.example');
    editor.view.dispatch(editor.state.tr.insertText('ail tr', 7));
    await dialog().getByRole('button', { name: 'Save' }).click();
    expect(savedText(editor)).toBe('See [Trail trip](https://garden.example) today');
  });

  test.each([
    ['https://garden.example', 'https://garden.example'],
    ['#hours', '#hours'],
    ['C# notes.md', './C%23%20notes.md'],
    ['logo.png.md', './logo.png.md'],
  ])('saves %s in place of an embed that cannot hold it', async (typed, address) => {
    listPages([NOTE, 'C# notes.md', 'logo.png.md']);
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See ![[draft|Trip]] today');
    expect(await saveDestination(editor, typed)).toBe(`See [Trip](${address}) today`);
  });

  test.each(['![[Guide#Code %41]]', '[Guide](Guide.md#Code%20A)'])(
    'saving %s unchanged leaves no edit to undo',
    async (link) => {
      listPages([NOTE, 'Guide.md']);
      headingsRead.mockReset().mockResolvedValue([]);
      const { editor } = mountNote(`See ${link} today`);
      const edits = vi.fn();
      editor.on('transaction', ({ transaction }) => {
        if (transaction.docChanged) edits();
      });

      await saveDestination(editor);

      expect(edits).not.toHaveBeenCalled();
      const { doc, selection } = editor.state;
      expect(doc.textBetween(selection.from, doc.content.size)).toBe(' today');
    },
  );

  test.each([
    ['**[Old](/Guide.md?view=print "Map")**', 'New', '', '**[New](/Guide.md?view=print "Map")**'],
    ['[Old](/Guide.md?view=print)', 'New', 'Guide.md ', '[New](/Guide.md?view=print)'],
    ['[Old](</Guide.md?view=print# Dig>)', 'New', '', '[New](</Guide.md?view=print# Dig>)'],
    ['[Old](<My guide.md>)', 'New', '', '[New](<My guide.md>)'],
    ["~~[Old](https://a.example 'Map')~~", 'New', '', "~~[New](https://a.example 'Map')~~"],
    ['**[Old](Guide.md "Map")**', 'New', 'notes/Map.md', '**[New](./notes/Map.md "Map")**'],
    ['[**Old** text](Guide.md)', 'New', '', '**[New](Guide.md)**'],
    ['[\\*Old\\*](Guide.md)', 'New (draft)', '', '[New (draft)](Guide.md)'],
    [
      '[https://a.example](https://a.example)',
      'https://b.example',
      '',
      '[https://b.example](https://a.example)',
    ],
  ])(
    '%s with the label "%s" and the destination "%s" stays as it was otherwise',
    async (before, label, destination, after) => {
      listPages([NOTE, 'Guide.md', 'My guide.md', 'notes/Map.md']);
      headingsRead.mockReset().mockResolvedValue([]);
      const { editor } = mountNote(`See ${before} today`);
      setPendingLinkEdit(linkIds(editor)[0] ?? '');
      activate(editor);
      if (destination) {
        await dialog().getByRole('combobox').first().fill(destination);
        await userEvent.tab();
      }
      await dialog()
        .getByRole('textbox', { name: /^Label/ })
        .fill(label);
      await dialog().getByRole('button', { name: 'Save' }).click();
      expect(savedText(editor)).toBe(`See ${after} today`);
    },
  );

  test('a comment on a link stays on its new label', async () => {
    const { editor } = mountNote('See [Old](https://a.example) today');
    editor.chain().setTextSelection({ from: 5, to: 8 }).setCommentThread('route').run();
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    await dialog()
      .getByRole('textbox', { name: /^Label/ })
      .fill('New');
    await dialog().getByRole('button', { name: 'Save' }).click();

    const commented: string[] = [];
    editor.state.doc.descendants(({ marks, text = '' }) => {
      if (marks.some(({ attrs }) => attrs.threadId === 'route')) commented.push(text);
    });
    expect(commented).toEqual(['New']);
  });

  test('marks the section of an encoded address, and a new label leaves the address as it is', async () => {
    listPages([NOTE, 'Guide.md']);
    headingsRead
      .mockReset()
      .mockResolvedValue([{ level: 2, text: 'Costs|Budget', slug: 'costsbudget' }]);
    const { editor } = mountNote('See [fuel](./Guide.md#Costs%7CBudget) today');
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);
    const section = dialog().getByRole('combobox', { name: /^Section/ });
    const current = page.getByRole('option', { name: /^Costs\|Budget/ });
    await section.click();
    await expect.element(current).toHaveAttribute('aria-current', 'true');
    await section.fill('');
    await section.fill('Costs%7CBudget');
    await expect.element(current).toHaveAttribute('aria-current', 'true');
    await userEvent.keyboard('{Escape}');
    await dialog()
      .getByRole('textbox', { name: /^Label/ })
      .fill('costs');
    await dialog().getByRole('button', { name: 'Save' }).click();

    expect(savedText(editor)).toBe('See [costs](./Guide.md#Costs%7CBudget) today');
  });

  test('a wiki link needs a page name only when it has no heading', async () => {
    const { editor } = mountNote('See [[#Early trains]] today');
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit wiki link' });
    const section = edit.getByRole('combobox', { name: /^Section/ });
    const save = edit.getByRole('button', { name: 'Save' });
    await expect.element(section).toHaveValue('Early trains');
    await section.fill('');
    await expect.element(save).toBeDisabled();
    for (const unusable of ['^block', 'Plan [draft]', 'A | B']) {
      await section.fill(unusable);
      await expect.element(save).toBeDisabled();
    }
    await section.fill('Last train');
    const label = edit.getByRole('textbox', { name: /^Label/ });
    await label.fill('next]] (draft)');
    await expect.element(save).toBeDisabled();
    await label.fill('');
    await save.click();
    expect(savedText(editor)).toBe('See [[#Last train]] today');
  });

  test('shows the heading of an embedded note as it is written', async () => {
    listPages([NOTE, 'notes/roadmap.md'], { folders: ['notes'] });
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See ![[roadmap#Next steps]] today');
    setPendingLinkEdit(linkIds(editor)[0] ?? '');
    activate(editor);

    await expect
      .element(dialog().getByRole('combobox', { name: /^Section/ }))
      .toHaveValue('Next steps');
    await dialog().getByRole('button', { name: 'Save' }).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    await closeToolbar(editor);
    const link = await showLinkToolbar(editor);
    expect(link.getAttribute('href')).toBe('#/notes/roadmap.md#Next%20steps');
    expect(link.textContent).toContain('#Next steps');
    expect(savedText(editor)).toBe('See ![[roadmap#Next steps]] today');
  });

  test('replaces a page and its section with a web address', async () => {
    const { editor } = mountNote('See [hours](./visits.md#times) today');
    expect(await saveDestination(editor, 'garden.example/calendar.pdf?year=2026')).toBe(
      'See [hours](https://garden.example/calendar.pdf?year=2026) today',
    );
  });

  test('keeps the name of a page that is found by a similar name', async () => {
    listPages([NOTE, 'Harbor Example.md']);
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See [hours](./visits.md) today');
    expect(await saveDestination(editor, 'harbor.example')).toBe(
      'See [hours](./Harbor%20Example.md) today',
    );
  });

  test.each([
    ['visits@garden.example', 'mailto:visits@garden.example'],
    ['garden.example/calendar#week', 'https://garden.example/calendar#week'],
    ['plans', 'plans#times'],
    ['harbor.example', 'harbor.example#times'],
  ])('a wiki link to a section given the target %s saves %s', async (typed, saved) => {
    listPages([NOTE, 'Harbor Example.md']);
    headingsRead.mockReset().mockResolvedValue([]);
    const { editor } = mountNote('See [[visits#times|hours]] today');
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('combobox', { name: /^Page/ }).fill(typed);
    await page.getByRole('button', { name: 'Save' }).click();
    expect(savedText(editor)).toBe(`See [[${saved}|hours]] today`);
  });

  test.each([
    ['https://old.example', 'https://new.example/plan', 'https://new.example/plan'],
    ['https://old.example', 'mailto:new@b.example', 'mailto:new@b.example'],
    ['https://old.example', 'guides/install', './guides/install'],
    ['old@b.example', 'mailto:new@b.example', 'mailto:new@b.example'],
  ])('a bare %s given the destination %s keeps it in the file', async (words, typed, saved) => {
    const { editor } = mountNote(`See ${words} today`);
    const before = editor.view.dom.querySelector('[data-link]')?.getAttribute('href') ?? '';

    expect(await saveDestination(editor, typed)).toBe(`See [${words}](${saved}) today`);
    expect(await saveDestination(editor, before)).toBe(`See [${words}](${before}) today`);
  });

  test.each([
    ['https://old.example', ''],
    ['www.old.example', ''],
    ['old@b.example', ''],
    ['https://old.example', 'the site '],
  ])(
    'a bare %s stays bare, and "%s" typed at its start stays plain, while its destination is not changed',
    async (address, typed) => {
      const { editor } = mountNote(`See ${address} today`);
      act(() => void editor.chain().focus().setTextSelection(5).run());
      await expect.poll(() => editor.view.hasFocus()).toBe(true);
      if (typed) await userEvent.keyboard(typed);

      expect(await saveDestination(editor)).toBe(`See ${typed}${address} today`);
    },
  );

  test('saves a new label and a typed section, says when the headings of the page could not be loaded, and says nothing when there are none', async () => {
    listPages([NOTE, 'guides/install.md'], { folders: ['guides'] });
    const { editor } = mountNote(
      `See ${markdownLink('guides/install.md')} and ${wikiLink('guides/install')} today`,
    );
    const failure = "Couldn't load headings.";
    const edit = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('button', { name: 'Save' }) });

    const [toPage, toWikiPage] = linkIds(editor);
    for (const { id, headings } of [
      { id: toWikiPage, headings: 'unavailable' },
      { id: toWikiPage, headings: 'none' },
      { id: toPage, headings: 'unavailable' },
    ]) {
      headingsRead.mockReset().mockImplementation(async () => {
        if (headings === 'none') return [];
        throw new Error('offline');
      });
      activate(editor, id);
      await page.getByRole('button', { name: 'Edit' }).click();
      const section = edit.getByRole('combobox', { name: /^Section/ });
      await expect.element(section).toBeVisible();
      await waitFor(() => expect(headingsRead).toHaveBeenCalled());
      await act(async () => void (await headingsRead.mock.results[0]?.value?.catch(() => {})));
      if (headings === 'none') {
        expect(edit.getByText(failure).query()).toBeNull();
      } else {
        await expect.element(edit.getByText(failure)).toBeVisible();
        await expect.element(section).toHaveAccessibleDescription(failure);
        await section.fill('usage');
        await edit.getByRole('textbox', { name: /^Label/ }).fill('Setup');
      }
      await edit.getByRole('button', { name: headings === 'none' ? 'Cancel' : 'Save' }).click();
      await expect.element(edit).not.toBeInTheDocument();
      await toolbarClosed();
    }
    expect(savedText(editor)).toBe(
      'See [Setup](./guides/install.md#usage) and [[guides/install#usage|Setup]] today',
    );
    await expect
      .element(page.getByRole('button', { name: 'Wiki link: Setup', exact: true }))
      .toHaveAccessibleDescription('guides/install#usage');
  });

  test('offers files beside pages, saves the page and the heading that were picked, and Enter takes the heading typed whole', async () => {
    listPages([NOTE, 'packing-list.md', 'guides/install.md'], {
      folders: ['guides'],
      files: ['guides/plan.pdf'],
    });
    headingsRead.mockReset().mockResolvedValue([
      { level: 2, text: 'Advanced set up', slug: 'advanced-set-up' },
      { level: 2, text: 'Set up', slug: 'set-up' },
    ]);
    const { editor } = mountNote(`See ${wikiLink('packing-list|Supplies')} today`);
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();

    const linked = page.getByRole('combobox', { name: /^Page/ });
    await linked.fill('plan');
    await expect.element(page.getByRole('option', { name: /plan\.pdf/ })).toBeVisible();
    await linked.fill('install');
    await page.getByRole('option', { name: /install/ }).click();

    const section = page.getByRole('combobox', { name: /^Section/ });
    await section.fill('Set up');
    await expect.element(page.getByRole('option', { name: /^Advanced set up/ })).toBeVisible();
    await userEvent.keyboard('{Enter}');
    await expect.element(section).toHaveValue('set-up');
    await section.fill('advanced');
    await page.getByRole('option', { name: /^Advanced set up/ }).click();
    await page.getByRole('button', { name: 'Save' }).click();

    await toolbarClosed();
    expect(savedText(editor)).toBe('See [[guides/install#advanced-set-up|Supplies]] today');
  });

  test('a section picked by the words of its heading is saved by them', async () => {
    listPages([NOTE, 'packing-list.md']);
    headingsRead.mockReset().mockResolvedValue([
      { level: 2, text: 'Cabin %%ask Ana%%', slug: 'cabin-ask-ana' },
      { level: 2, text: 'Tide %%late%%', slug: 'tide-late' },
      { level: 2, text: 'Tide', slug: 'tide' },
    ]);
    const { editor } = mountNote(`See ${wikiLink('packing-list')} today`);
    for (const { typed, row, saved } of [
      { typed: 'cabin', row: 'Cabin', saved: '[[packing-list#cabin]]' },
      {
        typed: 'tide-late',
        row: 'Tide %%late%%',
        saved: '[[packing-list#tide-late|packing-list#Tide]]',
      },
    ]) {
      activate(editor);
      await page.getByRole('button', { name: 'Edit' }).click();
      await page.getByRole('combobox', { name: /^Section/ }).fill(typed);
      const option = page.getByRole('option');
      await expect.element(option).toMatchTextContent(row);
      await expect.element(option).not.toMatchTextContent(/ask/);
      await option.click();
      await page.getByRole('button', { name: 'Save' }).click();
      await toolbarClosed();
      expect(savedText(editor)).toBe(`See ${saved} today`);
    }
  });

  test('offers the page a wiki link names with a space after its colon', async () => {
    listPages([NOTE, 're: invoice.md']);
    const { editor } = mountNote(`See ${wikiLink('packing-list')} today`);
    activate(editor);
    await page.getByRole('button', { name: 'Edit' }).click();

    await page.getByRole('combobox', { name: /^Page/ }).fill('re: inv');

    await expect.element(page.getByRole('option', { name: /re: invoice/ })).toBeVisible();
  });
});
