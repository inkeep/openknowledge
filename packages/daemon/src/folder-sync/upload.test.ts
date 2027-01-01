import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import type { FolderSyncAssetPublicationOperation } from '@inkeep/openknowledge-core/public-api';
import {
  type FolderSyncStagingRefusal,
  partsDigest,
  type UploadLifecycleProblemType,
  uploadProblemAnswer,
  uploadProblemStatus,
} from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { etagOf, sha256Bytes, wholeFileEtag } from '../asset-model.ts';
import { AssetAdmissionRefused } from '../failure-classes.ts';
import { createAuthenticatedTransport, type FolderSyncRefusalNotice } from '../transport.ts';
import { uploadCreateBodyRefusal } from '../upload-create-contract.test-helper.ts';
import type { FolderSyncFailure } from './api.ts';
import { identityHeaderValue } from './identity.ts';
import {
  type AssetUploadInput,
  SharedUplink,
  stagingStop,
  type UploadAttempt,
  uploadAssetBytes,
} from './upload.ts';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_URL = `https://cloud.test/projects/${BRAIN_ID}`;
const IDENTITY = {
  bindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  incarnationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};
const BYTES = new TextEncoder().encode('attachment bytes');
const OWNED_UPLOAD = '0190f5d2-3c4b-7a8d-9e0f-000000000001';
const SENT_UPLOAD = '0190f5d2-3c4b-7a8d-9e0f-000000000002';
const STAGED_UPLOAD = '0190f5d2-3c4b-7a8d-9e0f-000000000003';

const createdAnswer = (uploadId: string, size: number) => ({
  kind: 'upload',
  id: uploadId,
  brainId: BRAIN_ID,
  status: 'uploading',
  reason: null,
  path: 'img/a.png',
  name: 'a.png',
  size,
  mode: 'single',
  partSize: size,
  partCount: 1,
  partsReceived: [],
  expiresAt: '2026-10-22T00:00:00.000Z',
  requestId: null,
  createdBy: { id: 'usr-1', name: '', image: null, email: '' },
  createdAt: '2026-10-21T00:00:00.000Z',
  result: null,
  maxConcurrentParts: 1,
  pageUrl: null,
});

function operation(): FolderSyncAssetPublicationOperation {
  return {
    kind: 'asset_update',
    operationId: 'op-1',
    dependsOn: [],
    guards: [],
    path: 'img/a.png',
    item: {
      resource: { kind: 'asset', itemId: randomUUID() },
      expected: { kind: 'snapshot', version: 'ofs1.v1' },
    },
    content: {
      digest: `sha256:${createHash('sha256').update(BYTES).digest('hex')}`,
      length: BYTES.byteLength,
      contentType: 'image/png',
    },
  };
}

const STAGING_REFUSALS: readonly FolderSyncStagingRefusal[] = [
  'binding_not_found',
  'batch_not_found',
  'operation_not_found',
  'binding_revoked',
  'stale_incarnation',
  'batch_staging',
  'batch_closed',
  'operation_terminal',
  'not_an_asset_publication',
  'content_mismatch',
  'name_mismatch',
  'not_supported',
];

