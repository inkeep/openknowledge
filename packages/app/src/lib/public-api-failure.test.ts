import {
  classifyPublicApiError,
  createPublicApiClient,
  listPublicApiProcedures,
  type PublicApiClient,
  publicApiCallNotSent,
  publicApiContract,
  publicApiScopeEnded,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  describePublicApiFailure,
  type PublicApiCall,
  type PublicApiFailurePair,
  publicApiCall,
  publicApiFailureReason,
  publicApiWriteDidNotApply,
  subscribeUnreadablePublicApiAnswers,
  thrownAsLostConnection,
  thrownWriteMayHaveApplied,
  warnUnreadablePublicApiResponse,
  writeOutcomeUnknown,
} from './public-api-failure';

function clientAnswering(answer: () => Response) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async () => answer(),
  });
}

function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => expect.unreachable('the call should fail'),
    (error: unknown) => error,
  );
}

describe('publicApiCall', () => {
  test('every procedure of the contract is called by its own name, and is a write unless the contract marks it a read', () => {
    const procedures = listPublicApiProcedures(publicApiContract);
    const called = procedures.map(({ path }) => {
      const { procedure, effect } = publicApiCall((api) =>
        path.reduce<unknown>((node, key) => Reflect.get(Object(node), key), api),
      );
      return { procedure, effect };
    });
    expect(called).toEqual(
      procedures.map(({ path, meta }) => ({
        procedure: path.join('.'),
        effect: meta.effect === 'read' ? 'read' : 'write',
      })),
    );
    expect(new Set(called.map(({ effect }) => effect))).toEqual(new Set(['read', 'write']));
  });

  test('hands the caller the procedure its descriptor was built from, and nothing else', () => {
    const update = publicApiCall((api) => api.me.settings.update);
    const get = async () => 'read';
    const write = async () => 'written';
    const client = { me: { settings: { get, update: write } } } as unknown as PublicApiClient;

    expect(update.select(client)).toBe(write);
  });
});

describe('publicApiFailureReason', () => {
  const read = publicApiCall((api) => api.me.settings.get);
  const write = publicApiCall((api) => api.me.settings.update);

  test.each<[string, PublicApiCall, PublicApiFailurePair, string]>([
    [
      'a write the API may have applied before failing',
      write,
      { source: 'api', kind: 'internal' },
      'unconfirmed',
    ],
    ['a write that timed out', write, { source: 'transport', kind: 'timeout' }, 'unconfirmed'],
    [
      'a write that failed before it was sent',
      write,
      { source: 'client', kind: 'internal' },
      'request-failed',
    ],
    ['a read that timed out', read, { source: 'transport', kind: 'timeout' }, 'unreachable'],
    ['a read answered by a gateway', read, { source: 'gateway', kind: 'timeout' }, 'gateway'],
  ])('reads %s', (_failed, call, failure, reason) => {
    expect(publicApiFailureReason(failure, new Map(), call)).toBe(reason);
  });
});

test('an answer this build cannot read reaches the subscribers until they unsubscribe', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    warn.mockRestore();
  });
  const heard = vi.fn();
  const unsubscribe = subscribeUnreadablePublicApiAnswers(heard);

  warnUnreadablePublicApiResponse('file-tree', 'documents.list', 200, ['items']);
  unsubscribe();
  warnUnreadablePublicApiResponse('file-tree', 'documents.list', 200, ['items']);

  expect(heard).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(2);
});

test.each([
  {
    thrown: 'a connection lost mid-request',
    error: new TypeError('Failed to fetch'),
    reads: { nothingSaved: false, mayBeSaved: true, lostConnection: true },
  },
  {
    thrown: 'a timeout',
    error: new DOMException('timed out', 'TimeoutError'),
    reads: { nothingSaved: false, mayBeSaved: true, lostConnection: false },
  },
  {
    thrown: 'a request never sent',
    error: publicApiCallNotSent(new Error('offline')),
    reads: { nothingSaved: true, mayBeSaved: false, lostConnection: false },
  },
  {
    thrown: 'a request never sent for want of a connection',
    error: publicApiCallNotSent(new TypeError('Failed to fetch')),
    reads: { nothingSaved: true, mayBeSaved: false, lostConnection: false },
  },
  {
    thrown: 'a request cut by a brain change',
    error: publicApiScopeEnded(new DOMException('cut', 'AbortError')),
    reads: { nothingSaved: false, mayBeSaved: true, lostConnection: false },
  },
  {
    thrown: 'any other error',
    error: new Error('Internal Server Error'),
    reads: { nothingSaved: false, mayBeSaved: false, lostConnection: false },
  },
])('a write that threw $thrown', ({ error, reads }) => {
  expect({
    nothingSaved: publicApiWriteDidNotApply(classifyPublicApiError(error)),
    mayBeSaved: thrownWriteMayHaveApplied(error),
    lostConnection: thrownAsLostConnection(error),
  }).toEqual(reads);
});

