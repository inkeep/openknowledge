import type { BrainReadClient } from '@inkeep/openknowledge-core/brain-reads';
import type { LineMatcherFactory } from 'just-bash/browser';
import {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from '../../managed-rename-rewrite.ts';
import { getLogger } from '../../runtime-logger.ts';
import type { AssetStore } from '../../storage/providers.ts';
import { storedObjectBytes } from '../../storage/stored-object-bytes.ts';
import { type RecalledTexts, recalledTexts, withBrainReadTexts } from '../brain-read-text.ts';
import {
  type BrainCommandInput,
  type BrainCommandResult,
  runBrainCommand,
} from '../brain-shell.ts';
import { ConnectionViews } from '../connection-views.ts';
import { corpusMentions } from '../exec-backlinks.ts';
import { checkMovesOnRunner, type RunnerReport, reportOnRunner } from '../exec-report.ts';
import { type GivenPages, givenPages, pagesStillListed } from '../given-pages.ts';
import { SearchClock } from '../search-clock.ts';
import { SearchLiterals } from '../search-literals.ts';
import {
  REMOTE_SHELL_PROTOCOL,
  type RemoteMovesReply,
  type RemoteMovesRequest,
  type RemoteShellMain,
  type RemoteShellReplica,
  type RemoteShellReply,
  type RemoteShellRequest,
  type RemoteShellTree,
  type RemoteShellTreeRef,
} from './contract.ts';
import { stagedAdvice, storeAdvisor } from './write-advice.ts';

const log = getLogger('exec-runner');
const RUNNER_READ_BUDGET = { files: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };

class TextReadOnMainError extends Error {
  constructor() {
    super('A runner reads page text through the project read contract, not from main.');
    this.name = 'TextReadOnMainError';
  }
}

function textReadOnMain(): Promise<never> {
  return Promise.reject(new TextReadOnMainError());
}

class AssetNotInCatalogError extends Error {
  readonly code = 'FORBIDDEN';

  constructor() {
    super('The command asked for an asset outside its catalog.');
    this.name = 'AssetNotInCatalogError';
  }
}

type RunnerStoreRequest = Pick<
  RemoteShellRequest,
  'recent' | 'maxDocBytes' | 'linkCandidateCap' | 'storesFiles' | 'settlesHeads' | 'pageGrowthLimit'
>;

function catalogAssets(tree: RemoteShellTree, assets: AssetStore) {
  const leaves = new Set(
    tree.folders.flatMap((folder) =>
      (folder.assets ?? []).flatMap((asset) =>
        asset.storedLeaf === undefined ? [] : [asset.storedLeaf],
      ),
    ),
  );
  const admitted = (storedLeaf: string) => {
    if (!leaves.has(storedLeaf)) throw new AssetNotInCatalogError();
    return storedLeaf;
  };
  return {
    read: (storedLeaf: string) => storedObjectBytes(assets, admitted(storedLeaf)),
    readHead: (storedLeaf: string, byteLength: number) =>
      storedObjectBytes(assets, admitted(storedLeaf), byteLength),
  };
}

export function runnerStore(
  request: RunnerStoreRequest,
  tree: RemoteShellTree,
  main: RemoteShellMain,
  replica?: RemoteShellReplica,
  assets?: AssetStore,
): BrainCommandInput['store'] {
  return {
    registry: {
      catalogSnapshot: () => tree.catalog,
      folderGraph: () => tree.folders,
      listSymlinks: () => tree.symlinks ?? [],
    },
    corpus: {
      async statStoredHeads(names, documentIds) {
        const held = await replica?.stats(names, documentIds);
        const lacks = names.map((name) => !held?.has(name));
        if (held !== undefined && !lacks.includes(true)) return held;
        const onMain = await main.stats(
          names.filter((_, index) => lacks[index]),
          documentIds?.filter((_, index) => lacks[index]),
        );
        return new Map([...(held ?? []), ...onMain]);
      },
      readMirroredHead: textReadOnMain,
      readStoredHeadsMentioning: async (texts, options) =>
        (await replica?.mentions(texts, options.limit)) ?? main.mentions(texts, options.limit),
    },
    ledger: {
      readStoredHead: textReadOnMain,
      readStoredTextAt: textReadOnMain,
      recentlyWrittenDocs: async () => request.recent,
    },
    maxDocBytes: request.maxDocBytes,
    createAssetMoveRewriteContext,
    rewriteAssetLinks: rewriteAssetLinksForMoves,
    assets:
      assets === undefined
        ? {
            read: (storedLeaf) => main.asset(storedLeaf),
            readHead: (storedLeaf, byteLength) => main.assetHead(storedLeaf, byteLength),
          }
        : catalogAssets(tree, assets),
    ...(request.linkCandidateCap === undefined
      ? {}
      : { linkCandidateCap: request.linkCandidateCap }),
    ...(request.storesFiles === true
      ? {
          storesFiles:
            request.settlesHeads === true ? { settledHead: (name) => main.settledHead(name) } : {},
        }
      : {}),
    ...(request.pageGrowthLimit === undefined ? {} : { pageGrowthLimit: request.pageGrowthLimit }),
  };
}

export async function runRemoteShellRequest(
  request: RemoteShellRequest,
  deps: {
    readonly main: RemoteShellMain;
    readonly reads: BrainReadClient;
    readonly replica?: RemoteShellReplica;
    readonly assets?: AssetStore;
    readonly now?: () => number;
    readonly signal?: AbortSignal;
    readonly lineMatcherFactory?: LineMatcherFactory;
  },
): Promise<RemoteShellReply> {
  const now = deps.now ?? Date.now;
  const receivedAt = now();
  const { tree, reads, replica } = await listedAt(request.tree, deps);
  const given = givenPages(pagesStillListed(request.pages ?? [], tree.catalog), now, receivedAt);
  const views = new ConnectionViews(now);
  if (request.connectionId !== undefined) {
    const listed = new Set<string>(tree.catalog.map((entry) => entry.path));
    views.remember(
      request.connectionId,
      request.seen.filter((seen) => listed.has(seen.documentPath)),
    );
  }
  const recalled = recalledTexts();
  const searchClock = new SearchClock();
  const searchLiterals = new SearchLiterals();
  const run = await runBrainCommand({
    store: runnerStore(request, tree, deps.main, replica, deps.assets),
    projectReads: reads,
    recalledTexts: recalled,
    givenPages: given,
    readBudget: RUNNER_READ_BUDGET,
    command: request.command,
    ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.env === undefined ? {} : { env: request.env }),
    base: new Map(request.base),
    expectedHeads: new Map(request.expectedHeads),
    searchClock,
    searchLiterals,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(request.connectionId === undefined
      ? {}
      : {
          connection: {
            id: request.connectionId,
            views: {
              windowStart: () => views.windowStart(),
              lastSeen: (connection, path) => views.lastSeen(connection, path),
              lastNoted: (connection, path) => views.lastNoted(connection, path),
              seenBy: (connection) => views.seenBy(connection),
              mark: () => views.mark(),
              remember: () => {},
            },
          },
        }),
    ...(request.deadlineAt === undefined
      ? {}
      : { deadlineMs: Math.max(1, request.deadlineAt - now()) }),
    ...(request.refuseUnreadOverwrites === undefined
      ? {}
      : { refuseUnreadOverwrites: request.refuseUnreadOverwrites }),
    ...(request.refuseUnreadableFrontmatter === undefined
      ? {}
      : { refuseUnreadableFrontmatter: request.refuseUnreadableFrontmatter }),
    ...(deps.lineMatcherFactory === undefined
      ? {}
      : { lineMatcherFactory: deps.lineMatcherFactory }),
  });
  const searchLiteral = searchLiterals.share();
  const report =
    request.report !== undefined && run.refusal === undefined
      ? await reportStagedRun(request, request.report, tree, run, {
          main: deps.main,
          reads,
          replica,
          now,
          signal: deps.signal,
          recalled,
          given,
        })
      : undefined;
  return {
    protocol: REMOTE_SHELL_PROTOCOL,
    invocationId: request.invocationId,
    outcome: 'ran',
    run,
    ...(report === undefined ? {} : { report }),
    searchMs: Math.round(searchClock.searchedMs()),
    ...(searchLiteral === undefined ? {} : { searchLiteral }),
  };
}

