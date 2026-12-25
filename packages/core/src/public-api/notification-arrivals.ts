import * as z from 'zod';
import { classifyPublicApiError, publicApiRefusalSentRetryAfter } from './errors.ts';

export const ARRIVAL_PAGE_SIZE = 100;
export const ARRIVAL_PAGES_PER_READ = 10;
const LATE_COMMIT_WINDOW_MS = 5_000;

export interface ArrivalMark {
  readonly at: number;
  readonly ids: readonly string[];
}

export const ArrivalMarkSchema: z.ZodType<ArrivalMark> = z.object({
  at: z.number().int().nonnegative(),
  ids: z.array(z.string()),
});

const NOTHING_SEEN: ArrivalMark = { at: 0, ids: [] };

export interface ArrivalItem {
  readonly id: string;
  readonly updatedAt: string;
}

export interface ArrivalPageRequest {
  readonly unread: true;
  readonly limit: number;
  readonly cursor?: string;
  readonly includeTotalCount?: true;
}

export interface ArrivalPage<Item extends ArrivalItem> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
  readonly totalCount?: number;
}

export type ArrivalPageReader<Item extends ArrivalItem> = (
  request: ArrivalPageRequest,
) => Promise<ArrivalPage<Item>>;

export interface ArrivalsRead<Item extends ArrivalItem> {
  readonly mark: ArrivalMark;
  readonly items: readonly Item[];
  readonly overflowed: boolean;
}

class IncompatibleNotificationPageError extends TypeError {
  readonly code = 'incompatible_notification_page';

  constructor() {
    super('The unread list answered with an item that has no readable updatedAt.');
  }
}

function updatedAtOf(item: ArrivalItem): number {
  const at = Date.parse(item.updatedAt);
  if (!Number.isFinite(at)) throw new IncompatibleNotificationPageError();
  return at;
}

function readablePage<Item extends ArrivalItem>(
  page: ArrivalPage<Item>,
): readonly (readonly [Item, number])[] {
  return page.items.map((item) => [item, updatedAtOf(item)]);
}

function markBeforeFirstRead([newest]: readonly ArrivalItem[]): ArrivalMark {
  return newest === undefined
    ? NOTHING_SEEN
    : { at: updatedAtOf(newest) - LATE_COMMIT_WINDOW_MS, ids: [] };
}

function markAfter(newestFirst: readonly ArrivalItem[], previous: ArrivalMark): ArrivalMark {
  const [newest] = newestFirst;
  if (newest === undefined) return previous;
  const at = Math.max(previous.at, updatedAtOf(newest) - LATE_COMMIT_WINDOW_MS);
  const ids = newestFirst.filter((item) => updatedAtOf(item) >= at).map((item) => item.id);
  return at === previous.at ? { at, ids: [...new Set([...previous.ids, ...ids])] } : { at, ids };
}

export async function readArrivals<Item extends ArrivalItem>(
  list: ArrivalPageReader<Item>,
  previous: ArrivalMark | undefined,
  onUnreadCount?: (count: number) => void,
): Promise<ArrivalsRead<Item>> {
  const first = { unread: true, limit: ARRIVAL_PAGE_SIZE } as const;
  let page = onUnreadCount
    ? await list({ ...first, includeTotalCount: true }).catch((error: unknown) => {
        const { kind, status } = classifyPublicApiError(error);
        if (
          kind === 'aborted' ||
          status === 401 ||
          status === 403 ||
          status === 429 ||
          publicApiRefusalSentRetryAfter(error)
        )
          throw error;
        return list(first);
      })
    : await list(first);
  if (page.totalCount !== undefined) onUnreadCount?.(page.totalCount);
  const since = previous ?? markBeforeFirstRead(page.items);
  const newestSeen = since.at + LATE_COMMIT_WINDOW_MS;
  const seen = new Set(since.ids);
  const reached: Item[] = [];
  const arrived: Item[] = [];
  for (let read = 1; ; read += 1) {
    const timed = readablePage(page);
    const older = timed.findIndex(([, at]) => at < since.at);
    for (const [item, at] of older === -1 ? timed : timed.slice(0, older)) {
      reached.push(item);
      if (at > newestSeen || !seen.has(item.id)) arrived.push(item);
    }
    if (older !== -1 || page.nextCursor === null || read >= ARRIVAL_PAGES_PER_READ) {
      const mark = markAfter(reached, since);
      if (previous === undefined) return { mark, items: [], overflowed: false };
      return { mark, items: arrived, overflowed: arrived.length > ARRIVAL_PAGE_SIZE };
    }
    page = await list({ unread: true, limit: ARRIVAL_PAGE_SIZE, cursor: page.nextCursor });
  }
}
