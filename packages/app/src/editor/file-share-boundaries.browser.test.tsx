import { sharedExtensions } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { createPublicApiClient, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import type { FileLink } from '@/cloud-web/use-file-link-access';
import { PageListProvider } from '@/components/PageListContext';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { __resetStartupMarksForTest, firstContent, onFirstContent } from '@/lib/perf/startup-marks';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { documentItem, linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DECODABLE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const server = vi.hoisted(() => ({
  signedInAs: 'guest-gus',
  sharedFiles: new Set<string>(),
  pageLinks: new Map<string, FileLink[] | undefined>(),
  staleListing: false,
  listed: vi.fn(),
  embedAnswers: new Map<string, (AssetItem | 'unavailable')[]>(),
  requests: [] as string[],
  lookups: [] as string[],
  unavailable: false,
  gateway: false,
  unavailablePaths: new Set<string>(),
  lookup: vi.fn(),
  assetsLookup: vi.fn(),
  pdfDocument: vi.fn(() => ({
    promise: new Promise(() => {}),
    destroy: async () => {},
    destroyed: false,
  })),
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.test.js' },
  getDocument: server.pdfDocument,
}));

vi.mock('@/cloud-web/shell-data', async () => {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      server.requests.push(url.pathname);
      if (url.pathname.endsWith('/assets/lookup')) {
        const reference = url.searchParams.get('reference');
        const lookup =
          reference === null ? `path=${url.searchParams.get('path')}` : `reference=${reference}`;
        server.lookups.push(lookup);
        const answer = server.embedAnswers.get(lookup)?.shift();
        const refusal =
          answer === undefined
            ? publicApiErrorEnvelope('NOT_FOUND', 'Asset not found')
            : answer === 'unavailable'
              ? publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Project busy')
              : null;
        return refusal === null
          ? Response.json(answer)
          : new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
      }
      if (url.pathname === '/v1/brains/11111111-2222-4333-8444-555555555555/links/forward') {
        const path = url.searchParams.get('path') ?? '';
        server.listed(path);
        if (server.gateway)
          return new Response('<html><body>Not Found</body></html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          });
        if (server.unavailable)
          return Response.json(
            { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
            { status: 503 },
          );
        if (path !== 'f-shared.md')
          return Response.json({ code: 'NOT_FOUND', message: 'Brain not found' }, { status: 404 });
        return Response.json({
          items: [...server.pageLinks.keys()]
            .filter((linked) => server.staleListing || server.sharedFiles.has(linked))
            .toSorted()
            .map((linked) => {
              const { id, title } = documentItem(linked);
              return {
                kind: 'document',
                target: linked,
                id,
                path: linked,
                title,
                anchor: null,
                ...(url.searchParams.get('includeSourceLinks') === 'true'
                  ? { sourceLinks: server.pageLinks.get(linked) }
                  : {}),
              };
            }),
          nextCursor: null,
        });
      }
      if (url.pathname === '/v1/brains/11111111-2222-4333-8444-555555555555/documents/lookup') {
        const path = url.searchParams.get('path') ?? '';
        server.lookup(path);
        if (server.gateway)
          return new Response('<html><body>Not Found</body></html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          });
        if (server.unavailable || server.unavailablePaths.has(path))
          return Response.json(
            { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
            { status: 503 },
          );
        if (!server.sharedFiles.has(path))
          return Response.json(
            { code: 'NOT_FOUND', message: 'Document not found' },
            { status: 404 },
          );
        return Response.json(documentItem(path));
      }
      return Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
    },
  });
  const api = {
    brains: {
      documents: {
        lookup: client.brains.documents.lookup,
      },
      links: { forward: { list: client.brains.links.forward.list } },
      assets: {
        lookup: (...args: Parameters<typeof client.brains.assets.lookup>) => {
          server.assetsLookup(args[0]);
          return client.brains.assets.lookup(...args);
        },
      },
    },
  };
  return {
    accountApiOf: (principalId: string) => {
      if (principalId !== server.signedInAs) throw new Error(`asked as ${principalId}`);
      return api;
    },
  };
});

const { InternalLinkPropPanel } = await import('./extensions/InternalLinkPropPanel');
const { WikiLinkPropPanel } = await import('./extensions/WikiLinkPropPanel');
const { findMarkIdAt } = await import('./extensions/mark-identity');
const { markIdentityPlugin } = await import('./extensions/mark-identity');
const { Extension } = await import('@tiptap/core');
const { Image } = await import('./components/Image');
const { Audio } = await import('./components/Audio');
const { Pdf } = await import('./components/Pdf');
const { Video } = await import('./components/Video');
await import('pdfjs-dist');
const { File } = await import('./components/File');
const { scopeExtensionsToDocument, sharedExtensions: appExtensions } = await import(
  './extensions/shared'
);
const { setEditorPath } = await import('./extensions/doc-context');

const READER: FileAccess = {
  kind: 'file',
  workspaceId: 'review-crew',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('f-shared.md'),
  documentPath: 'f-shared.md',
  docExt: '.md',
  principalId: server.signedInAs,
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

let editor: Editor | null = null;

beforeEach(() => {
  focusManager.setFocused(false);
  onlineManager.setEventListener(() => undefined);
  onlineManager.setOnline(true);
});

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  editor?.destroy();
  editor = null;
  queryClient.clear();
  server.sharedFiles.clear();
  server.pageLinks.clear();
  server.staleListing = false;
  server.listed.mockReset();
  server.embedAnswers.clear();
  server.requests = [];
  server.lookups = [];
  server.unavailable = false;
  server.gateway = false;
  server.unavailablePaths.clear();
  server.lookup.mockReset();
  server.assetsLookup.mockReset();
});

function Frame({ access, children }: { access: FileAccess | null; children: ReactNode }) {
  return (
    <FileAccessContext value={access}>
      <PageListProvider enabled={false}>{children}</PageListProvider>
    </FileAccessContext>
  );
}

function shareEmbed(path: string, ...answers: (AssetItem | 'unavailable')[]) {
  server.embedAnswers.set(`path=${path}`, answers);
}

const PAGE = 'notes/page';

function SharedPage({ markdown }: { markdown: string }) {
  const extensions = scopeExtensionsToDocument(appExtensions, PAGE);
  const shown = useEditor({
    extensions,
    editable: false,
    immediatelyRender: true,
    onCreate: ({ editor: created }) => {
      setEditorPath(created, PAGE);
      created.commands.setContent(
        new MarkdownManager({ extensions }).parse(markdown, { sourcePath: PAGE }) as object,
      );
    },
  });
  return (
    <SingleFileModeProvider>
      <EditorContent editor={shown} />
    </SingleFileModeProvider>
  );
}

async function settledRequests(): Promise<readonly string[]> {
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return server.requests;
}

async function expectNoPageLookup() {
  await settledRequests();
  expect(server.lookup).not.toHaveBeenCalled();
}

function lookupByPath(path: string) {
  const { brainId, documentId } = READER;
  return { brainId, documentId, path, includeDownloadLink: true };
}

function linkEditor(href: string): { editor: Editor; nodeId: string } {
  const created = new Editor({
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testMarkIdentity',
        addProseMirrorPlugins: () => [markIdentityPlugin({ markTypes: ['link'] })],
      }),
    ],
    editable: false,
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'linked page', marks: [{ type: 'link', attrs: { href } }] },
          ],
        },
      ],
    },
  });
  editor = created;
  const nodeId = findMarkIdAt(created.state, 2, 'link');
  if (nodeId === null) throw new Error('link mark not registered');
  return { editor: created, nodeId };
}

