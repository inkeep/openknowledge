import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type BrainAudience,
  blockedOnlyBy,
  ClientOutdatedRefusalSchema,
  can,
  classifyPublicApiError,
  createPublicApiClient,
  decodeRefusal,
  knownBrainAudience,
  onlyCloudBrain,
  type PublicApiErrorClassification,
  paginate,
  publicApiCallMayHaveApplied,
  publicApiChangeMayHaveApplied,
  publicApiRefusalRetryAfterMs,
  readWorkspaceCapabilities,
  scopeNotFoundResource,
  whyNot,
  workspaceIdentity,
} from '@inkeep/openknowledge-core/public-api';
import {
  knownWorkspaceKind,
  type WorkspaceKind,
} from '@inkeep/openknowledge-core/public-api-values';
import type { FolderSyncRefusalCode } from '@inkeep/openknowledge-core/server';
import { cloudAppVersionHeaders } from '../../brain/app-version.ts';
import { brainCliUpdateAdvice } from '../../brain/running-product.ts';
import { tokenSubject } from '../../brain/token-subject.ts';

export interface CloudWorkspace {
  readonly id: string;
  readonly alias: string;
  readonly name: string;
  readonly kind: WorkspaceKind | null;
  readonly canCreateBrains: boolean;
  readonly atBrainLimit?: boolean;
}

export interface CloudBrain {
  readonly id: string;
  readonly name: string;
  readonly alias: string;
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly audience: BrainAudience | null;
  readonly url: string | null;
  readonly projectUrl: string | null;
  readonly status: 'pending' | 'ready' | 'suspended' | 'failed';
}

export type CreatedBrain = { readonly brainId: string } & (
  | { readonly failed?: undefined; readonly settingUp?: CloudBrain }
  | { readonly failed: true; readonly settingUp?: undefined }
);

export type CloudCall<T> =
  | { readonly kind: 'answered'; readonly value: T }
  | {
      readonly kind: 'refused';
      readonly code: FolderSyncRefusalCode;
      readonly message: string;
      readonly sent: 'not-applied' | 'unknown';
      readonly retryable: boolean;
      readonly retryAfterMs?: number;
    };

export interface FolderSyncCloud {
  readonly origin: string;
  readonly accountId: string | undefined;
  workspaces(): Promise<CloudCall<readonly CloudWorkspace[]>>;
  previewAlias(workspaceId: string, name: string): Promise<CloudCall<string>>;
  createBrain(input: {
    readonly workspaceId: string;
    readonly name: string;
    readonly alias: string;
    readonly idempotencyKey: string;
  }): Promise<CloudCall<CreatedBrain>>;
  brain(brainId: string): Promise<CloudCall<CloudBrain>>;
}

const TRANSIENT_KINDS: ReadonlySet<string> = new Set([
  'rate-limited',
  'timeout',
  'aborted',
  'unavailable',
  'internal',
]);

export function cloudRefusedForNow(failure: PublicApiErrorClassification): boolean {
  return failure.source !== 'api' || TRANSIENT_KINDS.has(failure.kind);
}

