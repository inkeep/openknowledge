import { useSyncExternalStore } from 'react';
import {
  addSchemaIncompatibilityNotice,
  attachUpdateSubscribers,
  type DownloadProgress,
  type ReadyUpdate,
  type UpdateNotice,
} from '@/components/UpdateNotices.shared';
import { watchUpdateActivity } from '@/lib/update-activity';
import { updateCheckAnswered, updateNoticeToastHosts } from '@/lib/update-check';

let notices: UpdateNotice[] = [];
const listeners = new Set<() => void>();
let attached = false;
// precedent #project-scope-as-one-unit app-wide: stops listening to the app's own updater, which belongs to the app, not to the open project.
let controller: ReturnType<typeof attachUpdateSubscribers> | null = null;
// precedent #project-scope-as-one-unit app-wide: the update this app has downloaded belongs to the app, not to the open project.
let readyUpdate: ReadyUpdate | null = null;
// precedent #project-scope-as-one-unit app-wide: the app's own update download belongs to the app, not to the open project.
let downloadProgress: DownloadProgress | null = null;
const progressListeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function addNotice(notice: UpdateNotice): void {
  const idx = notices.findIndex((n) => n.id === notice.id);
  if (idx === -1) {
    notices = [...notices, notice];
  } else {
    const next = notices.slice();
    next[idx] = notice;
    notices = next;
  }
  notify();
}

export function dismissNotice(id: string): void {
  const next = notices.filter((n) => n.id !== id);
  if (next.length === notices.length) return;
  notices = next;
  notify();
}

export function getNoticesSnapshot(): UpdateNotice[] {
  return notices;
}

export function subscribeToNotices(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setReadyUpdate(next: ReadyUpdate | null): void {
  readyUpdate = next;
  notify();
}

function setDownloadProgress(next: DownloadProgress | null): void {
  if (next?.percent === downloadProgress?.percent && next?.version === downloadProgress?.version)
    return;
  downloadProgress = next;
  for (const l of progressListeners) l();
}

function subscribeToDownloadProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

function readDownloadProgress(): DownloadProgress | null {
  return downloadProgress;
}

export function useDownloadProgress(): DownloadProgress | null {
  return useSyncExternalStore(
    subscribeToDownloadProgress,
    readDownloadProgress,
    readDownloadProgress,
  );
}

function subscribeToReadyUpdate(listener: () => void): () => void {
  const stopNotices = subscribeToNotices(listener);
  const stopHosts = updateNoticeToastHosts.subscribe(listener);
  return () => {
    stopNotices();
    stopHosts();
  };
}

function readRelaunchableUpdate(): ReadyUpdate | null {
  return updateNoticeToastHosts.hosted(null) ? readyUpdate : null;
}

function readController() {
  return updateNoticeToastHosts.hosted(null) ? controller : null;
}

export function useReadyUpdate(stagedVersion?: string | null): ReadyUpdate | null {
  const notices = useSyncExternalStore(subscribeToReadyUpdate, readController, readController);
  const ready = useSyncExternalStore(
    subscribeToReadyUpdate,
    readRelaunchableUpdate,
    readRelaunchableUpdate,
  );
  if (stagedVersion === undefined) return ready;
  if (!stagedVersion || !notices) return null;
  if (ready?.version === stagedVersion) return ready;
  return { version: stagedVersion, relaunch: () => notices.requestRelaunch(stagedVersion) };
}

export function installUpdateNoticesBridge(): void {
  if (attached) return;
  if (typeof window === 'undefined') return;
  const bridge = window.okDesktop;
  if (!bridge) return;
  attached = true;
  if (bridge.config?.updateEligibility !== 'self-managed') {
    const notices = attachUpdateSubscribers(
      bridge,
      addNotice,
      dismissNotice,
      undefined,
      setReadyUpdate,
      setDownloadProgress,
    );
    const stopWatching = watchUpdateActivity(bridge);
    controller = {
      requestRelaunch: notices.requestRelaunch,
      detach() {
        notices.detach();
        stopWatching();
      },
    };
    notify();
  }
  bridge.state.query().then(
    (snapshot) => {
      if (snapshot.schemaIncompatibility) {
        addSchemaIncompatibilityNotice(
          bridge,
          snapshot.schemaIncompatibility,
          addNotice,
          dismissNotice,
        );
      }
    },
    (err: unknown) => {
      console.warn('[update-notices-store] bridge.state.query() failed', err);
    },
  );
}

export function resetUpdateNoticesForTests(): void {
  controller?.detach();
  controller = null;
  attached = false;
  updateCheckAnswered();
  notices = [];
  setReadyUpdate(null);
  setDownloadProgress(null);
}