test('a page opened by someone who can read it alone counts as shown once its text is there', () => {
  __resetStartupMarksForTest();
  const shown = vi.fn();
  onFirstContent(shown);
  renderWithI18n(<Frame access={null}>Launch plan</Frame>);
  firstContent();
  expect(shown).toHaveBeenCalledOnce();
});

function mountLink(access: FileAccess | null, href = 'f2-linked.md') {
  const { editor: created, nodeId } = linkEditor(href);
  renderWithI18n(
    <Frame access={access}>
      <InternalLinkPropPanel
        editor={created}
        nodeId={nodeId}
        sourceDocumentPath="f-shared.md"
        onClose={() => {}}
        onNavigate={() => false}
      />
    </Frame>,
  );
}

function mountWikiLink(access: FileAccess | null, target: string) {
  const created = new Editor({ extensions: sharedExtensions, editable: false });
  editor = created;
  const node = { attrs: { target, alias: null, anchor: null }, nodeSize: 1 };
  const fake = {
    state: { doc: { nodeAt: () => node } },
    view: created.view,
  } as unknown as Editor;
  renderWithI18n(
    <Frame access={access}>
      <WikiLinkPropPanel
        documentPath="f-shared.md"
        editor={fake}
        nodeId="wiki-link-under-test"
        getPos={() => 1}
        onClose={() => {}}
        onNavigate={() => false}
      />
    </Frame>,
  );
}

