import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { ARRIVING_ASSET_LINK_GRACE_MS } from '@inkeep/openknowledge-core';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { advanceTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

await loadBrainListing();

const { PageHeader } = await import('./PageHeader');
const { PageListProvider } = await import('@/components/PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { resetArrivingAssetLinks } = await import('@/lib/arriving-asset-links');

const DUMMY_WS = 'ws://localhost:1/collab';
const providers: HocuspocusProvider[] = [];

function makePage(frontmatter: string) {
  const websocketProvider = new HocuspocusProviderWebsocket({ url: DUMMY_WS, autoConnect: false });
  const provider = new HocuspocusProvider({ websocketProvider, name: `cover-${providers.length}` });
  providers.push(provider);
  provider.document.getText('source').insert(0, `---\n${frontmatter}---\n\nBody\n`);
  return provider;
}

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  for (const provider of providers.splice(0)) {
    provider.destroy();
    provider.configuration.websocketProvider.destroy();
  }
});

describe('a cover a collaborator sets while the page is open', () => {
  const NEW = 'assets/new.png';
  const OLD = 'assets/old.png';
  const listingRequests: ((listed: readonly string[]) => void)[] = [];

  function assetRow(path: string) {
    return {
      kind: 'asset',
      documentPath: path,
      path,
      docExt: '.png',
      assetExt: '.png',
      mediaKind: 'image',
      size: 5,
      modified: '2026-01-01T00:00:00.000Z',
      isSymlink: false,
      targetPath: null,
    };
  }

  async function elapse(ms: number): Promise<void> {
    await advanceTime(ms);
    await advanceTime(0);
  }

  async function answerListing(listed: readonly string[]): Promise<void> {
    const answer = listingRequests.shift();
    if (answer === undefined) throw new Error('no listing request is waiting for an answer');
    answer(listed);
    await advanceTime(0);
  }

  async function openPage(provider: HocuspocusProvider, listed: readonly string[] = []) {
    renderWithI18n(
      <PageListProvider>
        <PageHeader provider={provider} />
      </PageListProvider>,
    );
    await advanceTime(0);
    await answerListing(listed);
  }

  async function peerWritesFrontmatter(
    provider: HocuspocusProvider,
    frontmatter: string,
  ): Promise<void> {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.document));
    const source = peer.getText('source');
    peer.transact(() => {
      source.delete(0, source.length);
      source.insert(0, `---\n${frontmatter}---\n\nBody\n`);
    });
    act(() =>
      Y.applyUpdate(
        provider.document,
        Y.encodeStateAsUpdate(peer, Y.encodeStateVector(provider.document)),
        'peer',
      ),
    );
    peer.destroy();
    await advanceTime(0);
  }

  function shown(): string {
    const header = screen.queryByTestId('page-header-cover');
    if (header === null) return 'nothing';
    const state = header.getAttribute('data-upload-state');
    if (state !== null) return state;
    return header.querySelector('img') === null ? 'nothing' : 'image';
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    __resetDocumentListInflightForTests();
    listingRequests.length = 0;
    listBrainEntries.mockImplementation(
      () =>
        new Promise<BrainListing>((resolve) => {
          listingRequests.push((listed) =>
            resolve(listingOf(listed.map((path) => assetRow(path)))),
          );
        }),
    );
  });

  afterEach(() => {
    cleanup();
    resetArrivingAssetLinks();

    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  test('shows Uploading until a listing fetched after the change still lacks its file, plus the grace, while a cover set in this window shows at once', async () => {
    const provider = makePage('title: Notes\n');
    await openPage(provider);
    expect(shown()).toBe('nothing');

    act(() => {
      const source = provider.document.getText('source');
      provider.document.transact(() => {
        source.delete(0, source.length);
        source.insert(0, `---\ntitle: Notes\ncover: /${OLD}\n---\n\nBody\n`);
      });
    });
    await advanceTime(0);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `title: Notes\ncover: /${NEW}\n`);
    expect(shown()).toBe('uploading');
    expect(screen.getByText('Uploading')).toBeTruthy();

    await elapse(300);
    expect(listingRequests).toHaveLength(1);
    await answerListing([]);
    expect(shown()).toBe('uploading');

    await elapse(ARRIVING_ASSET_LINK_GRACE_MS - 1);
    expect(shown()).toBe('uploading');

    await elapse(1);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `title: Renamed\ncover: /${NEW}\n`);
    expect(shown()).toBe('image');
  });

  test('keeps the cover the page opened with, shows Uploading for a new file until a later listing has it, and shows a listed one at once', async () => {
    const provider = makePage(`title: Notes\ncover: /${OLD}\n`);
    await openPage(provider);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `title: Renamed\ncover: /${OLD}\n`);
    expect(shown()).toBe('image');
    await elapse(300);
    expect(listingRequests).toHaveLength(0);

    await peerWritesFrontmatter(provider, `cover: "[[${NEW}]]"\n`);
    expect(shown()).toBe('uploading');
    await elapse(300);
    await answerListing([OLD, NEW]);
    expect(shown()).toBe('image');

    await peerWritesFrontmatter(provider, `cover: /${OLD}\n`);
    expect(shown()).toBe('image');
  });
});