describe('folder sync upload refusals', () => {
  let directory: string;
  let file: string;
  let testSignal: AbortSignal;

  beforeEach(({ signal }) => {
    testSignal = signal;
    directory = mkdtempSync(join(tmpdir(), 'ok-folder-sync-upload-'));
    file = join(directory, 'a.png');
    writeFileSync(file, BYTES);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  async function watchedReadOffsets(): Promise<() => unknown[]> {
    const handle = await open(file);
    const read = vi.spyOn(Object.getPrototypeOf(handle) as FileHandle, 'read');
    onTestFinished(() => read.mockRestore());
    await handle.close();
    return () => read.mock.calls.map((args: readonly unknown[]) => args[3]);
  }

  async function attempt(status: number, body: unknown): Promise<UploadAttempt> {
    return uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      fetch: async () => Response.json(body, { status }),
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'ok-upload-test',
    });
  }

  test.each(['outside-leaf', 'inside-leaf', 'outside-parent', 'inside-parent'] as const)(
    'refuses %s substituted after review without sending bytes even when they match the reviewed digest',
    async (mode) => {
      const outside = mkdtempSync(join(tmpdir(), 'ok-upload-outside-'));
      try {
        writeFileSync(join(outside, 'a.png'), BYTES);
        mkdirSync(join(directory, 'real'));
        writeFileSync(join(directory, 'real', 'a.png'), BYTES);
        unlinkSync(file);
        const parent = mode.endsWith('parent');
        const target = mode.startsWith('outside') ? outside : join(directory, 'real');
        symlinkSync(
          parent ? target : join(target, 'a.png'),
          parent ? join(directory, 'alias') : file,
        );
        const fetch = vi.fn(async () => {
          throw new Error('unsafe upload request');
        });
        expect(
          await uploadAssetBytes({
            channel: 'desktop_daemon',
            serverUrl: SERVER_URL,
            fetch,
            boundFolder: directory,
            assertAdmitted: () => {},
            relPath: parent ? 'alias/a.png' : 'a.png',
            operation: operation(),
            association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
            idempotencyKey: 'swapped-after-review',
          }),
        ).toEqual({ kind: 'refused', refusal: { kind: 'path-refused' } });
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  test.runIf(process.platform !== 'win32').each([
    { planned: true, fileMode: 0o644, staged: false },
    { planned: false, fileMode: 0o755, staged: false },
    { planned: true, fileMode: 0o755, staged: true },
    { planned: false, fileMode: 0o644, staged: true },
    { planned: undefined, fileMode: 0o755, staged: true },
  ] as const)(
    'stages a registered attachment only while the open file still has the executable bit it was registered with: registered $planned, file mode $fileMode',
    async ({ planned, fileMode, staged }) => {
      chmodSync(file, fileMode);
      const fetch = vi.fn(async () => Response.json({}, { status: 503 }));
      const result = await uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        fetch,
        boundFolder: directory,
        assertAdmitted: () => {},
        relPath: 'a.png',
        operation: { ...operation(), ...(planned === undefined ? {} : { executable: planned }) },
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'mode-after-registration',
      });
      if (staged) {
        expect(result).toEqual({ kind: 'transient' });
        expect(fetch).toHaveBeenCalled();
      } else {
        expect(result).toEqual({ kind: 'changed' });
        expect(fetch).not.toHaveBeenCalled();
      }
    },
  );

  test('exclusion after staging stops the first descriptor read and discards only the owned upload', async () => {
    const readOffsets = await watchedReadOffsets();
    let admitted = true;
    const methods: string[] = [];
    const refusal = new Error('file excluded');
    await expect(
      uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        boundFolder: directory,
        relPath: 'a.png',
        operation: operation(),
        assertAdmitted: () => {
          if (!admitted) throw refusal;
        },
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'live-excluded',
        fetch: async (_url, init) => {
          methods.push(init?.method ?? 'GET');
          if (init?.method === 'DELETE') return new Response(null, { status: 204 });
          admitted = false;
          return Response.json(createdAnswer(OWNED_UPLOAD, BYTES.byteLength));
        },
      }),
    ).rejects.toBe(refusal);
    expect(readOffsets()).toEqual([]);
    expect(methods).toEqual(['POST', 'DELETE']);
  });

  test('an admission refusal during authenticated upload-part dispatch reaches the caller unchanged and sends no part', async () => {
    const refusal = new AssetAdmissionRefused();
    let admitted = true;
    let headersRead = 0;
    const methods: string[] = [];
    const transport = createAuthenticatedTransport(
      SERVER_URL,
      async () => {
        if (++headersRead === 2) admitted = false;
        return { Authorization: 'Bearer owner' };
      },
      async (_url, init) => {
        methods.push(init?.method ?? 'GET');
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        return Response.json(createdAnswer(OWNED_UPLOAD, BYTES.byteLength));
      },
    );
    await expect(
      uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        fetch: transport.fetch,
        boundFolder: directory,
        relPath: 'a.png',
        assertAdmitted: () => {
          if (!admitted) throw refusal;
        },
        operation: operation(),
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'part-admission',
      }),
    ).rejects.toBe(refusal);
    expect(methods).toEqual(['POST', 'DELETE']);
  });

  test('bounds create, part and discard requests, scales part deadlines and treats deadline aborts as transient', async () => {
    const signals: AbortSignal[] = [];
    const deadlines: number[] = [];
    let abortNext = false;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      deadlines.push(ms);
      const controller = new AbortController();
      if (abortNext)
        queueMicrotask(() => controller.abort(new DOMException('deadline', 'TimeoutError')));
      return controller.signal;
    });
    const bytes = new Uint8Array(128 * 1024);
    writeFileSync(file, bytes);
    const op = {
      ...operation(),
      content: {
        ...operation().content,
        length: bytes.byteLength,
        digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const,
      },
    };
    const run = (abortAt: 'create' | 'part' | null) => {
      let calls = 0;
      abortNext = abortAt === 'create';
      return uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        boundFolder: directory,
        assertAdmitted: () => {},
        relPath: 'a.png',
        operation: op,
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'deadline',
        fetch: async (_url, init) => {
          const signal = init?.signal;
          if (signal == null) throw new Error('request has no deadline');
          signals.push(signal);
          calls++;
          if (calls === 1 && abortAt !== 'create') {
            abortNext = abortAt === 'part';
            return Response.json(createdAnswer(SENT_UPLOAD, bytes.byteLength));
          }
          if ((calls === 1 && abortAt === 'create') || (calls === 2 && abortAt === 'part')) {
            abortNext = false;
            return new Promise<Response>((_resolve, reject) => {
              if (signal.aborted) reject(signal.reason);
              else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return init?.method === 'PUT'
            ? Response.json({ partNumber: 1, size: bytes.byteLength })
            : new Response(null, { status: 204 });
        },
      });
    };
    try {
      expect(await run(null)).toMatchObject({
        kind: 'uploaded',
        uploadId: SENT_UPLOAD,
        parts: 1,
        etag: wholeFileEtag(sha256Bytes(bytes)),
      });
      expect(deadlines.splice(0)).toEqual([30_000, 32_000]);
      expect(await run('create')).toEqual({ kind: 'transient' });
      expect(deadlines.splice(0)).toEqual([30_000]);
      expect(await run('part')).toEqual({ kind: 'transient' });
      expect(deadlines).toEqual([30_000, 32_000, 30_000]);
      expect(new Set(signals).size).toBe(signals.length);
    } finally {
      timeout.mockRestore();
    }
  });

  test('stages a file through a folder_sync create the create schema accepts', async () => {
    const association = { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' };
    const creates: unknown[] = [];
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association,
      idempotencyKey: 'staged-shape',
      fetch: async (url, init) => {
        const refused = uploadCreateBodyRefusal(url, init);
        if (refused !== null) return refused;
        if (init?.method === 'POST') {
          creates.push(JSON.parse(String(init.body)));
          return Response.json(createdAnswer(STAGED_UPLOAD, BYTES.byteLength), { status: 201 });
        }
        return init?.method === 'PUT'
          ? Response.json({ partNumber: 1, size: BYTES.byteLength })
          : new Response(null, { status: 204 });
      },
    });

    expect(result).toMatchObject({
      kind: 'uploaded',
      uploadId: STAGED_UPLOAD,
      parts: 1,
      etag: wholeFileEtag(sha256Bytes(BYTES)),
    });
    expect(creates).toEqual([
      {
        target: { kind: 'folder_sync', name: 'a.png', operation: association },
        size: BYTES.byteLength,
        contentType: 'image/png',
        sha256: createHash('sha256').update(BYTES).digest('hex'),
        channel: 'desktop_daemon',
        idempotencyKey: 'staged-shape',
      },
    ]);
  });

  test('a parts-mode upload reports the etag the cloud publishes for its parts, not the whole-file one', async () => {
    const partSize = 8;
    const parts = [BYTES.subarray(0, partSize), BYTES.subarray(partSize)];
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'parts',
      fetch: async (_url, init) =>
        init?.method === 'PUT'
          ? Response.json({ partNumber: 1, size: partSize })
          : Response.json({
              ...createdAnswer(SENT_UPLOAD, BYTES.byteLength),
              mode: 'parts',
              partSize,
              partCount: parts.length,
            }),
    });

    const partShas = parts.map((part) => createHash('sha256').update(part).digest('hex'));
    expect(result).toMatchObject({
      kind: 'uploaded',
      uploadId: SENT_UPLOAD,
      parts: parts.length,
      etag: etagOf(await partsDigest(partShas, partSize)),
    });
    expect(etagOf(await partsDigest(partShas, partSize))).not.toBe(
      wholeFileEtag(sha256Bytes(BYTES)),
    );
  });

  function heldParts(
    partSize: number,
    partCount: number,
    maxConcurrentParts: number,
    options: {
      readonly signal?: AbortSignal;
      readonly assertAdmitted?: () => void;
      readonly readmit?: AssetUploadInput['readmit'];
      readonly readHeaders?: () => Promise<Record<string, string>>;
      readonly discardAnswer?: () => Response;
    } = {},
  ) {
    const {
      signal,
      assertAdmitted = () => {},
      readmit,
      readHeaders = async () => ({}),
      discardAnswer = () => Response.json(createdAnswer(SENT_UPLOAD, BYTES.byteLength)),
    } = options;
    const started: number[] = [];
    const signals = new Map<number, AbortSignal | null | undefined>();
    const answers = new Map<number, PromiseWithResolvers<Response>>();
    const methods: string[] = [];
    const answerRequest: FetchLike = async (url, init) => {
      const method = init?.method ?? 'GET';
      init?.signal?.throwIfAborted();
      methods.push(method);
      if (method === 'POST')
        return Response.json(
          {
            ...createdAnswer(SENT_UPLOAD, BYTES.byteLength),
            mode: 'parts',
            partSize,
            partCount,
            maxConcurrentParts,
          },
          { status: 201 },
        );
      if (method !== 'PUT') return discardAnswer();
      const partNumber = Number(/\/parts\/(\d+)$/.exec(url)?.[1]);
      started.push(partNumber);
      signals.set(partNumber, init?.signal);
      const answer = Promise.withResolvers<Response>();
      answers.set(partNumber, answer);
      init?.signal?.addEventListener('abort', () => answer.reject(init.signal?.reason), {
        once: true,
      });
      return answer.promise;
    };
    const run = uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted,
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'held-parts',
      ...(signal === undefined ? {} : { signal }),
      ...(readmit === undefined ? {} : { readmit }),
      fetch: createAuthenticatedTransport(SERVER_URL, readHeaders, answerRequest).fetch,
    });
    const accept = (partNumber: number) =>
      answers.get(partNumber)?.resolve(Response.json({ partNumber, size: partSize }));
    return { run, started, signals, methods, answers, accept };
  }

  const settledTurn = () => new Promise((resolve) => setImmediate(resolve));

  const turnsUntil = async (reached: () => boolean) => {
    const signal = testSignal;
    while (!reached()) {
      signal.throwIfAborted();
      await settledTurn();
    }
  };

  test('sends as many parts at once as the create answer allows, reading them in file order', async () => {
    const parts = heldParts(4, 4, 2);
    await vi.waitFor(() => expect(parts.started).toEqual([1, 2]));
    await settledTurn();
    expect(parts.started).toEqual([1, 2]);

    parts.accept(2);
    await vi.waitFor(() => expect(parts.started).toEqual([1, 2, 3]));
    parts.accept(1);
    await vi.waitFor(() => expect(parts.started).toEqual([1, 2, 3, 4]));
    parts.accept(3);
    parts.accept(4);

    const partShas = [0, 4, 8, 12].map((start) =>
      createHash('sha256')
        .update(BYTES.subarray(start, start + 4))
        .digest('hex'),
    );
    expect(await parts.run).toMatchObject({
      kind: 'uploaded',
      uploadId: SENT_UPLOAD,
      parts: 4,
      etag: etagOf(await partsDigest(partShas, 4)),
    });
    expect(parts.methods.filter((method) => method === 'DELETE')).toEqual([]);
  });

  test('a refused part stops the parts still in flight, sends no further part and discards the upload once', async () => {
    const parts = heldParts(4, 4, 2);
    await vi.waitFor(() => expect(parts.started).toEqual([1, 2]));
    parts.answers.get(1)?.resolve(problem('urn:openknowledge:error:forbidden')('part'));

    expect(await parts.run).toEqual({ kind: 'refused', refusal: { kind: 'not-uploader' } });
    expect(parts.signals.get(2)?.aborted).toBe(true);
    expect(parts.started).toEqual([1, 2]);
    expect(parts.methods.filter((method) => method === 'DELETE')).toEqual(['DELETE']);
  });

  test('a refused part stands as the answer once part 1 is accepted', async () => {
    const parts = heldParts(4, 4, 2);
    await turnsUntil(() => parts.started.length === 2);
    parts.answers.get(2)?.resolve(problem('urn:openknowledge:error:forbidden')('part'));
    await settledTurn();
    parts.accept(1);

    expect(await parts.run).toEqual({ kind: 'refused', refusal: { kind: 'not-uploader' } });
    expect(parts.started).toEqual([1, 2]);
    expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST', 'DELETE']);
  });

  test('a file excluded between parts is refused before its next part is read', async () => {
    const readOffsets = await watchedReadOffsets();
    const refusal = new AssetAdmissionRefused();
    let admitted = true;
    const parts = heldParts(4, 4, 2, {
      assertAdmitted: () => {
        if (!admitted) throw refusal;
      },
    });
    const refused = expect(parts.run).rejects.toBe(refusal);
    await turnsUntil(() => parts.started.length === 2);
    admitted = false;
    parts.accept(1);

    await refused;
    expect(readOffsets()).toEqual([0, 4]);
    expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST', 'DELETE']);
  });

  test('a file excluded while its next part waits for credentials stops the part already in flight', async () => {
    const refusal = new AssetAdmissionRefused();
    let admitted = true;
    let headersRead = 0;
    const parts = heldParts(4, 4, 2, {
      assertAdmitted: () => {
        if (!admitted) throw refusal;
      },
      readHeaders: async () => {
        headersRead += 1;
        if (headersRead === 3) {
          await turnsUntil(() => parts.started.length === 1);
          admitted = false;
        }
        return {};
      },
    });

    await expect(parts.run).rejects.toBe(refusal);
    expect(parts.started).toEqual([1]);
    expect(parts.signals.get(1)?.aborted).toBe(true);
    expect(parts.methods).toEqual(['POST', 'PUT', 'DELETE']);
  });

  describe('when the cloud resets the parts of an upload', () => {
    const RESET_WAIT_MS = 2_000;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function resetFirstPart(parts: ReturnType<typeof heldParts>, started: number[]) {
      await turnsUntil(() => parts.started.length === started.length);
      expect(parts.started).toEqual(started);
      parts.answers.get(1)?.resolve(
        problem('urn:openknowledge:error:concurrent-operation', {
          concurrencyReason: 'parts_reset',
          retryAfterSeconds: RESET_WAIT_MS / 1_000,
        })('part', { 'retry-after': String(RESET_WAIT_MS / 1_000) }),
      );
    }

    const waiting = () => turnsUntil(() => vi.getTimerCount() === 1);

    async function acceptResend(parts: ReturnType<typeof heldParts>, waitMs = RESET_WAIT_MS) {
      const sent = parts.started.length;
      await vi.advanceTimersByTimeAsync(waitMs);
      for (const partNumber of [1, 2, 3, 4]) {
        await turnsUntil(() => parts.started.length >= sent + partNumber);
        parts.accept(partNumber);
      }
    }

    test('every part is sent again from part 1 on the same upload, once the wait the cloud asked for is over', async () => {
      const parts = heldParts(4, 4, 2);
      await resetFirstPart(parts, [1, 2]);
      await waiting();
      await vi.advanceTimersByTimeAsync(RESET_WAIT_MS - 1);
      expect(vi.getTimerCount()).toBe(1);
      expect(parts.started).toEqual([1, 2]);

      await vi.advanceTimersByTimeAsync(1);
      for (const partNumber of [1, 2, 3, 4]) {
        await turnsUntil(() => parts.started.length >= 2 + partNumber);
        parts.accept(partNumber);
      }

      const partShas = [0, 4, 8, 12].map((start) =>
        createHash('sha256')
          .update(BYTES.subarray(start, start + 4))
          .digest('hex'),
      );
      expect(await parts.run).toMatchObject({
        kind: 'uploaded',
        uploadId: SENT_UPLOAD,
        parts: 4,
        etag: etagOf(await partsDigest(partShas, 4)),
      });
      expect(parts.started).toEqual([1, 2, 1, 2, 3, 4]);
      expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST']);
    });

    test('a reset still counts when the failure it causes in another part is answered first, after the longer of the two waits', async () => {
      const siblingWaitMs = RESET_WAIT_MS + 1_000;
      const parts = heldParts(4, 4, 2);
      await turnsUntil(() => parts.started.length === 2);
      parts.answers.get(2)?.resolve(
        problem('urn:openknowledge:error:storage-error', {
          retryAfterSeconds: siblingWaitMs / 1_000,
        })('part', { 'retry-after': String(siblingWaitMs / 1_000) }),
      );
      await settledTurn();
      expect(parts.signals.get(1)?.aborted).toBe(false);
      await resetFirstPart(parts, [1, 2]);
      await waiting();
      await vi.advanceTimersByTimeAsync(siblingWaitMs - 1);
      expect(vi.getTimerCount()).toBe(1);
      expect(parts.started).toEqual([1, 2]);
      await acceptResend(parts, 1);

      expect(await parts.run).toMatchObject({ kind: 'uploaded', uploadId: SENT_UPLOAD });
      expect(parts.started).toEqual([1, 2, 1, 2, 3, 4]);
      expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST']);
    });

    test('a reset answered while the folder settles is honored without reading another part', async () => {
      const readOffsets = await watchedReadOffsets();
      const settling = Promise.withResolvers<void>();
      let held = false;
      const parts = heldParts(4, 4, 3, {
        readmit: async () => {
          await settledTurn();
          if (!held && parts.started.length === 2) {
            held = true;
            await settling.promise;
          }
          return { kind: 'admitted' };
        },
      });
      await turnsUntil(() => held);
      await resetFirstPart(parts, [1, 2]);
      await turnsUntil(() => parts.signals.get(2)?.aborted === true);
      settling.resolve();
      await waiting();

      expect(readOffsets()).toEqual([0, 4]);
      await acceptResend(parts);
      expect(await parts.run).toMatchObject({ kind: 'uploaded', uploadId: SENT_UPLOAD });
    });

    test('a second reset of the same upload discards it and waits like any other busy answer', async () => {
      const parts = heldParts(4, 4, 2);
      await resetFirstPart(parts, [1, 2]);
      await waiting();
      await vi.advanceTimersByTimeAsync(RESET_WAIT_MS);
      await resetFirstPart(parts, [1, 2, 1, 2]);

      expect(await parts.run).toEqual({
        kind: 'refused',
        refusal: { kind: 'throttled', retryAfterMs: RESET_WAIT_MS },
      });
      expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST', 'DELETE']);
    });

    test('a second reset whose discard the cloud does not serve is told apart from a busy answer', async () => {
      const parts = heldParts(4, 4, 2, {
        discardAnswer: () => new Response('Not found', { status: 404 }),
      });
      await resetFirstPart(parts, [1, 2]);
      await waiting();
      await vi.advanceTimersByTimeAsync(RESET_WAIT_MS);
      await resetFirstPart(parts, [1, 2, 1, 2]);

      expect(await parts.run).toEqual({ kind: 'refused', refusal: { kind: 'unserved' } });
    });

    test('a file excluded during the wait is refused before its bytes are read again', async () => {
      const readOffsets = await watchedReadOffsets();
      const refusal = new AssetAdmissionRefused();
      let admitted = true;
      const parts = heldParts(4, 4, 2, {
        assertAdmitted: () => {
          if (!admitted) throw refusal;
        },
      });
      const refused = expect(parts.run).rejects.toBe(refusal);
      await resetFirstPart(parts, [1, 2]);
      await waiting();
      admitted = false;
      await vi.advanceTimersByTimeAsync(RESET_WAIT_MS);

      await refused;
      expect(readOffsets()).toEqual([0, 4]);
      expect(parts.started).toEqual([1, 2]);
      expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST', 'DELETE']);
    });

    test('stopping during the wait discards the upload and sends nothing more', async () => {
      const controller = new AbortController();
      const parts = heldParts(4, 4, 2, { signal: controller.signal });
      await resetFirstPart(parts, [1, 2]);
      await waiting();
      controller.abort(new DOMException('signed out', 'AbortError'));

      expect(await parts.run).toEqual({ kind: 'transient' });
      expect(parts.started).toEqual([1, 2]);
      expect(parts.methods.filter((method) => method !== 'PUT')).toEqual(['POST', 'DELETE']);
    });
  });

  test('records the staged upload before any part and discards it with a fresh deadline after cancellation', async () => {
    const controller = new AbortController();
    const created: { uploadId: string; parts: number }[] = [];
    const methods: string[] = [];
    let discardSignal: AbortSignal | null | undefined;
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'early-custody',
      signal: controller.signal,
      onCreated: (uploadId, parts) => {
        created.push({ uploadId, parts });
      },
      fetch: async (_url, init) => {
        const method = init?.method ?? 'GET';
        methods.push(method);
        if (method === 'PUT') {
          expect(created).toEqual([{ uploadId: STAGED_UPLOAD, parts: 1 }]);
          expect(init?.signal?.aborted).toBe(false);
          controller.abort(new DOMException('signed out', 'AbortError'));
          throw controller.signal.reason;
        }
        if (method === 'DELETE') {
          expect(controller.signal.aborted).toBe(true);
          discardSignal = init?.signal;
          if (discardSignal?.aborted) throw discardSignal.reason;
          return new Response(null, { status: 204 });
        }
        return Response.json(createdAnswer(STAGED_UPLOAD, BYTES.byteLength));
      },
    });
    expect(result).toEqual({ kind: 'transient' });
    expect(discardSignal).toBeDefined();
    expect(discardSignal?.aborted).toBe(false);
    expect(methods).toEqual(['POST', 'PUT', 'DELETE']);
    expect(created).toEqual([{ uploadId: STAGED_UPLOAD, parts: 1 }]);
  });

  test('an upload stopped while another body holds the shared uplink sends no part and discards its reservation', async () => {
    const uplink = new SharedUplink();
    const occupied = Promise.withResolvers<void>();
    const holder = uplink
      .reserve(Number.MAX_SAFE_INTEGER)
      .send(new AbortController().signal, () => occupied.promise.then(() => 'sent'));
    const controller = new AbortController();
    const methods: string[] = [];
    try {
      const result = await uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        boundFolder: directory,
        assertAdmitted: () => {},
        relPath: 'a.png',
        operation: operation(),
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'stopped-waiting-for-the-uplink',
        signal: controller.signal,
        uplink: uplink.reserve(BYTES.byteLength),
        onCreated: () => {
          setImmediate(() => controller.abort(new DOMException('batch stopped', 'AbortError')));
        },
        fetch: async (_url, init) => {
          const method = init?.method ?? 'GET';
          methods.push(method);
          if (method === 'DELETE') return new Response(null, { status: 204 });
          return Response.json(createdAnswer(STAGED_UPLOAD, BYTES.byteLength));
        },
      });
      expect(result).toEqual({ kind: 'transient' });
      expect(methods).toEqual(['POST', 'DELETE']);
    } finally {
      occupied.resolve();
    }
    expect(await holder).toBe('sent');
  });

  test('a file excluded while its upload waits for the shared uplink is never read, and its staged upload is discarded', async () => {
    const probe = await open(file);
    const handles: FileHandle = Object.getPrototypeOf(probe);
    const reads = vi.spyOn(handles, 'read');
    onTestFinished(() => reads.mockRestore());
    await probe.read(new Uint8Array(1), 0, 1, 0);
    await probe.close();
    expect(reads, 'a read through an open file handle').toHaveBeenCalledOnce();
    reads.mockClear();
    const uplink = new SharedUplink();
    const occupied = Promise.withResolvers<void>();
    const holder = uplink
      .reserve(Number.MAX_SAFE_INTEGER)
      .send(new AbortController().signal, () => occupied.promise.then(() => 'sent'));
    const refusal = new AssetAdmissionRefused();
    let admitted = true;
    const methods: string[] = [];
    let atExclusion: { reads: number; methods: string[] } | null = null;
    try {
      await expect(
        uploadAssetBytes({
          channel: 'desktop_daemon',
          serverUrl: SERVER_URL,
          boundFolder: directory,
          relPath: 'a.png',
          operation: operation(),
          assertAdmitted: () => {
            if (!admitted) throw refusal;
          },
          association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
          idempotencyKey: 'excluded-waiting-for-the-uplink',
          uplink: uplink.reserve(BYTES.byteLength),
          onCreated: () => {
            setImmediate(() => {
              atExclusion = { reads: reads.mock.calls.length, methods: [...methods] };
              admitted = false;
              occupied.resolve();
            });
          },
          fetch: async (_url, init) => {
            const method = init?.method ?? 'GET';
            methods.push(method);
            if (method === 'DELETE') return new Response(null, { status: 204 });
            return Response.json(createdAnswer(STAGED_UPLOAD, BYTES.byteLength));
          },
        }),
      ).rejects.toBe(refusal);
    } finally {
      occupied.resolve();
    }
    expect(atExclusion).toEqual({ reads: 0, methods: ['POST'] });
    expect(reads).not.toHaveBeenCalled();
    expect(methods).toEqual(['POST', 'DELETE']);
    expect(await holder).toBe('sent');
  });

  test('a staging refusal on upload create is read exactly, and an invalid request without one stays transient', async () => {
    for (const refusal of STAGING_REFUSALS)
      expect(
        await attempt(400, {
          code: 'BAD_REQUEST',
          message: 'refused',
          data: { field: 'target', folderSyncStagingRefusal: refusal },
        }),
      ).toEqual({ kind: 'staging-refused', refusal });
    expect(
      await attempt(400, {
        code: 'BAD_REQUEST',
        message: 'refused',
        data: { field: 'size' },
      }),
    ).toEqual({ kind: 'transient' });
  });

  test('a reused upload key is a terminal conflict rather than a transient failure', async () => {
    expect(
      await attempt(409, {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'key reused',
      }),
    ).toEqual({ kind: 'refused', refusal: { kind: 'key-reused' } });
  });

  async function answeredAt(
    stage: 'create' | 'part',
    answer: (stage: 'create' | 'part') => Response,
  ): Promise<{ readonly result: UploadAttempt; readonly requests: readonly string[] }> {
    const requests: string[] = [];
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: `answered-at-${stage}`,
      fetch: async (_url, init) => {
        const method = init?.method ?? 'GET';
        requests.push(method);
        if (method === 'POST' && stage === 'part')
          return Response.json(createdAnswer(SENT_UPLOAD, BYTES.byteLength), { status: 201 });
        return answer(method === 'PUT' ? 'part' : 'create');
      },
    });
    return { result, requests };
  }

  function problem(type: UploadLifecycleProblemType, fields: Record<string, unknown> = {}) {
    return (_stage: 'create' | 'part', headers: HeadersInit = {}) => {
      const status = uploadProblemStatus(type);
      const { code, data } = uploadProblemAnswer({ type, ...fields });
      return Response.json(
        { defined: true, code, message: type, ...(data === undefined ? {} : { data }) },
        { status, headers },
      );
    };
  }

  test.each([
    { answer: '429 Retry-After: 1', retryAfter: '1', type: null, waitMs: 1_000 },
    { answer: '429 Retry-After: 0', retryAfter: '0', type: null, waitMs: 1_000 },
    { answer: '429 with no Retry-After', retryAfter: null, type: null, waitMs: 30_000 },
    { answer: '429 Retry-After: 7200', retryAfter: '7200', type: null, waitMs: 900_000 },
    {
      answer: 'rate-limited, Retry-After: 4',
      retryAfter: '4',
      type: 'urn:openknowledge:error:rate-limited',
      waitMs: 4_000,
    },
    {
      answer: 'brain-busy, Retry-After: 2',
      retryAfter: '2',
      type: 'urn:openknowledge:error:brain-busy',
      waitMs: 2_000,
    },
  ] as const)(
    'a throttled create waits as long as the cloud asks, from one second to fifteen minutes: $answer',
    async ({ retryAfter, type, waitMs }) => {
      const headers: HeadersInit = retryAfter === null ? {} : { 'retry-after': retryAfter };
      const { result } = await answeredAt('create', (stage) =>
        type === null
          ? new Response(null, { status: 429, headers })
          : problem(type)(stage, headers),
      );
      expect(result).toEqual({
        kind: 'refused',
        refusal: { kind: 'throttled', retryAfterMs: waitMs },
      });
    },
  );

  test('a create over the brain storage quota carries the quota limit the cloud names', async () => {
    const { result } = await answeredAt(
      'create',
      problem('urn:openknowledge:error:storage-quota-exceeded', {
        limitBytes: 3_000,
        usedBytes: 2_000,
        requestedBytes: 5_000,
      }),
    );
    expect(result).toEqual({
      kind: 'refused',
      refusal: { kind: 'over-quota', limitBytes: 3_000 },
    });
  });

  test.each(['create', 'part'] as const)(
    'a cloud that does not serve the uploads family at %s is told apart from a transient failure',
    async (stage) => {
      const { result, requests } = await answeredAt(
        stage,
        () => new Response('Not found', { status: 404 }),
      );
      expect(result).toEqual({ kind: 'refused', refusal: { kind: 'unserved' } });
      expect(requests).toEqual(stage === 'create' ? ['POST'] : ['POST', 'PUT', 'DELETE']);
    },
  );

  test.each(['create', 'part'] as const)(
    'a forbidden %s is the uploader check, and a withdrawn brain permission is lost access',
    async (stage) => {
      expect(
        (await answeredAt(stage, problem('urn:openknowledge:error:forbidden'))).result,
      ).toEqual({ kind: 'refused', refusal: { kind: 'not-uploader' } });
      expect(
        (
          await answeredAt(stage, () =>
            Response.json(
              { defined: true, code: 'INSUFFICIENT_ROLE', message: 'no longer an editor' },
              { status: 403 },
            ),
          )
        ).result,
      ).toEqual({ kind: 'refused', refusal: { kind: 'lost-access' } });
    },
  );

  test('an identity refusal or an outdated client on upload create is told apart from other conflicts', async () => {
    expect(
      await attempt(409, {
        code: 'FOLDER_SYNC_BINDING_NOT_CURRENT',
        message: 'rebind',
        data: { folderSyncRefusal: 'binding_revoked', committed: false },
      }),
    ).toEqual({ kind: 'identity-refused', cause: 'binding-revoked' });
    expect(
      await attempt(409, {
        code: 'CONFLICT',
        message: 'outdated',
        data: { reason: 'client-outdated', minAppVersion: '9.0.0', appVersion: '1.0.0' },
      }),
    ).toEqual({ kind: 'client-outdated' });
    expect(await attempt(409, { code: 'CONFLICT', message: 'x', data: { reason: 'x' } })).toEqual({
      kind: 'transient',
    });
  });

  test.each([
    [
      'FOLDER_SYNC_BINDING_NOT_CURRENT',
      { folderSyncRefusal: 'stale_incarnation' },
      'stale-incarnation',
    ],
    [
      'FOLDER_SYNC_OPERATION_REQUIRED',
      { folderSyncRefusal: 'operation_required' },
      'operation-required',
    ],
    [
      'UPGRADE_REQUIRED',
      { reason: 'upgrade_required', folderSyncRefusal: 'protocol_unsupported' },
      'protocol-unsupported',
    ],
  ] as const)(
    'a part refused with %s is an identity refusal naming its cause',
    async (code, data, cause) => {
      const { result } = await answeredAt('part', () =>
        Response.json(
          { code, message: 'refused', data: { ...data, committed: false } },
          { status: 409 },
        ),
      );
      expect(result).toEqual({ kind: 'identity-refused', cause });
    },
  );

  test('each staging refusal reacts exactly once: an unsupported brain holds an update, a binding the cloud no longer accepts registers again, and the rest only stop the batch', () => {
    for (const refusal of STAGING_REFUSALS) {
      const refused: FolderSyncFailure[] = [];
      const notices: FolderSyncRefusalNotice[] = [];
      const stop = stagingStop({ kind: 'staging-refused', refusal }, operation(), IDENTITY, {
        cloudRefused: (failure) => refused.push(failure),
        folderSyncRefused: (notice) => notices.push(notice),
      });
      if (refusal === 'not_supported') {
        expect(refused).toEqual([{ kind: 'not-supported', operations: ['asset_update'] }]);
        expect(notices).toEqual([]);
        expect(stop.stop).toEqual({ kind: 'not-supported', operations: ['asset_update'] });
        continue;
      }
      expect(refused).toEqual([]);
      expect(stop.stop.kind).toBe('failed');
      expect(stop.message).toContain(refusal);
      const rebind = {
        binding_not_found: 'binding-not-found',
        binding_revoked: 'binding-revoked',
        stale_incarnation: 'stale-incarnation',
      }[refusal as string];
      expect(notices).toEqual(
        rebind === undefined
          ? []
          : [
              {
                kind: 'binding-not-current',
                cause: rebind,
                binding: identityHeaderValue(IDENTITY),
              },
            ],
      );
    }
  });

  test('an outdated client holds an update and an identity refusal leaves the reaction to the transport', () => {
    const refused: FolderSyncFailure[] = [];
    const notices: FolderSyncRefusalNotice[] = [];
    const reactions = {
      cloudRefused: (failure: FolderSyncFailure) => refused.push(failure),
      folderSyncRefused: (notice: FolderSyncRefusalNotice) => notices.push(notice),
    };
    expect(stagingStop({ kind: 'client-outdated' }, operation(), IDENTITY, reactions).stop).toEqual(
      {
        kind: 'client-outdated',
      },
    );
    expect(refused).toEqual([{ kind: 'client-outdated' }]);
    expect(
      stagingStop(
        { kind: 'identity-refused', cause: 'binding-revoked' },
        operation(),
        IDENTITY,
        reactions,
      ).stop.kind,
    ).toBe('failed');
    expect(refused).toHaveLength(1);
    expect(notices).toEqual([]);
  });
});

