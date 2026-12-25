import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takePagesCreatedHere } from '@/editor/pages-created-here';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { brainPrincipalOverStorageLimit } from './brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { createPageRequest } from './create-page-request';
import { noteServerLost } from './server-reachability';

vi.mock('./brain-api-fetch', async () => ({
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

beforeEach(installWebStorageInNode);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetch(impl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(impl));
}

describe('createPageRequest', () => {
  it('recognizes a 503 that confirms a commit even with a retry delay', async () => {
    stubFetch(async () =>
      Response.json({ committed: true }, { status: 503, headers: { 'Retry-After': '20' } }),
    );
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed', committed: true },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('surfaces the RFC 9457 title on a server rejection', async () => {
    stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            type: 'urn:openknowledge:error:document-already-exists',
            title: 'A file named untitled already exists',
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    );
    const result = await createPageRequest({ path: 'untitled.md' });
    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'http',
        status: 409,
        title: 'A file named untitled already exists',
        nameTaken: true,
      },
    });
  });

  it('does not take a refusal for another account as a taken name', async () => {
    stubFetch(async () => Response.json({ title: 'Account changed' }, { status: 409 }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 409, title: 'Account changed' },
    });
  });

  it('rejects a success that names an empty path', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch(async () => Response.json({ documentPath: '' }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
  });

  it('treats an unreadable successful response as invalid without retrying', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const aborted = new DOMException('Aborted', 'AbortError');
    const response = Response.json({ documentPath: 'committed.md' });
    vi.spyOn(response, 'json').mockRejectedValue(aborted);
    stubFetch(async () => response);
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[create-page-request\]/), aborted);
  });

  it('leaves the HTTP title absent when the rejection names none', async () => {
    stubFetch(async () => Response.json({}, { status: 500 }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 500 },
    });
  });

  it.each([408, 502, 504])(
    'keeps a create answered %i, which the server could not confirm, uncertain once its retries are used',
    async (status) => {
      vi.useFakeTimers();
      stubFetch(async () => new Response('<html>Gateway</html>', { status }));
      const created = createPageRequest({ path: 'untitled.md' });
      await vi.runAllTimersAsync();
      expect(await created).toEqual({ ok: false, error: { kind: 'unconfirmed' } });
      expect(fetch).toHaveBeenCalledTimes(4);
    },
  );

  it('lets a caller managing retries see a timeout before a later name collision', async () => {
    vi.useFakeTimers();
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(
        Response.json(
          {
            type: 'urn:openknowledge:error:document-already-exists',
            title: 'Taken',
          },
          { status: 409 },
        ),
      );
    vi.stubGlobal('fetch', send);
    const attempt = { callerManagedKey: 'key-of-this-new-page' };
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
        idempotencyKey: attempt.callerManagedKey,
      });
  });

  it.each([429, 503])(
    'passes on how long a %i answer asks to wait before sending again',
    async (status) => {
      stubFetch(
        async () =>
          new Response(JSON.stringify({ title: 'Busy' }), {
            status,
            headers: { 'content-type': 'application/problem+json', 'Retry-After': '20' },
          }),
      );
      const result = await createPageRequest({ path: 'untitled.md' });
      expect(result).toEqual({
        ok: false,
        error: { kind: 'http', status, title: 'Busy', retryAfterMs: 20_000 },
      });
    },
  );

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
    const created = createPageRequest({ path: 'untitled.md' }, undefined, {
      signal: attempt.signal,
    });
    attempt.abort(new DOMException('The attempt took too long', 'TimeoutError'));
    await vi.runAllTimersAsync();
    expect(await created).toEqual({ ok: false, error: { kind: 'network' } });
  });

  it('logs schema failure without exposing response content', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch(async () => Response.json({ documentPath: { secret: 'private content' } }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[create-page-request] invalid success response:',
      { bodyType: 'object', issues: [{ code: 'invalid_type', path: ['documentPath'] }] },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends the path and trusts the server name', async () => {
    stubFetch(async () => Response.json({ documentPath: 'server/chosen.mdx', extra: true }));
    expect(await createPageRequest({ path: 'requested.mdx' })).toEqual({
      ok: true,
      path: 'server/chosen.mdx',
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      path: 'requested.mdx',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('keeps HTTP rejection distinct when its body is malformed', async () => {
    stubFetch(async () => new Response('not json', { status: 400 }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 400, title: expect.stringContaining('HTTP 400') },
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

describe('page creation while the workspace is over a storage limit', () => {
  afterEach(() => setBrowserBrainId(null));

  function createRequestsSent() {
    return vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('brain:createPage')).length;
  }

  it('refuses an Editor out of storage for documents without asking the server', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ documentPath: 'untitled.md' })),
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

describe('pages created here', () => {
  beforeEach(() => {
    takePagesCreatedHere();
  });

  it('records a created page, so an open tab under its name stays on it, but not a text file', async () => {
    stubFetch(async () => Response.json({ documentPath: 'guide/README.md' }));
    await createPageRequest({ path: 'guide/README.md' });
    stubFetch(async () => Response.json({ documentPath: 'notes/run.sh' }));
    await createPageRequest({ path: 'notes/run.sh' });
    expect(takePagesCreatedHere()).toEqual(new Set(['guide/README.md']));
  });

  it('counts every create, text files and a name used again after a rename included', async () => {
    vi.resetModules();
    const fresh = await import('./create-page-request');
    const { proactiveCardsStore } = await import('./proactive-cards-store');
    stubFetch(async () => Response.json({ documentPath: 'untitled.md' }));
    await fresh.createPageRequest({ path: 'untitled.md' });
    await fresh.createPageRequest({ path: 'untitled.md' });
    await fresh.createPageRequest({ path: 'notes/run.sh' });
    expect(proactiveCardsStore.getSnapshot().filesCreated).toBe(3);
  });

  it('does not record a page whose create finished after a brain switch', async () => {
    const scopeBefore = getBrainScope();
    stubFetch(async () => {
      switchBrainScope({ brainPath: '/other/project' });
      return Response.json({ documentPath: 'guide/README.md' });
    });
    await createPageRequest({ path: 'guide/README.md' });
    const recorded = takePagesCreatedHere();
    switchBrainScope(scopeBefore);
    expect(recorded).toEqual(new Set());
  });
});