function sharedPageLinksTo(
  path: string,
  { shared, wiki, href }: { shared: boolean; wiki?: string; href?: string },
) {
  server.pageLinks.set(path, [
    wiki === undefined ? { form: 'markdown', text: href ?? path } : { form: 'wiki', text: wiki },
  ]);
  if (shared) server.sharedFiles.add(path);
}

function expectNoWriteActions() {
  expect(screen.queryByRole('button', { name: /Create page/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
}

describe('someone a file is shared with, reading it', () => {
  beforeAll(() => {
    installClients(
      createWebClients({
        cloudServer: pageCloudServer(),
        onSignedIn: () => {},
      }),
    );
  });

  test('a link to a page they cannot open says so, offers no write actions and never asks for the page', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: false });
    mountLink(READER);
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.listed.mock.calls).toEqual([['f-shared.md']]);
    await expectNoPageLookup();
    expectNoWriteActions();
    expect(screen.queryByText('Page not found')).toBeNull();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
  });

  test('a link written with .md to an mdx page shared with them opens the mdx page after one lookup', async () => {
    sharedPageLinksTo('f7-guide.mdx', { href: './f7-guide.md', shared: true });
    mountLink(READER, './f7-guide.md');
    const link = await screen.findByRole('link', { name: 'f7-guide' });
    expect(link.getAttribute('href')).toBe('#/f7-guide.mdx');
    expect(server.lookup.mock.calls).toEqual([['f7-guide.mdx']]);
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expectNoWriteActions();
  });

  test('a link whose page lookup fails for a moment says so and opens after Try again', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
    server.unavailablePaths.add('f2-linked.md');
    mountLink(READER);
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    server.unavailablePaths.clear();
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
    expect(server.listed).toHaveBeenCalledTimes(1);
  });

  test('a link whose check is answered by a page that is not the server says the check failed and opens after Try again', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
    server.gateway = true;
    mountLink(READER);
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    await expectNoPageLookup();
    server.gateway = false;
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
  });

  test('a wiki link whose check fails for a moment says so and opens after Try again', async () => {
    sharedPageLinksTo('f4-second.mdx', { wiki: 'f4-second', shared: true });
    server.unavailable = true;
    mountWikiLink(READER, 'f4-second');
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f4-second' })).toBeNull();
    server.unavailable = false;
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f4-second' });
    expect(link.getAttribute('href')).toBe('#/f4-second.mdx');
  });

  test('a link above the shared file stays an unrecognized link', async () => {
    mountLink(READER, '../budget.md');

    expect(
      await screen.findByRole('dialog', { name: 'Unrecognized link: ../budget.md' }),
    ).toBeTruthy();
    expect(screen.queryByRole('link', { name: '../budget.md' })).toBeNull();
    expect(server.listed).not.toHaveBeenCalled();
    await expectNoPageLookup();
  });

  test('a shared destination without a matching reference is not enough to open a link', async () => {
    server.pageLinks.set('f2-linked.md', undefined);
    server.sharedFiles.add('f2-linked.md');
    mountLink(READER);
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    await expectNoPageLookup();
  });

  test.each([
    { opens: 'a page in another folder', text: 'f10-setup', page: 'guides/f10-setup.md' },
    {
      opens: 'the mdx page, not the md page of the same name beside it',
      text: 'f5-both',
      page: 'f5-both.mdx',
      beside: ['f5-both.md'],
    },
    { opens: 'the mdx page its .md text stands for', text: 'f9-gamma.md', page: 'f9-gamma.mdx' },
    {
      opens: 'the page at exactly that path',
      text: 'notes/f8-beta.md',
      page: 'notes/f8-beta.md',
      beside: ['notes/f8-beta.md.md', 'notes/f8-beta.mdx'],
    },
    { opens: 'a text document at its full file name', text: 'Makefile', page: 'Makefile' },
  ])(
    'a wiki link the server resolved to $page opens $opens and asks for no other',
    async ({ text, page, beside = [] }) => {
      sharedPageLinksTo(page, { wiki: text, shared: true });
      for (const path of beside) server.sharedFiles.add(path);
      mountWikiLink(READER, text);
      const link = await screen.findByRole('link', { name: text });
      expect(link.getAttribute('href')).toBe(`#/${page}`);
      expect(server.listed.mock.calls).toEqual([['f-shared.md']]);
      expect(server.lookup.mock.calls).toEqual([[page]]);
      expect(screen.queryByText("You don't have access to this page.")).toBeNull();
      expectNoWriteActions();
    },
  );

  test.each([
    { text: 'plan', page: 'b/plan.md', reference: 'b/plan' },
    { text: 'f8-beta.md.md', page: 'f8-beta.md', reference: 'f8-beta.md' },
  ])(
    'a wiki link to a private page, $text, never opens the shared page $page',
    async ({ text, page, reference }) => {
      sharedPageLinksTo(page, { wiki: reference, shared: true });
      mountWikiLink(READER, text);
      expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
      await expectNoPageLookup();
    },
  );

  test('a wiki link to a page they cannot open and one to no page at all get the same refusal without asking for any page', async () => {
    sharedPageLinksTo('f3-unrelated.md', { wiki: 'f3-unrelated', shared: false });
    mountWikiLink(READER, 'f3-unrelated');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expectNoWriteActions();
    const hidden = screen.getByRole('dialog').textContent?.replaceAll('f3-unrelated', 'LINK');
    cleanup();
    mountWikiLink(READER, 'f3-nowhere');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expectNoWriteActions();
    expect(screen.getByRole('dialog').textContent?.replaceAll('f3-nowhere', 'LINK')).toBe(hidden);
    await expectNoPageLookup();
  });

  test('a page the list of links still names but they can no longer open is refused by its lookup', async () => {
    sharedPageLinksTo('f6-stale.md', { wiki: 'f6-stale', shared: false });
    server.staleListing = true;
    mountWikiLink(READER, 'f6-stale');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup.mock.calls).toEqual([['f6-stale.md']]);
    expect(screen.queryByRole('link', { name: 'f6-stale' })).toBeNull();
  });

  test('a wiki link naming the shared file by its full path resolves without asking the server', async () => {
    mountWikiLink(READER, 'f-shared.md');
    expect(await screen.findByRole('dialog', { name: 'Wiki link: f-shared.md' })).toBeTruthy();
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expect(server.listed).not.toHaveBeenCalled();
    await expectNoPageLookup();
  });

  test('a wiki link naming the shared file without its extension opens the shared file without a lookup', async () => {
    sharedPageLinksTo('f-shared.md', { wiki: 'f-shared', shared: true });
    mountWikiLink(READER, 'f-shared');
    const link = await screen.findByRole('link', { name: 'f-shared' });
    expect(link.getAttribute('href')).toBe('#/f-shared.md');
    await expectNoPageLookup();
  });

  test('a link whose share is revoked says so on the next check, and stays refused when a later check fails for a moment', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
    mountLink(READER);
    expect(await screen.findByRole('link', { name: 'f2-linked' })).toBeTruthy();
    server.sharedFiles.delete('f2-linked.md');
    await queryClient.refetchQueries();
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    server.unavailable = true;
    await queryClient.refetchQueries();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.status),
    ).toContain('error');
    expect(screen.getByText("You don't have access to this page.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
  });

  test.each([
    { kind: 'image', element: <Image src="/assets/a.png" alt="page" />, path: 'assets/a.png' },
    { kind: 'audio file', element: <Audio src="/assets/a.mp3" />, path: 'assets/a.mp3' },
    { kind: 'video', element: <Video src="/assets/a.mp4" />, path: 'assets/a.mp4' },
    { kind: 'PDF', element: <Pdf src="/assets/a.pdf" />, path: 'assets/a.pdf' },
    { kind: 'attachment', element: <File src="/a.txt" name="a.txt" />, path: 'a.txt' },
  ])(
    'an embedded $kind the server will not give them shows "Not shared with you" and asks once',
    async ({ element, path }) => {
      renderWithI18n(<Frame access={READER}>{element}</Frame>);
      expect(await screen.findByText('Not shared with you')).toBeTruthy();
      expect(screen.queryByText("Couldn't load this media.")).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(await settledRequests()).toEqual([`/v1/brains/${READER.brainId}/assets/lookup`]);
      expect(server.assetsLookup).toHaveBeenCalledWith(lookupByPath(path));
    },
  );

  test.each([
    {
      kind: 'image',
      element: <Image src="/assets/photo.png" alt="photo" />,
      path: 'assets/photo.png',
      shown: 'img[alt="photo"][src]',
    },
    {
      kind: 'attachment',
      element: <File src="/assets/archive.zip" name="archive.zip" />,
      path: 'assets/archive.zip',
      shown: 'a.ok-file-attachment[href]',
    },
  ])(
    'an embedded $kind the server stops giving them shows "Not shared with you" on the next lookup',
    async ({ element, path, shown }) => {
      shareEmbed(path, linkedAssetItem(path, DECODABLE_PNG));
      const view = renderWithI18n(<Frame access={READER}>{element}</Frame>);
      await waitFor(() => expect(view.container.querySelector(shown)).not.toBeNull());
      await queryClient.refetchQueries();
      expect(server.assetsLookup).toHaveBeenCalledTimes(2);
      expect(await screen.findByText('Not shared with you')).toBeTruthy();
      expect(view.container.querySelector(shown)).toBeNull();
    },
  );

  test('an embedded image the server cannot answer for a moment offers Retry, and Retry shows it', async () => {
    const link = DECODABLE_PNG;
    shareEmbed('assets/photo.png', 'unavailable', linkedAssetItem('assets/photo.png', link));
    const view = renderWithI18n(
      <Frame access={READER}>
        <Image src="/assets/photo.png" alt="photo" />
      </Frame>,
    );
    expect((await screen.findByRole('alert')).textContent).toContain("Couldn't load this media.");
    expect(screen.queryByText('Not shared with you')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="photo"]')?.getAttribute('src')).toBe(link),
    );
    await expect
      .poll(() => view.container.querySelector<HTMLImageElement>('img[alt="photo"]')?.naturalWidth)
      .toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(server.assetsLookup).toHaveBeenCalledTimes(2);
  });

  test.each([
    {
      kind: 'image',
      element: <Image src="/assets/diagram.svg" alt="diagram" />,
      path: 'assets/diagram.svg',
      rendered: (container: HTMLElement) =>
        container.querySelector('img[alt="diagram"]')?.getAttribute('src'),
    },
    {
      kind: 'audio file',
      element: <Audio src="/assets/voice.mp3" />,
      path: 'assets/voice.mp3',
      rendered: (container: HTMLElement) => container.querySelector('audio')?.getAttribute('src'),
    },
    {
      kind: 'attachment',
      element: <File src="/files/payload.bin" name="payload.bin" />,
      path: 'files/payload.bin',
      rendered: (container: HTMLElement) =>
        container.querySelector('a.ok-file-attachment')?.getAttribute('href'),
    },
  ])(
    'an embedded $kind loads through the file share after one lookup',
    async ({ element, path, rendered }) => {
      const link = `data:application/octet-stream;base64,${btoa(path)}`;
      shareEmbed(path, linkedAssetItem(path, link));
      const view = renderWithI18n(<Frame access={READER}>{element}</Frame>);
      await waitFor(() => expect(rendered(view.container)).toBe(link));
      expect(screen.queryByText('Not shared with you')).toBeNull();
      expect(await settledRequests()).toEqual([`/v1/brains/${READER.brainId}/assets/lookup`]);
      expect(server.assetsLookup).toHaveBeenCalledWith(lookupByPath(path));
    },
  );

  test('an embedded PDF opens the link the file share gives it', async () => {
    server.pdfDocument.mockClear();
    const url = 'https://files.example.test/signed/brief.pdf';
    shareEmbed('assets/brief.pdf', linkedAssetItem('assets/brief.pdf', url));
    renderWithI18n(
      <Frame access={READER}>
        <Pdf src="/assets/brief.pdf" />
      </Frame>,
    );
    await waitFor(() => expect(server.pdfDocument).toHaveBeenCalledWith({ url }));
    expect(server.pdfDocument).toHaveBeenCalledTimes(1);
    expect(server.assetsLookup.mock.calls).toEqual([[lookupByPath('assets/brief.pdf')]]);
    expect(screen.queryByText('Not shared with you')).toBeNull();
  });

  test.each([
    {
      written: 'a wiki embed found by name in another folder',
      markdown: '![[photo.png]]',
      alt: 'photo.png',
      lookup: 'reference=photo.png',
    },
    {
      written: 'a Markdown image beside the page',
      markdown: '![chart](img/a.png)',
      alt: 'chart',
      lookup: 'path=notes/img/a.png',
    },
    {
      written: 'a Markdown image whose angle-bracket destination ends in a space',
      markdown: '![chart](</assets/photo.png >)',
      alt: 'chart',
      lookup: 'path=assets/photo.png',
    },
  ])('$written is asked for by $lookup', async ({ markdown, alt, lookup }) => {
    server.embedAnswers.set(lookup, [linkedAssetItem('assets/photo.png', DECODABLE_PNG)]);
    const view = renderWithI18n(
      <Frame access={{ ...READER, documentPath: PAGE }}>
        <SharedPage markdown={markdown} />
      </Frame>,
    );
    await waitFor(() =>
      expect(view.container.querySelector(`img[alt="${alt}"]`)?.getAttribute('src')).toBe(
        DECODABLE_PNG,
      ),
    );
    expect(screen.queryByText('Not shared with you')).toBeNull();
    await settledRequests();
    expect(server.lookups).toEqual([lookup]);
  });
});

test('a brain editor still gets Create page for a missing page', async () => {
  mountLink(null);
  expect(await screen.findByRole('button', { name: /Create page/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  expect(server.lookup).not.toHaveBeenCalled();
});

test('a desktop brain window still gets Create page for a missing page', async () => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: 'main', config: {} },
  });
  try {
    mountLink(null);
    expect(await screen.findByRole('dialog', { name: 'Page not found: f2-linked' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Create page/ })).toBeTruthy();
  } finally {
    Reflect.deleteProperty(window, 'okDesktop');
  }
});

describe('a Brain Viewer reading a page in the brain', () => {
  afterEach(() => setBrowserBrainId(null));

  function enterAsBrainViewer() {
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
    bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
  }

  test('a link to a missing page offers no Create page, Edit or Remove', async () => {
    enterAsBrainViewer();
    mountLink(null);
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy();
    expectNoWriteActions();
  });

  test('a wiki link to a missing page offers no Create page, Edit or Remove', async () => {
    enterAsBrainViewer();
    mountWikiLink(null, 'f3-missing');
    expect(await screen.findByText('f3-missing')).toBeTruthy();
    expectNoWriteActions();
  });
});
