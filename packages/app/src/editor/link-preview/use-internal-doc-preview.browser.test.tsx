import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { documentContent } from '@/test-utils/document-versions-fetch.test-helper';
import { useInternalDocPreview } from './use-internal-doc-preview.ts';

const pageListValue = () =>
  pageListDouble({
    pageTitles: new Map<string, string>([
      ['a.md', 'Doc A'],
      ['b.md', 'Doc B'],
    ]),
  });

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListValue(),
  useOptionalPageList: () => pageListValue(),
}));

interface RenderFrame {
  title: string | undefined;
  excerpt: string | undefined;
  backlinkCount: number | undefined;
}

const renderLog: RenderFrame[] = [];
const lastFrame = () => renderLog.at(-1);

function Probe({ documentPath }: { documentPath: string | null }) {
  const preview = useInternalDocPreview({ documentPath, anchor: null, enabled: true });
  renderLog.push({
    title: preview?.title,
    excerpt: preview?.excerpt,
    backlinkCount: preview?.backlinkCount,
  });
  return <output data-testid="excerpt">{preview?.excerpt ?? '(none)'}</output>;
}

const HANDBOOK = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ROADMAP = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function show(brainId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: pageCloudServer(), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    name: brainId,
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
}

type ReadText = (path: string, request: Request) => Response | Promise<Response>;

const counts = new Map<string, number>();
let countsAsked: string[];

function serve(readText: ReadText) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname.endsWith('/documents/content'))
      return readText(searchParams.get('path') ?? '', request);
    if (pathname.endsWith('/links/backlink-counts')) {
      const { paths }: { paths: string[] } = await request.json();
      countsAsked.push(...paths);
      return Response.json({
        counts: Object.fromEntries([...counts].filter(([path]) => paths.includes(path))),
      });
    }
    return publicApiError(404, 'NOT_FOUND', 'Not found');
  });
}

const bodyOf = (path: string, body = `Body of ${path}.`) =>
  Response.json(documentContent(path, `# Heading\n\n${body}`));

beforeEach(() => {
  renderLog.length = 0;
  countsAsked = [];
  counts.clear();
  counts.set('a.md', 3).set('b.md', 5);
  installClients(createWebClients({ cloudServer: pageCloudServer(), onSignedIn: () => {} }));
  show(HANDBOOK);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  __resetServerCapabilitiesStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useInternalDocPreview target binding', () => {
  test('the excerpt and the backlink count fill in for the bound target', async () => {
    serve((path) => bodyOf(path));
    render(<Probe documentPath="a.md" />);
    await waitFor(() =>
      expect(lastFrame()).toEqual({ title: 'Doc A', excerpt: 'Body of a.md.', backlinkCount: 3 }),
    );
  });

  test('a chip-to-chip target change never mixes the new title with stale async fields', async () => {
    serve((path) => bodyOf(path));
    const { rerender } = render(<Probe documentPath="a.md" />);
    await waitFor(() =>
      expect(lastFrame()).toMatchObject({ excerpt: 'Body of a.md.', backlinkCount: 3 }),
    );

    renderLog.length = 0;
    rerender(<Probe documentPath="b.md" />);
    expect(renderLog[0]).toEqual({ title: 'Doc B', excerpt: undefined, backlinkCount: undefined });

    await waitFor(() =>
      expect(lastFrame()).toEqual({ title: 'Doc B', excerpt: 'Body of b.md.', backlinkCount: 5 }),
    );
    const mixed = renderLog.filter(
      (frame) => frame.excerpt === 'Body of a.md.' || frame.backlinkCount === 3,
    );
    expect(mixed).toEqual([]);
  });
});

describe('looking at the same link again', () => {
  test('after the page was edited keeps the old text up until the new text arrives', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    serve((path) => bodyOf(path, 'First draft.'));
    const firstLook = render(<Probe documentPath="a.md" />);
    await waitFor(() =>
      expect(lastFrame()).toMatchObject({ excerpt: 'First draft.', backlinkCount: 3 }),
    );
    firstLook.unmount();

    const edited = Promise.withResolvers<Response>();
    serve(() => edited.promise);
    counts.set('a.md', 4);
    vi.setSystemTime(Date.now() + 60_000);
    renderLog.length = 0;
    render(<Probe documentPath="a.md" />);
    expect(renderLog[0]).toMatchObject({ excerpt: 'First draft.', backlinkCount: 3 });

    edited.resolve(bodyOf('a.md', 'Second draft.'));
    await waitFor(() =>
      expect(lastFrame()).toMatchObject({ excerpt: 'Second draft.', backlinkCount: 4 }),
    );
    expect(renderLog.map((frame) => frame.excerpt)).not.toContain(undefined);
  });

  test('after its page was taken away shows its old text no longer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date'] });
    serve((path) => bodyOf(path));
    const firstLook = render(<Probe documentPath="a.md" />);
    await waitFor(() => expect(lastFrame()).toMatchObject({ excerpt: 'Body of a.md.' }));
    firstLook.unmount();

    serve(() => publicApiError(403, 'FORBIDDEN', 'No access'));
    vi.setSystemTime(Date.now() + 60_000);
    render(<Probe documentPath="a.md" />);

    await waitFor(() => expect(lastFrame()).toMatchObject({ title: 'Doc A', excerpt: undefined }));
  });

  test('after its page could not be read asks again', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    serve(() => publicApiError(403, 'FORBIDDEN', 'No access'));
    const firstLook = render(<Probe documentPath="a.md" />);
    await waitFor(() => expect(warned).toHaveBeenCalledOnce());
    expect(lastFrame()).toMatchObject({ title: 'Doc A', excerpt: undefined });
    firstLook.unmount();

    serve((path) => bodyOf(path));
    render(<Probe documentPath="a.md" />);
    await waitFor(() => expect(lastFrame()).toMatchObject({ excerpt: 'Body of a.md.' }));
  });
});

test('leaving a brain while its preview loads is no failure, and the next brain previews its own page', async () => {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const cut = Promise.withResolvers<void>();
  serve(
    (_path, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason);
          cut.resolve();
        });
      }),
  );
  render(<Probe documentPath="a.md" />);
  await waitFor(() => expect(lastFrame()).toMatchObject({ backlinkCount: 3 }));

  serve((path) => bodyOf(path, 'The roadmap page.'));
  show(ROADMAP);

  await cut.promise;
  expect(await screen.findByText('The roadmap page.')).toBeVisible();
  expect(warned).not.toHaveBeenCalled();
});

test('a server without a link graph is not asked for a count', async () => {
  setAdvertisedServerCapabilities({ linkGraph: false });
  serve((path) => bodyOf(path));
  render(<Probe documentPath="a.md" />);
  await waitFor(() =>
    expect(lastFrame()).toEqual({
      title: 'Doc A',
      excerpt: 'Body of a.md.',
      backlinkCount: undefined,
    }),
  );
  expect(countsAsked).toEqual([]);
});

test('a page the server leaves out of its counts shows no count, never zero', async () => {
  counts.delete('a.md');
  serve((path) => bodyOf(path));
  render(<Probe documentPath="a.md" />);
  await waitFor(() => expect(lastFrame()).toMatchObject({ excerpt: 'Body of a.md.' }));
  await waitFor(() => expect(countsAsked).toEqual(['a.md']));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(lastFrame()).toEqual({
    title: 'Doc A',
    excerpt: 'Body of a.md.',
    backlinkCount: undefined,
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