interface ListingSources {
  readonly main: Pick<RemoteShellMain, 'tree'>;
  readonly reads: BrainReadClient;
  readonly replica?: RemoteShellReplica;
}

async function listedAt(
  ref: RemoteShellTreeRef | null,
  { main, reads, replica }: ListingSources,
): Promise<{
  readonly tree: RemoteShellTree;
  readonly reads: BrainReadClient;
  readonly replica: RemoteShellReplica | undefined;
}> {
  const listed = ref === null ? undefined : await replica?.tree(ref);
  if (listed !== undefined) return { tree: listed, reads, replica };
  const tree = await main.tree();
  return ref === null || replica === undefined
    ? { tree, reads, replica }
    : { tree, ...checkedAgainst(tree, ref, reads, replica) };
}

function checkedAgainst(
  tree: RemoteShellTree,
  ref: RemoteShellTreeRef,
  reads: BrainReadClient,
  replica: RemoteShellReplica,
): { readonly reads: BrainReadClient; readonly replica: RemoteShellReplica } {
  let holdsAll = false;
  const pagesReplicaLacks = async (): Promise<readonly string[] | undefined> => {
    if (holdsAll) return [];
    const copy = await replica.tree(ref);
    if (copy === undefined) return undefined;
    const held = new Map<string, string>(copy.catalog.map((entry) => [entry.id, entry.path]));
    const lacking = tree.catalog.filter((entry) => held.get(entry.id) !== entry.path);
    holdsAll = lacking.length === 0;
    return lacking.map((entry) => entry.id);
  };
  const onceItHoldsAll = async <T>(ask: () => Promise<T | undefined>): Promise<T | undefined> =>
    (await pagesReplicaLacks())?.length === 0 ? ask() : undefined;
  return {
    replica: {
      tree: (at) => replica.tree(at),
      stats: (...asked) => onceItHoldsAll(() => replica.stats(...asked)),
      mentions: (texts, limit) => onceItHoldsAll(() => replica.mentions(texts, limit)),
    },
    reads: {
      listProjectEntries: reads.listProjectEntries,
      readDocumentTexts: reads.readDocumentTexts,
      streamDocumentTexts: reads.streamDocumentTexts,
      getDocumentMetadata: reads.getDocumentMetadata,
      async findDocumentsPossiblyContainingText(input, call) {
        const lacking = input.cursor === undefined ? await pagesReplicaLacks() : [];
        if (lacking === undefined)
          return { documentIds: [], revision: 'main', coverage: 'incomplete', nextCursor: null };
        const found = await reads.findDocumentsPossiblyContainingText(input, call);
        return { ...found, documentIds: [...found.documentIds, ...lacking] };
      },
    },
  };
}

