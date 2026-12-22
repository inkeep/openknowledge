import { brotliDecompressSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { CloudImportHttpError, createCloudImportClient } from './import-client.ts';

const BRAIN_ID = 'brn_0123456789abcdef0123456789abcdef';
const IMPORT_ID = '6f1c9f7e-3b52-4d2a-9c6e-1f2a3b4c5d6e';

function errorResponse(
  status: number,
  code: string,
  data?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    {
      code,
      message: 'Current project permission could not be confirmed.',
      ...(data === undefined ? {} : { data }),
    },
    { status, headers },
  );
}

test.each([
  [401, 'UNAUTHORIZED', { type: 'urn:openknowledge:error:connection-unauthorized' }],
  [403, 'INSUFFICIENT_ROLE', { permission: 'can_edit' }],
  [403, 'BRAIN_ACTION_SUPERSEDED', { permission: 'can_edit' }],
  [503, 'BRAIN_ACTION_STALE', { permission: 'can_edit' }],
] as const)('a %i %s refusal keeps its code, message and data', async (status, code, data) => {
  const client = createCloudImportClient({
    projectUrl: `https://cloud.test/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async () => errorResponse(status, code, data),
  });
  const result = client.register(IMPORT_ID, {});
  await expect(result).rejects.toBeInstanceOf(CloudImportHttpError);
  await expect(result).rejects.toMatchObject({
    status,
    code,
    message: 'Current project permission could not be confirmed.',
    data,
    retryAfterMs: undefined,
  });
});

test.each([
  ['5', 5000],
  ['999999999999999999999999999999999999', 60000],
  ['invalid', undefined],
] as const)('import retry delay parses and bounds %s', async (header, retryAfterMs) => {
  const client = createCloudImportClient({
    projectUrl: `https://cloud.test/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async () =>
      errorResponse(503, 'BRAIN_ACTION_STALE', undefined, { 'retry-after': header }),
  });
  await expect(client.register(IMPORT_ID, {})).rejects.toMatchObject({ retryAfterMs });
});

test('each import step calls its route under /v1/brains/{brainId}/imports/{importId}', async () => {
  const calls: Array<{ method: string; url: string; body: string | null }> = [];
  const client = createCloudImportClient({
    projectUrl: `https://cloud.example/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async (url, init) => {
      calls.push({
        method: init.method ?? 'GET',
        url,
        body: typeof init.body === 'string' ? init.body : null,
      });
      return Response.json({
        id: IMPORT_ID,
        status:
          init.method === 'DELETE' ? 'canceled' : init.method === 'POST' ? 'sealed' : 'importing',
        nextBatchNumber: 2,
        ownerPrincipalId: 'owner',
        receipt: { digest: 'd' },
      });
    },
  });
  await client.register(IMPORT_ID, { batches: 1 });
  await client.batch(
    IMPORT_ID,
    1,
    '{"kind":"principal","records":[{"id":"local-a","displayName":null}]}',
    null,
  );
  await client.seal(IMPORT_ID, 'a'.repeat(64));
  await client.cancel(IMPORT_ID);
  const imports = `https://cloud.example/v1/brains/${BRAIN_ID}/imports/${IMPORT_ID}`;
  expect(calls).toEqual([
    { method: 'PUT', url: imports, body: '{"manifest":{"batches":1}}' },
    {
      method: 'PUT',
      url: `${imports}/batches/1`,
      body: '{"batch":{"kind":"principal","records":[{"id":"local-a","displayName":null}]}}',
    },
    { method: 'POST', url: `${imports}/seal`, body: `{"expectedDigest":"${'a'.repeat(64)}"}` },
    { method: 'DELETE', url: imports, body: null },
  ]);
});

test.each([
  { offered: ['br'], sent: 'br' },
  { offered: ['zstd', 'br'], sent: 'br' },
  { offered: ['zstd'], sent: null },
  { offered: undefined, sent: null },
])('a Cloud offering $offered for batches receives them as $sent', async ({ offered, sent }) => {
  const batches: RequestInit[] = [];
  const client = createCloudImportClient({
    projectUrl: `https://cloud.example/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async (url, init) => {
      if (url.includes('/batches/')) batches.push(init);
      return Response.json({
        id: IMPORT_ID,
        status: 'importing',
        nextBatchNumber: 1,
        ownerPrincipalId: 'owner',
        batchContentEncodings: offered,
      });
    },
  });
  const batchJson = JSON.stringify({ kind: 'principal', records: [{ id: 'é'.repeat(2000) }] });
  const { batchEncoding } = await client.register(IMPORT_ID, {});
  await client.batch(IMPORT_ID, 1, batchJson, batchEncoding);

  const [request] = batches;
  if (request === undefined) throw new Error('no batch was sent');
  const headers = new Headers(request.headers);
  expect(headers.get('content-encoding')).toBe(sent);
  expect(headers.get('content-type')).toBe('application/json');
  const received = Buffer.from(await new Response(request.body).arrayBuffer());
  expect((sent === null ? received : brotliDecompressSync(received)).toString()).toBe(
    `{"batch":${batchJson}}`,
  );
});

test('an out-of-order refusal carries the batch number the Cloud expects next', async () => {
  const client = createCloudImportClient({
    projectUrl: `https://cloud.example/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async () =>
      errorResponse(409, 'IMPORT_BATCH_OUT_OF_ORDER', { expectedBatchNumber: 3, batches: 6 }),
  });
  const refused = client.batch(IMPORT_ID, 5, '{}', null);
  await expect(refused).rejects.toMatchObject({
    status: 409,
    code: 'IMPORT_BATCH_OUT_OF_ORDER',
    data: { expectedBatchNumber: 3, batches: 6 },
  });
});

test('conversion marks skill companions inert on the Cloud import request', async () => {
  const calls: Array<{ url: string; method: string; headers: Headers }> = [];
  const client = createCloudImportClient({
    projectUrl: `https://cloud.example/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async (url, init) => {
      calls.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers) });
      return Response.json({ path: '.claude/skills/example/scripts/run.sh' });
    },
  });
  await client.asset(IMPORT_ID, {
    relPath: '.claude/skills/example/scripts/run.sh',
    bytes: Uint8Array.from([35, 33, 10]),
    sha256: 'a'.repeat(64),
    contentType: 'application/octet-stream',
    skillFile: true,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.method).toBe('PUT');
  expect(calls[0]?.url).toBe(
    `https://cloud.example/v1/brains/${BRAIN_ID}/imports/${IMPORT_ID}/asset?path=.claude%2Fskills%2Fexample%2Fscripts%2Frun.sh`,
  );
  expect(calls[0]?.headers.get('openknowledge-skill-file')).toBe('1');
  expect(calls[0]?.headers.get('content-type')).toBe('application/octet-stream');
});

test('a completed receipt or cancellation naming another import cannot finish this attempt', async () => {
  const client = createCloudImportClient({
    projectUrl: `https://cloud.example/brains/${BRAIN_ID}`,
    brainId: BRAIN_ID,
    token: async () => 'token',
    fetch: async (_, init) =>
      Response.json({
        status: init.method === 'POST' ? 'sealed' : 'canceled',
        id: 'another-import',
        receipt: { digest: 'a'.repeat(64) },
      }),
  });
  await expect(client.seal(IMPORT_ID, 'a'.repeat(64))).rejects.toMatchObject({
    code: 'invalid-response',
  });
  await expect(client.cancel(IMPORT_ID)).rejects.toMatchObject({ code: 'invalid-response' });
});
