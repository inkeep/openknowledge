import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
  OkAgentsPlacement,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DeviceBrainId, parseDeviceBrainId, placeKey } from '@inkeep/openknowledge-core/names';
import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { act } from '@testing-library/react';
import { afterEach, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { trackPublishedPools, unmountAndSettleReplay } from '@/components/brain-window.test-helper';
import { windowReportTaken } from '@/lib/acp/agent-host';
import { type AgentThreadClient, getAgentThreadClient } from '@/lib/acp/thread-client';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { getShownBrain, subscribeShownBrain } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import type {
  OkAgentPanelTabs,
  OkDesktopBridge,
  OkDesktopNotificationShowRequest,
  OkHeldChat,
  OkTerminalDockState,
} from '@/lib/desktop-bridge-types';
import { documentItem, filesListedAt } from '@/test-utils/file-items.test-helper';
import { localBrainHref } from '../this-computer-paths';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { type BrainThreadServer, brainThreadServer } from './brain-thread-server.test-helper';
import { type OpenedDesktopWindow, openDesktopWindow } from './desktop-window.test-helper';

export type ChatPlace = 'p' | 'q' | 'home';

export interface PlaceChats {
  readonly threads: readonly ThreadInfo[];
  readonly transcripts?: Readonly<Record<string, readonly ThreadEvent[]>>;
  readonly savedTabs?: readonly string[];
  readonly panelOpen?: boolean;
  readonly dockReads?: 'refused' | 'unanswered' | 'held';
}

export interface SavedAgentTabs {
  readonly order: readonly string[];
  readonly activeKey: string | null;
  readonly split?: { readonly first: string; readonly second: string };
}

export interface TwoBrainsAndHome {
  readonly desktop: OpenedDesktopWindow;
  readonly paths: Readonly<Record<ChatPlace, string>>;
  readonly servers: Readonly<Record<ChatPlace, BrainThreadServer>>;
  readonly goTo: (place: ChatPlace) => Promise<void>;
  readonly navigate: (place: ChatPlace) => Promise<void>;
  readonly arrived: (place: ChatPlace) => Promise<void>;
  readonly restartAgentHost: (place: ChatPlace) => void;
  readonly savedTabOrders: (place: ChatPlace) => readonly (readonly string[])[];
  readonly savedTabs: (place: ChatPlace) => readonly SavedAgentTabs[];
  readonly refuseAgentHostOnce: (place: ChatPlace) => void;
  readonly answeredDockReads: (place: ChatPlace) => number;
  readonly holdOpen: (place: 'p' | 'q') => () => void;
  readonly releaseChatAddress: () => void;
  readonly releaseDockReads: () => void;
  readonly answerHeldChatAddress: () => void;
  readonly holdHomeReport: () => () => void;
  readonly revealedFiles: () => readonly string[];
  readonly reportedTabs: () => readonly OkAgentPanelTabs[];
  readonly chatAddressRequests: () => readonly string[];
  readonly bannersShown: () => readonly OkDesktopNotificationShowRequest[];
  readonly openHeldChat: (chat: OkHeldChat) => void;
  readonly attachmentDrafts: () => readonly AttachmentDraft[];
  readonly close: () => Promise<void>;
}

export interface AttachmentDraft {
  readonly place: ChatPlace;
  readonly threadId: string | undefined;
  readonly files: readonly string[];
}

export interface TwoBrainsAndHomeOptions {
  readonly start?: Exclude<ChatPlace, 'home'> | 'doorway';
  readonly agentTabs?: OkAgentPanelTabs;
  readonly agentsPlacement?: OkAgentsPlacement;
  readonly holdChatAddress?: ChatPlace;
  readonly refuseHeldChatAddress?: ChatPlace;
}

const closeWindows = new Set<() => Promise<void>>();

// WARN: Run before browser-storage-lifecycle teardown; afterEach hooks run in reverse registration order.
afterEach(async () => {
  await Promise.allSettled(Array.from(closeWindows, (close) => close()));
});

const P = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
const Q = parseDeviceBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77');

const P_DOCUMENTS = ['P doc.md'];

export const P_HOST = 'local/3f2504e0-4f89-41d3-9a0c-0305e82c3301';
export const Q_HOST = 'local/9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77';

export const CHAT_AGENT = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

const CATALOG = {
  agents: [
    {
      ...CHAT_AGENT,
      version: '1.0.0',
      description: null,
      license: null,
      iconUrl: null,
      website: null,
      harness: null,
      featured: true,
      supported: true,
    },
  ],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
} satisfies AcpCatalogSuccess;

function placeOfSocket(url: string | URL): ChatPlace {
  const place = new URL(url).searchParams.get('place');
  if (place === 'p' || place === 'q' || place === 'home') return place;
  throw new Error(`The chat socket ${String(url)} names no place`);
}

function shownPlace(): ChatPlace | null {
  const shown = getShownBrain();
  if (shown?.kind === 'local') {
    if (shown.brain.brainId === P) return 'p';
    if (shown.brain.brainId === Q) return 'q';
  }
  if (shown === null && appliedWindowView()?.kind === 'home') return 'home';
  return null;
}

function shownChatPlace(): ChatPlace {
  const place = shownPlace();
  if (place === null) throw new Error('The chat address was asked for outside P, Q and Home');
  return place;
}

function brainRecord(id: DeviceBrainId, name: string) {
  return {
    id,
    name,
    description: '',
    folder: `/fixture/${id}`,
    lastOpenedAt: null,
    createdAt: null,
    availability: { kind: 'available' as const },
  };
}

function placeOfThreadScope(client: AgentThreadClient): string | null {
  return new URL(client.getThreadScope() ?? 'ws://none').searchParams.get('place');
}

function shownChatsAt(place: ChatPlace): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const watched = new Map<AgentThreadClient, () => void>();
  const stop = () => {
    stopShown();
    stopView();
    for (const unsubscribe of watched.values()) unsubscribe();
    watched.clear();
  };
  const check = () => {
    const client = getAgentThreadClient();
    if (placeOfThreadScope(client) === place) {
      stop();
      resolve();
      return;
    }
    if (!watched.has(client)) watched.set(client, client.subscribe(check));
  };
  const stopShown = subscribeShownBrain(check);
  const stopView = subscribeAppliedWindowView(check);
  onTestFinished(stop);
  check();
  return promise;
}