function startReportDeadline(
  deadlineAt: number | undefined,
  now: () => number,
  cancelled?: AbortSignal,
) {
  const controller = new AbortController();
  const timer =
    deadlineAt === undefined
      ? undefined
      : setTimeout(
          () => controller.abort(new DOMException('The report deadline expired.', 'TimeoutError')),
          Math.max(1, deadlineAt - now()),
        );
  return {
    signal:
      cancelled === undefined ? controller.signal : AbortSignal.any([controller.signal, cancelled]),
    expired: () => deadlineAt !== undefined && now() >= deadlineAt,
    [Symbol.dispose]() {
      clearTimeout(timer);
    },
  };
}

async function reportStagedRun(
  request: RemoteShellRequest,
  report: NonNullable<RemoteShellRequest['report']>,
  tree: RemoteShellTree,
  run: Extract<BrainCommandResult, { readonly refusal: undefined }>,
  deps: {
    readonly main: RemoteShellMain;
    readonly reads: BrainReadClient;
    readonly replica: RemoteShellReplica | undefined;
    readonly now: () => number;
    readonly signal: AbortSignal | undefined;
    readonly recalled: RecalledTexts;
    readonly given: GivenPages;
  },
): Promise<RunnerReport | undefined> {
  using deadline = startReportDeadline(request.deadlineAt, deps.now, deps.signal);
  const store = runnerStore(request, tree, deps.main, deps.replica);
  return await reportOnRunner(
    {
      ledger: withBrainReadTexts(store, deps.reads, deadline.signal, {
        recalled: deps.recalled,
        given: deps.given,
      }).ledger,
      ...stagedAdvice(tree, run.changes),
    },
    { reads: run.reads, documents: run.changes.documents, adviseReads: report.adviseReads },
    deadline.expired,
  ).catch((error: unknown) => {
    log.warn(
      { err: error },
      'exec runner could not report the pages it read and wrote; main checks them',
    );
    return undefined;
  });
}

export async function runRemoteMovesRequest(
  request: RemoteMovesRequest,
  deps: {
    readonly main: RemoteShellMain;
    readonly reads: BrainReadClient;
    readonly replica?: RemoteShellReplica;
    readonly now?: () => number;
    readonly signal?: AbortSignal;
  },
): Promise<RemoteMovesReply> {
  using deadline = startReportDeadline(request.deadlineAt, deps.now ?? Date.now, deps.signal);
  const { tree, reads, replica } = await listedAt(request.tree, deps);
  const store = runnerStore({ ...request, recent: [] }, tree, deps.main, replica);
  const moves = await checkMovesOnRunner(
    {
      ledger: withBrainReadTexts(store, reads, deadline.signal).ledger,
      advise: storeAdvisor(
        tree.catalog.map((entry) => entry.path),
        { folderGraph: () => tree.folders, catalogSnapshot: () => tree.catalog },
      ),
      mentions: corpusMentions(store.corpus, () => tree.catalog, request.linkCandidateCap),
    },
    request.moves,
  );
  return {
    protocol: REMOTE_SHELL_PROTOCOL,
    invocationId: request.invocationId,
    outcome: 'ran',
    moves,
  };
}
