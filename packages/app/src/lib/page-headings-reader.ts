import { type HeadingsRead, readHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { PageHeadingsRead } from '@/editor/source-heading-lines';
import type { PageTextQuestion } from './page-text.worker';

export interface PageHeadingsReader {
  read(source: string): void;
  stop(): void;
}

export function createPageHeadingsReader(
  onRead: (read: PageHeadingsRead) => void,
): PageHeadingsReader {
  let worker: Worker | null = null;
  let workerFailed = false;
  let reading: string | null = null;
  let waiting: string | null = null;

  function stop() {
    worker?.terminate();
    worker = null;
    reading = null;
    waiting = null;
  }

  function startWorker(): Worker {
    const started = new Worker(new URL('./page-text.worker.ts', import.meta.url), {
      type: 'module',
    });
    started.onmessage = ({ data }: MessageEvent<HeadingsRead>) => {
      if (worker !== started || reading === null) return;
      const [source, next] = [reading, waiting];
      reading = null;
      waiting = null;
      onRead({ source, ...data });
      if (next !== null) read(next);
    };
    const onFailure = (event: Event) => {
      if (worker === started) readHereFromNowOn(event);
    };
    started.onerror = onFailure;
    started.onmessageerror = onFailure;
    return started;
  }

  function readHereFromNowOn(cause: unknown) {
    const source = waiting ?? reading;
    stop();
    workerFailed = true;
    console.warn(
      '[page-headings] Worker unavailable, reading headings on the main thread',
      cause instanceof ErrorEvent ? cause.message : cause,
    );
    if (source !== null) read(source);
  }

  function read(source: string) {
    if (workerFailed) {
      onRead({ source, ...readHeadings(source) });
    } else if (reading !== null) {
      waiting = source;
    } else {
      reading = source;
      try {
        worker ??= startWorker();
        worker.postMessage({ wants: 'headings', source } satisfies PageTextQuestion);
      } catch (error) {
        readHereFromNowOn(error);
      }
    }
  }

  return { read, stop };
}
