import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
} from '@inkeep/openknowledge-core/public-api';
import type { ProblemType } from '@inkeep/openknowledge-core/schemas/api';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { type Refusal, refusalText } from '@/lib/brain-call-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

export class UnreadableHistoryAnswerError extends Error {
  constructor() {
    super(unreadableAnswerGuidance());
    this.name = 'UnreadableHistoryAnswerError';
  }
}

export function isUnreadableHistoryAnswer(error: unknown): boolean {
  return (
    error instanceof UnreadableHistoryAnswerError ||
    classifyPublicApiError(error).source === 'response'
  );
}

export type HistoryRefusal = 'unavailable' | 'unreadable';

const REFUSAL_BY_PROBLEM_TYPE = new Map<string, HistoryRefusal>([
  ['urn:openknowledge:error:history-unavailable', 'unavailable'],
  ['urn:openknowledge:error:version-unreadable', 'unreadable'],
] satisfies [ProblemType, HistoryRefusal][]);

function historyRefusalOfProblemType(type: string): HistoryRefusal | null {
  return REFUSAL_BY_PROBLEM_TYPE.get(type) ?? null;
}

export function historyRefusalOfError(error: unknown): HistoryRefusal | null {
  const failure = classifyPublicApiError(error);
  if (!failure.defined || !isPublicApiAnswerObject(failure.data)) return null;
  const { type } = failure.data;
  return typeof type === 'string' ? historyRefusalOfProblemType(type) : null;
}

export function refusesHistory(error: unknown): boolean {
  const { kind } = classifyPublicApiError(error);
  return kind === 'unauthorized' || kind === 'forbidden' || kind === 'not-found';
}

export function historyRefusalMessage(refusal: HistoryRefusal): MessageDescriptor {
  switch (refusal) {
    case 'unavailable':
      return msg`Temporarily unavailable, try again.`;
    case 'unreadable':
      return msg`This version can no longer be read.`;
  }
}

export function historyRefusalCopy(refusal: HistoryRefusal): string {
  return t(historyRefusalMessage(refusal));
}

export function earlierVersionRefusalCopy(refusal: HistoryRefusal): string {
  switch (refusal) {
    case 'unavailable':
      return t`Changes can't be shown because the earlier version is temporarily unavailable. Try again.`;
    case 'unreadable':
      return t`Changes can't be shown because the earlier version can no longer be read.`;
  }
}

export function earlierVersionUnavailableRetryingCopy(): string {
  return t`Changes can't be shown because the earlier version is temporarily unavailable. This will load automatically.`;
}

export function historyUnavailableRetryingCopy(): string {
  return t`Temporarily unavailable. This will load automatically.`;
}

export interface RestoreFailure {
  readonly detail: string;
  readonly refusal: HistoryRefusal | null;
}

export function restoreFailureOf(refused: Refusal): RestoreFailure {
  const refusal = historyRefusalOfProblemType(`urn:openknowledge:error:${refused.type}`);
  return {
    detail: refusal === null ? refusalText(refused) : historyRefusalCopy(refusal),
    refusal,
  };
}
