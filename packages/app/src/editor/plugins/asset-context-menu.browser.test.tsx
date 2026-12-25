import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { LoneFileLinkRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { subscribeToFilesSectionReveal } from '@/components/files-section-reveal-store';
import { PageListProvider } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  type DesktopCloudHost,
  type DesktopCloudHostOptions,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { syncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createBareHtmlImageDecoration } from '../extensions/bare-html-image-decoration';
import { setEditorPath } from '../extensions/doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from '../extensions/shared';
import { InteractionLayerView } from '../interaction-layer';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';

const PAGE = 'notes/readme.md';
const LINKED_PAGE = 'guides/install.md';
const PLAN = { path: 'notes/what? c#.png', encoded: 'notes%2Fwhat%3F%20c%23.png' };
const CLOUD_BRAIN = '11111111-2222-3333-4444-555555555555';

const MARKDOWN = `Plain text.

See [[guides/install]] for setup, or [[install]], or [[missing page]].

![Plan](./what%3F%20c%23.png)

![[meeting.pdf]]
`;

const EVERY_KIND = `${MARKDOWN}
Inline ![Photo](./photo.png) picture.

![[diagram.png]]

<img src="/notes/uploads/screenshot.png" alt="Screenshot" />

<File src="./q3%20report.pdf" name="Q3 report" />

Inline <img src="./inline chart.png" alt="Inline chart" /> and <File src="/notes/specs/brief.pdf" name="Brief" /> parts.

Referenced ![Ref chart][chart] picture.

Sized <img src="./charts/sized photo.png" alt="Sized photo" width="200"> picture.

[chart]: ./charts/ref%20chart.png
`;

const FILE_ITEMS = ['Open in new tab', 'Copy link', 'Copy relative path', 'Show in sidebar'];
const SYNCED_ITEMS = ['Reveal in Finder', 'Open in default app'];
const LINKED_FILE = { kind: 'document', documentPath: LINKED_PAGE };

afterEach(() => {
  toast.clearAll();
  __resetPageListCacheForTests();
  switchBrainScope({ brainPath: null });
  window.history.replaceState(null, '', '/');
  setBrainRuntime(false);
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function listFiles(textFiles: readonly string[] = []): void {
  const pages = new Set([PAGE, LINKED_PAGE, ...textFiles]);
  setPageListCache({
    pages,
    folderPaths: new Set(['guides', 'notes']),
    pageExtensions: new Map(textFiles.map((path) => [path, ''])),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
}

function Page({ markdown, onEditor }: { markdown: string; onEditor: (editor: Editor) => void }) {
  const extensions = scopeExtensionsToDocument(sharedExtensions, PAGE);
  const editor = useEditor({
    extensions: [...extensions, createBareHtmlImageDecoration(PAGE)],
    immediatelyRender: true,
    onCreate: ({ editor: created }) => {
      setEditorPath(created, PAGE);
      created.commands.setContent(
        new MarkdownManager({ extensions }).parse(markdown, {
          sourcePath: PAGE,
          resolveEmbed: (target: string) => `assets/${target}`,
          resolveSize: () => 12_345,
        }),
      );
      onEditor(created);
    },
  });
  return (
    <>
      <EditorContent editor={editor} />
      <button type="button">After the page</button>
      <InteractionLayerView store={getInteractionLayer(editor).store} />
      <BaseToaster />
    </>
  );
}

interface OpenPage {
  readonly editor: Editor;
  readonly find: (selector: string) => HTMLElement;
}

async function openPage(
  markdown = MARKDOWN,
  within = (children: ReactElement) => children,
): Promise<OpenPage> {
  const ready = Promise.withResolvers<Editor>();
  renderWithI18n(
    within(
      <PageListProvider enabled={false}>
        <Page markdown={markdown} onEditor={ready.resolve} />
      </PageListProvider>,
    ),
  );
  const editor = await ready.promise;
  const find = (selector: string) =>
    editor.view.dom.querySelector<HTMLElement>(selector) ??
    expect.unreachable(`${selector} is not on the page`);
  await vi.waitFor(() => find(PICTURE));
  return { editor, find };
}

const LINK = '[data-wiki-link][data-target="guides/install"]';
const SHORT_LINK = '[data-wiki-link][data-target="install"]';
const PICTURE = 'img[alt="Plan"]';
const ATTACHED = 'a.ok-file-attachment .ok-file-name';

function syncedCloudWindow(options: Partial<DesktopCloudHostOptions> = {}): DesktopCloudHost {
  const host = installDesktopCloudHost({
    bound: true,
    agent: 'running',
    platform: 'darwin',
    cloudServer: location.origin,
    endpoint: answerAsAnEmptyCloudBrain(
      createLocalEndpointStandIn(),
      (path) => `${PIXEL_PNG}#${encodeURI(path)}`,
    ),
    ...options,
  });
  setBrainRuntime(true);
  listFiles();
  onTestFinished(() => {
    host.uninstall();
  });
  return host;
}

async function openSyncedPage(markdown?: string) {
  const host = syncedCloudWindow();
  const opened = await openPage(markdown);
  await expect.poll(syncedFolderActive).toBe(true);
  return { host, ...opened };
}

function cloudBrowser(): void {
  readsAs({ singleFile: false });
  window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN}/`);
  setBrainRuntime(true);
  listFiles();
}

function readsAs({ singleFile }: { singleFile: boolean }): void {
  stubApiRoutes({
    '/v1/brains/local/bootstrap': () =>
      Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile }),
  });
  switchBrainScope(getBrainScope());
}

function rightClick(
  element: Element,
  at: Pick<MouseEventInit, 'clientX' | 'clientY'> = {},
): 'our menu' | "the browser's menu" {
  const kept = element.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, ...at }),
  );
  return kept ? "the browser's menu" : 'our menu';
}

const menus = page.getByRole('menu');

function menuItems(): string[] {
  return page
    .getByRole('menuitem')
    .elements()
    .map((item) => item.textContent);
}

async function choose(name: string): Promise<void> {
  const item = page.getByRole('menuitem', { name, exact: true });
  await expect.element(item).toBeVisible();
  await expect.element(menus).toHaveFocus();
  (item.element() as HTMLElement).click();
  await expect.element(menus).not.toBeInTheDocument();
}

describe('what a right-click is about', () => {
  function windowWithNativeMenus(answer: () => string | undefined = () => undefined) {
    const asked: unknown[] = [];
    const opened: LoneFileLinkRequest[] = [];
    vi.stubGlobal('okDesktop', {
      windowKind: 'main',
      shell: {
        showAssetMenu: async (file: unknown) => {
          asked.push(file);
          return answer();
        },
      },
      loneFile: {
        openLink: async (request: LoneFileLinkRequest) => {
          opened.push(request);
          return 'opened';
        },
      },
    });
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:54321',
      name: 'Team Wiki',
      folder: '/Users/me/team-wiki',
    });
    listFiles();
    return { asked, opened };
  }

  test('each kind of picture, file and link is the file it stands for, and the rest of the page keeps the menu of the browser', async () => {
    const { asked } = windowWithNativeMenus();
    const { editor, find } = await openPage(EVERY_KIND);
    const files = Array.from(editor.view.dom.querySelectorAll(ATTACHED));
    const fileCalled = (name: string) =>
      files.find((file) => file.textContent === name) ?? expect.unreachable(`no file ${name}`);
    const parts: readonly [Element, string | null, ('image' | 'asset' | 'wiki-link')?][] = [
      [find('img[alt="Photo"]'), 'notes/photo.png', 'image'],
      [find(PICTURE), PLAN.path, 'image'],
      [find('img[alt="diagram.png"]'), 'assets/diagram.png', 'image'],
      [find('img[alt="Screenshot"]'), 'notes/uploads/screenshot.png', 'image'],
      [fileCalled('meeting.pdf'), 'assets/meeting.pdf', 'asset'],
      [fileCalled('Q3 report'), 'notes/q3 report.pdf', 'asset'],
      [find('img[alt="Inline chart"]'), 'notes/inline chart.png', 'image'],
      [fileCalled('Brief'), 'notes/specs/brief.pdf', 'asset'],
      [find('img[alt="Ref chart"]'), 'notes/charts/ref chart.png', 'image'],
      [find('img[alt="Sized photo"]'), 'notes/charts/sized photo.png', 'image'],
      [find(LINK), LINKED_PAGE, 'wiki-link'],
      [find('[data-component-name="CommonMarkImage"] [data-jsx-gear]'), null],
      [find('p'), null],
    ];

    expect(parts.map(([part]) => rightClick(part))).toEqual(
      parts.map(([, path]) => (path === null ? "the browser's menu" : 'our menu')),
    );
    expect(asked).toEqual(
      parts.flatMap(([, relPath, kind]) =>
        relPath === null
          ? []
          : [
              {
                relPath,
                kind,
                title: kind === 'wiki-link' ? 'guides/install' : relPath.split('/').at(-1),
              },
            ],
      ),
    );
    await expect.element(menus).not.toBeInTheDocument();
  });

  test('Open in default app, chosen in the menu of the system, opens that file, and closing the menu opens nothing', async () => {
    let chosen: string | undefined = 'open-linked-file';
    const { opened } = windowWithNativeMenus(() => chosen);
    const { find } = await openPage();

    rightClick(find(PICTURE));
    rightClick(find('[data-wiki-link][data-target="missing page"]'));
    chosen = undefined;
    rightClick(find(ATTACHED));

    await expect
      .poll(() => opened)
      .toEqual([
        { text: 'notes/what%3F%20c%23.png', kind: 'markdown' },
        { text: 'missing page', kind: 'wiki' },
      ]);
  });
});

describe('what the menu of a file offers', () => {
  const SHARED_ALONE: FileAccess = {
    kind: 'file',
    workspaceId: 'review-team',
    brainId: CLOUD_BRAIN,
    documentId: '22222222-2222-4333-8444-555555555555',
    path: storedDocumentPath(PAGE),
    documentPath: PAGE,
    docExt: '.md',
    principalId: 'guest',
    capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
      .capabilities,
  };

  function singleFileInTheBrowser(): void {
    readsAs({ singleFile: true });
    listFiles();
  }

  function noteWindow(): void {
    syncedCloudWindow({ bound: false });
    Object.assign(window.okDesktop ?? {}, { windowKind: 'note' });
  }

  test.each<{
    where: string;
    enter: () => void;
    access?: FileAccess;
    offers: readonly string[];
  }>([
    { where: 'a brain in the browser', enter: cloudBrowser, offers: FILE_ITEMS },
    {
      where: 'a page shared on its own',
      enter: () => syncedCloudWindow({ bound: false }),
      access: SHARED_ALONE,
      offers: ['Copy relative path'],
    },
    {
      where: 'a single file in the browser',
      enter: singleFileInTheBrowser,
      offers: ['Copy link', 'Copy relative path'],
    },
    {
      where: 'a note window, which has no sidebar',
      enter: noteWindow,
      offers: ['Open in new tab', 'Copy link', 'Copy relative path'],
    },
    {
      where: 'a window on a Mac whose folder syncs',
      enter: syncedCloudWindow,
      offers: [...FILE_ITEMS, ...SYNCED_ITEMS],
    },
    {
      where: 'a window on Windows whose folder syncs',
      enter: () => syncedCloudWindow({ platform: 'win32' }),
      offers: [...FILE_ITEMS, 'Reveal in File Explorer', 'Open in default app'],
    },
    {
      where: 'a window on Linux whose folder syncs',
      enter: () => syncedCloudWindow({ platform: 'linux' }),
      offers: [...FILE_ITEMS, 'Open containing folder', 'Open in default app'],
    },
    {
      where: 'a window whose folder does not sync',
      enter: () => syncedCloudWindow({ agent: 'could-not-start' }),
      offers: FILE_ITEMS,
    },
  ])('in $where', async ({ enter, access = null, offers }) => {
    enter();
    const { find } = await openPage(MARKDOWN, (children) => (
      <FileAccessContext value={access}>
        <SingleFileModeProvider>{children}</SingleFileModeProvider>
      </FileAccessContext>
    ));

    expect(rightClick(find(PICTURE))).toBe('our menu');

    await expect.element(page.getByRole('menu', { name: 'what? c#.png' })).toBeVisible();
    await expect.poll(menuItems).toEqual(offers);
  });

  test('all of it in view in the corner of the window, each name on one line', async () => {
    cloudBrowser();
    const { find } = await openPage();
    const corner = { clientX: window.innerWidth - 12, clientY: window.innerHeight - 12 };

    rightClick(find(PICTURE), corner);

    await expect.element(menus).toBeVisible();
    const menu = menus.element();
    await Promise.all(menu.getAnimations({ subtree: true }).map(({ finished }) => finished));
    const box = menu.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    expect(box.bottom).toBeLessThanOrEqual(corner.clientY);
    const texts = document.createTreeWalker(menu, NodeFilter.SHOW_TEXT);
    const label = document.createRange();
    while (texts.nextNode()) {
      label.selectNodeContents(texts.currentNode);
      expect(label.getClientRects(), `${label} is on one line`).toHaveLength(1);
    }
  });
});

describe('what the menu of a file does', () => {
  test('copying takes the path or the address during the click itself, and says whether it worked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    cloudBrowser();
    const { find } = await openPage();
    const copyWith = async (name: string) => {
      rightClick(find(PICTURE));
      const item = page.getByRole('menuitem', { name });
      await expect.element(item).toBeVisible();
      copied.mockClear();
      (item.element() as HTMLElement).click();
      const duringTheClick = copied.mock.calls.flat();
      await expect.element(menus).not.toBeInTheDocument();
      return duringTheClick;
    };
    const address = `${location.origin}/v1/brains/${CLOUD_BRAIN}/assets/download?path=${PLAN.encoded}`;

    expect(await copyWith('Copy relative path')).toEqual([PLAN.path]);
    await expect.element(page.getByText('Relative path copied')).toBeVisible();
    await expect.element(page.getByText(PLAN.path)).toBeVisible();
    expect(await copyWith('Copy link')).toEqual([address]);
    await expect.element(page.getByText('Link copied')).toBeVisible();

    copied.mockRejectedValue(new Error('denied'));
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    await copyWith('Copy relative path');
    await expect.element(page.getByText("Couldn't copy the relative path")).toBeVisible();
    await copyWith('Copy link');
    await expect.element(page.getByText("Couldn't copy the link")).toBeVisible();
  });

  test('Open in new tab opens the file as it is served, and Show in sidebar goes to it there, both without the page taking the focus', async () => {
    const tab = vi.spyOn(window, 'open').mockReturnValue(null);
    const filesShown = vi.fn();
    onTestFinished(subscribeToFilesSectionReveal(filesShown));
    listFiles();
    const { editor, find } = await openPage();
    editor.view.focus();

    rightClick(find(PICTURE));
    await choose('Open in new tab');
    expect(tab.mock.calls).toEqual([
      [
        `${location.origin}/v1/brains/local/assets/download?path=${PLAN.encoded}`,
        '_blank',
        'noopener,noreferrer',
      ],
    ]);
    await focusSettled();
    expect(editor.view.hasFocus()).toBe(false);

    editor.view.focus();
    rightClick(find(PICTURE));
    await choose('Show in sidebar');
    expect(filesShown).toHaveBeenCalledOnce();
    expect(decodeURIComponent(location.hash)).toBe(`#/__asset__/${PLAN.path}`);
    await focusSettled();
    expect(editor.view.hasFocus()).toBe(false);
  });

  test.each([
    { of: 'a picture', selector: PICTURE, file: { kind: 'asset', relPath: PLAN.path } },
    {
      of: 'a file that opens as a page',
      selector: ATTACHED,
      file: { kind: 'document', documentPath: 'assets/data.csv' },
    },
    { of: 'a link that names its page by file name', selector: SHORT_LINK, file: LINKED_FILE },
  ])(
    'Reveal and Open act on the copy in the synced folder of $of, and one that may not be opened is revealed',
    async ({ selector, file }) => {
      const host = syncedCloudWindow();
      listFiles(['assets/data.csv']);
      const { find } = await openPage(MARKDOWN.replace('meeting.pdf', 'data.csv'));
      await expect.poll(syncedFolderActive).toBe(true);

      rightClick(find(selector));
      await choose('Reveal in Finder');
      expect(host.syncedReveals).toEqual([file]);

      rightClick(find(selector));
      await choose('Open in default app');
      expect(host.syncedOpens).toEqual([file]);
      expect(host.syncedReveals).toEqual([file]);

      host.answerSyncedOpen({ ok: false, reason: 'extension-blocked' });
      rightClick(find(selector));
      await choose('Open in default app');
      await expect.poll(() => host.syncedReveals).toEqual([file, file]);
    },
  );

  test('a link has our menu only while the folder syncs and only if it leads to a page', async () => {
    const { host, find } = await openSyncedPage();

    expect(rightClick(find('[data-wiki-link][data-target="missing page"]'))).toBe(
      "the browser's menu",
    );
    host.setAgent('could-not-start');
    expect(rightClick(find(LINK))).toBe("the browser's menu");
    host.setAgent('running');
    expect(rightClick(find(LINK))).toBe('our menu');
    await expect.element(page.getByRole('menu', { name: 'guides/install' })).toBeVisible();
    expect(menuItems()).toEqual(SYNCED_ITEMS);
  });

  test('when the folder stops syncing, the items for its copy leave the open menu, and the arrow keys go on from another item', async () => {
    const failures: string[] = [];
    const onFailure = (event: ErrorEvent) => failures.push(event.message);
    window.addEventListener('error', onFailure);
    onTestFinished(() => window.removeEventListener('error', onFailure));
    const { host, find } = await openSyncedPage();
    await userEvent.click(find(ATTACHED), { button: 'right' });
    await expect.element(menus).toHaveFocus();
    const reveal = page.getByRole('menuitem', { name: 'Reveal in Finder' });
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    await expect.element(reveal).toHaveFocus();

    host.setAgent('could-not-start');

    await expect.poll(menuItems).toEqual(FILE_ITEMS);
    await expect.element(page.getByRole('menuitem', { name: 'Open in new tab' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.getByRole('menuitem', { name: 'Copy link' })).toHaveFocus();
    expect(failures).toEqual([]);
    expect(host.syncedReveals).toEqual([]);
  });

  test('a right-click on another file while a menu is open leaves one menu, there and for that file', async () => {
    const { host, find } = await openSyncedPage();
    await userEvent.click(find(ATTACHED), { button: 'right' });
    await expect.element(page.getByRole('menu', { name: 'meeting.pdf' })).toBeVisible();

    await userEvent.click(find(LINK), { button: 'right' });

    await expect.element(menus).toHaveAccessibleName('guides/install');
    const link = find(LINK).getBoundingClientRect();
    const middle = { left: link.left + link.width / 2, top: link.top + link.height / 2 };
    const { left, top } = menus.element().getBoundingClientRect();
    expect(Math.hypot(left - middle.left, top - middle.top)).toBeLessThan(link.height);
    await choose('Reveal in Finder');
    expect(host.syncedReveals).toEqual([LINKED_FILE]);
  });
});

function focusSettled(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => requestAnimationFrame(() => setTimeout(resolve)));
  });
}

