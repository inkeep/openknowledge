import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takePagesCreatedHere } from '@/editor/pages-created-here';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  brainApiRoute,
  createsPage,
  pageCreatedAnswer,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { showBrainWindowInNode } from '@/test-utils/brain-window.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { brainPrincipalOverStorageLimit } from './brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { installClientFetchWrapper } from './client-fetch';
import { createPageRequest } from './create-page-request';
import { createNewPage } from './new-page-create';
import { noteServerLost } from './server-reachability';

beforeEach(() => {
  installWebStorageInNode();
  showBrainWindowInNode();
});
afterEach(() => {
  setBrowserBrainId(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetch(impl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(impl));
}

const created = (path: string) => ({ ok: true, path, documentId: documentItem(path).id });

describe('createPageRequest', () => {
  it('returns the server path and the ID of the page it created', async () => {
    stubFetch(async () => pageCreatedAnswer('untitled.md'));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual(created('untitled.md'));
  });

  it('recognizes a 503 that confirms a commit even with a retry delay', async () => {
    stubFetch(async () =>
      Response.json(
        { code: 'STORAGE_ERROR', message: 'Storage failed.', data: { committed: true } },
        { status: 503, headers: { 'Retry-After': '20' } },
      ),
    );
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed', committed: true },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'DOCUMENT_ALREADY_EXISTS',
      409,
      { title: 'A file named untitled already exists', nameTaken: true },
    ],
    ['NAME_COLLISION', 409, { title: 'A file named untitled already exists', nameTaken: true }],
    ['NOT_A_FOLDER', 409, { title: 'A file named untitled already exists' }],
    [
      'STORAGE_LIMIT_REACHED',
      507,
      { title: 'A file named untitled already exists', outOfStorage: true },
    ],
  ])('passes on what a %s refusal says and which kind it is', async (code, status, told) => {
    stubFetch(async () => publicApiError(status, code, 'A file named untitled already exists'));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status, ...told },
    });
  });

  it('says the brain could not finish opening rather than what the server said', async () => {
    stubFetch(async () =>
      Response.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'No.',
          data: { reason: 'unavailable', type: 'urn:openknowledge:error:brain-open-failed' },
          defined: true,
        },
        { status: 503 },
      ),
    );
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: {
        kind: 'http',
        status: 503,
        title: "This brain couldn't finish opening, so editing is off.",
        brainOpenFailed: true,
      },
    });
  });

  it.each([
    null,
    {},
    { document: { id: 'doc_1' } },
    { document: { id: 'doc_1', path: '' } },
    { document: { id: 'doc_1', path: 42 } },
    { document: { path: 'untitled.md' } },
    ['doc'],
    'doc',
  ])('rejects malformed success %j without retrying', async (body) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch(async () => Response.json(body));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a page from something in between', () => new Response('<html>success</html>')],
    [
      'JSON that breaks off',
      () => new Response('{"document', { headers: { 'content-type': 'application/json' } }),
    ],
  ])('never takes %s for a created page', async (_name, answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    stubFetch(async () => answer());
    const result = createPageRequest({ path: 'untitled.md' });
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ ok: false, error: { kind: 'network' } });
  });

  it.each([
    ['a request timeout', () => publicApiError(408, 'TIMEOUT', 'Timed out')],
    ['a bad gateway', () => publicApiError(502, 'BAD_GATEWAY', 'Bad gateway')],
    ['a gateway timeout', () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout')],
  ])(
    'keeps a create the server could not confirm, answered with %s, uncertain once its retries are used',
    async (_name, answer) => {
      vi.useFakeTimers();
      stubFetch(async () => answer());
      const result = createPageRequest({ path: 'untitled.md' });
      await vi.runAllTimersAsync();
      expect(await result).toEqual({ ok: false, error: { kind: 'unconfirmed' } });
      expect(fetch).toHaveBeenCalledTimes(4);
    },
  );

  it('resends a standalone create whose answer was lost with the same key', async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    const queue = [
      () => new Response('<html>Gateway Timeout</html>', { status: 504 }),
      () => pageCreatedAnswer('untitled.md'),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return (queue.shift() ?? (() => pageCreatedAnswer('untitled 2.md')))();
      }),
    );
    const result = createPageRequest({ path: 'untitled.md' });
    await vi.runAllTimersAsync();
    expect(await result).toEqual(created('untitled.md'));
    expect(sent[0]).toEqual({
      path: 'untitled.md',
      content: '',
      idempotencyKey: expect.any(String),
    });
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it.each([{}, { madeDuringSetup: true } as const])(
    'lets a caller managing retries %j see a timeout before a later name collision',
    async (options) => {
      vi.useFakeTimers();
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout'))
        .mockResolvedValueOnce(publicApiError(409, 'DOCUMENT_ALREADY_EXISTS', 'Taken'));
      vi.stubGlobal('fetch', send);
      const attempt = { ...options, callerManagedKey: '7d8f1c52-3b1e-4a36-9c0e-5f2d1a6b7c80' };
      const first = createPageRequest({ path: 'untitled.md' }, undefined, attempt);

      await vi.runAllTimersAsync();
      expect(await first).toEqual({ ok: false, error: { kind: 'unconfirmed' } });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await createPageRequest({ path: 'untitled.md' }, undefined, attempt)).toMatchObject({
        ok: false,
        error: { kind: 'http', status: 409, nameTaken: true },
      });
      for (const [, request] of send.mock.calls)
        expect(JSON.parse(String(request?.body))).toEqual({
          path: 'untitled.md',
          content: '',
          idempotencyKey: attempt.callerManagedKey,
        });
    },
  );

  it.each([
    [429, 'TOO_MANY_REQUESTS'],
    [503, 'SERVICE_UNAVAILABLE'],
  ])('passes on how long a %i answer asks to wait before sending again', async (status, code) => {
    stubFetch(async () =>
      Response.json({ code, message: 'Busy' }, { status, headers: { 'Retry-After': '20' } }),
    );
    const result = await createPageRequest({ path: 'untitled.md' });
    expect(result).toEqual({
      ok: false,
      error: { kind: 'http', status, title: 'Busy', retryAfterMs: 20_000 },
    });
  });

  it("cuts off an attempt that stalls once the caller's signal fires, as an answer that may have been applied", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_path: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const stop = () => reject(init?.signal?.reason);
            if (init?.signal?.aborted) stop();
            init?.signal?.addEventListener('abort', stop, { once: true });
          }),
      ),
    );
    const attempt = new AbortController();
    const result = createPageRequest({ path: 'untitled.md' }, undefined, {
      callerManagedKey: crypto.randomUUID(),
      signal: attempt.signal,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    attempt.abort(new DOMException('The attempt took too long', 'TimeoutError'));
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ ok: false, error: { kind: 'network' } });
  });

  it('logs an unreadable answer without exposing its content', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch(async () =>
      Response.json({ document: { id: 'doc_1', path: { secret: 'private content' } } }),
    );
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[files] public API response this build cannot read',
      { procedure: 'brains.documents.create', status: null, fields: ['document.path'] },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends the path and trusts the server name', async () => {
    stubFetch(async () => pageCreatedAnswer('server/chosen.mdx'));
    expect(await createPageRequest({ path: 'requested.mdx' })).toEqual(
      created('server/chosen.mdx'),
    );
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? expect.unreachable();
    expect(createsPage(url, init)).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({
      path: 'requested.mdx',
      content: '',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('comes back as a result rather than throwing when fetch rejects, as a create that may have been applied', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true });
    stubFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    const result = createPageRequest({ path: 'untitled.md' });
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ ok: false, error: { kind: 'network' } });
  });

  it('says a create was not sent when the browser was offline as it tried', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('navigator', { onLine: false });
    noteServerLost();
    stubFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'network', notSent: true },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('page creation through brain authorization', () => {
  function brainFetch(response: Response) {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => response.clone());
    vi.stubGlobal('window', {
      Event: globalThis.Event,
      fetch: transport,
      dispatchEvent: vi.fn(() => true),
      location: { origin: 'https://cloud.example', pathname: '/my-workspace/my-project/' },
    });
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'account-a'));
    const onBrainUnauthorized = vi.fn();
    const onBrainAuthorized = vi.fn();
    const onBrainAccountChanged = vi.fn();
    installClientFetchWrapper({
      onBrainUnauthorized,
      onBrainAuthorized,
      onBrainAccountChanged,
    });
    vi.stubGlobal('fetch', window.fetch);
    return {
      transport,
      onBrainUnauthorized,
      onBrainAuthorized,
      onBrainAccountChanged,
    };
  }

  it('scopes creation with the bound account', async () => {
    const { transport, onBrainAuthorized } = brainFetch(pageCreatedAnswer('server/chosen.mdx'));
    expect(await createPageRequest({ path: 'notes/requested.mdx' })).toEqual(
      created('server/chosen.mdx'),
    );
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'https://cloud.example/my-workspace/my-project/v1/brains/12345678-1234-4234-8234-123456789012/documents',
      expect.objectContaining({
        method: 'POST',
        headers: expect.any(Headers),
        body: expect.any(String),
      }),
    );
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toEqual({
      content: '',
      path: 'notes/requested.mdx',
      idempotencyKey: expect.any(String),
    });
    const headers = new Headers(transport.mock.calls[0]?.[1]?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('openknowledge-expected-principal-id')).toBe('account-a');
    expect(headers.get('openknowledge-client-protocol')).toBe('2');
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  it('keeps authorized malformed success uncertain without retrying', async () => {
    const { transport, onBrainAuthorized } = brainFetch(Response.json({}));
    expect(await createPageRequest({ path: 'notes/new.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(transport).toHaveBeenCalledOnce();
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401, title: 'Sign in required', authError: '' },
    { status: 403, title: 'Project access denied', authError: '' },
    { status: 409, title: 'Account changed', authError: 'principal_mismatch' },
  ])(
    'preserves authorization rejection $status without retrying',
    async ({ status, title, authError }) => {
      const { transport, onBrainUnauthorized, onBrainAuthorized, onBrainAccountChanged } =
        brainFetch(
          Response.json(
            {
              code: status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : 'CONFLICT',
              message: title,
            },
            { status, headers: { 'openknowledge-auth-error': authError } },
          ),
        );
      expect(await createPageRequest({ path: 'notes/new.md' })).toEqual({
        ok: false,
        error: { kind: 'http', status, title },
      });
      expect(transport).toHaveBeenCalledOnce();
      expect(onBrainAuthorized).not.toHaveBeenCalled();
      expect(onBrainUnauthorized.mock.calls).toEqual(
        status === 401 ? [['/my-workspace/my-project']] : [],
      );
      expect(onBrainAccountChanged).toHaveBeenCalledTimes(status === 409 ? 1 : 0);
    },
  );
});

describe('page creation while the workspace is over a storage limit', () => {
  function createRequestsSent() {
    return vi.mocked(fetch).mock.calls.filter(([input, init]) => createsPage(input, init)).length;
  }

  it('refuses an Editor out of storage for documents without asking the server', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageCreatedAnswer('untitled.md')),
    );
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(brainPrincipalOverStorageLimit('editor', 'documentStorage'));

    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 507, outOfStorage: true },
    });
    expect(createRequestsSent()).toBe(0);
  });
});

