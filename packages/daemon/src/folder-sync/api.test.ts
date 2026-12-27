import { describe, expect, test, vi } from 'vitest';
import { createAuthenticatedTransport } from '../transport.ts';
import { createFolderSyncApi, failureOf, refusesUnchangedRequest } from './api.ts';

const URL_OF_BRAIN = 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111';

function refusedWith(
  status: number,
  code: string,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return createFolderSyncApi(
    URL_OF_BRAIN,
    createAuthenticatedTransport(
      URL_OF_BRAIN,
      async () => ({ authorization: 'Bearer test' }),
      async () => Response.json({ code, message: 'refused', data }, { status, headers }),
    ),
  );
}

async function failureFrom(
  status: number,
  code: string,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  try {
    await refusedWith(status, code, data, headers).capabilities();
  } catch (error) {
    return failureOf(error);
  }
  throw new Error('the refused request resolved');
}

describe('a folder sync request the cloud refuses for brain access', () => {
  test('says when the workspace being read-only is the only thing blocking it', async () => {
    expect(
      await failureFrom(409, 'WORKSPACE_READ_ONLY', {
        permission: 'can_edit',
        reasons: ['workspace_read_only'],
      }),
    ).toEqual({ kind: 'forbidden', onlyWorkspaceReadOnly: true });
  });

  test.each([
    [
      'a missing role',
      403,
      'INSUFFICIENT_ROLE',
      { permission: 'can_edit', reasons: ['insufficient_role'] },
    ],
    [
      'a read-only workspace and a missing role together',
      409,
      'WORKSPACE_READ_ONLY',
      { permission: 'can_edit', reasons: ['workspace_read_only', 'insufficient_role'] },
    ],
    ['no reasons', 403, 'FORBIDDEN', {}],
  ])('is not read-only-only for %s', async (_case, status, code, data) => {
    expect(await failureFrom(status, code, data)).toEqual({
      kind: 'forbidden',
      onlyWorkspaceReadOnly: false,
    });
  });
});

describe('a folder sync operation whose predecessor is not applied', () => {
  test.each([
    ['still pending, with Retry-After', { 'retry-after': '2' }, 2_000],
    ['refused, without Retry-After', {}, null],
  ])('is retryable only while the predecessor is %s', async (_case, headers, retryAfterMs) => {
    expect(await failureFrom(409, 'FOLDER_SYNC_DEPENDENCY_PENDING', {}, headers)).toMatchObject({
      kind: 'refused',
      reason: 'dependency_pending',
      retryAfterMs,
    });
  });
});

describe('a folder sync answer with a code this version does not know', () => {
  test.each([
    [
      409,
      'FOLDER_SYNC_NEW_REFUSAL',
      {},
      {
        kind: 'refused',
        status: 409,
        code: 'FOLDER_SYNC_NEW_REFUSAL',
        reason: null,
        retryAfterMs: null,
      },
    ],
    [
      409,
      'FOLDER_SYNC_NEW_REFUSAL',
      { 'retry-after': '3' },
      { kind: 'refused', code: 'FOLDER_SYNC_NEW_REFUSAL', reason: null, retryAfterMs: 3_000 },
    ],
    [422, 'NEW_INPUT_RULE', {}, { kind: 'refused', status: 422, reason: null }],
    [413, 'PAYLOAD_TOO_LARGE', {}, { kind: 'refused', code: 'PAYLOAD_TOO_LARGE', reason: null }],
    [400, 'NEW_INPUT_RULE', {}, { kind: 'invalid' }],
    [403, 'NEW_ACCESS_RULE', {}, { kind: 'forbidden', onlyWorkspaceReadOnly: false }],
    [503, 'NEW_OUTAGE', { 'retry-after': '4' }, { kind: 'unavailable', retryAfterMs: 4_000 }],
    [503, 'NEW_OUTAGE', {}, { kind: 'unavailable', retryAfterMs: null }],
    [
      503,
      'MEMBERSHIP_PENDING',
      { 'retry-after': '2' },
      { kind: 'unavailable', retryAfterMs: 2_000 },
    ],
    [
      503,
      'BRAIN_ACTION_STALE',
      { 'retry-after': '2' },
      { kind: 'unavailable', retryAfterMs: 2_000 },
    ],
    [507, 'STORAGE_LIMIT_REACHED', {}, { kind: 'unavailable', retryAfterMs: null }],
  ])(
    'is handled by its status %i (%s), never as a malformed reply',
    async (status, code, headers, expected) => {
      expect(await failureFrom(status, code, {}, headers)).toMatchObject(expected);
    },
  );
});

