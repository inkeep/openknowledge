import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { fetchBrainListing } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const KIB = 1024;
const POLL = { timeout: 20_000, interval: 50 };
const PAGE_OPEN_REFUSAL = 'document-open-too-large';

interface PageHost {
  readonly url: string;
  readonly opening: Promise<void> | undefined;
  readonly hocuspocus: LocalFolderHost['runtime']['hocuspocus'];
  settled(): Promise<void>;
  reconcile(): Promise<void>;
  close(): Promise<void>;
}

type BootPageHost = (folder: string, root: string) => Promise<PageHost>;

interface FilesBroadcast {
  readonly dirs?: readonly string[];
}

interface OpenedPage {
  readonly document: Y.Doc;
  readonly refusals: string[];
  readonly synced: Promise<void>;
}

const bootFolderHost: BootPageHost = async (folder, root) => {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    backgroundWorkGraceMs: 0,
  });
  return {
    url: host.url,
    opening: host.opening,
    hocuspocus: host.runtime.hocuspocus,
    settled: async () => {
      await expect.poll(() => searchReady(host.url), POLL).toBe(true);
      const received = await listenForFiles(host);
      host.runtime.cc1Broadcaster.signal('files', undefined, { dirs: ['sent-by-the-test'] });
      await expect.poll(() => received, POLL).not.toEqual([]);
    },
    reconcile: async () => {
      await host.localBrain.files.reconcile();
    },
    close: () => host.close(),
  };
};

const roots: string[] = [];
const hosts: PageHost[] = [];
const providers: HocuspocusProvider[] = [];
const listingReads: Promise<void>[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.destroy();
  await Promise.all(listingReads.splice(0));
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function markdownOfBytes(byteLength: number, title: string): string {
  const head = `# ${title}\n\n`;
  return `${head}${'a'.repeat(byteLength - head.length)}`;
}

async function bootFolder(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-page-line-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await bootFolderHost(folder, root);
  hosts.push(host);
  return { host, folder };
}

function collabUrl(host: Pick<PageHost, 'url'>): string {
  return `${host.url.replace('http:', 'ws:')}/collab`;
}

function openPage(host: PageHost, name: string, window?: HocuspocusProviderWebsocket): OpenedPage {
  const document = new Y.Doc();
  const refusals: string[] = [];
  const { promise: synced, resolve: resolveSynced } = Promise.withResolvers<void>();
  const provider = new HocuspocusProvider({
    ...(window ? { websocketProvider: window } : { url: collabUrl(host) }),
    name,
    document,
    token: JSON.stringify({ understandsPageOpenLimit: true, clientConnectionType: 'browser' }),
    onSynced: () => resolveSynced(),
    onAuthenticationFailed: ({ reason }) => {
      refusals.push(reason);
    },
  });
  if (window) provider.attach();
  providers.push(provider);
  return { document, refusals, synced };
}

function listenForFiles(
  host: Pick<PageHost, 'url'>,
  onFiles: () => void = () => undefined,
): Promise<FilesBroadcast[]> {
  const received: FilesBroadcast[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('__system__ did not sync')), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: collabUrl(host),
      name: '__system__',
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload) as { ch?: string; dirs?: string[] };
        if (message.ch !== 'files') return;
        received.push(message.dirs ? { dirs: message.dirs } : {});
        onFiles();
      },
      onSynced: () => {
        clearTimeout(timer);
        resolve(received);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`__system__ was refused: ${reason}`));
      },
    });
    providers.push(provider);
  });
}

function scopedTo(dir: string) {
  return expect.arrayContaining([expect.objectContaining({ dirs: expect.arrayContaining([dir]) })]);
}

async function listedPage(host: PageHost, path: string): Promise<ListedFile | undefined> {
  const { items } = await fetchBrainListing(host.url, { recursive: true });
  return items.find((item) => item.path === path);
}

async function listedSize(host: PageHost, path: string): Promise<number | null> {
  const page = await listedPage(host, path);
  return page?.kind === 'document' ? page.size : null;
}

