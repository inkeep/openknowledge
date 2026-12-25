import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished } from 'vitest';
import { page, server } from 'vitest/browser';
import {
  brainDocumentSocket,
  servedDocuments,
} from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import {
  type BrainThreadServer,
  brainThreadServer,
} from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import {
  type DesktopWindowOptions,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { localBrainHref } from '@/cloud-web/this-computer-paths';
import type { ProviderPool } from '@/editor/provider-pool';
import { REPLAY_OUTBOX_TIMEOUT_MS } from '@/editor/replay-outbox';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import type {
  DesktopBridgeStandIn,
  DesktopBridgeStandInAnswers,
} from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  type BrainFilesStandIn,
  brainFilesStandIn,
  type StoredItem,
} from '@/test-utils/brain-files-stand-in.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';

export const BRAIN_NOTE_TEXT = 'A note in this brain.';

export interface BrainWindowOptions {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly brainId?: string;
  readonly documents: readonly string[];
  readonly items?: readonly StoredItem[];
  readonly documentText?: (path: string) => string;
  readonly reloadSearch?: URLSearchParams;
  readonly address?: DocumentPath;
  readonly threads?: readonly ThreadInfo[];
  readonly threadServer?: BrainThreadServer;
  readonly trashRetentionDays?: number;
  readonly terminal?: OkDesktopBridge['terminal'];
  readonly members?: Partial<OkDesktopBridge>;
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly answerRequest?: (
    url: URL,
    init: RequestInit,
    files: BrainFilesStandIn,
  ) => Response | Promise<Response> | undefined;
  readonly prepare?: (endpoint: LocalEndpointStandIn) => void;
  readonly beforeStart?: (bridge: DesktopBridgeStandIn) => void;
  readonly themeProvider?: boolean;
}

const closeOpenings = new Set<() => Promise<void>>();

// WARN: Run before browser-storage-lifecycle teardown; afterEach hooks run in reverse registration order.
afterEach(async () => {
  await Promise.allSettled(Array.from(closeOpenings, (close) => close()));
});

export function trackPublishedPools(): ReadonlySet<ProviderPool> {
  const previous = Object.getOwnPropertyDescriptor(window, '__providerPool');
  let current = window.__providerPool;
  const pools = new Set<ProviderPool>();
  Object.defineProperty(window, '__providerPool', {
    configurable: true,
    enumerable: true,
    get: () => current,
    set(pool: ProviderPool | undefined) {
      current = pool;
      if (pool !== undefined) pools.add(pool);
    },
  });
  onTestFinished(() => {
    if (previous === undefined) Reflect.deleteProperty(window, '__providerPool');
    else Object.defineProperty(window, '__providerPool', previous);
  });
  return pools;
}

export async function unmountAndSettleReplay(
  pools: ReadonlySet<ProviderPool>,
  label: string,
  openingCompleted: boolean,
): Promise<void> {
  const hookTimeout = server.config.hookTimeout;
  const replayTimeout = Math.max(
    2 * REPLAY_OUTBOX_TIMEOUT_MS,
    hookTimeout - REPLAY_OUTBOX_TIMEOUT_MS,
  );
  const observePools = () =>
    Array.from(pools, (pool) => ({
      disposed: pool.isDisposed,
      pendingReplay: pool.hasPendingReplay(),
    }));
  let lastObservation: ReturnType<typeof observePools> | undefined;
  try {
    cleanup();
    if (pools.size === 0) {
      if (openingCompleted) throw new Error(`The completed ${label} published no provider pool`);
      return;
    }
    if (hookTimeout > 0 && replayTimeout >= hookTimeout)
      throw new Error(`Replay needs ${replayTimeout} ms inside the ${hookTimeout} ms cleanup hook`);
    await expect
      .poll(
        () => {
          lastObservation = observePools();
          return lastObservation.every(({ disposed, pendingReplay }) => disposed && !pendingReplay);
        },
        { timeout: replayTimeout },
      )
      .toBe(true);
  } catch (cause) {
    const states = JSON.stringify(lastObservation ?? observePools());
    throw new Error(
      `Failed to unmount ${label} and settle replay\nReplay wait bound: ${replayTimeout} ms. Pools in publication order: ${states}`,
      { cause },
    );
  }
}

