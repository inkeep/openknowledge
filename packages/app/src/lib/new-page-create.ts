import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type ConnectivityBackoff,
  createConnectivityRetry,
  newConnectivityBackoff,
} from './connectivity-retry';
import type { CreatePageError, CreatePageResult } from './create-page-request';
import { waitUnlessAborted } from './keyed-file-change-timing';
import { writeOutcomeUnknown } from './public-api-failure';

export const NEW_PAGE_CREATE_ATTEMPT_MS = 30_000;
const KEY_REMEMBERED_BY_SERVER_MS = 10 * 60_000;
const KEY_REUSE_MARGIN_MS = 60_000;
const NAMES_TRIED_BEFORE_REFUSING = 5;
const UNCONFIRMED_SENDS_BEFORE_PAUSING = 5;
const LONGEST_RETRY_AFTER_MS = 5 * 60_000;

type HttpCreateRefusal = Extract<CreatePageError, { kind: 'http' }>;
type NewPageCreateRefusal = Exclude<CreatePageError, { kind: 'network' }>;

type NewPageCreateAnswer =
  | { readonly kind: 'created'; readonly path: DocumentPath; readonly documentId: string }
  | { readonly kind: 'committed'; readonly documentId?: string }
  | { readonly kind: 'name-taken'; readonly error: HttpCreateRefusal }
  | { readonly kind: 'refused'; readonly error: HttpCreateRefusal }
  | {
      readonly kind: 'unanswered';
      readonly cause: 'network' | 'not-sent' | 'unconfirmed' | number;
      readonly waitAtLeastMs: number;
    };

function nameTakenByAnotherPage(error: HttpCreateRefusal): boolean {
  return error.nameTaken === true;
}

function refusalMayPass(error: HttpCreateRefusal): boolean {
  return (
    (error.status === 429 || error.status === 503) &&
    error.brainOpenFailed !== true &&
    error.outOfStorage !== true
  );
}

export function newPageCreateAnswer(result: CreatePageResult): NewPageCreateAnswer {
  if (result.ok)
    return result.documentId === undefined
      ? { kind: 'committed' }
      : { kind: 'created', path: result.path, documentId: result.documentId };
  const { error } = result;
  if (error.kind === 'unconfirmed' && error.committed)
    return { kind: 'committed', documentId: error.documentId };
  if (error.kind === 'network')
    return error.notSent === true
      ? { kind: 'unanswered', cause: 'not-sent', waitAtLeastMs: 0 }
      : { kind: 'unanswered', cause: 'network', waitAtLeastMs: 0 };
  if (error.kind === 'unconfirmed' || writeOutcomeUnknown(error))
    return { kind: 'unanswered', cause: 'unconfirmed', waitAtLeastMs: 0 };
  if (refusalMayPass(error))
    return {
      kind: 'unanswered',
      cause: error.status,
      waitAtLeastMs: Math.min(error.retryAfterMs ?? 0, LONGEST_RETRY_AFTER_MS),
    };
  return nameTakenByAnotherPage(error) ? { kind: 'name-taken', error } : { kind: 'refused', error };
}

export interface NewPageCreateHost {
  readonly signal: AbortSignal;
  readonly offline: () => boolean;
  readonly tabClosed: (path: DocumentPath) => boolean;
  readonly send: (
    path: DocumentPath,
    idempotencyKey: string,
    recovering: boolean,
  ) => Promise<CreatePageResult>;
  readonly freeName: (tried: ReadonlySet<DocumentPath>) => DocumentPath;
  readonly rename: (fromPath: DocumentPath, toPath: DocumentPath) => boolean;
  readonly created: (
    sentPath: DocumentPath,
    createdPath: DocumentPath,
    documentId: string,
  ) => boolean;
  readonly refused: (
    path: DocumentPath,
    error: NewPageCreateRefusal,
    retry?: { readonly key: NewPageCreateKey['kind']; readonly run: () => Promise<boolean> },
  ) => void;
  readonly waitToResend: (
    backoff: ConnectivityBackoff,
    signal: AbortSignal,
    waitAtLeastMs: number,
  ) => Promise<void>;
}

export type NewPageCreateKey =
  | { readonly kind: 'new' }
  | {
      readonly kind: 'resumed' | 'answered';
      readonly idempotencyKey: string;
      readonly firstSentAt: number;
    };

export function createKeyStillRemembered(keyFirstSentAt: number, now = Date.now()): boolean {
  const age = now - keyFirstSentAt;
  return age >= 0 && age < KEY_REMEMBERED_BY_SERVER_MS - KEY_REUSE_MARGIN_MS;
}

