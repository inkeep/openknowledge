import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { SearchIndexBuildingError } from '@inkeep/openknowledge-core/public-api/search-refused';
import { BrainOpenRefusal, getLogger } from '@inkeep/openknowledge-server';
import type { SearchService } from '@inkeep/openknowledge-server/brain-runtime';
import type { BrainStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { raiseWalCheckpointSize } from '@inkeep/openknowledge-sqlite-storage/db/wal-checkpoints';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import {
  DEFAULT_SEARCH_DEBOUNCE,
  type HeadMirrorProjectionBatching,
  SearchProjection,
} from '@inkeep/openknowledge-sqlite-storage/search-projection';
import {
  closeJoinBudgetMs,
  joinPassWithin,
  type LinkPassState,
  retryDelayMs,
  runLinkPass,
} from './link-upkeep.ts';

const runInSchedulerContext = AsyncLocalStorage.snapshot();

export const DUE_GRACE_MS = 1_000;
const UNINDEXED_QUEUE_BATCH = 500;
const FOLDER_SEARCH_PROJECTION: HeadMirrorProjectionBatching = {
  jobsPerAlarm: 256,
  jobBatch: 32,
  mirrorWriteBatch: 32,
  jobLog: 'per-batch',
  sliceMs: 10,
};

const earliest = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);

export interface FolderSearchOptions {
  readonly db: NodeBrainDb;
  readonly brainId: string;
  readonly storage: {
    readonly changeSignal: Pick<BrainStorageBundle['changeSignal'], 'loadMarkdownBytes'>;
    readonly collaborationPersistence: Required<
      Pick<BrainStorageBundle['collaborationPersistence'], 'onAppended'>
    >;
    readonly docRegistry: Pick<BrainStorageBundle['docRegistry'], 'onChange'>;
  };
  readonly closeBudgetMs?: number;
  readonly onCaughtUp?: () => void;
  readonly openFailed?: () => boolean;
  readonly startAfter?: Promise<void>;
  readonly yieldToWrites?: () => Promise<number>;
}

interface QueueHead {
  readonly doc_id: string;
  readonly attempts: number;
}

export interface FolderSearch {
  readonly service: SearchService;
  settleLinks(): Promise<void>;
  close(): Promise<void>;
}

