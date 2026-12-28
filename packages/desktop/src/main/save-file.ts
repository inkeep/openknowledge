import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type {
  SavedFileSource,
  SaveFileRequest,
  SaveFileResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_ENDPOINT_STATE_HEADER } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  createPublicApiClient,
  isPrincipalMismatchRefusal,
  isPublicApiAnswerObject,
  publicApiNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api/contract-client';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import { atomicTempPath, newFileMode, savedFileMode } from '@inkeep/openknowledge-core/server';
import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { z } from 'zod';
import type { AppWindow, AppWindowHandle, AppWindowSender } from './app-windows/registry.ts';
import type { CloudBrainIdentity } from './cloud/local-render.ts';
import { type ShownCloudWindows, showsUnder } from './cloud/shown-cloud-windows.ts';
import type { DesktopLogger } from './desktop-logger.ts';
import { accountIdFor, type SignedInAccount } from './endpoint-client/account-read.ts';
import { boundedCauseFacts } from './ipc-log.ts';

type CloudFileSource = Extract<SavedFileSource, { readonly host: 'cloud' }>;

const MAX_TEMP_TARGET_NAME_BYTES = 200;
const PERMISSION_BITS = 0o777;

interface FileSaverDeps<W extends AppWindowHandle> {
  readonly offline: () => boolean;
  readonly windowOf: (event: AppWindowSender) => AppWindow<W> | undefined;
  readonly shownCloudBrain: ShownCloudWindows['brain'];
  readonly localServerShownBy: (window: AppWindow<W>) => { readonly origin: string } | null;
  readonly account: () => SignedInAccount;
  readonly chooseLocation: (window: W, name: string) => Promise<string | null>;
  readonly cloudLink: ReturnType<typeof createCloudFileLinks>;
  readonly fetchFile: (address: string, signal: AbortSignal) => Promise<Response>;
  readonly quarantine: (path: string) => Promise<void>;
  readonly logger: Pick<DesktopLogger, 'warn'>;
}

const SaveFileRequestSchema = z.strictObject({
  name: z.string().min(1),
  source: z.discriminatedUnion('host', [
    z.strictObject({ host: z.literal('device'), address: z.string().min(1) }),
    z.strictObject({
      host: z.literal('cloud'),
      path: z.string().min(1),
      version: z.string().min(1).optional(),
    }),
  ]),
}) satisfies z.ZodType<SaveFileRequest>;

/** @lintignore Consumed only by save-file.type-tests.ts, which knip treats as an unused file. */
export type SaveFileSchemaInput = z.input<typeof SaveFileRequestSchema>;

type SavePhase =
  | 'sender'
  | 'request'
  | 'not-the-shown-brain'
  | 'offline'
  | 'account'
  | 'dialog'
  | 'source-not-found'
  | 'file-lookup'
  | 'link-read'
  | 'file-read'
  | 'write'
  | 'cleanup';

class SaveReadError extends Error {
  constructor(cause: unknown) {
    super('The download could not be read.', { cause });
  }
}

class LinkReadError extends Error {
  readonly phase: Extract<SavePhase, 'source-not-found' | 'file-lookup' | 'link-read'>;
  readonly status: number | undefined;

  constructor(phase: LinkReadError['phase'], cause: unknown, status: number | undefined) {
    super('The download link could not be read.', { cause });
    this.phase = phase;
    this.status = status;
  }
}

class DownloadIdleTimeout extends Error {
  override readonly name = 'DownloadIdleTimeout';
  readonly code = 'ETIMEDOUT';
}

