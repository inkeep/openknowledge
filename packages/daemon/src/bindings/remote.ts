import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { type RelayRequest, relayMethod } from '@inkeep/openknowledge-core/server';
import type { DaemonEvent } from '../index.ts';
import {
  type AssetRootKind,
  type AssetRootViewDeps,
  assetRootViews,
  type CloudFolderBinding,
  type DaemonEventTap,
  type FolderBindingManager,
  type FolderStateChange,
  type StagingFolderResult,
} from './folder-bindings.ts';
import { readFolderMessage, writeFolderMessage } from './folder-messages.ts';
import { REVIEW_RELAY_METHODS } from './folder-review.ts';

export const RELAYED_FOLDER_METHODS = [
  'bind',
  'suggestFolder',
  'bindPrepared',
  'change',
  'bindingTarget',
  'unbind',
  'turnOff',
  'remove',
  'pauseForSignOut',
  'openFolder',
  'resumeForBrain',
  'retryDoc',
  'recheckUpload',
  'repairDoc',
  'resolveDoc',
  'conflictContent',
  'history',
  'repairFolder',
  'retryFolder',
  'markSeen',
  'dismissActivity',
  'retryAsset',
  'ensureStaging',
  'endUploadsForSignOut',
  'localCopy',
  'localCopies',
  'uploadNow',
  'removeLinks',
  'leaseLinks',
  'releaseLinks',
  'reconcile',
  'rescan',
  'safetyStatus',
  'reconnectRoot',
  'confirmRootReplacement',
  'reenableFolder',
  'retiredFolders',
  'gitCoverage',
  'confirmGitCoverage',
  'branchProposal',
  'preflightFolder',
  ...REVIEW_RELAY_METHODS,
] as const satisfies readonly (keyof FolderBindingManager)[];

export const RELAYED_FOLDER_QUERIES = [
  'syncedLocation',
] as const satisfies readonly (keyof FolderBindingManager)[];

export type FolderRelayEvent =
  | {
      readonly kind: 'state';
      readonly projectUrl: string;
      readonly state: CloudFolderState | null;
      readonly folder?: string;
      readonly principalId?: string | null;
      readonly bindingRetained?: true;
    }
  | {
      readonly kind: 'daemon';
      readonly projectUrl: string;
      readonly event: DaemonEvent;
      readonly root?: AssetRootKind;
      readonly principalId?: string;
    };

export interface RemoteFolderBindingManager extends FolderBindingManager {
  refresh(): Promise<void>;
  accountSettled(): void;
  boundFolders(): readonly string[];
}

export type RemoteAssetRootDeps = Omit<AssetRootViewDeps, 'boundFolder'>;

interface ListedFolder {
  readonly projectUrl: string;
  readonly folder?: string;
  readonly principalId?: string | null;
  readonly state?: CloudFolderState | null;
}

interface ReportedFolder {
  readonly state: CloudFolderState | null;
  readonly owner: string | null | undefined;
}

function goneFolder(
  folder: string | undefined,
  principalId: ReportedFolder['owner'],
): Pick<FolderStateChange, 'folder' | 'principalId'> {
  return folder === undefined || principalId === undefined ? {} : { folder, principalId };
}

