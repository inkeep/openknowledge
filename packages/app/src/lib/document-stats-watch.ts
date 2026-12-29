import type { Text as YText } from 'yjs';
import { computeBodyStats, computePlainTextStats, type DocumentStats } from './document-stats';
import { followChanges } from './follow-changes';
import type { PageTextQuestion } from './page-text.worker';

const STATS_DEBOUNCE_MS = 300;
const statsCache = new WeakMap<
  YText,
  { source: string; plainText: boolean; stats: DocumentStats }
>();

export function watchDocumentStats(
  ytext: YText,
  {
    plainText,
    onStats,
  }: { plainText: boolean; onStats: (stats: DocumentStats | 'pending') => void },
): () => void {
  const computeStats = plainText ? computePlainTextStats : computeBodyStats;
  let firstCount: ReturnType<typeof setTimeout> | undefined;
  let worker: Worker | undefined;
  let workerFailed = false;
  let busy = false;
  let countDue = false;
  let newerShown = false;
  const edits = followChanges(compute, STATS_DEBOUNCE_MS);

  function cachedStats(source: string) {
    const cached = statsCache.get(ytext);
    return cached?.source === source && cached.plainText === plainText ? cached.stats : undefined;
  }

  function publish(source: string, nextStats: DocumentStats) {
    statsCache.set(ytext, { source, plainText, stats: nextStats });
    onStats(nextStats);
  }

  function stopWorker() {
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    worker = undefined;
  }

  function recover() {
    stopWorker();
    workerFailed = true;
    busy = false;
    countDue = false;
    console.warn('[document-stats] Worker unavailable, counting on the main thread');
    compute();
  }

  function compute() {
    const source = ytext.toString();
    const cached = cachedStats(source);
    if (cached) {
      newerShown = true;
      onStats(cached);
    } else if (plainText || workerFailed) {
      publish(source, computeStats(source));
    } else if (busy) {
      countDue = true;
    } else {
      newerShown = false;
      try {
        if (!worker) {
          worker = new Worker(new URL('./page-text.worker.ts', import.meta.url), {
            type: 'module',
          });
          worker.onerror = recover;
          worker.onmessageerror = recover;
        }
        const activeWorker = worker;
        worker.onmessage = (event: MessageEvent<DocumentStats>) => {
          if (worker !== activeWorker) return;
          busy = false;
          const countsNothing = source === '' && ytext.length > 0;
          if (!newerShown && !countDue && !countsNothing) publish(source, event.data);
          if (countDue) {
            countDue = false;
            compute();
          }
        };
        busy = true;
        worker.postMessage({ wants: 'stats', source } satisfies PageTextQuestion);
      } catch {
        recover();
      }
    }
  }

  const cacheEntry = statsCache.get(ytext);
  const revealedStats =
    cacheEntry?.plainText === plainText ? cachedStats(ytext.toString()) : undefined;
  if (revealedStats) {
    onStats(revealedStats);
  } else {
    onStats('pending');
    firstCount = setTimeout(() => {
      firstCount = undefined;
      compute();
    }, 0);
  }

  function handler() {
    countDue = false;
    if (firstCount === undefined) edits.changed();
  }

  ytext.observe(handler);

  return () => {
    stopWorker();
    ytext.unobserve(handler);
    clearTimeout(firstCount);
    edits.cancel();
  };
}