function createIdleRead() {
  const controller = new AbortController();
  const { signal } = controller;
  return {
    signal,
    abort: () => controller.abort(),
    async wait<T>(read: () => Promise<T>): Promise<T> {
      const timer = setTimeout(
        () => controller.abort(new DownloadIdleTimeout()),
        PUBLIC_API_CLIENT_TIMEOUT_MS,
      );
      try {
        const value = await read();
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

type IdleRead = ReturnType<typeof createIdleRead>;

type SavePlan =
  | { readonly kind: 'address'; readonly address: string }
  | {
      readonly kind: 'cloud';
      readonly brain: CloudBrainIdentity;
      readonly accountId: string;
      readonly file: CloudFileSource;
    };

async function* readChunks(
  body: ReadableStream<Uint8Array>,
  idle: IdleRead,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  idle.signal.addEventListener('abort', cancel, { once: true });
  let complete = false;
  try {
    for (;;) {
      const chunk = await idle
        .wait(async () => {
          for (;;) {
            const next = await reader.read();
            if (next.done || next.value.byteLength > 0) return next;
          }
        })
        .catch((error: unknown) => {
          throw new SaveReadError(error);
        });
      if (chunk.done) {
        complete = true;
        return;
      }
      yield chunk.value;
    }
  } finally {
    idle.signal.removeEventListener('abort', cancel);
    if (!complete && !idle.signal.aborted) cancel();
    reader.releaseLock();
  }
}

function partialPathFor(target: string): string {
  let namePrefix = '';
  let nameBytes = 0;
  for (const character of basename(target)) {
    nameBytes += Buffer.byteLength(character);
    if (nameBytes > MAX_TEMP_TARGET_NAME_BYTES) break;
    namePrefix += character;
  }
  return atomicTempPath(join(dirname(target), `.ok-download.${namePrefix}`));
}

export async function writeAtomically(
  target: string,
  contents: Uint8Array | AsyncIterable<Uint8Array>,
  mark: ((path: string) => Promise<void>) | undefined,
  cleanupFailed: (error: unknown) => void,
): Promise<void> {
  const newMode =
    process.platform === 'win32' ? undefined : await newFileMode(partialPathFor(target));
  const partial = partialPathFor(target);
  const file = await open(partial, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await mark?.(partial);
      if (newMode !== undefined) {
        const written = await file.stat();
        const mode = await savedFileMode(target, newMode, written.gid);
        if ((written.mode & PERMISSION_BITS) !== mode) await file.chmod(mode);
      }
    } finally {
      await file.close();
    }
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true }).catch(cleanupFailed);
    throw error;
  }
}

function cloudReadFailureReason(
  phase: Extract<SavePhase, 'file-lookup' | 'link-read' | 'file-read'>,
  error: unknown,
  status: number | undefined,
): Extract<SaveFileResult, { status: 'failed' }>['reason'] {
  const { source } = classifyPublicApiError(error);
  const answered = status !== undefined && status >= 200 && status < 300;
  if (phase === 'file-read' ? answered || status === undefined : source === 'transport')
    return answered ? 'interrupted' : 'cloud-unreachable';
  if (status === undefined) return undefined;
  if (status === 404 && publicApiNotFoundResource(error) === 'brain') return 'brain-unavailable';
  if (isPrincipalMismatchRefusal(error)) return 'access-refused';
  if (status === 401 || status === 403) {
    if (phase === 'file-read') return 'link-refused';
    return source === 'api' ? 'access-refused' : undefined;
  }
  if (status === 429) return 'busy';
  if (status === 408) return 'cloud-unreachable';
  return status >= 500 ? 'cloud-unavailable' : undefined;
}

export function createFileSaver<W extends AppWindowHandle>(
  deps: FileSaverDeps<W>,
): (event: AppWindowSender, request: unknown) => Promise<SaveFileResult> {
  const failed = (
    phase: SavePhase,
    host: SavedFileSource['host'] | 'unknown',
    error?: unknown,
    status?: number,
  ): SaveFileResult => {
    const facts = boundedCauseFacts(error);
    if (facts.errCode !== undefined && !/^[a-z0-9_-]{1,64}$/iu.test(facts.errCode)) {
      delete facts.errCode;
    }
    if (phase === 'file-read' && facts.errCode === undefined && error instanceof Error) {
      const match = /^net::ERR_[A-Z0-9_]+$/u.exec(error.message);
      if (match !== null) facts.errCode = match[0];
    }
    deps.logger.warn(
      { event: 'desktop-save-file-failed', phase, host, status, ...facts },
      'a file the window asked to save was not saved',
    );
    if (phase === 'source-not-found' || phase === 'offline')
      return { status: 'failed', reason: phase };
    const reason =
      host === 'cloud' &&
      (phase === 'file-lookup' || phase === 'link-read' || phase === 'file-read')
        ? cloudReadFailureReason(phase, error, status)
        : undefined;
    return reason === undefined ? { status: 'failed' } : { status: 'failed', reason };
  };
  const markCloudDownload = async (partial: string): Promise<void> => {
    try {
      await deps.quarantine(partial);
    } catch (err) {
      deps.logger.warn(
        { event: 'desktop-cloud-download-quarantine-failed', ...boundedCauseFacts(err) },
        'could not mark a cloud download as downloaded from the internet',
      );
    }
  };
  return async (event, request) => {
    const appWindow = deps.windowOf(event);
    if (appWindow === undefined) return failed('sender', 'unknown');
    const parsed = SaveFileRequestSchema.safeParse(request);
    if (!parsed.success) return failed('request', 'unknown');
    const { name, source } = parsed.data;
    const { host } = source;
    let plan: SavePlan;
    if (host === 'cloud') {
      const shown = deps.shownCloudBrain(appWindow.webContentsId);
      if (shown === null) return failed('not-the-shown-brain', host);
      if (deps.offline()) return failed('offline', host);
      const account = deps.account();
      const accountId = accountIdFor(account, shown.brain.server);
      if (accountId === null || !showsUnder(shown, accountId)) {
        const unexplained = failed('account', host);
        return account.status === 'unknown'
          ? unexplained
          : { status: 'failed', reason: 'access-refused' };
      }
      plan = { kind: 'cloud', brain: shown.brain, accountId, file: source };
    } else {
      const shown = deps.localServerShownBy(appWindow);
      if (shown === null || URL.parse(source.address)?.origin !== new URL(shown.origin).origin) {
        return failed('not-the-shown-brain', host);
      }
      plan = { kind: 'address', address: source.address };
    }
    let target: string | null;
    try {
      target = await deps.chooseLocation(appWindow.window, basename(stripNameForDownload(name)));
    } catch (error) {
      return failed('dialog', host, error);
    }
    if (target === null) return { status: 'cancelled' };
    let found: string | Response;
    try {
      found =
        plan.kind === 'address'
          ? plan.address
          : await deps.cloudLink(plan.brain, plan.file, plan.accountId);
    } catch (error) {
      return error instanceof LinkReadError
        ? failed(error.phase, host, error.cause, error.status)
        : failed('link-read', host, error);
    }
    let response: Response;
    const idle = createIdleRead();
    try {
      response =
        typeof found === 'string'
          ? await idle.wait(() => deps.fetchFile(found, idle.signal))
          : found;
    } catch (error) {
      return failed('file-read', host, error);
    }
    if (!response.ok || response.body === null) {
      idle.abort();
      void response.body?.cancel().catch(() => undefined);
      return failed('file-read', host, undefined, response.status);
    }
    try {
      await writeAtomically(
        target,
        readChunks(response.body, idle),
        plan.kind === 'cloud' ? markCloudDownload : undefined,
        (error) => failed('cleanup', host, error, response.status),
      );
    } catch (error) {
      idle.abort();
      return error instanceof SaveReadError
        ? failed('file-read', host, error.cause, response.status)
        : failed('write', host, error, response.status);
    }
    return { status: 'saved' };
  };
}

function namesMissing(error: unknown, type: 'asset-not-found' | 'document-not-found'): boolean {
  const failure = classifyPublicApiError(error);
  return (
    failure.source === 'api' &&
    isPublicApiAnswerObject(failure.data) &&
    failure.data.type === problemType(type)
  );
}

export function createCloudFileLinks(
  send: (url: URL | string, init: RequestInit) => Promise<Response>,
): (
  brain: CloudBrainIdentity,
  file: CloudFileSource,
  accountId: string,
) => Promise<string | Response> {
  return async (brain, file, accountId) => {
    let status: number | undefined;
    const api = createPublicApiClient({
      connection: { connectionType: 'desktop' },
      validation: 'full',
      origin: brain.server,
      fetch: async (url, init) => {
        const response = await send(url, init);
        status = response.status;
        const state = response.headers.get(LOCAL_ENDPOINT_STATE_HEADER);
        if (state === 'cloud_unreachable' || state === 'outcome_unknown') {
          void response.body?.cancel().catch(() => undefined);
          throw new TypeError(`The cloud did not answer (${state}).`);
        }
        return response;
      },
      headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: accountId },
    });
    const { version } = file;
    const lookupPhase = version === undefined ? 'link-read' : 'file-lookup';
    let asset: Awaited<ReturnType<typeof api.brains.assets.lookup>>;
    try {
      asset = await api.brains.assets.lookup({
        brainId: brain.brainId,
        path: file.path,
        includeDownloadLink: true,
      });
    } catch (error) {
      const refused = new LinkReadError(lookupPhase, error, status);
      if (!namesMissing(error, 'asset-not-found')) throw refused;
      status = undefined;
      try {
        const { content } = await api.brains.documents.content.lookup({
          brainId: brain.brainId,
          path: storedDocumentPath(file.path),
        });
        if (version === undefined) return new Response(content);
      } catch (textError) {
        const phase = namesMissing(textError, 'document-not-found')
          ? 'source-not-found'
          : lookupPhase;
        throw new LinkReadError(phase, textError, status);
      }
      throw refused;
    }
    if (version === undefined) {
      if (typeof asset.link === 'string') return asset.link;
      throw new LinkReadError(
        lookupPhase,
        new Error(`The file is ${asset.status}, so it has no download link.`),
        status,
      );
    }
    status = undefined;
    try {
      const read = await api.brains.assets.versions.get({
        params: { brainId: brain.brainId, assetId: asset.id, version },
        query: { includeDownloadLink: true },
      });
      if (read.link === undefined) throw new Error('The version read answered no link.');
      return read.link;
    } catch (error) {
      throw new LinkReadError('link-read', error, status);
    }
  };
}
