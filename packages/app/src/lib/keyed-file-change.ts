import {
  publicApiCallNotSent,
  publicApiRefusalRetryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { type Refusal, refusalOf, refusalText } from '@/lib/brain-call-failure';
import {
  type DeletedItem,
  deleteItem,
  type FileCall,
  type FileCopy,
  type FileDelete,
  type FileMove,
  type NewFile,
  UnreadableFileAnswer,
} from '@/lib/brain-files';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  KEYED_FILE_CHANGE_TIMING,
  type KeyedFileChangeTiming,
} from '@/lib/keyed-file-change-timing';
import { appliedBeforeFailing, parseStrandedDocs } from '@/lib/parse-api-error';
import { endedScopeInFlight } from '@/lib/public-api-client';
import {
  refusedWhileOpening,
  thrownAsLostConnection,
  thrownWriteMayHaveApplied,
  writeOutcomeUnknown,
} from '@/lib/public-api-failure';
import { unconfirmedFileChangeGuidance } from '@/lib/public-api-guidance';
import { offlineWithoutServer } from '@/lib/server-reachability';

export interface FileChangeFailure {
  readonly ok: false;
  readonly message: string;
  readonly unconfirmed: boolean;
  readonly refusal: Refusal | null;
  readonly retryAfterMs?: number;
}

export type FileChangeOutcome<Answer> =
  | { readonly ok: true; readonly answer: Answer }
  | FileChangeFailure;

type Attempt<Answer> =
  | { readonly kind: 'done'; readonly answer: Answer }
  | { readonly kind: 'refused'; readonly refusal: Refusal; readonly error: unknown }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'unanswered'; readonly error: unknown };

interface Resending {
  readonly timing: KeyedFileChangeTiming;
  readonly unconfirmed: (refusal: Refusal) => boolean;
}

async function attempt<Answer>(send: () => Promise<Answer>): Promise<Attempt<Answer>> {
  const offlineAtSend = offlineWithoutServer();
  try {
    return { kind: 'done', answer: await send() };
  } catch (error) {
    if (error instanceof UnreadableFileAnswer) return { kind: 'unconfirmed' };
    const refusal = refusalOf(error);
    if (refusal !== undefined) return { kind: 'refused', refusal, error };
    return {
      kind: 'unanswered',
      error: offlineAtSend && thrownAsLostConnection(error) ? publicApiCallNotSent(error) : error,
    };
  }
}

function canResend(answer: Attempt<unknown>): boolean {
  switch (answer.kind) {
    case 'refused':
      return writeOutcomeUnknown(answer.refusal);
    case 'unanswered':
      return thrownWriteMayHaveApplied(answer.error);
    case 'done':
    case 'unconfirmed':
      return false;
  }
}

function refusedChangeText(refusal: Refusal, error: unknown): string {
  const reason = refusalText(refusal);
  return refusedWhileOpening(error) && parseStrandedDocs(refusal.data) === null
    ? `${t`This change wasn't made.`} ${reason}`
    : reason;
}

function settle<Answer>(
  answer: Attempt<Answer>,
  unconfirmed: Resending['unconfirmed'],
): FileChangeOutcome<Answer> {
  switch (answer.kind) {
    case 'done':
      return { ok: true, answer: answer.answer };
    case 'unanswered':
      throw answer.error;
    case 'unconfirmed':
      return {
        ok: false,
        message: unconfirmedFileChangeGuidance(),
        unconfirmed: true,
        refusal: null,
      };
    case 'refused': {
      const { refusal, error } = answer;
      const mayBeDone = unconfirmed(refusal);
      const retryAfterMs = publicApiRefusalRetryAfterMs(error, Date.now());
      return {
        ok: false,
        message: mayBeDone ? unconfirmedFileChangeGuidance() : refusedChangeText(refusal, error),
        unconfirmed: mayBeDone,
        refusal,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
    }
  }
}

async function sendWithResends<Answer>(
  send: () => Promise<Answer>,
  scope: FileCall['scope'],
  { timing, unconfirmed }: Resending,
): Promise<FileChangeOutcome<Answer>> {
  const stopOn = scope?.signal ?? getBrainScopeSignal();
  const startedAt = timing.now();
  const withinWindow = (delay: number) => {
    const elapsed = timing.now() - startedAt;
    return elapsed >= 0 && elapsed + delay <= timing.retryWindowMs;
  };
  const sendOnce = async () => {
    const answer = await attempt(send);
    if (answer.kind === 'refused' && unconfirmed(answer.refusal))
      emitDocumentsChanged(['files', 'backlinks', 'graph']);
    return answer;
  };
  let answer = await sendOnce();
  for (const delay of timing.retryDelaysMs) {
    if (!canResend(answer) || stopOn.aborted) break;
    const pause = delay * timing.jitter();
    if (!withinWindow(pause)) break;
    if (!(await timing.wait(pause, stopOn))) break;
    if (stopOn.aborted || !withinWindow(0)) break;
    const resent = await sendOnce();
    if (resent.kind === 'unanswered' && !canResend(resent)) break;
    if (
      resent.kind === 'refused' &&
      !canResend(resent) &&
      !appliedBeforeFailing(resent.refusal.data)
    ) {
      answer = { kind: 'unconfirmed' };
      break;
    }
    answer = resent;
  }
  if (scope?.signal.aborted === true && (answer.kind === 'unconfirmed' || canResend(answer)))
    throw endedScopeInFlight();
  return settle(answer, unconfirmed);
}

function withoutResends(timing: KeyedFileChangeTiming): KeyedFileChangeTiming {
  return { ...timing, retryDelaysMs: [] };
}

export function sendKeyedFileChange<Change extends NewFile | FileMove | FileCopy, Answer>(
  send: (change: Change, idempotencyKey: string, call: FileCall) => Promise<Answer>,
  change: Change,
  {
    idempotencyKey = crypto.randomUUID(),
    ...call
  }: FileCall & { readonly idempotencyKey?: string } = {},
  timing: KeyedFileChangeTiming = KEYED_FILE_CHANGE_TIMING,
): Promise<FileChangeOutcome<Answer>> {
  const addressedOnlyByPath = 'item' in change && change.item.id === undefined;
  return sendWithResends(() => send(change, idempotencyKey, call), call.scope, {
    timing: addressedOnlyByPath ? withoutResends(timing) : timing,
    unconfirmed: (refusal) => writeOutcomeUnknown(refusal) || appliedBeforeFailing(refusal.data),
  });
}

export function sendFileDelete(
  change: FileDelete,
  call: FileCall = {},
  timing: KeyedFileChangeTiming = KEYED_FILE_CHANGE_TIMING,
): Promise<FileChangeOutcome<DeletedItem>> {
  const { item } = change;
  const addressedOnlyByPath = item.id === undefined && item.symlinkId === undefined;
  return sendWithResends(() => deleteItem(change, call), call.scope, {
    timing: addressedOnlyByPath ? withoutResends(timing) : timing,
    unconfirmed: writeOutcomeUnknown,
  });
}