describe('a folder sync answer with a code this version knows and data it does not', () => {
  test.each([
    [
      409,
      'FOLDER_SYNC_BATCH_ACTIVE',
      { activeBatchId: { id: 'later' } },
      { kind: 'refused', reason: 'batch_active', activeBatchId: null },
    ],
    [
      409,
      'FOLDER_SYNC_BINDING_NOT_CURRENT',
      { folderSyncRefusal: 'binding_retired', committed: false },
      {
        kind: 'identity-refused',
        refusal: 'binding_retired',
        reason: 'binding_not_current',
      },
    ],
    [
      409,
      'UPGRADE_REQUIRED',
      { folderSyncRefusal: 'protocol_retired', committed: false, reason: 'upgrade_required' },
      { kind: 'client-outdated' },
    ],
    [503, 'FOLDER_SYNC_UNAVAILABLE', { cause: 'moving' }, { kind: 'unavailable', cause: 'moving' }],
    [
      400,
      'FOLDER_SYNC_MANIFEST_INVALID',
      { problems: [{ rule: 'later_rule', detail: 'new' }] },
      { kind: 'refused', reason: 'invalid_manifest' },
    ],
  ])('is still read by its code: %i %s', async (status, code, data, expected) => {
    expect(await failureFrom(status, code, data)).toMatchObject(expected);
  });
});

describe('whether sending a refused folder sync request again unchanged can succeed', () => {
  test.each([
    ['content that does not match', 400, 'CONTENT_MISMATCH', {}, {}, true],
    ['a later rule on the request', 422, 'NEW_INPUT_RULE', {}, {}, true],
    ['a later invalid request', 400, 'NEW_INPUT_RULE', {}, {}, true],
    ['a later rule that asks for a wait', 422, 'NEW_LIMIT', {}, { 'retry-after': '3' }, false],
    ['an invalid request with a wait', 400, 'NEW_LIMIT', {}, { 'retry-after': '3' }, false],
    ['an upload that ended early', 409, 'ASSET_NOT_READY', { state: 'incomplete' }, {}, false],
    ['a revoked binding', 409, 'FOLDER_SYNC_BINDING_REVOKED', {}, {}, false],
    ['a closed batch', 409, 'FOLDER_SYNC_DETAILS_COMPACTED', {}, {}, false],
    ['a full brain', 507, 'STORAGE_FULL', {}, {}, false],
    ['a missing role', 403, 'INSUFFICIENT_ROLE', { permission: 'can_edit' }, {}, false],
    ['an outage', 503, 'FOLDER_SYNC_UNAVAILABLE', { cause: 'busy' }, { 'retry-after': '2' }, false],
  ])('is read from the answer to %s', async (_case, status, code, data, headers, refused) => {
    const failure = await failureFrom(status, code, data, headers);
    expect(failure !== null && refusesUnchangedRequest(failure)).toBe(refused);
  });
});

describe('a folder sync write whose outcome the cloud lost', () => {
  test('is an unknown outcome, not an incompatible reply', async () => {
    expect(await failureFrom(504, 'WRITE_OUTCOME_UNKNOWN', {})).toEqual({
      kind: 'unreachable',
      answered: true,
    });
  });
});