async function keysReach(name: string): Promise<void> {
  const item = page.getByRole('menuitem', { name }).element();
  const presses = page.getByRole('menuitem').elements().indexOf(item) + 1;
  for (let press = 0; press < presses; press += 1) await userEvent.keyboard('{ArrowDown}');
  await expect.element(item).toHaveFocus();
  await userEvent.keyboard('{Enter}');
}

const preview = (name: RegExp) => page.getByRole('dialog', { name });
const LINK_PREVIEW = /: guides\/install$/;

describe('where the focus goes when the menu closes', () => {
  test.each<{ closes: string; close: (host: DesktopCloudHost) => void | Promise<void> }>([
    { closes: 'Escape', close: () => userEvent.keyboard('{Escape}') },
    { closes: 'Tab', close: () => userEvent.keyboard('{Tab}') },
    { closes: 'Shift+Tab', close: () => userEvent.keyboard('{Shift>}{Tab}{/Shift}') },
    { closes: 'Reveal in Finder', close: () => keysReach('Reveal in Finder') },
    { closes: 'Open in default app', close: () => keysReach('Open in default app') },
    {
      closes: 'the end of the sync of the folder',
      close: (host) => host.setAgent('could-not-start'),
    },
  ])('back to the link it was opened on, when $closes closes it', async ({ close }) => {
    const { host, editor, find } = await openSyncedPage();
    const link = find(LINK);
    await userEvent.click(find('p'));
    await expect.element(editor.view.dom).toHaveFocus();
    await userEvent.click(link, { button: 'right' });
    await expect.element(menus).toHaveFocus();

    await close(host);

    await expect.element(menus).not.toBeInTheDocument();
    await expect.element(link).toHaveFocus();
  });

  test.each<{
    opened: string;
    on: string;
    choose?: string;
    whileOpen?: (editor: Editor) => void;
  }>([
    { opened: 'on a file, while the caret was in the text', on: ATTACHED },
    { opened: 'on a file, to copy its path', on: ATTACHED, choose: 'Copy relative path' },
    { opened: 'on a file, to copy its link', on: ATTACHED, choose: 'Copy link' },
    { opened: 'on a link that was already selected', on: LINK },
    {
      opened: 'on a link that somebody deletes meanwhile',
      on: LINK,
      whileOpen: ({ state, view }) => {
        state.doc.descendants((node, position) => {
          if (node.attrs.target !== 'guides/install') return;
          view.dispatch(state.tr.delete(position, position + node.nodeSize));
        });
      },
    },
  ])('back to the text when it was opened $opened', async ({ on, choose: item, whileOpen }) => {
    const { editor, find } = await openSyncedPage();
    await userEvent.click(find('p'));
    if (on === LINK && whileOpen === undefined) await userEvent.click(find(LINK));
    await userEvent.click(find(on), { button: 'right' });
    await expect.element(menus).toHaveFocus();
    whileOpen?.(editor);
    await focusSettled();
    await expect.element(menus).toBeVisible();

    if (item === undefined) await userEvent.keyboard('{Escape}');
    else await keysReach(item);

    await expect.element(menus).not.toBeInTheDocument();
    await expect.element(editor.view.dom).toHaveFocus();
  });

  test('nowhere else, when a press outside closed it and focused something, and the link shows its preview again', async () => {
    const { find } = await openSyncedPage();
    const outside = page.getByRole('button', { name: 'After the page' });
    for (const target of [ATTACHED, LINK]) {
      await userEvent.click(find('p'));
      await userEvent.click(find(target), { button: 'right' });
      await expect.element(menus).toHaveFocus();

      await outside.click();

      await expect.element(menus).not.toBeInTheDocument();
      await focusSettled();
      await expect.element(outside).toHaveFocus();
    }
    await userEvent.hover(find(LINK));
    await expect.element(preview(LINK_PREVIEW)).toBeVisible();
  });
});