describe('a create sent again after its answer was lost', () => {
  const moved = { ...documentItem('old.md'), path: 'moved.md' };

  it('releases the page under the name it has now, found by the ID it was created with', async () => {
    const answers = [
      () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout'),
      () => pageCreatedAnswer('old.md'),
      () => Response.json(moved),
    ];
    const send = vi.fn(async (_url: string, _init?: RequestInit) =>
      (answers.shift() ?? expect.unreachable('sent too often'))(),
    );
    vi.stubGlobal('fetch', send);
    const released = vi.fn(() => true);

    const result = await createNewPage(storedDocumentPath('old.md'), {
      signal: new AbortController().signal,
      offline: () => false,
      tabClosed: () => false,
      send: (path, callerManagedKey, recovering) =>
        createPageRequest({ path }, undefined, { callerManagedKey, recovering }),
      freeName: () => expect.unreachable(),
      rename: () => expect.unreachable(),
      created: released,
      refused: () => expect.unreachable(),
      waitToResend: async () => {},
    });

    expect(result).toBe(true);
    const [first, second, read] = send.mock.calls;
    expect(second?.[1]?.body).toEqual(first?.[1]?.body);
    expect(brainApiRoute(String(read?.[0]))).toBe(`documents/${moved.id}`);
    expect(released).toHaveBeenCalledExactlyOnceWith('old.md', 'moved.md', moved.id);
  });

  it('is not released to the old name if its ID no longer resolves', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pageCreatedAnswer('old.md'))
      .mockResolvedValueOnce(publicApiError(404, 'NOT_FOUND', 'Deleted'));
    vi.stubGlobal('fetch', send);

    expect(
      await createPageRequest({ path: 'old.md' }, undefined, {
        callerManagedKey: crypto.randomUUID(),
        recovering: true,
      }),
    ).toEqual({
      ok: false,
      error: { kind: 'unconfirmed', committed: true, documentId: moved.id },
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('pages created here', () => {
  beforeEach(() => {
    takePagesCreatedHere();
  });

  it('records a created page, so an open tab under its name stays on it, but not a text file', async () => {
    stubFetch(async () => pageCreatedAnswer('guide/README.md'));
    await createPageRequest({ path: 'guide/README.md' });
    stubFetch(async () => pageCreatedAnswer('notes/run.sh'));
    await createPageRequest({ path: 'notes/run.sh' });
    expect(takePagesCreatedHere()).toEqual(new Set(['guide/README.md']));
  });

  it('counts every create, text files and a name used again after a rename included', async () => {
    vi.resetModules();
    const fresh = await import('./create-page-request');
    const { proactiveCardsStore } = await import('./proactive-cards-store');
    stubFetch(async () => pageCreatedAnswer('untitled.md'));
    await fresh.createPageRequest({ path: 'untitled.md' });
    await fresh.createPageRequest({ path: 'untitled.md' });
    stubFetch(async () => pageCreatedAnswer('notes/run.sh'));
    await fresh.createPageRequest({ path: 'notes/run.sh' });
    expect(proactiveCardsStore.getSnapshot().filesCreated).toBe(3);
  });

  it('does not record a page whose create finished after a brain switch', async () => {
    const scopeBefore = getBrainScope();
    stubFetch(async () => {
      switchBrainScope({ brainPath: '/other/project' });
      return pageCreatedAnswer('guide/README.md');
    });
    await createPageRequest({ path: 'guide/README.md' });
    const recorded = takePagesCreatedHere();
    switchBrainScope(scopeBefore);
    expect(recorded).toEqual(new Set());
  });
});
