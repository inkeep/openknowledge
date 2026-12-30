import {
  canonicalCloudBrainPath,
  cloudBrainBaseUrl,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { isCloudWebShell } from '@inkeep/openknowledge-core/launcher-shell';
import type { LoneFileDigest } from '@inkeep/openknowledge-core/names';
import type { LoneFileSession } from '@inkeep/openknowledge-core/shell-bridge';
import {
  brainPathPrefix,
  installBrainOriginSource,
  installCloudBrainPathSource,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { useSyncExternalStore } from 'react';
import type { CloudBrainRef, DeviceBrainRef } from './data/clients/clients';
import './desktop-bridge-types';
import { usePinnedPlace } from './pinned-place';

export interface BrainScope {
  readonly brainPath: string | null;
}

const NO_BRAIN_SCOPE: BrainScope = { brainPath: null };

// precedent #project-scope-as-one-unit app-wide: the scope source itself, which the switch sets after the resets run.
let scope: BrainScope = NO_BRAIN_SCOPE;
// precedent #project-scope-as-one-unit app-wide: counts switches, so it must outlive each one.
let generation = 0;
// precedent #project-scope-as-one-unit app-wide: counts the projects this page has left, so it must outlive each switch.
let brainsLeft = 0;
// precedent #project-scope-as-one-unit app-wide: the open project's lifetime, aborted and replaced by the switch itself.
let brainLifetime = new AbortController();
const resets = new Set<() => void>();
const scopeListeners = new Set<() => void>();

let dataPath: string | null = null;

installCloudBrainPathSource(() => dataPath ?? scope.brainPath);

export function getBrainDataPath(): string | null {
  return dataPath ?? scope.brainPath;
}

export function setBrainDataPath(brainId: string): void {
  dataPath = canonicalCloudBrainPath(brainId);
}

registerBrainScopeReset(() => {
  dataPath = null;
});

export type ShownBrain =
  | {
      readonly kind: 'local';
      readonly brain: DeviceBrainRef;
      readonly server: string;
    }
  | { readonly kind: 'cloud'; readonly brain: CloudBrainRef; readonly name: string }
  | {
      readonly kind: 'lone-file';
      readonly server: string;
      readonly documentName: string;
      readonly fileName: string;
      readonly path: string;
      readonly digest: LoneFileDigest;
    };

export type BrainEntry =
  | {
      readonly brain: DeviceBrainRef;
      readonly server: string;
    }
  | { readonly brain: CloudBrainRef; readonly name: string };

let shown: ShownBrain | null = null;
const shownListeners = new Set<() => void>();
let shownServerHold: PromiseWithResolvers<void> | null = null;

function releaseServerHold(): void {
  shownServerHold?.resolve();
  shownServerHold = null;
}

export function heldLocalServerRelease(): Promise<void> | undefined {
  return shownServerHold?.promise;
}

function show(next: ShownBrain | null): void {
  shown = next;
  releaseServerHold();
  for (const listener of shownListeners) listener();
}

export function holdShownLocalBrainServer(): () => void {
  if (shown?.kind !== 'local') return () => {};
  shownServerHold ??= Promise.withResolvers<void>();
  const hold = shownServerHold;
  return () => {
    if (shownServerHold === hold) releaseServerHold();
  };
}

registerBrainScopeReset(() => {
  show(null);
});

let leaving = false;
// precedent #project-scope-as-one-unit app-wide: counts brain departures, so it must outlive each switch.
let leaveCount = 0;

registerBrainScopeReset(() => {
  leaving = false;
});

export function markBrainScopeLeaving(): void {
  leaving = true;
  leaveCount += 1;
}

export function clearBrainScopeLeaving(): void {
  leaving = false;
}

export function getBrainScopeLeaveCount(): number {
  return leaveCount;
}

export function brainScopeLeaving(): boolean {
  return leaving;
}

export function enterBrain(entry: BrainEntry): void {
  if ('server' in entry) {
    show({ kind: 'local', brain: entry.brain, server: entry.server });
    return;
  }
  dataPath = canonicalCloudBrainPath(entry.brain.brainId);
  show({ kind: 'cloud', brain: entry.brain, name: entry.name });
}

export function updateShownCloudBrain(answered: {
  readonly brain: CloudBrainRef;
  readonly name: string;
}): void {
  if (shown?.kind !== 'cloud' || shown.brain.brainId !== answered.brain.brainId) return;
  if (shown.name === answered.name && shown.brain.workspaceId === answered.brain.workspaceId)
    return;
  show({ kind: 'cloud', brain: answered.brain, name: answered.name });
}

export function enterLoneFile(session: LoneFileSession, digest: LoneFileDigest): void {
  show({
    kind: 'lone-file',
    server: session.origin,
    documentName: session.documentName,
    fileName: session.fileName,
    path: session.path,
    digest,
  });
}

export function getShownBrain(): ShownBrain | null {
  return shown;
}

export function shownOnThisComputer(brain: ShownBrain | null): boolean {
  return brain?.kind === 'local' || brain?.kind === 'lone-file';
}

export function subscribeShownBrain(listener: () => void): () => void {
  shownListeners.add(listener);
  return () => {
    shownListeners.delete(listener);
  };
}

export function useShownBrain(): ShownBrain | null {
  const live = useSyncExternalStore(subscribeShownBrain, getShownBrain, getShownBrain);
  const pinned = usePinnedPlace();
  return pinned === null ? live : pinned.shown;
}

export function isShownLocalBrain(brain: DeviceBrainRef): boolean {
  return shown?.kind === 'local' && shown.brain.brainId === brain.brainId;
}

export function shownLocalBrainServer(brain: DeviceBrainRef): string | null {
  return shown?.kind === 'local' &&
    shown.brain.brainId === brain.brainId &&
    shownServerHold === null
    ? shown.server
    : null;
}

export function shownServerOrigin(): string | null {
  if (shownServerHold !== null) return null;
  return shown?.kind === 'local' || shown?.kind === 'lone-file' ? shown.server : null;
}

// precedent #project-scope-as-one-unit app-wide: the first local brain belongs to this page for its entire lifetime.
let pinnedBrowserLocalBrainId: string | undefined;

export function getPinnedBrowserLocalBrainId(): string | undefined {
  return pinnedBrowserLocalBrainId;
}

export function rememberBrowserLocalBrainId(brainId: string): boolean {
  if (pinnedBrowserLocalBrainId !== undefined) return false;
  pinnedBrowserLocalBrainId = brainId;
  return true;
}

export interface LocalPageServer {
  readonly origin: string;
  readonly brainId: string | undefined;
}

export function localPageServer(subject: ShownBrain | null = shown): LocalPageServer | undefined {
  return subject === shown && shownServerHold !== null ? undefined : localPageAddress(subject);
}

function localPageAddress(subject: ShownBrain | null): LocalPageServer | undefined {
  if (typeof window === 'undefined' || subject?.kind === 'cloud') return undefined;
  if (window.okDesktop === undefined) {
    if (
      !/^https?:$/.test(window.location?.protocol) ||
      brainPathPrefix(window.location.pathname ?? '') !== null ||
      (window.document !== undefined && isCloudWebShell(window.document))
    )
      return undefined;
    return { origin: window.location.origin, brainId: pinnedBrowserLocalBrainId };
  }
  if (subject === null) return undefined;
  return {
    origin: subject.server,
    brainId: subject.kind === 'local' ? subject.brain.brainId : undefined,
  };
}

export function localPageAssetServer(): string | undefined {
  return localPageAddress(shown)?.origin;
}

function pageAssetOrigin() {
  const subject = shown;
  if (typeof window !== 'undefined' && window.okDesktop !== undefined && subject?.kind === 'cloud')
    return cloudBrainBaseUrl(subject.brain.account.server, subject.brain.brainId);
  const local = localPageAddress(subject);
  if (local === undefined) return null;
  const origin = window.okDesktop === undefined ? null : local.origin;
  return local.brainId === undefined ? origin : { origin, brainId: local.brainId };
}

installBrainOriginSource(pageAssetOrigin);

function socketOrigin(origin: string): string {
  return origin.replace(/^http/, 'ws');
}

export function cloudCollaborationAddress(server: string, brainId: string): string {
  return `${socketOrigin(server)}${canonicalCloudBrainPath(brainId)}/collab`;
}

export function shownCollaborationAddress(subject = shown): string | null {
  switch (subject?.kind) {
    case undefined:
      return null;
    case 'cloud':
      return cloudCollaborationAddress(subject.brain.account.server, subject.brain.brainId);
    case 'local':
    case 'lone-file':
      return `${socketOrigin(subject.server)}/collab`;
  }
}

export function brainScopeFromPath(pathname: string): BrainScope {
  return { brainPath: brainPathPrefix(pathname) };
}

export function getBrainScope(): BrainScope {
  return scope;
}

export function getBrainScopeGeneration(): number {
  return generation;
}

export function getBrainsLeftCount(): number {
  return brainsLeft;
}

export function getBrainScopeSignal(): AbortSignal {
  return brainLifetime.signal;
}

export function registerBrainScopeReset(reset: () => void): void {
  resets.add(reset);
}

export function subscribeBrainScope(listener: () => void): () => void {
  scopeListeners.add(listener);
  return () => scopeListeners.delete(listener);
}

export function initializeBrainScope(next: BrainScope): void {
  scope = next;
  generation += 1;
}

export function switchBrainScope(
  next: BrainScope,
  { anotherAccount = false }: { readonly anotherAccount?: boolean } = {},
): void {
  if (scope.brainPath !== null && (anotherAccount || scope.brainPath !== next.brainPath))
    brainsLeft += 1;
  brainLifetime.abort();
  brainLifetime = new AbortController();
  for (const reset of resets) reset();
  scope = next;
  generation += 1;
  for (const listener of scopeListeners) listener();
}