describe('a failed public API read described for a log line', () => {
  function describeListFailure(answer: () => Response) {
    return failureOf(clientAnswering(answer).workspaces.list({})).then(describePublicApiFailure);
  }

  test('names the status, code, message, problem type and reason of a refusal, even a reason the contract does not declare', async () => {
    const described = await describeListFailure(() =>
      Response.json(
        {
          code: 'CONFLICT',
          message: 'This request was made for a different account.',
          data: { reason: 'principal_mismatch', type: 'urn:openknowledge:error:conflict' },
        },
        { status: 409 },
      ),
    );

    expect(described).toEqual({
      kind: 'conflict',
      source: 'api',
      status: 409,
      code: 'CONFLICT',
      problemType: 'urn:openknowledge:error:conflict',
      reason: 'principal_mismatch',
      error: {
        name: 'ORPCError',
        message: 'This request was made for a different account.',
        stack: expect.any(String),
      },
    });
    expect(JSON.parse(JSON.stringify(described))).toEqual(described);
  });

  test('leaves out a reason or problem type that is free text rather than a short token', async () => {
    expect(
      await describeListFailure(() =>
        Response.json(
          {
            code: 'CONFLICT',
            message: 'Refused',
            data: { reason: 'refused for notes/private plan.md', type: 'x'.repeat(65) },
          },
          { status: 409 },
        ),
      ),
    ).toMatchObject({ status: 409, problemType: null, reason: null });
  });

  test('describes a read that got no answer as a transport failure with no status', async () => {
    expect(
      await describeListFailure(() => {
        throw new TypeError('Failed to fetch');
      }),
    ).toEqual({
      kind: 'network',
      source: 'transport',
      status: null,
      code: null,
      problemType: null,
      reason: null,
      error: { name: 'TypeError', message: 'Failed to fetch', stack: expect.any(String) },
    });
  });
});

test('a change whose answer a proxy timed out or lost is unconfirmed, and one a plain outage refused is not', () => {
  const unconfirmed = [408, 502, 503, 504].filter((status) => writeOutcomeUnknown({ status }));
  expect(unconfirmed).toEqual([408, 502, 504]);
});

describe('whether a recovery import may be sent again under a new key', () => {
  test.each([
    {
      answer: { code: 'SERVICE_UNAVAILABLE' },
      status: 503,
      reads: { nothingSaved: true, mayBeSaved: false, reason: 'unavailable' },
    },
    {
      answer: { code: 'PAYLOAD_TOO_LARGE' },
      status: 413,
      reads: { nothingSaved: true, mayBeSaved: false, reason: 'request-failed' },
    },
    {
      answer: {
        code: 'GATEWAY_TIMEOUT',
        data: {
          type: 'urn:openknowledge:error:write-outcome-unknown',
          reason: 'write_outcome_unknown',
        },
      },
      status: 504,
      reads: { nothingSaved: false, mayBeSaved: true, reason: 'unconfirmed' },
    },
    {
      answer: { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW' },
      status: 503,
      reads: { nothingSaved: false, mayBeSaved: true, reason: 'unconfirmed' },
    },
  ])('answered $status $answer.code', async ({ answer, status, reads }) => {
    const api = clientAnswering(() => Response.json({ message: 'Refused', ...answer }, { status }));
    const error = await failureOf(
      api.brains.files.import({
        brainId: 'brain-one',
        path: 'notes/plan.md',
        base64: 'IyBQbGFu',
        idempotencyKey: '4ce02547-1d9b-4f47-8e8c-002c3b2e31fd',
      }),
    );
    const failure = classifyPublicApiError(error);
    expect({
      nothingSaved: publicApiWriteDidNotApply(failure),
      mayBeSaved: thrownWriteMayHaveApplied(error),
      reason: publicApiFailureReason(
        failure,
        new Map(),
        publicApiCall((api) => api.brains.files.import),
      ),
    }).toEqual(reads);
  });
});
