import { lstatSync, type Stats } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { AsyncSubscription, Event, Options, SubscribeCallback } from '@parcel/watcher';
import { FOLDER_GONE_NOTICE } from './parcel-recovery.ts';
import { watchRecursively } from './recursive-watch.ts';

const QUIET_MS = 50;
const BATCH_LIMIT_MS = 500;
const RESCANS_APART_MS = 5_000;
const NAMES_LOST_NOTICE = 'Too many events. File system must be re-scanned.';

function entryAt(path: string): Stats | 'missing' | 'unreadable' {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

export async function subscribe(
  dir: string,
  onEvents: SubscribeCallback,
  options?: Options,
): Promise<AsyncSubscription> {
  const root = resolve(dir);
  const ignored = (options?.ignore ?? []).map((entry) => resolve(root, entry));
  const isIgnored = (path: string) =>
    ignored.some((entry) => path === entry || path.startsWith(entry + sep));
  const changed = new Map<string, 'renamed' | 'written'>();
  let batchStartedAt = 0;
  let batchTimer: NodeJS.Timeout | undefined;
  let namesLost = false;
  let nextRescanAt = 0;
  let rescanTimer: NodeJS.Timeout | undefined;

  const takeEvents = (): Event[] => {
    const latestSpelling = new Map([...changed.keys()].map((path) => [path.toLowerCase(), path]));
    const events: Event[] = [];
    for (const [path, change] of changed) {
      const respelled = latestSpelling.get(path.toLowerCase()) !== path;
      const entry = respelled ? 'missing' : entryAt(path);
      if (change === 'renamed')
        events.push({ type: entry === 'missing' ? 'delete' : 'create', path });
      else if (entry === 'unreadable' || (entry !== 'missing' && !entry.isDirectory()))
        events.push({ type: 'update', path });
    }
    changed.clear();
    return events;
  };

  const takeNamesLost = (): boolean => {
    if (!namesLost) return false;
    const wait = nextRescanAt - performance.now();
    if (wait > 0) {
      rescanTimer ??= setTimeout(() => {
        rescanTimer = undefined;
        flush();
      }, wait);
      return false;
    }
    namesLost = false;
    nextRescanAt = performance.now() + RESCANS_APART_MS;
    return true;
  };

  const flush = (): void => {
    clearTimeout(batchTimer);
    batchTimer = undefined;
    const events = takeEvents();
    const error = takeNamesLost() ? new Error(NAMES_LOST_NOTICE) : null;
    if (error !== null || events.length > 0) onEvents(error, events);
  };

  const flushSoon = (): void => {
    const now = performance.now();
    if (batchTimer === undefined) batchStartedAt = now;
    clearTimeout(batchTimer);
    const untilLimit = Math.max(0, batchStartedAt + BATCH_LIMIT_MS - now);
    batchTimer = setTimeout(flush, Math.min(QUIET_MS, untilLimit));
  };

  const end = (): Promise<void> => {
    clearTimeout(batchTimer);
    clearTimeout(rescanTimer);
    return watching.close();
  };

  const endWith = (notice: Error, events: Event[]): void => {
    nextRescanAt = 0;
    flush();
    void end();
    onEvents(notice, events);
  };

  const reportGone = (): void =>
    endWith(new Error(FOLDER_GONE_NOTICE), [{ type: 'delete', path: root }]);

  const watching = watchRecursively(
    root,
    (eventType, filename) => {
      if (filename === null) namesLost = true;
      else if (isAbsolute(filename)) {
        reportGone();
        return;
      } else {
        const path = join(root, filename);
        if (isIgnored(path)) return;
        const renamed = eventType === 'rename' || changed.get(path) === 'renamed';
        changed.delete(path);
        changed.set(path, renamed ? 'renamed' : 'written');
      }
      flushSoon();
    },
    (error) => {
      if (entryAt(root) === 'missing') reportGone();
      else endWith(error instanceof Error ? error : new Error(String(error)), []);
    },
  );
  return { unsubscribe: end };
}