export function startFolderSearch(options: FolderSearchOptions): FolderSearch {
  const { db, storage } = options;
  const log = getLogger('folder-search');
  const projection = new SearchProjection(db, options.brainId, {
    ...FOLDER_SEARCH_PROJECTION,
    derivedCommits: true,
    ...(options.yieldToWrites === undefined ? {} : { yieldToWrites: options.yieldToWrites }),
  });
  const closeJoinMs = closeJoinBudgetMs(options.closeBudgetMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Number.POSITIVE_INFINITY;
  let retryAt = 0;
  let failures = 0;
  const linkState: LinkPassState = { failures: 0, retryAt: 0, rearmed: false };
  let pass: Promise<void> | undefined;
  let closed = false;
  let phase: 'waiting' | 'enumerating' | 'indexing' | 'ready' = 'waiting';
  let restoreCheckpoints: (() => Promise<void>) | undefined;

  const nextDue = async (): Promise<number | undefined> =>
    (await db.query<{ due: number | null }>('SELECT MIN(available_at) AS due FROM search_jobs'))
      .rows[0]?.due ?? undefined;

  const queueHead = async (): Promise<QueueHead | undefined> =>
    (
      await db.query<QueueHead>(
        'SELECT doc_id, attempts FROM search_jobs ORDER BY available_at, doc_id LIMIT 1',
      )
    ).rows[0];

  const claimedSince = async (head: QueueHead): Promise<boolean> =>
    (
      await db.query<{ attempts: number }>('SELECT attempts FROM search_jobs WHERE doc_id=?', [
        head.doc_id,
      ])
    ).rows[0]?.attempts !== head.attempts;

  const schedule = (requested: number): void => {
    if (closed) return;
    const now = db.now();
    const at = Math.max(requested, retryAt, now);
    if (timer !== undefined && timerAt <= at) return;
    if (timer !== undefined) clearTimeout(timer);
    timerAt = at;
    timer = runInSchedulerContext(() => setTimeout(run, at - now));
    timer.unref?.();
  };

  const scheduleNow = (): void => schedule(db.now());
  const arm = (due: number): void => schedule(due <= db.now() ? due : due + DUE_GRACE_MS);

  const retryLater = (): void => {
    failures += 1;
    retryAt = db.now() + retryDelayMs(failures);
    schedule(retryAt);
  };

  const searchPass = async (): Promise<'retry' | number | undefined> => {
    if (phase === 'enumerating') {
      await raiseBacklogCheckpoints();
      try {
        const queued = await queueUnindexedPages();
        if (closed) return undefined;
        phase = 'indexing';
        if (queued > 0) log.info({ queued }, 'Queued search indexing for pages that had none');
      } catch (error) {
        log.warn({ err: error }, 'The search index could not queue pages that had no index entry');
        await restoreUsualCheckpoints();
        return 'retry';
      }
    }
    let failed = false;
    let head: QueueHead | undefined;
    try {
      head = await queueHead();
    } catch (error) {
      log.warn({ err: error }, 'The search index could not read its first queued job');
      return 'retry';
    }
    if (closed) return undefined;
    try {
      await projection.alarm();
    } catch (error) {
      failed = true;
      log.warn({ err: error }, 'A search index pass failed; its jobs are retried later');
    }
    if (closed) return undefined;
    try {
      await storage.changeSignal.loadMarkdownBytes(db);
    } catch (error) {
      log.warn({ err: error }, 'The search index pass could not refresh document sizes');
    }
    let due: number | undefined;
    try {
      due = await nextDue();
    } catch (error) {
      log.warn({ err: error }, 'The search index could not read its next due job');
      return 'retry';
    }
    if (phase === 'indexing')
      try {
        if (!(await projection.owesIndexing())) {
          phase = 'ready';
          await restoreUsualCheckpoints();
          options.onCaughtUp?.();
        }
      } catch (error) {
        log.warn({ err: error }, 'The search index could not tell whether it has caught up');
        return 'retry';
      }
    if (failed) {
      let progressed = false;
      try {
        progressed = head !== undefined && (await claimedSince(head));
      } catch (error) {
        log.warn({ err: error }, 'The search index could not reread its first queued job');
      }
      if (!progressed) return due === undefined ? undefined : 'retry';
    }
    failures = 0;
    retryAt = 0;
    return due;
  };

  const linkPass = (): Promise<number | undefined> => runLinkPass(db, linkState, () => closed);

  const passOnce = async (): Promise<'retry' | number | undefined> => {
    const searched = await searchPass();
    if (closed) return undefined;
    const linksDue = await linkPass();
    return searched === 'retry' ? searched : earliest(searched, linksDue);
  };

  const run = (): void => {
    timer = undefined;
    timerAt = Number.POSITIVE_INFINITY;
    if (closed || phase === 'waiting') return;
    if (pass !== undefined) {
      void pass.then(scheduleNow);
      return;
    }
    if (db.now() < retryAt) {
      schedule(retryAt);
      return;
    }
    pass = passOnce().then((next) => {
      pass = undefined;
      if (next === 'retry') retryLater();
      else if (next !== undefined) arm(next);
    });
  };

  const joinIndexPass = async (): Promise<void> => {
    if (pass === undefined) return;
    await joinPassWithin(pass, closeJoinMs);
    if (pass !== undefined)
      log.warn(
        { timeoutMs: closeJoinMs },
        'A search index pass is still running; shutdown stopped waiting for it and its jobs stay reschedulable',
      );
  };

  const queueUnindexedPages = async (): Promise<number> => {
    let queued = 0;
    let after: string | undefined;
    do {
      const from = after;
      const batch = await db.transaction((tx) =>
        SearchProjection.queueUnindexedBatch(tx, db.now(), from, UNINDEXED_QUEUE_BATCH),
      );
      queued += batch.queued;
      after = batch.next;
      if (after !== undefined) await yieldToEventLoop();
    } while (after !== undefined && !closed);
    return queued;
  };

  const raiseBacklogCheckpoints = async (): Promise<void> => {
    try {
      restoreCheckpoints = await raiseWalCheckpointSize(db, {
        phase: 'search-backlog',
      });
    } catch (error) {
      log.warn({ err: error }, 'The search index drains its backlog at the usual checkpoint size');
    }
  };

  const restoreUsualCheckpoints = async (): Promise<void> => {
    await restoreCheckpoints?.();
    restoreCheckpoints = undefined;
  };

  const armAfterWrite = (): void => arm(db.now() + DEFAULT_SEARCH_DEBOUNCE.trailingMs);
  const stops = [
    storage.collaborationPersistence.onAppended(armAfterWrite),
    storage.docRegistry.onChange(armAfterWrite),
  ];
  void Promise.resolve(options.startAfter)
    .then(() => {
      if (closed) return;
      phase = 'enumerating';
      scheduleNow();
    })
    .catch((error: unknown) => {
      log.warn({ err: error }, 'The search index could not start');
    });

  return {
    service: {
      async buildSearchResponse(params) {
        if (phase !== 'ready') {
          if (options.openFailed?.() === true) throw BrainOpenRefusal.failed().forRead();
          throw new SearchIndexBuildingError();
        }
        return projection.buildSearchResponse(params);
      },
      prewarm: () => projection.prewarm(),
    },
    async settleLinks() {
      for (;;) {
        if (closed) return;
        if (pass !== undefined) {
          await pass;
          continue;
        }
        const linkOnly = linkPass().finally(() => {
          pass = undefined;
        });
        pass = linkOnly.then(() => undefined);
        const due = await linkOnly;
        if (due === undefined || due > db.now()) return;
      }
    },
    async close() {
      closed = true;
      projection.stopClaiming();
      for (const stop of stops) stop();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await joinIndexPass();
    },
  };
}