export function createRemoteFolderBindingManager(options: {
  readonly request: RelayRequest;
  readonly roots: RemoteAssetRootDeps;
  readonly subscribe: (listener: (event: FolderRelayEvent) => void) => () => void;
  readonly onError?: (method: string, error: unknown) => void;
}): RemoteFolderBindingManager {
  const request: RelayRequest = async (kind, params) =>
    readFolderMessage(await options.request(kind, writeFolderMessage(params)));
  const call = relayMethod(request, 'folder');
  const ask = relayMethod(request, 'folder-query');
  const reported = new Map<string, ReportedFolder>();
  const announcedFolders = new Set<string>();
  const stateListeners = new Set<(event: FolderStateChange) => void>();
  const daemonListeners = new Set<DaemonEventTap>();
  const accountBinding = (brainUrl: string): CloudFolderBinding | null => {
    const principal = options.roots.currentPrincipal(brainUrl);
    if (principal === null) return null;
    const bound = options.roots.loadBindings().filter((b) => b.projectUrl === brainUrl);
    return (
      bound.find((b) => b.principalId === principal) ??
      bound.find((b) => b.principalId === null) ??
      null
    );
  };
  const accountMayUse = (
    brainUrl: string,
    folder: string,
    owner: ReportedFolder['owner'],
  ): boolean => {
    const principal = options.roots.currentPrincipal(brainUrl);
    if (principal === null) return false;
    if (typeof owner === 'string') return owner === principal;
    if (accountBinding(brainUrl)?.folder === folder) return true;
    const saved = options.roots
      .loadBindings()
      .some((binding) => binding.projectUrl === brainUrl && binding.folder === folder);
    return owner === null && !saved;
  };
  const accountState = (brainUrl: string): CloudFolderState | null => {
    const held = reported.get(brainUrl);
    if (held === undefined || held.state === null) return null;
    return accountMayUse(brainUrl, held.state.folder, held.owner) ? held.state : null;
  };
  const announce = (event: FolderStateChange): void => {
    if (event.state === null) announcedFolders.delete(event.projectUrl);
    else if (accountState(event.projectUrl) === null) return;
    else announcedFolders.add(event.projectUrl);
    for (const listener of stateListeners) listener(event);
  };
  const unsubscribe = options.subscribe((event) => {
    if (event.kind === 'state') {
      reported.set(event.projectUrl, { state: event.state, owner: event.principalId });
      announce({
        projectUrl: event.projectUrl,
        state: event.state,
        ...(event.state === null ? goneFolder(event.folder, event.principalId) : {}),
        ...(event.bindingRetained === true ? { bindingRetained: true } : {}),
      });
      return;
    }
    for (const listener of daemonListeners)
      listener(event.projectUrl, event.event, event.root ?? 'folder', event.principalId ?? null);
  });
  type Relayed = (typeof RELAYED_FOLDER_METHODS)[number];
  const relay =
    <K extends Relayed>(method: K) =>
    (...args: Parameters<FolderBindingManager[K]>) =>
      call(method, ...args) as ReturnType<FolderBindingManager[K]>;
  type Queried = (typeof RELAYED_FOLDER_QUERIES)[number];
  const query =
    <K extends Queried>(method: K) =>
    (...args: Parameters<FolderBindingManager[K]>) =>
      ask(method, ...args) as ReturnType<FolderBindingManager[K]>;
  const fireAndForget =
    <K extends Relayed>(method: K) =>
    (...args: Parameters<FolderBindingManager[K]>) => {
      void call(method, ...args).catch((error: unknown) => options.onError?.(method, error));
    };
  const boundFolder = (brainUrl: string): string | null =>
    accountState(brainUrl)?.folder ?? accountBinding(brainUrl)?.folder ?? null;
  const roots = assetRootViews({ ...options.roots, boundFolder });
  const startStaging = fireAndForget('ensureStaging');
  const ensureStaging = (brainUrl: string): StagingFolderResult => {
    const prepared = roots.prepareStaging(brainUrl);
    if (!prepared.ok) return prepared;
    startStaging(brainUrl);
    return { ok: true, folder: prepared.folder };
  };
  return {
    bind: relay('bind'),
    preflightFolder: relay('preflightFolder'),
    suggestFolder: relay('suggestFolder'),
    bindPrepared: relay('bindPrepared'),
    change: relay('change'),
    bindingTarget: relay('bindingTarget'),
    unbind: relay('unbind'),
    turnOff: relay('turnOff'),
    remove: relay('remove'),
    pauseForSignOut: relay('pauseForSignOut'),
    openFolder: relay('openFolder'),
    resumeForBrain: relay('resumeForBrain'),
    retryDoc: relay('retryDoc'),
    recheckUpload: relay('recheckUpload'),
    repairDoc: relay('repairDoc'),
    resolveDoc: relay('resolveDoc'),
    conflictContent: relay('conflictContent'),
    history: relay('history'),
    repairFolder: relay('repairFolder'),
    retryFolder: relay('retryFolder'),
    markSeen: relay('markSeen'),
    dismissActivity: relay('dismissActivity'),
    retryAsset: relay('retryAsset'),
    ensureStaging,
    writeRoot: (brainUrl: string) => roots.writeRoot(brainUrl, ensureStaging),
    assetRoots: roots.assetRoots,
    accountRoots: roots.accountRoots,
    ownedRoots: roots.ownedRoots,
    endUploadsForSignOut: relay('endUploadsForSignOut'),
    localCopy: relay('localCopy'),
    localCopies: relay('localCopies'),
    syncedLocation: query('syncedLocation'),
    uploadNow: relay('uploadNow'),
    removeLinks: relay('removeLinks'),
    leaseLinks: fireAndForget('leaseLinks'),
    releaseLinks: fireAndForget('releaseLinks'),
    reconcile: relay('reconcile'),
    rescan: relay('rescan'),
    safetyStatus: relay('safetyStatus'),
    reconnectRoot: relay('reconnectRoot'),
    confirmRootReplacement: relay('confirmRootReplacement'),
    reenableFolder: relay('reenableFolder'),
    retiredFolders: relay('retiredFolders'),
    gitCoverage: relay('gitCoverage'),
    confirmGitCoverage: relay('confirmGitCoverage'),
    branchProposal: relay('branchProposal'),
    reviewStatus: relay('reviewStatus'),
    reviewPage: relay('reviewPage'),
    reviewRefresh: relay('reviewRefresh'),
    reviewKeepPaused: relay('reviewKeepPaused'),
    reviewResume: relay('reviewResume'),
    reviewApprove: relay('reviewApprove'),
    reviewReject: relay('reviewReject'),
    reviewItemContent: relay('reviewItemContent'),
    stageConflictChoice: relay('stageConflictChoice'),
    unstageConflictChoice: relay('unstageConflictChoice'),
    getState: accountState,
    onState(listener: (event: FolderStateChange) => void) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    onDaemonEvent(listener: DaemonEventTap) {
      daemonListeners.add(listener);
      return () => {
        daemonListeners.delete(listener);
      };
    },
    stopAll: async () => undefined,
    dispose: () => {
      unsubscribe();
      stateListeners.clear();
      daemonListeners.clear();
    },
    async refresh() {
      const before = new Map(reported);
      const listed = ((await request('folder-states', {})) as readonly ListedFolder[] | null) ?? [];
      const unchanged = (brainUrl: string) =>
        reported.get(brainUrl)?.state === before.get(brainUrl)?.state;
      const listedOwner = (brainUrl: string, folder: string | undefined) =>
        listed.find((entry) => entry.projectUrl === brainUrl && entry.folder === folder)
          ?.principalId;
      const kept = new Set<string>();
      for (const entry of listed) {
        kept.add(entry.projectUrl);
        if (!unchanged(entry.projectUrl)) continue;
        const state = entry.state ?? null;
        const earlier = before.get(entry.projectUrl);
        reported.set(entry.projectUrl, {
          state,
          owner: listedOwner(entry.projectUrl, state?.folder),
        });
        if (state === null && earlier?.state == null) continue;
        announce({
          projectUrl: entry.projectUrl,
          state,
          ...(state === null
            ? { ...goneFolder(earlier?.state?.folder, earlier?.owner), bindingRetained: true }
            : {}),
        });
      }
      for (const [brainUrl, { state, owner }] of before) {
        if (state === null || kept.has(brainUrl) || !unchanged(brainUrl)) continue;
        reported.set(brainUrl, { state: null, owner: undefined });
        announce({ projectUrl: brainUrl, state: null, ...goneFolder(state.folder, owner) });
      }
    },
    accountSettled() {
      for (const [brainUrl, held] of reported) {
        const state = accountState(brainUrl);
        if (state !== null) announce({ projectUrl: brainUrl, state });
        else if (announcedFolders.has(brainUrl))
          announce({
            projectUrl: brainUrl,
            state: null,
            ...goneFolder(held.state?.folder, held.owner),
            bindingRetained: true,
          });
      }
    },
    boundFolders: () =>
      [...reported.values()].flatMap(({ state }) => (state?.folder ? [state.folder] : [])),
  };
}