export async function createNewPage(
  path: DocumentPath,
  host: NewPageCreateHost,
  startKey: NewPageCreateKey = { kind: 'new' },
): Promise<boolean> {
  let sending = path;
  let key = startKey.kind === 'new' ? crypto.randomUUID() : startKey.idempotencyKey;
  let status = startKey.kind;
  let unconfirmedSends = 0;
  let sendsOfName = 0;
  const startedAt = Date.now();
  let firstSentAt = startKey.kind === 'new' ? startedAt : startKey.firstSentAt;
  const tried = new Set([path]);
  let backoff = newConnectivityBackoff();
  const stopped = (discarded: NewPageCreateAnswer['kind'] | null): false => {
    if (sendsOfName > 0 || tried.size > 1)
      console.warn('[new-page-create] stopped sending a new page', {
        documentPath: sending,
        sends: sendsOfName,
        elapsedMs: Date.now() - startedAt,
        discarded,
      });
    return false;
  };
  const refuse = (error: NewPageCreateRefusal): false => {
    const refusedName = sending;
    const retryKey: NewPageCreateKey =
      status === 'new' ? { kind: 'new' } : { kind: status, idempotencyKey: key, firstSentAt };
    host.refused(refusedName, error, {
      key: retryKey.kind,
      run: () => createNewPage(refusedName, host, retryKey),
    });
    return false;
  };
  const recover = (committed: boolean): false => {
    host.refused(
      sending,
      committed ? { kind: 'unconfirmed', committed: true } : { kind: 'unconfirmed' },
    );
    return false;
  };
  const moveToFreeName = (): boolean => {
    while (tried.size < NAMES_TRIED_BEFORE_REFUSING) {
      const next = host.freeName(tried);
      tried.add(next);
      if (host.rename(sending, next)) {
        sending = next;
        return true;
      }
    }
    return false;
  };
  while (!host.signal.aborted) {
    const remembered = createKeyStillRemembered(firstSentAt);
    if (!remembered && status === 'answered') return recover(true);
    if (host.offline()) {
      await host.waitToResend(backoff, host.signal, 0);
      continue;
    }
    if (!remembered) key = crypto.randomUUID();
    if (!remembered || (sendsOfName === 0 && status === 'new')) firstSentAt = Date.now();
    sendsOfName += 1;
    const answer = newPageCreateAnswer(
      await host.send(sending, key, remembered && status !== 'new'),
    );
    if (host.signal.aborted) return stopped(answer.kind);
    switch (answer.kind) {
      case 'committed':
        return recover(true);
      case 'created':
        if (host.created(sending, answer.path, answer.documentId)) return true;
        status = 'answered';
        return refuse({ kind: 'http', status: 409 });
      case 'unanswered': {
        if (status === 'new' && (answer.cause === 'network' || answer.cause === 'unconfirmed'))
          status = 'resumed';
        if (answer.cause === 'unconfirmed') {
          unconfirmedSends += 1;
          if (unconfirmedSends >= UNCONFIRMED_SENDS_BEFORE_PAUSING)
            return refuse({ kind: 'unconfirmed' });
        }
        console.warn('[new-page-create] sending a new page again', {
          documentPath: sending,
          cause: answer.cause,
          sends: sendsOfName,
          elapsedMs: Date.now() - startedAt,
        });
        await host.waitToResend(backoff, host.signal, answer.waitAtLeastMs);
        break;
      }
      case 'name-taken': {
        if (status === 'answered') return recover(true);
        if (status === 'resumed' && !host.tabClosed(sending)) {
          host.refused(
            sending,
            { kind: 'unconfirmed' },
            {
              key: 'new',
              run: async () => {
                if (host.signal.aborted) return stopped(null);
                if (!moveToFreeName()) return recover(false);
                return createNewPage(sending, host);
              },
            },
          );
          return false;
        }
        const takenName = sending;
        if (!moveToFreeName()) return refuse(answer.error);
        console.warn('[new-page-create] the name was taken, so the new page moved', {
          from: takenName,
          to: sending,
          sends: sendsOfName,
          elapsedMs: Date.now() - startedAt,
        });
        status = 'new';
        key = crypto.randomUUID();
        sendsOfName = 0;
        backoff = newConnectivityBackoff();
        break;
      }
      case 'refused':
        return refuse(answer.error);
      default:
        return answer satisfies never;
    }
  }
  return stopped(null);
}

function waitForConnectivity(backoff: ConnectivityBackoff, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
    return promise;
  }
  const retry = createConnectivityRetry(finish, backoff);
  function finish(): void {
    retry.dispose();
    signal.removeEventListener('abort', finish);
    resolve();
  }
  signal.addEventListener('abort', finish, { once: true });
  retry.failed();
  return promise;
}

export async function waitToResendCreate(
  backoff: ConnectivityBackoff,
  signal: AbortSignal,
  waitAtLeastMs = 0,
): Promise<void> {
  const startedAt = Date.now();
  await waitForConnectivity(backoff, signal);
  const rest = waitAtLeastMs - (Date.now() - startedAt);
  if (rest > 0) await waitUnlessAborted(rest, signal);
}