function refusalOf(
  error: unknown,
  signInCode: FolderSyncRefusalCode,
  otherCode: FolderSyncRefusalCode,
  change: boolean,
): CloudCall<never> {
  const failure = classifyPublicApiError(error);
  if (failure.source === 'unknown') throw error;
  const message = error instanceof Error ? error.message : String(error);
  const mayHaveApplied = change
    ? publicApiChangeMayHaveApplied(failure)
    : publicApiCallMayHaveApplied(failure);
  const sent = mayHaveApplied ? 'unknown' : 'not-applied';
  const retryAfterMs = publicApiRefusalRetryAfterMs(error, Date.now());
  const refused = (code: FolderSyncRefusalCode, retryable: boolean): CloudCall<never> => ({
    kind: 'refused',
    code,
    message,
    sent,
    retryable,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
  if (failure.source === 'response') return refused('cloud-unavailable', false);
  if (failure.source === 'transport' || failure.source === 'gateway')
    return refused('cloud-unavailable', true);
  if (failure.source === 'client')
    return failure.kind === 'invalid-request'
      ? refused('invalid-arguments', false)
      : refused('cloud-unavailable', true);
  if (cloudRefusedForNow(failure)) return refused('cloud-unavailable', true);
  const outdated =
    failure.kind === 'client-outdated'
      ? ClientOutdatedRefusalSchema.safeParse(failure.data).data
      : undefined;
  if (outdated !== undefined)
    return {
      kind: 'refused',
      code: 'client-outdated',
      message: `This OpenKnowledge app (${outdated.appVersion}) is older than OpenKnowledge Cloud supports (${outdated.minAppVersion} or newer), so nothing ran. ${brainCliUpdateAdvice()}, then try again.`,
      sent,
      retryable: false,
    };
  if (failure.code === 'UNAUTHORIZED') return refused(signInCode, false);
  if (failure.code === 'FORBIDDEN') return refused('brain-action-permission', false);
  if (scopeNotFoundResource(error) === 'workspace')
    return {
      kind: 'refused',
      code: 'workspace-required',
      message: 'The workspace this brain was going to is no longer available to this account.',
      sent,
      retryable: false,
    };
  if (failure.code === 'NOT_FOUND') return refused('cloud-brain-required', false);
  if (
    failure.code === 'CONFLICT' &&
    failure.defined &&
    decodeRefusal(failure.data).reason === 'alias_taken'
  )
    return refused('alias-taken', false);
  return refused(otherCode, false);
}

function brainStatus(status: string): CloudBrain['status'] {
  return status === 'ready' || status === 'suspended' || status === 'failed' ? status : 'pending';
}

export function folderSyncCloud(options: {
  readonly origin: string;
  readonly token: string;
  readonly signInCode: FolderSyncRefusalCode;
  readonly fetch?: typeof fetch;
}): FolderSyncCloud {
  const send = options.fetch ?? fetch;
  const api = createPublicApiClient({
    connection: { connectionType: 'folder_sync' },
    validation: 'except-outputs',
    origin: options.origin,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${options.token}`,
      ...cloudAppVersionHeaders(),
    },
    fetch: (url, init) => send(String(url), { ...init, cache: 'no-store' }),
  });
  const call = async <T>(
    work: () => Promise<T>,
    otherCode: FolderSyncRefusalCode = 'cloud-unavailable',
    change = false,
  ): Promise<CloudCall<T>> => {
    try {
      return { kind: 'answered', value: await work() };
    } catch (error) {
      return refusalOf(error, options.signInCode, otherCode, change);
    }
  };
  const cloudBrain = (brain: ReturnType<typeof onlyCloudBrain>): CloudBrain => ({
    id: brain.id,
    name: brain.name,
    alias: brain.alias,
    workspaceId: brain.workspaceId,
    workspaceAlias: brain.workspaceAlias,
    audience: brain.audience === undefined ? null : (knownBrainAudience(brain.audience) ?? null),
    status: brainStatus(brain.status),
    ...(brain.status === 'pending'
      ? {
          url: `${options.origin}/${brain.workspaceAlias}/${brain.alias}/`,
          projectUrl: cloudBrainBaseUrl(options.origin, brain.id),
        }
      : {
          url: brain.url ?? null,
          projectUrl:
            brain.origin === null ? null : (parseCloudBrainUrl(brain.origin)?.projectUrl ?? null),
        }),
  });
  return {
    origin: options.origin,
    accountId: tokenSubject(options.token),
    workspaces: () =>
      call(async () => {
        const workspaces: CloudWorkspace[] = [];
        for await (const item of paginate(api.workspaces.list, { limit: 100 })) {
          if (item.kind === 'unknown') {
            const identity = workspaceIdentity(item);
            if (identity) workspaces.push({ ...identity, kind: null, canCreateBrains: false });
            continue;
          }
          const capabilities = readWorkspaceCapabilities(item.capabilities);
          workspaces.push({
            id: item.id,
            alias: item.alias,
            name: item.name,
            kind: knownWorkspaceKind(item.kind) ?? null,
            canCreateBrains: can(capabilities, 'createBrains'),
            atBrainLimit: blockedOnlyBy(whyNot(capabilities, 'createBrains'), 'plan_limit'),
          });
        }
        return workspaces;
      }),
    previewAlias: (workspaceId, name) =>
      call(async () => (await api.workspaces.brainAliases.preview({ workspaceId, name })).alias),
    createBrain: (input) =>
      call(
        async () => {
          const created = await api.workspaces.brains.create(input);
          const { id: brainId, status } = created;
          if (status === 'failed') return { brainId, failed: true };
          return status === 'pending' ? { brainId, settingUp: cloudBrain(created) } : { brainId };
        },
        'brain-create-failed',
        true,
      ),
    brain: (brainId) =>
      call(async () => cloudBrain(onlyCloudBrain(await api.brains.get({ brainId })))),
  };
}