describe('a shared uplink', () => {
  function link() {
    const uplink = new SharedUplink();
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const reserve = (name: string, bytes: number) => {
      const place = uplink.reserve(bytes);
      return {
        leave: place.leave,
        send: (signal = new AbortController().signal) =>
          place.send(signal, () => {
            started.push(name);
            const done = Promise.withResolvers<string>();
            finish.set(name, () => done.resolve(name));
            return done.promise;
          }),
      };
    };
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    return { reserve, started, finish: (name: string) => finish.get(name)?.(), settle };
  }

  test('sends bodies side by side while together they fit one part hold on the slowest supported link', async () => {
    const { reserve, started, finish, settle } = link();
    const first = reserve('first', 30_000).send();
    const second = reserve('second', 30_000).send();
    await settle();
    expect(started).toEqual(['first', 'second']);
    finish('first');
    finish('second');
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
  });

  test('holds a body that would overrun one part hold until the bodies ahead of it finish, in the order places were reserved', async () => {
    const { reserve, started, finish, settle } = link();
    const places = [
      reserve('first', 60_000),
      reserve('second', 60_000),
      reserve('third', 10_000),
    ] as const;
    const third = places[2].send();
    const second = places[1].send();
    const first = places[0].send();
    await settle();
    expect(started).toEqual(['first']);
    finish('first');
    await settle();
    expect(started).toEqual(['first', 'second', 'third']);
    finish('second');
    finish('third');
    expect(await Promise.all([first, second, third])).toEqual(['first', 'second', 'third']);
  });

  test('sends a body larger than one part hold on its own once the link is clear', async () => {
    const { reserve, started, finish, settle } = link();
    const small = reserve('small', 10_000).send();
    const large = reserve('large', 4_000_000).send();
    await settle();
    expect(started).toEqual(['small']);
    finish('small');
    await settle();
    expect(started).toEqual(['small', 'large']);
    finish('large');
    expect(await Promise.all([small, large])).toEqual(['small', 'large']);
  });

  test('a waiting body whose sender stops never runs, and the body behind it takes its turn', async () => {
    const { reserve, started, finish, settle } = link();
    const stopped = new AbortController();
    const first = reserve('first', 60_000).send();
    const withdrawn = reserve('withdrawn', 60_000).send(stopped.signal);
    const behind = reserve('behind', 10_000).send();
    await settle();
    stopped.abort();
    await settle();
    expect(started).toEqual(['first', 'behind']);
    expect(await withdrawn).toBeNull();
    finish('first');
    finish('behind');
    expect(await Promise.all([first, behind])).toEqual(['first', 'behind']);
  });

  test('waiting bodies that share one stop never run when it fires, even one that fits beside the body still sending, and the link they held is free again', async () => {
    const { reserve, started, finish, settle } = link();
    const batch = new AbortController();
    const sender = reserve('sender', 60_000).send();
    const blocked = reserve('blocked', 60_000).send(AbortSignal.any([batch.signal]));
    const fitting = reserve('fitting', 10_000).send(AbortSignal.any([batch.signal]));
    await settle();
    expect(started).toEqual(['sender']);
    batch.abort();
    await settle();
    expect(started).toEqual(['sender']);
    expect(await Promise.all([blocked, fitting])).toEqual([null, null]);
    const next = reserve('next', 30_000).send();
    await settle();
    expect(started).toEqual(['sender', 'next']);
    finish('sender');
    finish('next');
    expect(await Promise.all([sender, next])).toEqual(['sender', 'next']);
  });

  test('a ready body too large to share the link with an earlier place waits for it, and goes once that place leaves without sending', async () => {
    const { reserve, started, finish, settle } = link();
    const earlier = reserve('earlier', 60_000);
    const later = reserve('later', 60_000).send();
    await settle();
    expect(started).toEqual([]);
    earlier.leave();
    await settle();
    expect(started).toEqual(['later']);
    finish('later');
    expect(await later).toBe('later');
  });

  test('a ready body that fits one part hold beside an earlier place that is not ready goes ahead of it', async () => {
    const { reserve, started, finish, settle } = link();
    const earlier = reserve('earlier', 30_000);
    const later = reserve('later', 30_000).send();
    await settle();
    expect(started).toEqual(['later']);
    const first = earlier.send();
    await settle();
    expect(started).toEqual(['later', 'earlier']);
    finish('later');
    finish('earlier');
    expect(await Promise.all([first, later])).toEqual(['earlier', 'later']);
  });
});

