import {
  type BrainAuthorizationRefusalReason,
  classifyPublicApiError,
  OPERATION_REFUSAL_PROBLEM_TYPES,
  type OperationRefusalReason,
  publicApiCallMayHaveApplied,
  publicApiCallNotSent,
} from '@inkeep/openknowledge-core/public-api';
import { type ProblemType, ProblemTypeSchema } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { brainRefusalCopy } from '@/lib/brain-refusal-copy';
import { cloudActionOfflineCopy, isCloudBrain } from '@/lib/cloud-connection-copy';
import { cloudLoadErrorMessage } from '@/lib/cloud-network-error';
import {
  failedOpenWriteGuidance,
  openingWriteGuidance,
  refusedAfterFailedOpen,
  refusedWhileOpening,
  thrownAsLostConnection,
  writeOutcomeUnknown,
} from '@/lib/public-api-failure';
import {
  clientOutdatedGuidance,
  gatewayFailureGuidance,
  serverUnavailableGuidance,
} from '@/lib/public-api-guidance';

type ProblemSlug = ProblemType extends `urn:openknowledge:error:${infer Slug}` ? Slug : never;

const AUTHORIZATION_TYPES: Readonly<Record<BrainAuthorizationRefusalReason, ProblemSlug>> = {
  credential: 'auth-failed',
  permission: 'forbidden',
  superseded: 'identity-unavailable',
  stale: 'identity-unavailable',
};

const STATUS_TYPES: Readonly<Record<number, ProblemSlug>> = {
  401: 'auth-failed',
  403: 'forbidden',
  404: 'not-found',
  429: 'rate-limited',
  504: 'api-timeout',
};

export interface Refusal {
  readonly status: number;
  readonly message: string;
  readonly type: ProblemSlug;
  readonly data: Readonly<Record<string, unknown>>;
}

const PROBLEM_TYPE_PREFIX = 'urn:openknowledge:error:';

function knownProblemSlug(type: unknown): ProblemSlug | undefined {
  const parsed = ProblemTypeSchema.safeParse(type);
  return parsed.success
    ? (parsed.data.slice(PROBLEM_TYPE_PREFIX.length) as ProblemSlug)
    : undefined;
}

function problemTypeOf(status: number, data: Readonly<Record<string, unknown>>): ProblemSlug {
  if (status === 404 && data.resource === 'document') return 'document-not-found';
  const carried = knownProblemSlug(data.type);
  if (carried !== undefined) return carried;
  const { reason } = data;
  if (typeof reason === 'string' && Object.hasOwn(OPERATION_REFUSAL_PROBLEM_TYPES, reason))
    return OPERATION_REFUSAL_PROBLEM_TYPES[reason as OperationRefusalReason];
  if (typeof reason === 'string' && Object.hasOwn(AUTHORIZATION_TYPES, reason))
    return AUTHORIZATION_TYPES[reason as BrainAuthorizationRefusalReason];
  return STATUS_TYPES[status] ?? (status < 500 ? 'invalid-request' : 'internal');
}

export class PageRefusal extends Error {
  readonly refusal: Refusal;

  constructor(status: number, type: ProblemSlug, message: string) {
    super(message);
    this.name = 'PageRefusal';
    this.refusal = { status, type, message, data: {} };
  }
}

export function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof PageRefusal) return error.refusal;
  const failure = classifyPublicApiError(error);
  if (
    failure.source !== 'api' &&
    !(failure.source === 'client' && failure.kind === 'invalid-request')
  )
    return undefined;
  const raw =
    failure.cause !== undefined
      ? failure.data
      : error instanceof Error && 'data' in error
        ? error.data
        : undefined;
  const answered = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const data =
    'laterCause' in failure && failure.laterCause !== undefined
      ? { ...answered, laterCause: failure.laterCause }
      : answered;
  return {
    status: failure.status,
    message:
      failure.kind === 'client-outdated'
        ? clientOutdatedGuidance()
        : refusedAfterFailedOpen(error)
          ? failedOpenWriteGuidance()
          : refusedWhileOpening(error)
            ? openingWriteGuidance()
            : (brainRefusalCopy(error) ?? (error instanceof Error ? error.message : String(error))),
    data,
    type:
      failure.kind === 'client-outdated' ? 'client-outdated' : problemTypeOf(failure.status, data),
  };
}

function lostConnectionText(server: 'brain' | 'this-computer'): string {
  return server === 'brain' && isCloudBrain()
    ? cloudActionOfflineCopy()
    : serverUnavailableGuidance();
}

export function lookupNotSent<T>(
  lookup: Promise<T>,
  server: 'brain' | 'this-computer' = 'brain',
): Promise<T> {
  return lookup.catch((error: unknown) => {
    const answerUnknown =
      error instanceof PageRefusal
        ? writeOutcomeUnknown(error.refusal)
        : publicApiCallMayHaveApplied(classifyPublicApiError(error));
    if (!answerUnknown) throw error;
    console.warn('[brain-call] the lookup before a change failed:', error);
    const text = thrownAsLostConnection(error)
      ? lostConnectionText(server)
      : readFailureText(error);
    throw publicApiCallNotSent(new Error(text, { cause: error }));
  });
}

export function refusalText({ message, status }: Refusal): string {
  return message === '' ? `HTTP ${status}` : message;
}

export function readFailureText(error: unknown): string {
  const refusal = refusalOf(error);
  if (refusal !== undefined) return refusalText(refusal);
  if (classifyPublicApiError(error).source === 'gateway') return gatewayFailureGuidance();
  return cloudLoadErrorMessage(error, t`The server's answer couldn't be read. Try again.`);
}

export function notFound(error: unknown): boolean {
  return refusalOf(error)?.status === 404;
}

export async function orReconnect<T>(connect: () => Promise<T>): Promise<T> {
  try {
    return await connect();
  } catch (error) {
    if (!(error instanceof BrainApiUnavailableError)) throw error;
    throw publicApiCallNotSent(new Error(cloudActionOfflineCopy(), { cause: error }));
  }
}