describe('a link with a preview and a menu', () => {
  const REST = 1_000;

  async function rest(): Promise<void> {
    await advanceTime(REST);
  }

  async function openSyncedPageAtTheCorner(gapBelow: number, lineWidth: number) {
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    const opened = await openSyncedPage();
    const link = opened.find(LINK);
    const { dom } = opened.editor.view;
    Object.assign(dom.style, { position: 'fixed', width: `${lineWidth}px`, right: '0', top: '0' });
    dom.style.top = `${window.innerHeight - gapBelow - link.getBoundingClientRect().bottom}px`;
    return { ...opened, link };
  }

  test('a menu that opens over the pointer stays open when the button comes up, is not covered by the preview, and its items work', async () => {
    makeTimeSkippable();
    const { host, link } = await openSyncedPageAtTheCorner(12, 160);

    await userEvent.click(link, { button: 'right' });
    await rest();

    const menu = menus.element().getBoundingClientRect();
    const pressed = link.getBoundingClientRect();
    expect(menu.left).toBeLessThan(pressed.left + pressed.width / 2);
    expect(menu.bottom).toBeLessThanOrEqual(window.innerHeight);
    await expect.element(preview(LINK_PREVIEW)).not.toBeInTheDocument();
    await page.getByRole('menuitem', { name: 'Reveal in Finder' }).click();
    await expect.poll(() => host.syncedReveals).toEqual([LINKED_FILE]);
  });

  test('no preview opens beside the menu, one Escape closes the menu, and then the preview opens again', async () => {
    makeTimeSkippable();
    const { find } = await openSyncedPage();
    await userEvent.click(find(LINK), { button: 'right', position: { x: 4, y: 4 } });
    await expect.element(menus).toHaveFocus();
    for (const link of [LINK, SHORT_LINK]) {
      await userEvent.hover(find(link), { position: { x: 2, y: 2 } });
      await rest();
      await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    }

    await userEvent.keyboard('{Escape}');
    await expect.element(menus).not.toBeInTheDocument();
    await userEvent.hover(page.getByRole('button', { name: 'After the page' }));
    await userEvent.hover(find(LINK));
    await rest();
    await expect.element(preview(LINK_PREVIEW)).toBeVisible();
  });

  test('when the page is set up again while the menu is open, the menu goes and previews still open', async () => {
    const { editor, find } = await openSyncedPage();
    await userEvent.click(find(LINK), { button: 'right' });
    await expect.element(menus).toHaveFocus();

    editor.registerPlugin(new Plugin({ key: new PluginKey('added-meanwhile') }));

    await expect.element(menus).not.toBeInTheDocument();
    await userEvent.hover(page.getByRole('button', { name: 'After the page' }));
    await userEvent.hover(find(LINK));
    await expect.element(preview(LINK_PREVIEW)).toBeVisible();
  });

  test('from the keyboard, the menu takes the focus from the preview under a resting pointer, opens the page, and opens again', async () => {
    const { host, find } = await openSyncedPage();
    const link = find(LINK);
    await page.getByRole('button', { name: 'After the page' }).click();
    link.focus();
    await userEvent.hover(link);
    await expect.element(preview(LINK_PREVIEW)).toBeVisible();

    for (const opens of [1, 2]) {
      await userEvent.keyboard('{ContextMenu}');
      await expect.element(menus).toHaveFocus();
      await focusSettled();
      await expect.element(menus).toHaveFocus();
      await keysReach('Open in default app');
      await expect.poll(() => host.syncedOpens).toHaveLength(opens);
      await expect.element(link).toHaveFocus();
    }
  });

  test('letting go of the right button over an item chooses nothing, and a click then does', async () => {
    const { host, find } = await openSyncedPage();
    const mouse = async (
      type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
      over: Element,
      button: 'none' | 'right',
    ) => {
      const box = over.getBoundingClientRect();
      const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const scale = (window.frameElement as HTMLElement | null)?.offsetWidth
        ? (window.frameElement?.getBoundingClientRect().width ?? 1) /
          ((window.frameElement as HTMLElement).offsetWidth || 1)
        : 1;
      await cdp().send('Input.dispatchMouseEvent', {
        type,
        x: frame.left + (box.left + box.width / 2) * scale,
        y: frame.top + (box.top + box.height / 2) * scale,
        button,
        buttons: type === 'mouseReleased' ? 0 : button === 'right' ? 2 : 0,
        clickCount: type === 'mouseMoved' ? 0 : 1,
      });
    };
    const link = find(LINK);
    await mouse('mouseMoved', link, 'none');
    await mouse('mousePressed', link, 'right');
    const reveal = page.getByRole('menuitem', { name: 'Reveal in Finder' });
    await expect.element(reveal).toBeVisible();
    await mouse('mouseMoved', reveal.element(), 'right');
    await expect.element(reveal).toHaveAttribute('data-highlighted');

    await mouse('mouseReleased', reveal.element(), 'right');

    await focusSettled();
    await expect.element(menus).toBeVisible();
    expect(host.syncedReveals).toEqual([]);
    await reveal.click();
    await expect.poll(() => host.syncedReveals).toEqual([LINKED_FILE]);
  });
});
