import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type {
  BackgroundHostStatus,
  OkNotificationToast,
  OkServerRestartOutcome,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { KeepaliveHandle } from '@inkeep/openknowledge-core/keepalive';
import type { BrainDeletedEvent } from '@inkeep/openknowledge-core/local-brain-deletion';
import type { BrainIdentity, CloudServer, DeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  type AppWindowEntry,
  type BrainServerOptions,
  CREATE_BRAIN_FROM_FOLDER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import type { FolderBindingManager } from '@inkeep/openknowledge-daemon/bindings';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import { unsafeFolderLocation } from '@inkeep/openknowledge-server';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { RequestChannels } from '../../shared/ipc-channels.ts';
import type { BrainServerClient } from '../background/client/brain-server.ts';
import type { BackgroundHostClient, HostAnswer } from '../background/client/host-client.ts';
import { reportShownBrains } from '../background/client/open-brains.ts';
import {
  createShownBrainFolders,
  type ShownBrainFolder,
  type TerminalRoot,
} from '../brain-folder.ts';
import { watchBackgroundRuns } from '../brain-opening/background-runs.ts';
import { createBrainDeletion } from '../brain-opening/brain-deletion.ts';
import type { BrainDialogs } from '../brain-opening/brain-dialogs.ts';
import { createBrainOpener, type DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import { localBrainsDispatch } from '../brain-opening/local-brains-dispatch.ts';
import type { NewBrainFolders } from '../brain-opening/new-brain-folder.ts';
import { createOpenedServers } from '../brain-opening/opened-servers.ts';
import { createStartWaits } from '../brain-opening/start-waits.ts';
import type { DesktopLogger } from '../desktop-logger.ts';
import type { MainEndpointSource } from '../endpoint-client/account-read.ts';
import { keepShownBrainsAlive, type ShownBrains } from '../keepalive.ts';
import type { AccountStatus } from '../landing/account-relay.ts';
import { createLocalEndpointValue, type EndpointHost } from '../local-endpoint/endpoint-value.ts';
import type { DeliveredLocalEndpointCertificate } from '../local-endpoint-certificate-pin.ts';
import type { ShellWindowRegistry } from './registry.ts';
import { shellWindowDispatch } from './shell-window-dispatch.ts';
import {
  createShellWindowStates,
  type ShellWindowId,
  type ShellWindowStates,
  shownBrainOf,
} from './window-states.ts';

const OLDER_SERVER_RETRY_MS = 500;

export interface ShellWindowHost
  extends EndpointHost,
    Pick<
      BackgroundHostClient,
      | 'onBrainDeleted'
      | 'deleteOpenLocalBrain'
      | 'checkLocalBrainDeletion'
      | 'deleteUnavailableLocalBrain'
    > {
  readonly brainServers: Pick<BrainServerClient, 'start' | 'leave' | 'cancel' | 'locate'>;
  reportOpenBrains(brains: readonly AppWindowEntry[]): void;
  ask(kind: string, params: Record<string, unknown>): Promise<HostAnswer>;
}

export interface ShellWindowMainDeps {
  readonly ipc: Pick<IpcMain, 'handle' | 'removeHandler'>;
  readonly registry: ShellWindowRegistry;
  readonly host: ShellWindowHost;
  readonly serverOptions: () => BrainServerOptions;
  readonly folderAnswered: (folder: string) => Promise<void>;
  readonly lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>;
  readonly dialogs: BrainDialogs;
  readonly signedIn: (server: CloudServer) => Promise<AccountStatus>;
  readonly newBrainFolders: NewBrainFolders;
  readonly revealFolder: (folder: string) => boolean;
  readonly cloudFolders: () => Pick<FolderBindingManager, 'getState'> | null;
  readonly signedInAccountOn: (brainUrl: string) => string | null;
  readonly terminalAvailable: () => boolean;
  readonly home: () => string;
  readonly startKeepalive: (lockDir: string) => KeepaliveHandle;
  readonly presentations: ShownBrains;
  readonly noteBrain: (window: ShellWindowId) => BrainIdentity | undefined;
  readonly focusWindow: (window: ShellWindowId) => void;
  readonly forgetBrain: (brain: DeviceBrainIdentity) => void;
  readonly movingToCloud: (brainId: DeviceBrainId) => boolean;
  readonly logger: Pick<DesktopLogger, 'info' | 'warn'>;
}

export interface LocalBrainServer {
  readonly origin: string;
  readonly folder: string | null;
}

export interface ShellWindowMain {
  readonly states: ShellWindowStates;
  offerToast(window: ShellWindowId, toast: OkNotificationToast): Promise<boolean>;
  brainFolder(brain: BrainIdentity): string | null;
  localBrainServer(brain: BrainIdentity): LocalBrainServer | null;
  ensureLocalBrainServer(brain: BrainIdentity): void;
  locateBrainFolder(brain: BrainIdentity): Promise<string | null>;
  shownBrainFolder(window: ShellWindowId): ShownBrainFolder | null;
  terminalRoot(window: ShellWindowId): TerminalRoot | null;
  brainTerminalRoot(brain: BrainIdentity): TerminalRoot | null;
  homeTerminalRoot(): TerminalRoot | null;
  deliveredCertificate(): DeliveredLocalEndpointCertificate;
  readonly mainEndpoint: MainEndpointSource;
  statusForWindows(): BackgroundHostStatus;
  onStatusForWindows(listener: (status: BackgroundHostStatus) => void): () => void;
  restartShownBrain(window: ShellWindowId, brainPath?: string): Promise<OkServerRestartOutcome>;
  startBrainByFolder(window: ShellWindowId, brain: DeviceBrainId, folder: string): void;
  dispose(): void;
}

const DISPATCH_CHANNELS = ['ok:shell-window:dispatch', 'ok:local-brains:dispatch'] as const;

function waitOrEnd(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

function registerDispatch<K extends (typeof DISPATCH_CHANNELS)[number]>(
  ipc: Pick<IpcMain, 'handle'>,
  channel: K,
  handler: (
    event: IpcMainInvokeEvent,
    ...args: RequestChannels[K]['args']
  ) => RequestChannels[K]['result'] | Promise<RequestChannels[K]['result']>,
): void {
  ipc.handle(channel, (event, ...args: unknown[]) =>
    handler(event, ...(args as RequestChannels[K]['args'])),
  );
}

export function installShellWindowMain(deps: ShellWindowMainDeps): ShellWindowMain {
  const states = createShellWindowStates();
  const servers = createOpenedServers();
  const runs = watchBackgroundRuns(deps.host);
  const waits = createStartWaits({
    brainServers: deps.host.brainServers,
    runs,
    serverOptions: deps.serverOptions,
    afterOlderServer: (signal) => waitOrEnd(OLDER_SERVER_RETRY_MS, signal),
  });
  const opener = createBrainOpener({
    waits,
    servers,
    brainServers: deps.host.brainServers,
    serverOptions: deps.serverOptions,
    sendEvent: (window, event) => {
      deps.registry.send(window, 'ok:local-brains:open-event', event);
    },
    lookupFolderOwner: deps.lookupFolderOwner,
    unsafeLocation: (folder) => unsafeFolderLocation(folder),
    pickFolder: (window, startAt) => deps.dialogs.pickFolder(window, startAt),
    confirmReimport: (window, input) => deps.dialogs.confirmReimport(window, input),
    signedIn: deps.signedIn,
    prepareFolder: (request) => deps.newBrainFolders.prepareFolder(request),
    furnishNewBrain: (folder, request) => deps.newBrainFolders.furnishNewBrain(folder, request),
    folderAnswered: deps.folderAnswered,
    createBrainFromFolder: (request) => deps.host.ask(CREATE_BRAIN_FROM_FOLDER_REQUEST, request),
    revealFolder: deps.revealFolder,
    forgetBrain: deps.forgetBrain,
    logger: deps.logger,
  });
  const endpointListeners = new Set<() => void>();
  const endpoint = createLocalEndpointValue({
    host: deps.host,
    push: (value) => {
      for (const window of deps.registry.windows())
        deps.registry.send(window.id, 'ok:shell-window:local-endpoint', value);
      for (const listener of endpointListeners) listener();
    },
  });
  const folders = createShownBrainFolders({
    shownBrain: (window) => shownBrainOf(states.window(window)),
    showsHome: (window) => states.window(window)?.view.kind === 'home',
    localFolder: (brain) => servers.of(brain)?.folder ?? null,
    cloudFolders: deps.cloudFolders,
    signedInAccountOn: deps.signedInAccountOn,
    terminalAvailable: deps.terminalAvailable,
    home: deps.home,
  });

  let delivery = 0;
  let pendingToast: { window: ShellWindowId; finish(handled: boolean): void } | undefined;
  const offerToast = async (window: ShellWindowId, toast: OkNotificationToast) => {
    const waitMs = 5000;
    const answerMs = 1000;
    const answer = Promise.withResolvers<boolean>();
    const sent = deps.registry.send(window, 'ok:shell-window:notification-toast', {
      toast,
      delivery: ++delivery,
      expiresAt: Date.now() + waitMs - answerMs,
    });
    if (!sent) return false;
    pendingToast = { window, finish: answer.resolve };
    const timer = setTimeout(() => answer.resolve(false), waitMs);
    try {
      return await answer.promise;
    } finally {
      clearTimeout(timer);
      pendingToast = undefined;
    }
  };

  registerDispatch(
    deps.ipc,
    'ok:shell-window:dispatch',
    shellWindowDispatch({
      registry: deps.registry,
      states,
      toastResult(window, received, handled) {
        if (pendingToast?.window === window && received === delivery) pendingToast.finish(handled);
      },
      endpoint,
    }),
  );
  const otherWindow = (window: ShellWindowId, brain: DeviceBrainIdentity) =>
    states
      .showing(brain)
      .find(
        (id) =>
          id !== window &&
          deps.registry.windows().some((other) => other.id === id && other.kind === 'main'),
      );
  const confirmed = new Map<DeviceBrainId, string>();
  const unanswered = new Map<DeviceBrainId, string>();
  const deleted = (brainId: DeviceBrainId, requestId?: string) => {
    unanswered.delete(brainId);
    if (requestId && confirmed.get(brainId) === requestId) return;
    if (requestId) confirmed.set(brainId, requestId);
    deps.forgetBrain({ host: 'device', brainId });
    servers.forget(brainId);
    const event: BrainDeletedEvent = {
      kind: 'brain-deleted',
      brainId,
      ...(requestId ? { requestId } : {}),
    };
    for (const window of deps.registry.windows())
      if (window.kind === 'main') deps.registry.send(window.id, 'ok:local-brains:deleted', event);
  };
  const unknown = (brainId: DeviceBrainId, requestId: string) => {
    if (confirmed.get(brainId) !== requestId) unanswered.set(brainId, requestId);
  };
  registerDispatch(
    deps.ipc,
    'ok:local-brains:dispatch',
    localBrainsDispatch({
      registry: deps.registry,
      opener,
      deleteOpenBrain: createBrainDeletion({
        shownBrain: (window) => shownBrainOf(states.window(window)),
        movingToCloud: deps.movingToCloud,
        send: (request, requestId) => deps.host.deleteOpenLocalBrain(request, requestId),
        otherWindow,
        hasNote: (brain) =>
          deps.registry.windows().some((window) => {
            if (window.kind !== 'note') return false;
            const note = deps.noteBrain(window.id);
            return note?.host === 'device' && note.brainId === brain.brainId;
          }),
        deleted,
        unknown,
        logger: deps.logger,
      }),
      focusOtherWindow(window, brainId) {
        const other = otherWindow(window, { host: 'device', brainId });
        if (other !== undefined) deps.focusWindow(other);
      },
      async checkBrainDeletion(window, request) {
        const { brainId } = request;
        if (deps.movingToCloud(brainId))
          return { kind: 'unavailable', message: 'Moving to Cloud.' };
        const pending = unanswered.get(brainId);
        const review = waits.starting(brainId)
          ? ({ kind: 'in-use' } as const)
          : await deps.host.checkLocalBrainDeletion(request);
        if (review.kind === 'in-use')
          return {
            ...review,
            otherWindow: otherWindow(window, { host: 'device', brainId }) !== undefined,
          };
        if (review.kind === 'eligible' && review.brainId !== brainId)
          return { kind: 'unavailable', message: 'The answer named a different brain.' };
        if (pending && unanswered.get(brainId) === pending) {
          if (review.kind === 'absent') deleted(brainId, pending);
          else if (review.kind === 'eligible' || review.kind === 'recovered')
            unanswered.delete(brainId);
        }
        return review;
      },
      async deleteUnavailableBrain(window, request) {
        const { brainId } = request;
        if (deps.movingToCloud(brainId)) return { kind: 'refused', refusal: { reason: 'busy' } };
        const requestId = randomUUID();
        const answer = waits.starting(brainId)
          ? ({ kind: 'refused', reason: 'in-use' } as const)
          : await deps.host.deleteUnavailableLocalBrain(request, requestId);
        if (answer.kind === 'refused') {
          const { reason } = answer;
          return {
            kind: 'refused',
            refusal:
              reason === 'in-use'
                ? {
                    reason,
                    otherWindow: otherWindow(window, { host: 'device', brainId }) !== undefined,
                  }
                : { reason },
          };
        }
        if (answer.kind === 'deleted') deleted(brainId, requestId);
        if (answer.kind === 'error') unknown(brainId, requestId);
        return answer;
      },
    }),
  );

  const stops = [
    deps.host.onBrainDeleted(({ brainId, requestId }) => deleted(brainId, requestId)),
    deps.registry.onFocused((window) => states.focused(window.id)),
    deps.registry.onClosed((window) => {
      if (pendingToast?.window === window.id) pendingToast.finish(false);
      opener.windowClosed(window.id);
      states.closed(window.id);
    }),
    reportShownBrains({
      shown: states,
      folders: {
        folderOf: (brain) => servers.of(brain)?.folder ?? null,
        onReady: (listener) => servers.onReady(listener),
      },
      report: (brains) => deps.host.reportOpenBrains(brains),
    }),
    keepShownBrainsAlive({
      shown: [states, deps.presentations],
      servers: {
        lockDirOf: (brain) => servers.of(brain)?.lockDir ?? null,
        onReady: (listener) => servers.onReady(listener),
      },
      start: deps.startKeepalive,
    }),
  ];

  const brainFolder = (brain: BrainIdentity) => folders.brainFolder(brain);

  return {
    states,
    offerToast,
    brainFolder,
    localBrainServer(brain) {
      if (brain.host !== 'device') return null;
      const opened = servers.of(brain.brainId);
      return opened === undefined ? null : { origin: opened.origin, folder: opened.folder };
    },
    ensureLocalBrainServer(brain) {
      if (
        brain.host !== 'device' ||
        states.showing(brain).length > 0 ||
        deps.presentations.showing(brain).length === 0
      )
        return;
      void opener.ensure(brain.brainId);
    },
    locateBrainFolder: async (brain) =>
      brain.host === 'device' ? opener.locateFolder(brain.brainId) : brainFolder(brain),
    shownBrainFolder: (window) => folders.shownBrainFolder(window),
    terminalRoot: (window) => folders.terminalRoot(window),
    brainTerminalRoot: (brain) => folders.brainTerminalRoot(brain),
    homeTerminalRoot: () => folders.homeTerminalRoot(),
    deliveredCertificate: () => endpoint.deliveredCertificate(),
    mainEndpoint: {
      current() {
        const read = endpoint.current();
        const delivered = endpoint.deliveredCertificate();
        return read.state === 'available' && delivered !== null
          ? {
              origin: read.endpoint.origin,
              capability: read.endpoint.capability,
              fingerprint256: delivered.fingerprint256,
            }
          : null;
      },
      subscribe(listener) {
        endpointListeners.add(listener);
        return () => endpointListeners.delete(listener);
      },
    },
    statusForWindows: () => endpoint.statusForWindows(),
    onStatusForWindows: (listener) => endpoint.onStatusForWindows(listener),
    async restartShownBrain(window, brainPath) {
      const shown = folders.shownBrainFolder(window);
      if (
        shown === null ||
        shown.brain.host !== 'device' ||
        (brainPath !== undefined && resolve(brainPath) !== shown.folder)
      )
        return { ok: false, reason: 'other' };
      return opener.restart(shown.brain.brainId);
    },
    startBrainByFolder: (window, brain, folder) => opener.startByFolder(window, brain, folder),
    dispose() {
      pendingToast?.finish(false);
      waits.dispose();
      for (const stop of stops) stop();
      for (const channel of DISPATCH_CHANNELS) deps.ipc.removeHandler(channel);
      endpoint.dispose();
      runs.dispose();
    },
  };
}
