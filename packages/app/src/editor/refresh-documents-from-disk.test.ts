import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import { DOCUMENT_REFRESH_MAX_DOCS } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshDocumentsFromDisk } from './refresh-documents-from-disk';

const LOCAL_ORIGIN = 'http://127.0.0.1:4100';

type StubFetch = (url: URL | string, init: RequestInit) => Promise<Response>;

let serverFetch: ReturnType<typeof vi.fn<StubFetch>> | undefined;

const connectLocalApi = vi.hoisted(() => vi.fn());
vi.mock('@/lib/local-api-client', () => ({ connectLocalApi }));

beforeEach(() => {
  serverFetch = undefined;
  connectLocalApi.mockReset();
  connectLocalApi.mockImplementation(
    async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      serverFetch === undefined
        ? undefined
        : createLocalApiClient({ ...options, origin: LOCAL_ORIGIN, fetch: serverFetch }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

function serve(): ReturnType<typeof vi.fn<StubFetch>> {
  const fetchMock = vi.fn<StubFetch>();
  serverFetch = fetchMock;
  return fetchMock;
}

function counts(): Response {
  return Response.json({ found: 0 });
}

async function requested(
  fetchMock: ReturnType<typeof vi.fn<StubFetch>>,
): Promise<{ path: string; paths: string[] }[]> {
  return Promise.all(
    fetchMock.mock.calls.map(async ([url, init]) => {
      const request = url instanceof Request ? url : new Request(url, init);
      const body: { paths?: unknown } = await request.clone().json();
      return {
        path: new URL(request.url).pathname,
        paths: Array.isArray(body.paths) ? body.paths.map(String) : [],
      };
    }),
  );
}

describe('refreshDocumentsFromDisk', () => {
  it('asks the local server to re-read every open document, in batches the procedure accepts', async () => {
    const fetchMock = serve().mockImplementation(async () => counts());
    const paths = [
      'draft.mdx',
      'README.MD',
      'notes/config.yaml',
      ...Array.from({ length: DOCUMENT_REFRESH_MAX_DOCS + 3 }, (_, i) => `doc-${i}.md`),
    ];

    await refreshDocumentsFromDisk(paths);

    const batches = await requested(fetchMock);
    expect(batches.map((batch) => batch.paths.length)).toEqual([DOCUMENT_REFRESH_MAX_DOCS, 6]);
    expect(batches.flatMap((batch) => batch.paths)).toEqual(paths);
    expect(new Set(batches.map((batch) => batch.path))).toEqual(
      new Set(['/v1/local/documents/refresh']),
    );
  });

  it('sends nothing when no document is open', async () => {
    const fetchMock = serve();
    await refreshDocumentsFromDisk([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(connectLocalApi).not.toHaveBeenCalled();
  });

  it('sends nothing and reports no failure when there is no local server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await refreshDocumentsFromDisk(['doc-0']);
    expect(connectLocalApi).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', () => Promise.reject(new TypeError('offline')), { message: 'offline' }],
    [
      'is refused',
      async () =>
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
          { status: 500 },
        ),
      { status: 500 },
    ],
  ])('logs a request that %s and still sends the next batch', async (_, answer, logged) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = serve()
      .mockImplementationOnce(answer)
      .mockImplementation(async () => counts());
    const paths = Array.from({ length: DOCUMENT_REFRESH_MAX_DOCS + 1 }, (_, i) => `doc-${i}.md`);

    await refreshDocumentsFromDisk(paths);

    expect((await requested(fetchMock)).flatMap((batch) => batch.paths)).toEqual(paths);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'ok-document-refresh-request-failed',
        docCount: DOCUMENT_REFRESH_MAX_DOCS,
        ...logged,
      },
    ]);
  });
});
