import { useSyncExternalStore } from 'react';
import type {
  OkDesktopBridge,
  OkUpdateCheckOutcome,
  OkUpdateManualCheckInfo,
} from '@/lib/desktop-bridge-types';

export interface UpdateDownload {
  readonly kind: 'downloading';
  readonly version: string;
  readonly percent: number | null;
}

type CheckStage = { readonly kind: 'checking' } | UpdateDownload;

export type RelaunchStage =
  | { readonly kind: 'getting-latest' }
  | UpdateDownload
  | { readonly kind: 'relaunching' };

export interface UpdateActivity {
  readonly check: CheckStage | null;
  readonly relaunch: RelaunchStage | null;
}

export type UpdateCheckAnswer = Exclude<OkUpdateCheckOutcome, { readonly kind: 'downloading' }>;

const IDLE: UpdateActivity = { check: null, relaunch: null };

// precedent #project-scope-as-one-unit app-wide: the updater belongs to the app and tells every window what it is doing, whichever project is open.
let activity: UpdateActivity = IDLE;
const listeners = new Set<() => void>();

function report(change: Partial<UpdateActivity>): void {
  activity = { ...activity, ...change };
  for (const listener of listeners) listener();
}

function checkStage(info: OkUpdateManualCheckInfo): CheckStage | null {
  if (info.phase === 'started') return { kind: 'checking' };
  if (info.outcome?.kind !== 'downloading') return null;
  return { ...info.outcome, percent: info.outcome.percent ?? null };
}

export function updateCheckAnswer(info: OkUpdateManualCheckInfo): UpdateCheckAnswer | null {
  if (info.phase === 'started' || info.outcome === undefined) return null;
  return info.outcome.kind === 'downloading' ? null : info.outcome;
}

export function watchUpdateActivity(bridge: OkDesktopBridge): () => void {
  const unsubscribers = [
    bridge.onUpdateManualCheck((info) => report({ check: checkStage(info) })),
    bridge.onUpdateFetchingLatest(() => report({ relaunch: { kind: 'getting-latest' } })),
    bridge.onUpdateDownloadProgress((sample) => {
      const { check, relaunch } = activity;
      if (check?.kind === 'downloading' && check.version === sample.version)
        report({ check: { ...check, percent: sample.percent } });
      if (relaunch !== null && relaunch.kind !== 'relaunching')
        report({ relaunch: { kind: 'downloading', ...sample } });
    }),
    bridge.onUpdateRelaunching(() => report({ relaunch: { kind: 'relaunching' } })),
    bridge.onUpdateDownloaded(({ version, relaunchEnded }) => {
      if (version !== null && activity.check?.kind === 'downloading') report({ check: null });
      if (relaunchEnded) report({ relaunch: null });
    }),
    bridge.onUpdateRelaunchFailed(() => report({ relaunch: null })),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    report(IDLE);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readActivity(): UpdateActivity {
  return activity;
}

export function useUpdateActivity(): UpdateActivity {
  return useSyncExternalStore(subscribe, readActivity, readActivity);
}
