import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
  OkAgentChat,
  OkAgentPlace,
  OkAgentsPlacement,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  brainKey,
  type DeviceBrainId,
  parseCloudBrainId,
  parseDeviceBrainId,
  placeKey,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act } from '@testing-library/react';
import { afterEach, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { trackPublishedPools, unmountAndSettleReplay } from '@/components/brain-window.test-helper';
import { requiredUpdateDesktop } from '@/components/required-update-desktop.test-helper';
import { windowReportTaken } from '@/lib/acp/agent-host';
import { type AgentThreadClient, getAgentThreadClient } from '@/lib/acp/thread-client';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { getShownBrain, subscribeShownBrain } from '@/lib/brain-scope';
import { cloudWorkspaceListAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import type {
  OkAgentPanelTabs,
  OkDesktopBridge,
  OkDesktopNotificationShowRequest,
  OkHeldChat,
  OkTerminalDockState,
} from '@/lib/desktop-bridge-types';
import { answerAsAnEmptyCloudBrain } from '@/lib/desktop-cloud-host.test-helper';
import { documentItem, filesAnswer, filesListedAt } from '@/test-utils/file-items.test-helper';
import { localBrainHref } from '../this-computer-paths';
import { brainDocumentSocket, servedDocuments } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  type BrainServerStandInOptions,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { type BrainThreadServer, brainThreadServer } from './brain-thread-server.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { terminalPaneAnswers } from './terminal-pane-answers.test-helper';

export type ChatPlace = 'p' | 'q' | 'home';

export interface PlaceChats {
  readonly threads: readonly ThreadInfo[];
  readonly transcripts?: Readonly<Record<string, readonly ThreadEvent[]>>;
  readonly savedTabs?: readonly string[];
  readonly reachedTabs?: readonly string[];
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
  readonly restartAgentHost: (place: ChatPlace) => Promise<void>;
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
  readonly openedBrains: () => readonly ('p' | 'q')[];
  readonly createPageInP: (path: string) => void;
  readonly createPageInPAfterNextListing: (path: string) => void;
  readonly refusePListings: () => void;
  readonly cutOffCloudP: (cutOff?: { readonly retryAfter: string }) => () => void;
  readonly reportedTabs: () => readonly OkAgentPanelTabs[];
  readonly reportedPlacement: () => OkAgentsPlacement | undefined;
  readonly chatAddressRequests: () => readonly string[];
  readonly openedPlaces: () => readonly string[];
  readonly answerPlaces: (answer: PlaceAnswer) => void;
  readonly holdPlaces: () => () => Promise<void>;
  readonly bannersShown: () => readonly OkDesktopNotificationShowRequest[];
  readonly openHeldChat: (chat: OkHeldChat) => void;
  readonly attachmentDrafts: () => readonly AttachmentDraft[];
  readonly textHeldByTheServerOf: (documentPath: string) => string;
  readonly close: () => Promise<void>;
}

export type PlaceAnswer = 'reached' | 'refused' | 'failed' | 'host-gone';

type ChatList = readonly OkAgentChat[] | null;

const mainChatList = { held: null as ChatList, hear: (_chats: ChatList) => {} };

export function mainListsChats(chats: ChatList): void {
  mainChatList.held = chats;
  act(() => mainChatList.hear(chats));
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
  readonly terminalsOpenIn?: readonly ChatPlace[];
  readonly holdChatAddress?: ChatPlace;
  readonly refuseHeldChatAddress?: ChatPlace;
  readonly listsEveryBrain?: true;
  readonly pInCloud?: boolean;
  readonly belowCloudMinimum?: true;
  readonly refusePListingOnce?: boolean;
  readonly answer?: BrainServerStandInOptions['answer'];
  readonly brainsListed?: Promise<void>;
}

const closeWindows = new Set<() => Promise<void>>();

// WARN: Run before browser-storage-lifecycle teardown; afterEach hooks run in reverse registration order.
afterEach(async () => {
  await Promise.allSettled(Array.from(closeWindows, (close) => close()));
});

export const P_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
export const CLOUD_P_ID = '0195ca00-0000-7000-8000-000000000001';
const P = parseDeviceBrainId(P_ID);
const Q = parseDeviceBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77');

const CLOUD_P = parseCloudBrainId(CLOUD_P_ID);
const CLOUD_P_PATH = '/acme/p/';
const CLOUD_P_WORKSPACE = 'wsp_acme';

function listedDocuments(paths: readonly string[]) {
  return paths.map((path) =>
    documentItem(path, {
      title: path.slice(0, -'.md'.length),
      size: 1,
      updatedAt: '2026-11-01T00:00:00.000Z',
    }),
  );
}

export const P_HOST = `local/${P_ID}`;
export const Q_HOST = 'local/9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77';

export const HOME_HOST = 'home:this-computer';

function cloudPHost(): string {
  if (CLOUD_P === undefined) throw new Error('The fixture Cloud brain id is invalid');
  return brainKey({ host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: CLOUD_P });
}

function answerForCloudP(
  endpoint: LocalEndpointStandIn,
  {
    documents,
    reachable,
    retryAfter,
    belowMinimum,
  }: {
    documents: readonly string[];
    reachable: () => boolean;
    retryAfter: () => string | undefined;
    belowMinimum: boolean;
  },
): void {
  answerDesktopAccount(endpoint, () => true);
  answerAsAnEmptyCloudBrain(endpoint);
  const record = {
    kind: 'cloud' as const,
    id: CLOUD_P as string,
    workspaceId: CLOUD_P_WORKSPACE,
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    workspaceStanding: 'member' as const,
    name: 'P',
    alias: 'p',
    description: '',
    audience: 'team' as const,
    status: 'ready' as const,
    origin: null,
    url: `${DESKTOP_CLOUD_SERVER}${CLOUD_P_PATH}`,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
    lastOpenedAt: null,
    owners: [],
  };
  endpoint.answerCloud('workspaces.list', () =>
    cloudWorkspaceListAnswer([{ workspaceId: record.workspaceId, alias: record.workspaceAlias }]),
  );
  for (const operation of ['brains.get', 'workspaces.brains.get'] as const)
    endpoint.answerCloud(operation, () => {
      if (reachable()) return record;
      const wait = retryAfter();
      if (wait === undefined) return endpoint.stateAnswer('cloud_unreachable');
      const { body, status, headers } = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Busy', {
        headers: { 'retry-after': wait },
      });
      return new Response(body, { status, headers });
    });
  endpoint.answerCloud('brains.files.list', (request) =>
    filesAnswer(listedDocuments(documents))(request),
  );
  for (const operation of [
    'workspaces.get',
    'brains.site.pages.list',
    'brains.documents.lookup',
    'brains.members.list',
  ] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
  endpoint.answerCloud('me.brains.markOpened', () => ({
    brainId: CLOUD_P as string,
    lastOpenedAt: '2026-11-17T12:00:00Z',
  }));
  endpoint.answerCloud('brains.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('workspaces.brains.list', () => ({ items: [record], nextCursor: null }));
  endpoint.answerCloud('brains.server.get', () => ({
    serverInstanceId: 'cloud-p',
    runtimeVersion: '0.0.0-unknown',
    protocolVersion: 1,
    serves: {
      history: false,
      comments: false,
      search: false,
      uploads: false,
      trash: false,
      deleteUndo: false,
      linkGraph: false,
      agentThreads: false,
      skillMoves: false,
    },
    uploadLimits: null,
    trashRetentionDays: null,
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
  }));
  endpoint.answerLocal('cloudRelease.get', () =>
    belowMinimum
      ? { kind: 'outdated', appVersion: '1.0.0', minAppVersion: '999.0.0' }
      : { kind: 'current' },
  );
  endpoint.answerRelay((relay) => relay.join());
}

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
      heldBackByNpm: null,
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
  if (shown?.kind === 'cloud' && shown.brain.brainId === CLOUD_P) return 'p';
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
  if (P === undefined || Q === undefined || CLOUD_P === undefined)
    throw new Error('The fixture brain ids are invalid');
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1600, 900);
  let created = 0;
  let pListingRefusals = options.refusePListingOnce ? 1 : 0;
  const openedBrains: ('p' | 'q')[] = [];
  const pDocuments = ['P doc.md'];
  const pDocumentsAfterNextListing: string[] = [];
  let cloudPReachable = true;
  let cloudPRetryAfter: string | undefined;
  const served = servedDocuments();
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
  const goneAddresses = new Set<string>();
  function PlaceThreadSocket(url: string | URL, protocols?: string | string[]) {
    const server = servers[placeOfSocket(url)];
    return goneAddresses.has(String(url))
      ? new server.GoneWebSocket(url, protocols)
      : new server.WebSocket(url, protocols);
  }
  const brain = {
    agentThreads: true,
    documents: ['Q roadmap.md'],
    WebSocket: brainDocumentSocket(
      (documentPath) => `The text of ${documentPath}`,
      undefined,
      (documentPath) => documentItem(documentPath).id,
      served,
    ),
    ThreadWebSocket: PlaceThreadSocket as unknown as typeof WebSocket,
    answer: (url: URL, init: RequestInit | undefined) => {
      const answered = options.answer?.(url, init);
      if (answered !== undefined) return answered;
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
      if (url.pathname === `/v1/brains/${P}/files` && pListingRefusals > 0) {
        pListingRefusals -= 1;
        return new Response('busy', { status: 503 });
      }
      if (url.pathname === `/v1/brains/${Q}/files`)
        return Response.json(filesListedAt([documentItem('Q roadmap.md')], url));
      if (url.pathname === `/v1/brains/${P}/files`) {
        const listed = Response.json(filesListedAt(listedDocuments(pDocuments), url));
        pDocuments.push(...pDocumentsAfterNextListing.splice(0));
        return listed;
      }
      if (url.pathname.endsWith('/files'))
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
    if (host === (options.pInCloud ? cloudPHost() : P_HOST)) return 'p';
    if (host === Q_HOST) return 'q';
    if (host === HOME_HOST) return 'home';
    throw new Error(`The chat address of ${host} was asked for outside P, Q and Home`);
  };
  const endpointOf = (place: ChatPlace) => {
    const token = `fixture-${agentHostStarts[place]}`;
    const threadUrl = new URL('/collab/thread', BRAIN_SERVER.replace('http:', 'ws:'));
    threadUrl.searchParams.set('place', place);
    threadUrl.searchParams.set('token', token);
    return { threadUrl: threadUrl.href, apiBase: BRAIN_SERVER, token };
  };
  const openedPlaces: string[] = [];
  const reachedOnly = new Set<ChatPlace>(
    (['p', 'q', 'home'] as const).filter((place) => chats[place].reachedTabs !== undefined),
  );
  let placeAnswer: PlaceAnswer = 'reached';
  let heldPlaces: Promise<void> | null = null;
  const placeAnswers: Promise<void>[] = [];
  const everyBrain = {
    chatList: {
      read: async () => mainChatList.held,
      onChange: (listener: (chats: ChatList) => void) => {
        mainChatList.hear = listener;
        return () => {};
      },
    },
    openPlace: async (host: string): Promise<OkAgentPlace | null> => {
      openedPlaces.push(host);
      const answered = Promise.withResolvers<void>();
      placeAnswers.push(answered.promise);
      await heldPlaces;
      setTimeout(answered.resolve);
      if (placeAnswer === 'failed') throw new Error('The agent host is not running');
      if (placeAnswer === 'refused') return null;
      const place = placeOfHost(host);
      reachedOnly.add(place);
      const endpoint = endpointOf(place);
      if (placeAnswer === 'host-gone') goneAddresses.add(endpoint.threadUrl);
      return {
        view:
          place === 'home'
            ? { kind: 'home', place: { host: 'device' } }
            : {
                kind: 'brain',
                brain:
                  place === 'p' && options.pInCloud
                    ? {
                        host: 'cloud',
                        account: {
                          server: DESKTOP_CLOUD_SERVER,
                          accountId: SETTINGS_API_ACCOUNT.id,
                        },
                        workspaceId: CLOUD_P_WORKSPACE,
                        brainId: CLOUD_P,
                      }
                    : { host: 'device', brainId: place === 'p' ? P : Q },
                name: place === 'p' ? 'P' : 'Q',
              },
        folder:
          place === 'home' || (place === 'p' && options.pInCloud)
            ? null
            : `/fixture/${place === 'p' ? P : Q}`,
        endpoint,
      };
    },
  };
  const agents = {
    ...(options.listsEveryBrain === true ? everyBrain : {}),
    endpoint: async (host?: string) => {
      chatAddressRequests.push(host ?? 'shown');
      const place = host === undefined ? shownChatPlace() : placeOfHost(host);
      if (place === options.holdChatAddress) await heldAddress.promise;
      if (host !== undefined && place === refusedHeldAddress)
        throw new Error(`The held chat address of ${place} was refused`);
      if (host === undefined && refusedLookups.delete(place))
        throw new Error(`The agent host lookup for ${place} was refused`);
      if (host === undefined) reachedOnly.delete(place);
      const view = appliedWindowView();
      return {
        brainId: place === 'home' ? null : place === 'q' ? Q : options.pInCloud ? CLOUD_P : P,
        ...(place === 'home' && view?.kind === 'home' ? { homePlace: placeKey(view.place) } : {}),
        endpoint: endpointOf(place),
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
  const reachedTabs = new Map(
    (['p', 'q', 'home'] as const).flatMap((place) => {
      const tabs = chats[place].reachedTabs;
      return tabs === undefined ? [] : [[place, tabs] as const];
    }),
  );
  const tabWrites: Record<ChatPlace, SavedAgentTabs[]> = { p: [], q: [], home: [] };
  const heldDockReads = Promise.withResolvers<void>();
  onTestFinished(() => heldDockReads.resolve());
  const answeredReads: Record<ChatPlace, number> = { p: 0, q: 0, home: 0 };
  const { terminalsOpenIn } = options;
  let reportedPlacement: OkAgentsPlacement | undefined;
  const terminal = {
    ...(terminalsOpenIn === undefined ? {} : terminalPaneAnswers()),
    getDockState: async (host?: string): Promise<OkTerminalDockState> => {
      const place = host === undefined ? shownPlace() : placeOfHost(host);
      const reads = place === null ? undefined : chats[place].dockReads;
      if (reads === 'refused') throw new Error(`The dock read for ${place} was refused`);
      if (reads === 'unanswered') return new Promise<never>(() => {});
      if (reads === 'held') await heldDockReads.promise;
      const order =
        place === null
          ? undefined
          : host !== undefined && reachedOnly.has(place)
            ? reachedTabs.get(place)
            : storedTabs[place];
      if (place !== null) answeredReads[place] += 1;
      return {
        terminalVisible: place !== null && terminalsOpenIn?.includes(place) === true,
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
      if (state.surface === 'agents-tabs') reportedTabs.push(structuredClone(state.tabs));
      if (state.surface === 'agents-placement') reportedPlacement = state.placement;
      if (place === null) return { ok: true };
      if (state.surface === 'agents' && state.host !== undefined && reachedOnly.has(place)) {
        reachedTabs.set(place, [...state.order]);
      } else if (state.surface === 'agents' && state.order !== undefined) {
        storedTabs[place] = [...state.order];
        tabWrites[place].push({
          order: [...state.order],
          activeKey: state.activeKey ?? null,
          ...(state.split === undefined ? {} : { split: { ...state.split } }),
        });
      }
      return { ok: true };
    },
  } as unknown as OkDesktopBridge['terminal'];
  const drafts = new Map<string, AttachmentDraft>();
  const uploadPath = (draftId: string, name: string) =>
    `/uploads/${draftId}/${'0'.repeat(64)}/${name}`;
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
            path: uploadPath(request.draftId, request.name),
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
        case 'stage-path': {
          const draft = owned(request.draftId);
          const name = request.path.slice(request.path.lastIndexOf('/') + 1);
          const source = [...drafts].find(
            ([draftId]) => uploadPath(draftId, name) === request.path,
          );
          if (draft === undefined || !source?.[1].files.includes(name))
            return { ok: false, reason: 'unsafe-path' };
          drafts.set(request.draftId, { ...draft, files: [...draft.files, name] });
          return {
            ok: true,
            kind: 'stage',
            path: uploadPath(request.draftId, name),
            sizeBytes: 4,
            reused: false,
          };
        }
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
    ...(terminalsOpenIn === undefined ? {} : { terminal }),
    ...(options.start === 'doorway'
      ? {}
      : {
          startTarget: {
            kind: 'brain' as const,
            brain:
              start === 'p' && options.pInCloud
                ? { host: 'cloud' as const, server: DESKTOP_CLOUD_SERVER, brainId: CLOUD_P }
                : { host: 'device' as const, brainId: start === 'p' ? P : Q },
          },
        }),
    answers: {
      recentBrains: () => [],
      report: async (report) => {
        if (report.view.kind === 'home') await heldHomeReport;
      },
      open: async (request) => {
        openedBrains.push(request.brainId === P ? 'p' : 'q');
        await heldOpens.get(request.brainId);
        return { kind: 'ready', origin: BRAIN_SERVER };
      },
      ...(options.belowCloudMinimum
        ? { stateQuery: requiredUpdateDesktop('cloud', 'available').bridge.state.query }
        : {}),
    },
    ...(options.pInCloud
      ? { cloudFolder: { getFolderState: async () => null, onFolderState: () => () => {} } }
      : {}),
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      if (options.pInCloud)
        answerForCloudP(endpoint, {
          documents: pDocuments,
          reachable: () => cloudPReachable,
          retryAfter: () => cloudPRetryAfter,
          belowMinimum: options.belowCloudMinimum === true,
        });
      endpoint.answerLocal('brains.list', async () => {
        await options.brainsListed;
        return {
          items: [...(options.pInCloud ? [] : [brainRecord(P, 'P')]), brainRecord(Q, 'Q')],
          nextCursor: null,
        };
      });
    },
    members: {
      ...(options.pInCloud
        ? { menu: { dispatch: async () => {} } as unknown as OkDesktopBridge['menu'] }
        : {}),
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
  const paths = {
    p: options.pInCloud ? CLOUD_P_PATH : localBrainHref(P),
    q: localBrainHref(Q),
    home: '/this-device/',
  };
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
    restartAgentHost: async (place) => {
      agentHostStarts[place] += 1;
      await act(async () => windowReportTaken());
    },
    savedTabOrders: (place) => tabWrites[place].map((write) => write.order),
    savedTabs: (place) => [...tabWrites[place]],
    refuseAgentHostOnce: (place) => {
      refusedLookups.add(place);
    },
    revealedFiles: () => [...revealed],
    openedBrains: () => [...openedBrains],
    createPageInP: (path) => {
      pDocuments.push(path);
    },
    createPageInPAfterNextListing: (path) => {
      pDocumentsAfterNextListing.push(path);
    },
    refusePListings: () => {
      pListingRefusals = Number.POSITIVE_INFINITY;
    },
    cutOffCloudP: (cutOff) => {
      cloudPRetryAfter = cutOff?.retryAfter;
      cloudPReachable = false;
      return () => {
        cloudPReachable = true;
      };
    },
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
    reportedPlacement: () => reportedPlacement,
    chatAddressRequests: () => [...chatAddressRequests],
    openedPlaces: () => [...openedPlaces],
    answerPlaces: (answer) => {
      placeAnswer = answer;
    },
    holdPlaces: () => {
      const held = Promise.withResolvers<void>();
      heldPlaces = held.promise;
      return async () => {
        heldPlaces = null;
        held.resolve();
        await Promise.all(placeAnswers);
      };
    },
    bannersShown: () => [...bannersShown],
    attachmentDrafts: () => [...drafts.values()],
    textHeldByTheServerOf: (documentPath) =>
      served.documents.get(documentItem(documentPath).id)?.getXmlFragment('default').toString() ??
      '',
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