test.each([false, true])(
  'discards a multipart upload when a same-size save changes the file after review (changed=%s)',
  async (changed) => {
    const directory = mkdtempSync(join(tmpdir(), 'ok-multipart-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'a.png');
    const reviewed = Buffer.from('part onepart twolast old');
    const saved = changed ? Buffer.from('part onepart twolast new') : reviewed;
    const plan = { mode: 'parts', partSize: 8, partCount: 3 };
    const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const original = sha(reviewed);
    expect(saved.length).toBe(reviewed.length);
    writeFileSync(path, reviewed);
    const methods: string[] = [];
    const sent: {
      part: number;
      size: number;
      validHeader: boolean;
      matchesSaved: boolean;
      matchesReviewed: boolean;
    }[] = [];
    const run = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      relPath: 'a.png',
      assertAdmitted: () => {},
      operation: {
        ...operation(),
        content: {
          digest: `sha256:${original}`,
          length: reviewed.length,
          contentType: 'image/png',
        },
      },
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'staged-rewrite',
      fetch: async (url, init) => {
        const method = init?.method ?? 'GET';
        methods.push(method);
        if (method === 'POST') {
          const refused = uploadCreateBodyRefusal(url, init);
          if (refused !== null) return refused;
          expect(JSON.parse(String(init?.body))).toMatchObject({
            sha256: original,
            target: { kind: 'folder_sync' },
          });
          if (changed) writeFileSync(path, saved);
          return Response.json(
            { ...createdAnswer(STAGED_UPLOAD, reviewed.length), ...plan },
            { status: 201 },
          );
        }
        if (method === 'PUT' && init?.body instanceof Uint8Array) {
          const part = Number(url.split('/').at(-1));
          const start = (part - 1) * plan.partSize;
          const end = start + plan.partSize;
          const body = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
          const validHeader = new Headers(init.headers).get('openknowledge-sha256') === sha(body);
          sent.push({
            part,
            size: body.length,
            validHeader,
            matchesSaved: body.equals(saved.subarray(start, end)),
            matchesReviewed: body.equals(reviewed.subarray(start, end)),
          });
          return Response.json({ partNumber: part, size: body.length });
        }
        return new Response(null, { status: 204 });
      },
    });
    sent.sort((a, b) => a.part - b.part);
    expect(sent.map((s) => s.part)).toEqual([1, 2, 3]);
    expect(sent.every((s) => s.validHeader && s.matchesSaved)).toBe(true);
    expect(sent.map((s) => s.matchesReviewed)).toEqual([true, true, !changed]);
    expect(run.kind).toBe(changed ? 'changed' : 'uploaded');
    expect(methods.filter((m) => m === 'DELETE')).toHaveLength(changed ? 1 : 0);
  },
);
