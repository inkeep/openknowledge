import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { type FileAccess, setPresentedBrainAccess } from '@/cloud-web/file-access';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { attachToastHost, toast } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { enterBrain, initializeBrainScope, switchBrainScope } from './brain-scope';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from './data/clients/cloud-answers.test-helper';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { queryClient, refreshChannelReads } from './data/query-client';
import { hashFromThreadId } from './doc-hash';
import {
  copyableLinkForHash,
  copyLinkForHash,
  documentLink,
  loadDocumentLinkAddress,
  pageOfLocalLink,
} from './document-link';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const FILE_RENDERER = { origin: 'null', pathname: '/Applications/OpenKnowledge.app/index.html' };

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function enterCloudBrain(server: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(server)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Docs',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

describe('document links', () => {
  test('browser Cloud links are the page address the sharer sees, with the page in the path and only the heading after #', async () => {
    vi.stubGlobal('window', {
      location: {
        origin: 'https://cloud.example.com',
        pathname: '/acme/docs/',
        search: '?secret=1',
      },
    });
    initializeBrainScope({ brainPath: '/acme/docs' });
    setBrowserBrainId(BRAIN_ID);
    expect(documentLink('folder/a #?%/中文.md', 'duplicate-1')).toBe(
      'https://cloud.example.com/acme/docs/~/folder/a%20%23%3F%25/%E4%B8%AD%E6%96%87.md#duplicate-1',
    );
  });

  test('Copy link in the web app copies the web address of the page, and of one reply', async () => {
    const copied = vi.fn(async (_text: string) => {});
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.example.com', pathname: '/acme/docs/' },
    });
    vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
    const notices: string[] = [];
    toast.clearAll();
    const detach = attachToastHost({
      add: ({ id = '', data }) => {
        notices.push(renderedMessageText(data?.title));
        return id;
      },
      close: () => {},
    });
    onTestFinished(() => {
      toast.clearAll();
      detach();
    });
    initializeBrainScope({ brainPath: '/acme/docs' });
    setBrowserBrainId(BRAIN_ID);

    copyLinkForHash('#/folder/note.md');
    await vi.waitFor(() => expect(notices).toEqual(['Link copied']));

    expect
      .soft(copied.mock.calls)
      .toEqual([['https://cloud.example.com/acme/docs/~/folder/note.md']]);
    expect(await copyableLinkForHash(hashFromThreadId('thr_1', 'cmt_2'), null)).toBe(
      'https://cloud.example.com/acme/docs/?thread=thr_1&message=cmt_2',
    );
  });

  test('browser Cloud links use the current brain name when opened at a former name', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.example.com', pathname: '/acme/former/' },
    });
    initializeBrainScope({ brainPath: '/acme/former' });
    setBrowserBrainId(BRAIN_ID);
    const brain = cloudBrainAnswer({
      brainId: BRAIN_ID,
      workspaceId: 'workspace',
      alias: 'current',
    });
    if (brain.kind !== 'cloud') throw new Error('the answer is not a Cloud brain');
    setPresentedBrainAccess('/acme/former', { kind: 'member', principalId: 'usr_ada', brain });

    expect(documentLink('folder/note.mdx', 'a & b')).toBe(
      'https://cloud.example.com/acme/current/~/folder/note.mdx#a%20%26%20b',
    );
  });

  test('browser Cloud section links to a shared page use the brain address the reader opened', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.example.com', pathname: '/acme/former/~/folder/note.md' },
    });
    initializeBrainScope({ brainPath: '/acme/former' });
    setBrowserBrainId(BRAIN_ID);
    const file = {
      kind: 'file',
      principalId: 'usr_ada',
      workspaceId: '33333333-2222-4333-8444-555555555555',
      brainId: BRAIN_ID,
      documentId: '22222222-2222-4333-8444-555555555555',
      path: storedDocumentPath('folder/note.md'),
      documentPath: 'folder/note.md',
      docExt: '.md',
      capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
        .capabilities,
    } satisfies FileAccess;
    setPresentedBrainAccess('/acme/former', file);
    expect(documentLink('folder/note.md', 'a & b')).toBe(
      'https://cloud.example.com/acme/former/~/folder/note.md#a%20%26%20b',
    );
  });

  test.each([null, `/projects/${BRAIN_ID}`])(
    'a browser Cloud brain without a readable scope cannot copy a UUID link: %s',
    async (brainPath) => {
      vi.stubGlobal('window', {
        location: { origin: 'https://cloud.example.com', pathname: `/projects/${BRAIN_ID}/` },
      });
      initializeBrainScope({ brainPath });
      setBrowserBrainId(BRAIN_ID);
      expect(documentLink('note.md')).toBeNull();
    },
  );

  test('Cloud Desktop links use the hosted brain even when the workspace kind is unfamiliar', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer('https://cloud.example.com')),
        ...endpoint.inputs,
        backgroundHost: { status: async () => null, onStatus: () => () => {} },
      }),
    );
    endpoint.answerCloud('brains.get', () =>
      Response.json(
        cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
      ),
    );
    endpoint.answerCloud('workspaces.list', () =>
      Response.json({
        items: [{ id: 'workspace', alias: 'acme', name: 'Acme', kind: 'organization' }],
        nextCursor: null,
      }),
    );
    enterCloudBrain('https://cloud.example.com');
    const address = await loadDocumentLinkAddress();
    expect(address).toEqual({ workspace: 'acme', brain: 'docs' });
    expect(endpoint.requests.map((request) => request.url.pathname)).toContain(
      `/v1/brains/${BRAIN_ID}`,
    );
    expect(documentLink('note.md', 'a & b', address)).toBe(
      'https://cloud.example.com/acme/docs/~/note.md#a%20%26%20b',
    );
    expect(documentLink('note.md', 'a & b', null)).toBeNull();
  });

  test('Cloud Desktop links no page once another brain is shown before its address arrives', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer('https://cloud.example.com')),
        ...endpoint.inputs,
        backgroundHost: { status: async () => null, onStatus: () => () => {} },
      }),
    );
    const brain = Promise.withResolvers<Response>();
    onTestFinished(() => brain.resolve(new Response(null, { status: 404 })));
    endpoint.answerCloud('brains.get', () => brain.promise);
    endpoint.answerCloud('workspaces.list', () =>
      Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
    );
    const copied = vi.fn(async (_text: string) => {});
    vi.stubGlobal('okDesktop', { clipboard: { writeText: copied } });
    const refused = vi.spyOn(toast, 'show');
    onTestFinished(() => refused.mockRestore());
    enterCloudBrain('https://cloud.example.com');
    const link = copyableLinkForHash('#/note.md', null);
    copyLinkForHash('#/note.md');

    enterListedBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      server: 'http://127.0.0.1:4242',
      name: 'notes',
      folder: '/Users/me/notes',
    });
    brain.resolve(
      Response.json(
        cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
      ),
    );

    await expect(link).rejects.toThrow('no link for #/note.md');
    await vi.waitFor(() =>
      expect(refused).toHaveBeenCalledWith({ title: "Couldn't copy the link", tone: 'error' }),
    );
    expect(copied).not.toHaveBeenCalled();
  });

  test('Cloud Desktop still links a page when the brain answer has capabilities it cannot read', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer('https://cloud.example.com')),
        ...endpoint.inputs,
        backgroundHost: { status: async () => null, onStatus: () => () => {} },
      }),
    );
    endpoint.answerCloud('brains.get', () =>
      Response.json({
        ...cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
        capabilities: [{ action: 'share', allowed: true, reasons: [] }],
      }),
    );
    endpoint.answerCloud('workspaces.list', () =>
      Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
    );
    enterCloudBrain('https://cloud.example.com');
    expect(documentLink('note.md', null, await loadDocumentLinkAddress())).toBe(
      'https://cloud.example.com/acme/docs/~/note.md',
    );
  });

  test.each(['http://localhost:5173', 'https://localhost', 'https://127.0.0.1'])(
    'Cloud links refuse non-hosted origins: %s',
    async (origin) => {
      vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
      enterCloudBrain(origin);
      expect(documentLink('note.md', null, { workspace: 'acme', brain: 'docs' })).toBeNull();
    },
  );

  test('local browser links stay local instead of inventing a published brain', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173', pathname: '/' } });
    expect(documentLink('note.md', 'heading')).toBe('http://localhost:5173/#/note.md#heading');
  });

  test.each([
    { address: '/#/plans/Q1%232.md#costs', page: { path: 'plans/Q1#2.md', anchor: 'costs' } },
    { address: '/#/note.md', page: { path: 'note.md', anchor: null } },
    { address: '/#/note.md?thread=t1', page: null },
    { address: '/#/photos/', page: null },
    { address: '/#/note.md#costs\nBy noon.', page: null },
    { address: '/#/note.md#costs and more', page: null },
    { address: '/', page: null },
  ])('the address $address on this server is read as $page.path', async ({ address, page }) => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173', pathname: '/' } });
    expect(pageOfLocalLink(`http://localhost:5173${address}`)).toEqual(page);
  });

  test('the address of a page on another server is none of this one', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173', pathname: '/' } });
    expect(pageOfLocalLink('http://localhost:5174/#/note.md')).toBeNull();
    expect(pageOfLocalLink('note.md')).toBeNull();
  });

  test('local Desktop links use the local server rather than a file renderer', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    enterListedBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      server: 'http://127.0.0.1:4242',
      name: 'notes',
      folder: '/Users/me/notes',
    });
    const address = 'http://127.0.0.1:4242/#/note.mdx';
    expect(documentLink('note.mdx')).toBe(address);
    expect(pageOfLocalLink(address)).toEqual({ path: 'note.mdx', anchor: null });
  });
});

test('copying a link survives an access change announced while its address is being read', async () => {
  vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer('https://cloud.example.com')),
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => {} },
    }),
  );
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  endpoint.answerCloud('brains.get', async () => {
    asked.resolve();
    await answer.promise;
    return Response.json(
      cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
    );
  });
  endpoint.answerCloud('workspaces.list', () =>
    Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
  );
  enterCloudBrain('https://cloud.example.com');
  const address = loadDocumentLinkAddress();
  await asked.promise;

  refreshChannelReads(['project-authorization']);
  await new Promise((resolve) => setTimeout(resolve, 0));
  answer.resolve();

  await expect(address).resolves.toEqual({ workspace: 'acme', brain: 'docs' });
});