async function searchReady(url: string): Promise<boolean> {
  const response = await fetch(`${url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query: 'page' }),
  });
  if (response.status === 503) {
    expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
    return false;
  }
  expect(response.status, await response.clone().text()).toBe(200);
  return true;
}

function sizesListedOnFiles(host: PageHost, path: string) {
  const sizes: (number | null | 'unread')[] = [];
  const files = listenForFiles(host, () => {
    listingReads.push(
      listedSize(host, path).then(
        (size) => {
          sizes.push(size);
        },
        () => {
          sizes.push('unread');
        },
      ),
    );
  });
  return { sizes, files };
}

test('a page of exactly 512 KiB, a small page and a 600 KiB JSON file still open for editing on the folder host', async () => {
  const json = JSON.stringify({ text: 'j'.repeat(600 * KIB) });
  const { host } = await bootFolder({
    'exact.md': markdownOfBytes(DOCUMENT_OPEN_BYTE_LIMIT, 'Exact'),
    'small.md': '# Small\n',
    'data.json': json,
  });

  const exact = await host.hocuspocus.openDirectConnection('exact.md');
  const small = await host.hocuspocus.openDirectConnection('small.md');
  const data = await host.hocuspocus.openDirectConnection('data.json');

  expect(exact.document?.getText('source').length).toBe(DOCUMENT_OPEN_BYTE_LIMIT);
  expect(small.document?.getText('source').toString()).toBe('# Small\n');
  expect(data.document?.getText('source').toString()).toBe(json);
  await Promise.all([exact.disconnect(), small.disconnect(), data.disconnect()]);
});

describe('on the folder host, a page crossing the 512 KiB editing line', () => {
  test('a collaborative open of a page over the line is refused with the page-open reason, and the listing keeps its size', async () => {
    const { host } = await bootFolder({
      'over.md': markdownOfBytes(DOCUMENT_OPEN_BYTE_LIMIT + 1, 'Over'),
    });

    await expect(host.hocuspocus.openDirectConnection('over.md')).rejects.toMatchObject({
      reason: PAGE_OPEN_REFUSAL,
    });
    expect(host.hocuspocus.documents.has('over.md')).toBe(false);
    expect(await listedSize(host, 'over.md')).toBe(DOCUMENT_OPEN_BYTE_LIMIT + 1);
  });

  test('a page over the line written while the folder host runs is listed with its stored size and time', async () => {
    const { host, folder } = await bootFolder({ 'small.md': '# Small\n' });
    await host.opening;
    const before = Date.now();
    const markdown = markdownOfBytes(600 * KIB, 'Later');

    await writeFile(join(folder, 'later.md'), markdown);
    await host.reconcile();

    await expect
      .poll(() => listedPage(host, 'later.md'), POLL)
      .toMatchObject({ kind: 'document', size: Buffer.byteLength(markdown) });
    const later = await listedPage(host, 'later.md');
    expect(Date.parse(later?.updatedAt ?? '')).toBeGreaterThanOrEqual(before - 1000);
  });

  test('a page trimmed below the line on disk is announced by a files signal on which the listing shows its new size, and then opens for editing', async () => {
    const { host, folder } = await bootFolder({
      'sub/trimmed.md': markdownOfBytes(600 * KIB, 'Trimmed'),
    });
    await expect(host.hocuspocus.openDirectConnection('sub/trimmed.md')).rejects.toMatchObject({
      reason: PAGE_OPEN_REFUSAL,
    });
    await host.settled();
    const trimmed = '# Trimmed, now small\n';
    const { sizes, files } = sizesListedOnFiles(host, 'sub/trimmed.md');
    const received = await files;

    await writeFile(join(folder, 'sub', 'trimmed.md'), trimmed);

    await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
    await expect.poll(() => sizes, POLL).toContain(Buffer.byteLength(trimmed));
    const reopened = await host.hocuspocus.openDirectConnection('sub/trimmed.md');
    expect(reopened.document?.getText('source').toString()).toBe(trimmed);
    await reopened.disconnect();
  });

  test('a page grown past the line on disk while open signals files, closes the open page and refuses the next open', async () => {
    const { host, folder } = await bootFolder({ 'sub/growing.md': '# Growing\n\nSmall.\n' });
    const page = openPage(host, 'sub/growing.md');
    await page.synced;
    await host.settled();
    const { sizes, files } = sizesListedOnFiles(host, 'sub/growing.md');
    const received = await files;

    await writeFile(join(folder, 'sub', 'growing.md'), markdownOfBytes(600 * KIB, 'Growing'));

    await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
    await expect.poll(() => sizes, POLL).toContain(600 * KIB);
    await expect.poll(() => host.hocuspocus.documents.has('sub/growing.md'), POLL).toBe(false);
    const reopened = openPage(host, 'sub/growing.md');
    await expect.poll(() => reopened.refusals, POLL).toContain(PAGE_OPEN_REFUSAL);
  });

  test('a page that a live edit takes past the line closes once all it received is stored, also what arrives meanwhile, and refuses the next open', async () => {
    const { host, folder } = await bootFolder({
      'sub/pasted.md': markdownOfBytes(510 * KIB, 'Pasted'),
      'sub/other.md': 'Other\n',
    });
    await host.settled();
    const window = new HocuspocusProviderWebsocket({ url: collabUrl(host) });
    onTestFinished(() => window.destroy());
    const beside = openPage(host, 'sub/pasted.md', window);
    const pasting = openPage(host, 'sub/pasted.md');
    await Promise.all([pasting.synced, beside.synced]);
    const received = await listenForFiles(host);
    const isStoring = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    onTestFinished(() => goOn.resolve());
    host.hocuspocus.configuration.extensions.unshift({
      async beforeSync({ documentName, type, payload }) {
        if (documentName !== 'sub/pasted.md' || type !== messageYjsUpdate) return;
        if (Y.decodeUpdate(payload).structs[0]?.id.client !== beside.document.clientID) return;
        isStoring.resolve();
        await goOn.promise;
      },
    });
    const write = ({ document }: OpenedPage, words: string) => {
      const source = document.getText('source');
      source.insert(source.length, `\n\n${words}\n`);
      return words;
    };

    const written = [write(beside, 'Being stored.')];
    await isStoring.promise;
    written.push(write(beside, 'Waits behind it.'), write(pasting, 'p'.repeat(20 * KIB)));
    await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
    written.push(write(beside, 'Sent while the page closes.'));
    await openPage(host, 'sub/other.md', window).synced;
    expect(host.hocuspocus.documents.has('sub/pasted.md')).toBe(true);
    goOn.resolve();

    await expect.poll(() => host.hocuspocus.documents.has('sub/pasted.md'), POLL).toBe(false);
    const reopened = openPage(host, 'sub/pasted.md');
    await expect.poll(() => reopened.refusals, POLL).toContain(PAGE_OPEN_REFUSAL);
    const file = join(folder, 'sub', 'pasted.md');
    await expect
      .poll(async () => {
        const saved = await readFile(file, 'utf8');
        return written.filter((words) => !saved.includes(words));
      }, POLL)
      .toEqual([]);
    expect(Buffer.byteLength(await readFile(file, 'utf8'))).toBeGreaterThan(
      DOCUMENT_OPEN_BYTE_LIMIT,
    );
  });
});