export async function openBrainWindow(options: BrainWindowOptions) {
  await page.viewport(options.viewport.width, options.viewport.height);
  const first = options.documents[0];
  if (first === undefined) throw new Error('The brain window needs a file to await');
  const threadServer =
    options.threadServer ??
    (options.threads === undefined
      ? undefined
      : brainThreadServer({ threads: options.threads, maxThreads: 1 }));
  const threads = threadServer?.threads;
  const seededText = options.documentText ?? (() => BRAIN_NOTE_TEXT);
  const files = brainFilesStandIn(
    [...options.documents.map((path) => documentItem(path)), ...(options.items ?? [])],
    seededText,
  );
  const served = servedDocuments();
  const brain = {
    agentThreads: threadServer !== undefined,
    files,
    trashRetentionDays: options.trashRetentionDays,
    WebSocket: brainDocumentSocket(
      (path) => files.textOf(path) ?? '',
      undefined,
      files.idAt,
      served,
    ),
    ...(threadServer === undefined ? {} : { ThreadWebSocket: threadServer.WebSocket }),
    answer: (url: URL) => {
      if (/^\/v1\/brains\/[^/]+$/.test(url.pathname))
        return Response.json({
          kind: 'local',
          id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          name: 'Notes',
          folder: '/brain',
        });
      if (url.pathname === '/v1/local/agents/catalog')
        return Response.json({
          agents: (threads ?? []).map((thread) => ({
            ...thread.agent,
            version: '1.0.0',
            supported: true,
            featured: false,
          })),
          stale: false,
          registryUnreachable: false,
          maxThreads: threadServer?.maxThreads ?? 1,
        });
      if (url.pathname.endsWith('/notices')) return Response.json({ notices: [] });
      return undefined;
    },
  };
  const brainId = parseDeviceBrainId(options.brainId ?? crypto.randomUUID());
  if (brainId === undefined) throw new Error('The fixture brain id is invalid');
  const brainPath = localBrainHref(brainId);
  const start: Pick<DesktopWindowOptions, 'startAddress' | 'startTarget'> =
    options.reloadSearch === undefined
      ? {
          startTarget: {
            kind: 'brain',
            brain: { host: 'device', brainId },
            ...(options.address === undefined
              ? {}
              : { destination: { kind: 'doc', path: options.address } }),
          },
        }
      : { startAddress: `${brainPath}?${options.reloadSearch}` };
  const pools = trackPublishedPools();
  let openingCompleted = false;
  let completion: Promise<void> | undefined;
  const close = () =>
    (completion ??= unmountAndSettleReplay(pools, `brain window ${brainId}`, openingCompleted));
  closeOpenings.add(close);
  onTestFinished(async () => {
    try {
      await close();
    } finally {
      closeOpenings.delete(close);
      queryClient.clear();
    }
  });
  serveBrainToThePage(brain);
  const opened = await openDesktopWindow({
    windowKind: 'main',
    terminal: options.terminal,
    ...start,
    answers: {
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
      ...options.answers,
    },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      options.prepare?.(endpoint);
      if (options.answerRequest === undefined) return;
      const { answerRequest } = options;
      const fetch = endpoint.inputs.fetch;
      Object.defineProperty(endpoint.inputs, 'fetch', {
        value: (async (url, init) => {
          const target = new URL(url);
          const answer =
            target.origin === BRAIN_SERVER ? answerRequest(target, init, files) : undefined;
          return answer ?? fetch(url, init);
        }) satisfies typeof fetch,
      });
    },
    beforeStart: options.beforeStart,
    members: options.members,
    themeProvider: options.themeProvider,
  });
  await opened.shownAt(brainPath);
  await expect.element(page.getByRole('treeitem', { name: first, exact: true })).toBeVisible();
  openingCompleted = true;
  return { ...opened, files, served };
}