export async function openTwoBrainsAndHome(
  chats: Readonly<Record<ChatPlace, PlaceChats>>,
  options: TwoBrainsAndHomeOptions = {},
): Promise<TwoBrainsAndHome> {
  const start: ChatPlace = options.start === 'doorway' ? 'home' : (options.start ?? 'p');
  if (P === undefined || Q === undefined) throw new Error('The fixture brain ids are invalid');
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1600, 900);
  let created = 0;
  const serverFor = (place: ChatPlace) =>
    brainThreadServer({
      threads: chats[place].threads,
      maxThreads: CATALOG.maxThreads,
      transcripts: chats[place].transcripts,
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, projectFiles: true },
      createThread: () => {
        created += 1;
        return {
          threadId: `${place}-new-${created}`,
          agent: CHAT_AGENT,
          title: CHAT_AGENT.name,
          status: 'spawning',
          createdAt: 100 + created,
          lastActivityAt: 100 + created,
          lastSeq: -1,
          archived: false,
        };
      },
    });
  const servers = { p: serverFor('p'), q: serverFor('q'), home: serverFor('home') };
  function PlaceThreadSocket(url: string | URL, protocols?: string | string[]) {
    return new servers[placeOfSocket(url)].WebSocket(url, protocols);
  }
  const brain = {
    agentThreads: true,
    documents: ['Q roadmap.md'],
    WebSocket: brainDocumentSocket((documentPath) => `The text of ${documentPath}`),
    ThreadWebSocket: PlaceThreadSocket as unknown as typeof WebSocket,
    answer: (url: URL) => {
      if (/^\/v1\/brains\/[^/]+$/.test(url.pathname))
        return Response.json({
          kind: 'local',
          id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          name: 'Notes',
          folder: '/fixture',
        });
      if (url.pathname === '/v1/local/agents/catalog') return Response.json(CATALOG);
      if (url.pathname === '/v1/local/doc-notices')
        return Response.json({ items: [], nextCursor: null });
      if (url.pathname.endsWith('/notices')) return Response.json({ notices: [] });
      if (url.pathname.startsWith('/v1/me/brains/'))
        return Response.json({
          brainId: url.pathname.split('/').at(-2),
          lastOpenedAt: '2026-11-01T00:00:00.000Z',
        });
      if (url.pathname.endsWith('/skills'))
        return Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} });
      if (url.pathname === `/v1/brains/${P}/files`)
        return Response.json(
          filesListedAt(
            P_DOCUMENTS.map((path) =>
              documentItem(path, {
                title: path.slice(0, -'.md'.length),
                size: 1,
                updatedAt: '2026-11-01T00:00:00.000Z',
              }),
            ),
            url,
          ),
        );
      if (url.pathname.endsWith('/files') && !url.pathname.startsWith(`/v1/brains/${Q}/`))
        return Response.json({ items: [], nextCursor: null, folderRevision: '0' });
      if (url.pathname.endsWith('/folders/revisions')) return Response.json({ items: [] });
      return undefined;
    },
  };
  serveBrainToThePage(brain);
  const agentHostStarts: Record<ChatPlace, number> = { p: 0, q: 0, home: 0 };
  const refusedLookups = new Set<ChatPlace>();
  const chatAddressRequests: string[] = [];
  const heldAddress = Promise.withResolvers<void>();
  if (options.holdChatAddress === undefined) heldAddress.resolve();
  let refusedHeldAddress = options.refuseHeldChatAddress;
  onTestFinished(() => heldAddress.resolve());
  const bannersShown: OkDesktopNotificationShowRequest[] = [];
  const heldChatListeners = new Set<(chat: OkHeldChat) => void>();
  const reportedTabs: OkAgentPanelTabs[] = [];
  const placeOfHost = (host: string): ChatPlace => {
    if (host === P_HOST) return 'p';
    if (host === Q_HOST) return 'q';
    throw new Error(`The chat address of ${host} was asked for outside P and Q`);
  };
  const agents = {
    endpoint: async (host?: string) => {
      chatAddressRequests.push(host ?? 'shown');
      const place = host === undefined ? shownChatPlace() : placeOfHost(host);
      if (place === options.holdChatAddress) await heldAddress.promise;
      if (host !== undefined && place === refusedHeldAddress)
        throw new Error(`The held chat address of ${place} was refused`);
      if (host === undefined && refusedLookups.delete(place))
        throw new Error(`The agent host lookup for ${place} was refused`);
      const view = appliedWindowView();
      const token = `fixture-${agentHostStarts[place]}`;
      const threadUrl = new URL('/collab/thread', BRAIN_SERVER.replace('http:', 'ws:'));
      threadUrl.searchParams.set('place', place);
      threadUrl.searchParams.set('token', token);
      return {
        brainId: place === 'home' ? null : place === 'p' ? P : Q,
        ...(place === 'home' && view?.kind === 'home' ? { homePlace: placeKey(view.place) } : {}),
        endpoint: { threadUrl: threadUrl.href, apiBase: BRAIN_SERVER, token },
      };
    },
    catalog: async () => CATALOG,
    onOpenHeldChat: (listener: (chat: OkHeldChat) => void) => {
      heldChatListeners.add(listener);
      return () => {
        heldChatListeners.delete(listener);
      };
    },
  } as unknown as OkDesktopBridge['agents'];
  const storedTabs: Record<ChatPlace, readonly string[] | undefined> = {
    p: chats.p.savedTabs,
    q: chats.q.savedTabs,
    home: chats.home.savedTabs,
  };
  const tabWrites: Record<ChatPlace, SavedAgentTabs[]> = { p: [], q: [], home: [] };
  const heldDockReads = Promise.withResolvers<void>();
  onTestFinished(() => heldDockReads.resolve());
  const answeredReads: Record<ChatPlace, number> = { p: 0, q: 0, home: 0 };
  const terminal = {
    getDockState: async (host?: string): Promise<OkTerminalDockState> => {
      const place = host === undefined ? shownPlace() : placeOfHost(host);
      const reads = place === null ? undefined : chats[place].dockReads;
      if (reads === 'refused') throw new Error(`The dock read for ${place} was refused`);
      if (reads === 'unanswered') return new Promise<never>(() => {});
      if (reads === 'held') await heldDockReads.promise;
      const order = place === null ? undefined : storedTabs[place];
      if (place !== null) answeredReads[place] += 1;
      return {
        terminalVisible: false,
        agentPanelVisible: place !== null && chats[place].panelOpen === true,
        ...(options.agentTabs === undefined ? {} : { agentTabs: options.agentTabs }),
        ...(options.agentsPlacement === undefined
          ? {}
          : { agentsPlacement: options.agentsPlacement }),
        ...(order === undefined
          ? {}
          : { agents: { order: [...order], activeKey: order[0] ?? null } }),
      };
    },
    setDockState: async (state: Parameters<OkDesktopBridge['terminal']['setDockState']>[0]) => {
      const place =
        state.surface === 'agents' && state.host !== undefined
          ? placeOfHost(state.host)
          : shownPlace();
      if (place !== null && state.surface === 'agents' && state.order !== undefined) {
        storedTabs[place] = [...state.order];
        tabWrites[place].push({
          order: [...state.order],
          activeKey: state.activeKey ?? null,
          ...(state.split === undefined ? {} : { split: { ...state.split } }),
        });
      }
      if (state.surface === 'agents-tabs') reportedTabs.push(structuredClone(state.tabs));
      return { ok: true };
    },
  } as unknown as OkDesktopBridge['terminal'];
  const drafts = new Map<string, AttachmentDraft>();
  const chatAttachments = {
    dispatch: async (
      request: ChatAttachmentRequest,
      host?: string,
    ): Promise<ChatAttachmentResult> => {
      const place = host === undefined ? shownChatPlace() : placeOfHost(host);
      const owned = (draftId: string) => {
        const draft = drafts.get(draftId);
        return draft?.place === place ? draft : undefined;
      };
      switch (request.kind) {
        case 'create': {
          const existing = [...drafts].find(
            ([, draft]) =>
              request.threadId !== undefined &&
              draft.place === place &&
              draft.threadId === request.threadId,
          );
          const draftId = existing?.[0] ?? crypto.randomUUID();
          if (existing === undefined)
            drafts.set(draftId, { place, threadId: request.threadId, files: [] });
          return { ok: true, kind: 'create', draftId, directory: `/uploads/${draftId}` };
        }
        case 'stage': {
          const draft = owned(request.draftId);
          if (draft === undefined) return { ok: false, reason: 'not-allowed' };
          drafts.set(request.draftId, { ...draft, files: [...draft.files, request.name] });
          return {
            ok: true,
            kind: 'stage',
            path: `/uploads/${request.draftId}/${request.name}`,
            sizeBytes: request.bytes.length,
            reused: false,
          };
        }
        case 'associate': {
          const draft = owned(request.draftId);
          if (draft === undefined) return { ok: false, reason: 'not-allowed' };
          drafts.set(request.draftId, { ...draft, threadId: request.threadId });
          return { ok: true, kind: 'associate', directory: `/uploads/${request.draftId}` };
        }
        case 'delete-thread': {
          for (const [draftId, draft] of drafts)
            if (draft.place === place && draft.threadId === request.threadId)
              drafts.delete(draftId);
          return { ok: true, kind: 'delete-thread' };
        }
        case 'discard': {
          if (owned(request.draftId) === undefined) return { ok: false, reason: 'not-allowed' };
          drafts.delete(request.draftId);
          return { ok: true, kind: 'discard' };
        }
        case 'stage-path':
          return { ok: false, reason: 'unsafe-path' };
        case 'touch':
          return { ok: true, kind: 'touch' };
        default:
          return owned(request.draftId) === undefined
            ? { ok: false, reason: 'not-allowed' }
            : { ok: true, kind: request.kind };
      }
    },
  };
  const heldOpens = new Map<DeviceBrainId, Promise<void>>();
  let heldHomeReport: Promise<void> | null = null;
  const revealed: string[] = [];
  const pools = trackPublishedPools();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    ...(options.start === 'doorway'
      ? {}
      : {
          startTarget: {
            kind: 'brain' as const,
            brain: { host: 'device' as const, brainId: start === 'p' ? P : Q },
          },
        }),
    answers: {
      recentBrains: () => [],
      report: async (report) => {
        if (report.view.kind === 'home') await heldHomeReport;
      },
      open: async (request) => {
        await heldOpens.get(request.brainId);
        return { kind: 'ready', origin: BRAIN_SERVER };
      },
    },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', () => ({
        items: [brainRecord(P, 'P'), brainRecord(Q, 'Q')],
        nextCursor: null,
      }));
    },
    members: {
      agents,
      chatAttachments,
      notifications: {
        show: async (request: OkDesktopNotificationShowRequest) => {
          bannersShown.push(structuredClone(request));
        },
        withdraw: async () => {},
      },
      terminal,
      shell: {
        revealAsset: async (relPath: string) => {
          revealed.push(`${shownChatPlace()}: ${relPath}`);
          return { ok: true };
        },
        revealExternal: async (absPath: string) => {
          revealed.push(`${shownChatPlace()}: outside ${absPath}`);
          return { ok: true };
        },
      } as unknown as OkDesktopBridge['shell'],
    },
  });
  let completion: Promise<void> | undefined;
  const ended = Promise.withResolvers<void>();
  const closed = ended.promise.then(() => {
    throw new Error('The two brains and Home window closed before the step finished');
  });
  closed.catch(() => {});
  const whileOpen = <T>(step: Promise<T>): Promise<T> => Promise.race([step, closed]);
  const close = () => {
    ended.resolve();
    completion ??= unmountAndSettleReplay(pools, 'two brains and Home', false);
    return completion;
  };
  closeWindows.add(close);
  onTestFinished(async () => {
    try {
      await close();
    } finally {
      closeWindows.delete(close);
      queryClient.clear();
    }
  });
  const paths = { p: localBrainHref(P), q: localBrainHref(Q), home: '/this-device/' };
  await desktop.shownAt(paths[start]);
  const clients = new Set<ReturnType<typeof getAgentThreadClient>>();
  onTestFinished(() => {
    for (const client of clients) client.setUrl(null);
  });
  async function navigate(place: ChatPlace): Promise<void> {
    await act(async () => {
      await Promise.race([desktop.router.navigate({ href: paths[place] }), ended.promise]);
    });
    await whileOpen(desktop.shownAt(paths[place]));
  }
  async function arrived(place: ChatPlace): Promise<void> {
    await whileOpen(shownChatsAt(place));
    clients.add(getAgentThreadClient());
  }
  async function goTo(place: ChatPlace): Promise<void> {
    await navigate(place);
    await arrived(place);
  }
  await arrived(start);
  return {
    desktop,
    paths,
    servers,
    goTo,
    navigate,
    arrived,
    restartAgentHost: (place) => {
      agentHostStarts[place] += 1;
      act(() => windowReportTaken());
    },
    savedTabOrders: (place) => tabWrites[place].map((write) => write.order),
    savedTabs: (place) => [...tabWrites[place]],
    refuseAgentHostOnce: (place) => {
      refusedLookups.add(place);
    },
    revealedFiles: () => [...revealed],
    answeredDockReads: (place) => answeredReads[place],
    holdHomeReport: () => {
      const held = Promise.withResolvers<void>();
      heldHomeReport = held.promise;
      return () => {
        heldHomeReport = null;
        held.resolve();
      };
    },
    releaseChatAddress: () => heldAddress.resolve(),
    releaseDockReads: () => heldDockReads.resolve(),
    answerHeldChatAddress: () => {
      refusedHeldAddress = undefined;
    },
    holdOpen: (place) => {
      const brainId = place === 'p' ? P : Q;
      const held = Promise.withResolvers<void>();
      heldOpens.set(brainId, held.promise);
      return () => {
        heldOpens.delete(brainId);
        held.resolve();
      };
    },
    reportedTabs: () => [...reportedTabs],
    chatAddressRequests: () => [...chatAddressRequests],
    bannersShown: () => [...bannersShown],
    attachmentDrafts: () => [...drafts.values()],
    openHeldChat: (chat) => {
      act(() => {
        for (const listener of heldChatListeners) listener(chat);
      });
    },
    close: async () => {
      await close();
      for (const client of clients) client.setUrl(null);
    },
  };
}