describe('a folder sync answer that asks for a wait', () => {
  test.for([
    ['a plain text', 'Too Many Requests', 'text/plain'],
    ['an empty', null, 'text/plain'],
    ['an unreadable JSON', '<html>Too Many Requests</html>', 'application/json'],
  ] as const)(
    'a gateway 429 with %s body keeps its Retry-After without claiming the cloud refused the write',
    async ([, body, contentType]) => {
      const api = createFolderSyncApi(
        URL_OF_BRAIN,
        createAuthenticatedTransport(
          URL_OF_BRAIN,
          async () => ({ authorization: 'Bearer test' }),
          async () =>
            new Response(body, {
              status: 429,
              headers: { 'Content-Type': contentType, 'Retry-After': '7' },
            }),
        ),
      );
      expect(await api.capabilities().catch(failureOf)).toEqual({
        kind: 'unavailable',
        cause: null,
        retryAfterMs: 7_000,
      });
    },
  );

  test.for([
    ['7', { kind: 'unavailable', cause: null, retryAfterMs: 7_000 }],
    [undefined, { kind: 'unreachable', answered: false }],
  ] as const)(
    'a 503 whose connection drops on the way, with Retry-After %s, is asked again after that wait',
    async ([retryAfter, expected]) => {
      const api = createFolderSyncApi(
        URL_OF_BRAIN,
        createAuthenticatedTransport(
          URL_OF_BRAIN,
          async () => ({ authorization: 'Bearer test' }),
          async () =>
            new Response(
              new ReadableStream({ pull: (body) => body.error(new TypeError('terminated')) }),
              {
                status: 503,
                headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
              },
            ),
        ),
      );
      expect(await api.capabilities().catch(failureOf)).toEqual(expected);
    },
  );

  test.for([502, 503] as const)(
    'a gateway %i with a plain text body keeps its Retry-After',
    async (status) => {
      const api = createFolderSyncApi(
        URL_OF_BRAIN,
        createAuthenticatedTransport(
          URL_OF_BRAIN,
          async () => ({ authorization: 'Bearer test' }),
          async () =>
            new Response('Service Unavailable', {
              status,
              headers: { 'Content-Type': 'text/plain', 'Retry-After': '7' },
            }),
        ),
      );
      expect(await api.capabilities().catch(failureOf)).toEqual({
        kind: 'unavailable',
        cause: null,
        retryAfterMs: 7_000,
      });
    },
  );

  test.each([
    [503, 'FOLDER_SYNC_UNAVAILABLE', { cause: 'busy' }, '7', 7_000],
    [429, 'BRAIN_BUSY', {}, '3', 3_000],
    [409, 'ASSET_NOT_READY', { state: 'uploading' }, '2', 2_000],
    [500, 'INTERNAL_SERVER_ERROR', {}, undefined, null],
  ])(
    'carries the Retry-After delay of %i %s',
    async (status, code, data, retryAfter, retryAfterMs) => {
      expect(
        await failureFrom(
          status,
          code,
          data,
          retryAfter === undefined ? {} : { 'retry-after': retryAfter },
        ),
      ).toMatchObject({ retryAfterMs });
    },
  );
});

test('a refused read can wait a full minute and reports a second refusal without looping', async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const sent: number[] = [];
    let until = 0;
    const transport = createAuthenticatedTransport(
      URL_OF_BRAIN,
      async () => ({ authorization: 'Bearer test' }),
      async () => {
        sent.push(Date.now());
        return Response.json(
          { code: 'TOO_MANY_REQUESTS', message: 'Wait' },
          {
            status: 429,
            headers: { 'retry-after': '60' },
          },
        );
      },
      undefined,
      undefined,
      undefined,
      {
        async wait(signal) {
          if (until > Date.now())
            await new Promise((resolve) => setTimeout(resolve, until - Date.now()));
          signal.throwIfAborted();
        },
        deferUntil(at) {
          until = at;
        },
      },
    );
    const refusal = createFolderSyncApi(URL_OF_BRAIN, transport).capabilities().catch(failureOf);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sent).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await refusal).toMatchObject({ kind: 'unavailable', retryAfterMs: 60_000 });
    expect(sent).toEqual([0, 60_000]);
    expect(until).toBe(120_000);
  } finally {
    vi.useRealTimers();
  }
});

test('a reply that fails validation is still a malformed reply', async () => {
  const api = createFolderSyncApi(
    URL_OF_BRAIN,
    createAuthenticatedTransport(
      URL_OF_BRAIN,
      async () => ({ authorization: 'Bearer test' }),
      async () => Response.json({ protocol: 'one', operations: 'none' }),
    ),
  );
  await expect(api.capabilities()).rejects.toSatisfy(
    (error) => failureOf(error)?.kind === 'malformed',
  );
});

describe('a folder sync request the cloud answers with a 404', () => {
  async function notFoundFailure(data: Record<string, unknown>) {
    const api = createFolderSyncApi(
      URL_OF_BRAIN,
      createAuthenticatedTransport(
        URL_OF_BRAIN,
        async () => ({ authorization: 'Bearer test' }),
        async () =>
          Response.json({ code: 'NOT_FOUND', message: 'not found', data }, { status: 404 }),
      ),
    );
    try {
      await api.capabilities();
    } catch (error) {
      return failureOf(error);
    }
    throw new Error('the request resolved');
  }

  test('reads a brain the account cannot see as lost access, never as a missing item', async () => {
    expect(await notFoundFailure({ resource: 'brain' })).toEqual({
      kind: 'forbidden',
      onlyWorkspaceReadOnly: false,
    });
  });

  test('keeps a missing item as missing', async () => {
    expect(await notFoundFailure({ resource: 'document' })).toEqual({
      kind: 'missing',
      resource: 'document',
    });
  });
});
