import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import {
  brainSettingCapabilities,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { assetDownloadRoute } from '@inkeep/openknowledge-core/public-api/brain-routes';
import { BRAIN_SETTINGS, createSettingsReader } from '@inkeep/openknowledge-core/settings';
import { publicApiRouteNotFound } from '@inkeep/openknowledge-server/public-api-handler';
import { onTestFinished } from 'vitest';
import { getShownBrain } from '@/lib/brain-scope';
import {
  brainServerRouteFor,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { unansweredBrainRequest } from '@/lib/data/unanswered-public-api.test-helper';
import { pageExtensionOf } from '@/lib/listed-entry';
import type { BrainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import {
  BRAIN_SERVER_FACTS,
  BRAIN_SERVER_STATUS,
  localBrainBootstrap,
} from '@/test-utils/brain-server-reads.test-helper';
import { refuse, skillsPage } from '@/test-utils/brain-stand-in.test-helper';
import {
  documentItem,
  filesListedAt,
  withAncestorFolders,
} from '@/test-utils/file-items.test-helper';
import { DESKTOP_CLOUD_SERVER } from './desktop-window.test-helper';

export const BRAIN_SERVER = 'http://127.0.0.1:45123';
export const RESTARTED_BRAIN_SERVER = 'http://127.0.0.1:45124';

function isBrainServer({ host }: URL): boolean {
  return [BRAIN_SERVER, RESTARTED_BRAIN_SERVER].some((server) => new URL(server).host === host);
}

export interface BrainServerStandInOptions {
  readonly agentThreads?: boolean;
  readonly documents?: readonly string[];
  readonly files?: BrainFilesStandIn;
  readonly trashRetentionDays?: number;
  readonly answer?: (
    url: URL,
    init: RequestInit | undefined,
  ) => Response | Promise<Response> | undefined;
  readonly WebSocket?: typeof WebSocket;
  readonly ThreadWebSocket?: typeof WebSocket;
}

type Brain = PublicApiOutputs['brains'];
const emptyPage = { items: [], nextCursor: null };
const settings = createSettingsReader({
  settings: BRAIN_SETTINGS,
  source: { load: async () => ({ kind: 'stored', values: {} }) },
});

function documents(options: BrainServerStandInOptions) {
  if (options.files !== undefined) return options.files.listed();
  const shown = getShownBrain();
  const paths =
    shown?.kind === 'lone-file'
      ? [shown.documentName.slice(0, shown.documentName.lastIndexOf('/') + 1) + shown.fileName]
      : (options.documents ?? ['note.md']);
  return paths.map((path) =>
    documentItem(path, {
      title: path.slice(0, path.length - pageExtensionOf(path).length),
      size: 1,
      updatedAt: '2026-11-01T00:00:00.000Z',
    }),
  );
}

function documentNotFound(): Response {
  return refuse('NOT_FOUND', 'Document not found.', undefined, { resource: 'document' });
}

async function brainServerAnswer(
  url: URL,
  init: RequestInit | undefined,
  options: BrainServerStandInOptions,
): Promise<Response> {
  init?.signal?.throwIfAborted();
  const answer = options.answer?.(url, init) ?? options.files?.answer(url, init);
  if (answer !== undefined) return answer;
  const method = (init?.method ?? 'GET').toUpperCase();
  if (assetDownloadRoute(method, url.pathname) !== undefined) return publicApiRouteNotFound();
  const route = brainServerRouteFor(method, url.pathname);
  if (route === undefined) return publicApiRouteNotFound();
  const agentThreads = options.agentThreads ?? false;
  switch (route.key) {
    case 'cloud:brains.bootstrap.get':
      return Response.json(
        localBrainBootstrap({
          singleFile: getShownBrain()?.kind === 'lone-file',
          agentThreads,
          port: Number(url.port),
          collabLiveness: 'ping',
        }),
      );
    case 'cloud:brains.get':
      return Response.json({
        kind: 'local',
        id: url.pathname.split('/').at(-1) ?? '',
        name: 'Notes',
        folder: '/brain',
        alias: null,
        description: '',
      } satisfies Brain['get']);
    case 'cloud:me.brains.markOpened':
      return Response.json({
        brainId: url.pathname.split('/').at(-2) ?? '',
        lastOpenedAt: '2026-11-01T00:00:00.000Z',
      } satisfies PublicApiOutputs['me']['brains']['markOpened']);
    case 'cloud:brains.server.status.get':
      return Response.json(BRAIN_SERVER_STATUS);
    case 'cloud:brains.server.get':
      return Response.json({
        ...BRAIN_SERVER_FACTS,
        serverInstanceId: 'brain-1',
        serves: { ...BRAIN_SERVER_FACTS.serves, agentThreads },
        collaborationKeepAlive: 'ping',
        trashRetentionDays: options.trashRetentionDays ?? null,
      } satisfies Brain['server']['get']);
    case 'cloud:brains.settings.get':
      return settings
        .read((facts) => brainSettingCapabilities({ ...facts, kind: 'local', gitHeld: false }))
        .then((answer) => Response.json(answer));
    case 'cloud:brains.skills.list':
      return Response.json(skillsPage([]));
    case 'cloud:brains.comments.list':
      return Response.json(emptyPage satisfies Brain['comments']['list']);
    case 'cloud:brains.comments.get':
      return refuse('NOT_FOUND', 'Comment not found.');
    case 'cloud:brains.tags.list':
      return Response.json(emptyPage satisfies Brain['tags']['list']);
    case 'local:docNotices.list':
      return Response.json(emptyPage satisfies LocalApiOutputs['docNotices']['list']);
    case 'local:detectedSkills.list':
      return Response.json(emptyPage satisfies LocalApiOutputs['detectedSkills']['list']);
    case 'local:comments.mentionCandidates.list':
      return Response.json({
        ...emptyPage,
        people: [],
        peopleComplete: true,
      } satisfies LocalApiOutputs['comments']['mentionCandidates']['list']);
    case 'local:documents.refresh':
      return Response.json({ found: 0 } satisfies LocalApiOutputs['documents']['refresh']);
    case 'local:agents.catalog.get':
      return refuse('NOT_FOUND', 'This server runs no agents.');
    case 'local:agents.models.list':
      return Response.json({
        ...emptyPage,
        agentId: url.searchParams.get('agent') ?? '',
        reason: 'unsupported',
      } satisfies LocalApiOutputs['agents']['models']['list']);
    case 'cloud:brains.search': {
      const { query } = JSON.parse(String(init?.body));
      const items = documents(options).flatMap((item) =>
        item.kind === 'document' && item.path === query
          ? [{ kind: item.kind, id: item.id, path: item.path, title: item.title, snippet: null }]
          : [],
      );
      return Response.json({ items, truncated: false } satisfies Brain['search']);
    }
    case 'cloud:brains.trash.list':
      return Response.json({
        ...emptyPage,
        retentionDays: options.trashRetentionDays ?? 30,
      } satisfies Brain['trash']['list']);
    case 'cloud:brains.links.backlinks.list':
      return Response.json({
        ...emptyPage,
        unindexedDocumentCount: 0,
        unindexedDocuments: [],
      } satisfies Brain['links']['backlinks']['list']);
    case 'cloud:brains.links.forward.list':
      return Response.json({
        ...emptyPage,
        assets: [],
      } satisfies Brain['links']['forward']['list']);
    case 'cloud:brains.documents.lookup': {
      const document = documents(options).find(
        (item) => item.path === url.searchParams.get('path'),
      );
      return document?.kind === 'document' ? Response.json(document) : documentNotFound();
    }
    case 'cloud:brains.documents.headings.list': {
      const id = url.pathname.split('/').at(-2);
      const document = documents(options).find((item) => item.id === id);
      return document?.kind === 'document'
        ? Response.json({ ...emptyPage, document } satisfies Brain['documents']['headings']['list'])
        : documentNotFound();
    }
    case 'cloud:brains.files.list':
      return Response.json(filesListedAt(withAncestorFolders(documents(options)), url));
    default:
      return unansweredBrainRequest({ method, path: url.pathname, operationId: route.operationId });
  }
}

const socketsOpened: string[] = [];

export function serveBrainToThePage(options: BrainServerStandInOptions = {}): void {
  const pageFetch = window.fetch;
  const PageSocket = window.WebSocket;
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!isBrainServer(target)) return pageFetch(input, init);
    const request =
      input instanceof Request
        ? {
            ...init,
            method: init?.method ?? input.method,
            signal: init?.signal ?? input.signal,
          }
        : init;
    return brainServerAnswer(target, request, options);
  }) as typeof fetch;
  window.WebSocket = new Proxy(PageSocket, {
    construct(Socket, args) {
      const [url, protocols] = args as ConstructorParameters<typeof WebSocket>;
      if (options.ThreadWebSocket !== undefined && new URL(url).pathname === '/collab/thread')
        return new options.ThreadWebSocket(url, protocols);
      if (options.WebSocket !== undefined && isBrainServer(new URL(url)))
        return new options.WebSocket(url, protocols);
      socketsOpened.push(String(url));
      return new Socket(url, protocols);
    },
  });
  onTestFinished(() => {
    window.fetch = pageFetch;
    window.WebSocket = PageSocket;
    socketsOpened.length = 0;
  });
}

export function signedOutThisComputer(
  endpoint: LocalEndpointStandIn,
  options: BrainServerStandInOptions = {},
): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  const transport = endpoint.inputs.fetch;
  Object.defineProperty(endpoint.inputs, 'fetch', {
    value: ((url, init) => {
      const target = new URL(url);
      return isBrainServer(target)
        ? brainServerAnswer(target, init, options)
        : transport(url, init);
    }) satisfies typeof transport,
  });
}

export function documentConnections(): string[] {
  return socketsOpened
    .map((url) => new URL(url))
    .filter(
      (url) => url.origin === BRAIN_SERVER.replace('http', 'ws') && url.pathname === '/collab',
    )
    .map((url) => url.pathname);
}
