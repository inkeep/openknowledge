import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TimelineDiffPane } from '@/components/TimelineDiffPane';
import { TimelineContent } from '@/components/TimelinePanel';
import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { readDocumentContent } from '@/lib/document-content-client';
import { getDocumentVersion } from '@/lib/document-versions-client';
import { LATE_COMMIT_WINDOW_MS, resetHistoryRestoresForTests } from '@/lib/history-restore';
import { closeTimelineDiff, useTimelineDiffView } from '@/lib/timeline-diff-store';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentContent,
  documentMetadataAnswer,
  listsDocumentVersions,
  readsDocumentVersion,
  restoredVersionOf,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock(import('@/lib/document-content-client'), { spy: true });
vi.mock(import('@/lib/document-versions-client'), { spy: true });
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

const NEWEST = 'a'.repeat(40);
const EARLIER = 'b'.repeat(40);
const CONTENT = new Map([
  [NEWEST, '# Notes\n\nNewest words.\n'],
  [EARLIER, '# Notes\n\nEarlier words.\n'],
]);

const PROBLEM = 'There was a problem restoring an earlier version.';
const CONFIRMED = 'Restored the earlier version.';

interface Rollback {
  readonly signal: AbortSignal | null;
  readonly answer: PromiseWithResolvers<Response>;
}

let rollbacks: Rollback[];
let pageAnswers: Array<() => Promise<Response>>;
let pageReads: number;

function pageHolds(version: string): () => Promise<Response> {
  return async () => Response.json(documentContent('notes.md', CONTENT.get(version)));
}

function pageNeverAnswers(): Promise<Response> {
  return new Promise(() => {});
}

function pageUnreadable(): Promise<Response> {
  return Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 }));
}

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const route = brainApiRoute(input);
  const metadata = documentMetadataAnswer(input);
  if (metadata !== null) return Promise.resolve(metadata);
  if (listsDocumentVersions(input))
    return Promise.resolve(
      Response.json({
        items: [editEntry(NEWEST, 'Ada'), editEntry(EARLIER, 'Bea')],
        nextCursor: null,
      }),
    );
  const version = readsDocumentVersion(input);
  if (version !== null)
    return Promise.resolve(
      Response.json({ version, content: CONTENT.get(version), createdAt: '2026-04-17T00:00:00Z' }),
    );
  if (route === 'documents/content') {
    pageReads += 1;
    const next = pageAnswers.shift() ?? pageHolds(NEWEST);
    return next();
  }
  if (restoredVersionOf(input) !== null) {
    const rollback: Rollback = {
      signal: init?.signal ?? null,
      answer: Promise.withResolvers<Response>(),
    };
    rollback.signal?.addEventListener('abort', () =>
      rollback.answer.reject(new DOMException('The operation was aborted.', 'AbortError')),
    );
    rollbacks.push(rollback);
    return rollback.answer.promise;
  }
  return Promise.resolve(new Response(null, { status: 404 }));
}

function Timeline() {
  const view = useTimelineDiffView();
  return (
    <>
      <TimelineContent documentPath="notes.md" onScreen />
      <div className="relative h-64">{view === null ? null : <TimelineDiffPane view={view} />}</div>
    </>
  );
}

function renderTimeline() {
  return renderWithI18n(
    <>
      <div className="h-[32rem]">
        <Timeline />
      </div>
      <BaseToaster />
    </>,
  );
}

type RestorePlace = 'the list' | 'the open version';

const RESTORE_IN = {
  'the list': 'timeline-entry-restore',
  'the open version': 'timeline-diff-restore',
} as const satisfies Record<RestorePlace, string>;

async function confirmRestoreFrom(place: RestorePlace): Promise<HTMLElement> {
  renderTimeline();
  const [, earlier] = await screen.findAllByTestId('timeline-entry-open');
  if (place === 'the open version') await userEvent.click(earlier);
  const restores = await screen.findAllByTestId(RESTORE_IN[place]);
  await userEvent.click(restores[restores.length - 1]);
  const dialog = await screen.findByRole('dialog', { name: 'Restore to this version?' });
  await userEvent.click(within(dialog).getByTestId(`${RESTORE_IN[place]}-confirm`));
  await waitFor(() => expect(rollbacks).toHaveLength(1));
  return dialog;
}

function confirmEarlierRestore(): Promise<HTMLElement> {
  return confirmRestoreFrom('the list');
}

function restoreNotice(): HTMLElement {
  return screen.getByTestId('timeline-restore-unsettled');
}

function noticeStatus(): string {
  return within(restoreNotice()).getByRole('status').textContent ?? '';
}

function toastTitles(): string[] {
  return shownNotices().map((shown) => shown.title ?? '');
}

const GATEWAY_TIMEOUT = () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout');

const NOT_APPLIED = "The page doesn't match that version. Restore it again if you still need it.";
const CHECK_FAILED =
  "Couldn't check the page. The earlier restore may still have landed, so look at the page before you restore again.";
const BLOCKED = 'Restore is paused until the earlier restore of this page is checked.';
const BLOCKED_UNTIL_YOU_ACT =
  'Restore is paused. Use Try again or Dismiss in the Timeline notice for the earlier restore.';
const CANCELLED = 'You cancelled the restore after it was sent.';

function restoreButtons(): HTMLElement[] {
  return screen.getAllByTestId('timeline-entry-restore');
}

function expectRestoreBlocked(blocked: boolean) {
  for (const restore of restoreButtons())
    expect(restore.getAttribute('aria-disabled')).toBe(blocked ? 'true' : null);
}

async function passTime(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function pageCheckAnswered(check: number): Promise<void> {
  await waitFor(() => expect(pageReads).toBe(check));
  await waitFor(() => {
    for (const read of [getDocumentVersion, readDocumentContent]) {
      const { settledResults } = vi.mocked(read).mock;
      expect(settledResults).toHaveLength(check);
      expect(settledResults[check - 1]?.type).not.toBe('incomplete');
    }
  });
}

function timelineHeading(): HTMLElement {
  return screen.getByRole('heading', { name: 'Timeline' });
}

beforeEach(() => {
  rollbacks = [];
  pageAnswers = [];
  pageReads = 0;
  vi.stubGlobal('fetch', answer);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  closeTimelineDiff();
  resetHistoryRestoresForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a Timeline restore whose answer was lost after it was sent', () => {
  test('keeps checking while the restore could still land, then says the page does not match and allows restoring again', async () => {
    pageAnswers.push(pageHolds(NEWEST), pageHolds(NEWEST));
    const dialog = await confirmEarlierRestore();

    rollbacks[0].answer.reject(new TypeError('Failed to fetch'));

    await pageCheckAnswered(1);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await passTime(0);
    expect(noticeStatus()).toContain('Checking the page…');
    expect(noticeStatus()).toContain(PROBLEM);
    expectRestoreBlocked(true);

    await passTime(LATE_COMMIT_WINDOW_MS);

    await pageCheckAnswered(2);
    await waitFor(() => expect(noticeStatus()).toContain(NOT_APPLIED));
    expect(pageReads).toBe(2);
    expect(toastTitles()).toEqual([]);
    expectRestoreBlocked(false);

    await userEvent.click(within(restoreNotice()).getByRole('button', { name: 'Dismiss' }));

    expect(noticeStatus()).toBe('');
    expectRestoreBlocked(false);
  });

  test.for([
    { place: 'the list', dismissal: 'Cancel' },
    { place: 'the list', dismissal: 'Escape' },
    { place: 'the open version', dismissal: 'Cancel' },
    { place: 'the open version', dismissal: 'Escape' },
  ] as const)(
    '$dismissal after confirming it from $place ends the request, checks the page and reads as your cancel, not as a problem',
    async ({ place, dismissal }) => {
      pageAnswers.push(pageHolds(NEWEST), pageHolds(NEWEST));
      const dialog = await confirmRestoreFrom(place);

      if (dismissal === 'Cancel')
        await userEvent.click(within(dialog).getByTestId(`${RESTORE_IN[place]}-cancel`));
      else await userEvent.keyboard('{Escape}');

      expect(rollbacks[0].signal?.aborted).toBe(true);
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      await pageCheckAnswered(1);
      await passTime(LATE_COMMIT_WINDOW_MS);

      await pageCheckAnswered(2);
      await waitFor(() => expect(noticeStatus()).toContain(NOT_APPLIED));
      expect(noticeStatus()).toContain(CANCELLED);
      expect(noticeStatus()).not.toContain(PROBLEM);
      expect(screen.queryAllByTestId('timeline-diff-pane')).toHaveLength(
        place === 'the open version' ? 1 : 0,
      );
      for (const restore of screen.getAllByTestId(RESTORE_IN[place]))
        expect(restore).not.toHaveAttribute('aria-disabled', 'true');
      expect(rollbacks).toHaveLength(1);
    },
  );

  test('when the Timeline closes while the restore is being sent, it reads as a lost answer, not as your cancel', async () => {
    pageAnswers.push(pageNeverAnswers);
    const { unmount } = renderTimeline();
    const restores = await screen.findAllByTestId('timeline-entry-restore');
    await userEvent.click(restores[1]);
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByTestId('timeline-entry-restore-confirm'),
    );
    await waitFor(() => expect(rollbacks).toHaveLength(1));

    unmount();

    expect(rollbacks[0].signal?.aborted).toBe(true);
    await waitFor(() => expect(pageReads).toBe(1));
    renderTimeline();
    await waitFor(() => expect(noticeStatus()).toContain('Checking the page…'));
    expect(noticeStatus()).toContain(PROBLEM);
    expect(noticeStatus()).not.toContain(CANCELLED);
  });
});

describe('a Timeline restore the gateway could not confirm', () => {
  test('from the diff pane closes the diff, keeps a notice in the Timeline, says why Restore is paused, and sends no second restore', async () => {
    const pageRead = Promise.withResolvers<Response>();
    pageAnswers.push(() => pageRead.promise);
    renderTimeline();
    const rows = await screen.findAllByTestId('timeline-entry-open');
    await userEvent.click(rows[0]);
    await userEvent.click(await screen.findByTestId('timeline-diff-restore'));
    await waitFor(() => expect(rollbacks).toHaveLength(1));

    rollbacks[0].answer.resolve(GATEWAY_TIMEOUT());

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    await waitFor(() => expect(noticeStatus()).toContain('Checking the page…'));
    expect(noticeStatus()).toContain(PROBLEM);
    expect(toastTitles()).toEqual([]);
    expectRestoreBlocked(true);
    expect(restoreButtons()[0].getAttribute('aria-description')).toBe(BLOCKED);
    await userEvent.click(restoreButtons()[0], { force: true });
    await userEvent.click(rows[1]);
    const diffRestore = await screen.findByTestId('timeline-diff-restore');
    expect(diffRestore.getAttribute('aria-disabled')).toBe('true');
    const reason = screen.getByTestId('timeline-diff-restore-blocked');
    expect(reason.textContent).toBe(BLOCKED);
    expect(diffRestore.getAttribute('aria-describedby')).toBe(reason.id);
    await userEvent.click(diffRestore, { force: true });
    await passTime(0);
    expect(rollbacks).toHaveLength(1);

    pageRead.resolve(Response.json(documentContent('notes.md', CONTENT.get(NEWEST))));

    await waitFor(() => expect(toastTitles()).toEqual([CONFIRMED]));
    await waitFor(() => expect(restoreButtons()[0].getAttribute('aria-disabled')).toBeNull());
  });

  test('when the page cannot be checked, keeps focus on Try again while it checks again, then hands focus to the Timeline', async () => {
    const secondRead = Promise.withResolvers<Response>();
    pageAnswers.push(pageUnreadable, () => secondRead.promise);
    await confirmEarlierRestore();

    rollbacks[0].answer.resolve(GATEWAY_TIMEOUT());

    await waitFor(() => expect(noticeStatus()).toContain(CHECK_FAILED));
    expectRestoreBlocked(true);
    const tryAgain = within(restoreNotice()).getByRole('button', { name: 'Try again' });

    await userEvent.click(tryAgain);

    await waitFor(() => expect(noticeStatus()).toContain('Checking the page…'));
    expect(tryAgain.isConnected).toBe(true);
    expect(tryAgain.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(tryAgain);

    secondRead.resolve(Response.json(documentContent('notes.md', CONTENT.get(EARLIER))));

    await waitFor(() => expect(toastTitles()).toEqual([CONFIRMED]));
    expect(document.activeElement).toBe(timelineHeading());
    expect(pageReads).toBe(2);
    expect(rollbacks).toHaveLength(1);
  });

  test('a check that tries again and finds the page does not match hands focus to Dismiss, which releases the page', async () => {
    pageAnswers.push(pageUnreadable, pageHolds(NEWEST), pageHolds(NEWEST));
    await confirmEarlierRestore();
    rollbacks[0].answer.resolve(GATEWAY_TIMEOUT());
    await waitFor(() => expect(noticeStatus()).toContain(CHECK_FAILED));

    await userEvent.click(within(restoreNotice()).getByRole('button', { name: 'Try again' }));
    await pageCheckAnswered(2);
    await passTime(LATE_COMMIT_WINDOW_MS);

    await pageCheckAnswered(3);
    await waitFor(() => expect(noticeStatus()).toContain(NOT_APPLIED));
    const dismiss = within(restoreNotice()).getByRole('button', { name: 'Dismiss' });
    expect(within(restoreNotice()).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(dismiss));

    await userEvent.click(dismiss);

    expect(noticeStatus()).toBe('');
    expectRestoreBlocked(false);
    expect(document.activeElement).toBe(timelineHeading());
  });

  test('a page that cannot be checked holds Restore in the list and in the diff until Dismiss, and both say so', async () => {
    pageAnswers.push(pageUnreadable);
    await confirmEarlierRestore();

    rollbacks[0].answer.resolve(GATEWAY_TIMEOUT());

    await waitFor(() => expect(noticeStatus()).toContain(CHECK_FAILED));
    expectRestoreBlocked(true);
    expect(restoreButtons()[0].getAttribute('aria-description')).toBe(BLOCKED_UNTIL_YOU_ACT);
    await userEvent.click((await screen.findAllByTestId('timeline-entry-open'))[1]);
    const reason = await screen.findByTestId('timeline-diff-restore-blocked');
    expect(reason.textContent).toBe(BLOCKED_UNTIL_YOU_ACT);

    await userEvent.click(within(restoreNotice()).getByRole('button', { name: 'Dismiss' }));

    expect(noticeStatus()).toBe('');
    expect(screen.queryByTestId('timeline-diff-restore-blocked')).toBeNull();
    expect(screen.getByTestId('timeline-diff-restore')).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expectRestoreBlocked(false);
    expect(document.activeElement).toBe(timelineHeading());
  });

  test.each([
    {
      name: 'a server error',
      answer: () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal Server Error'),
    },
    {
      name: 'a gateway page instead of an answer',
      answer: () => new Response('<html>gateway</html>', { status: 502 }),
    },
  ])(
    '$name may have restored the page, so it is checked rather than reported as failed',
    async ({ answer }) => {
      pageAnswers.push(pageHolds(EARLIER));
      await confirmEarlierRestore();

      rollbacks[0].answer.resolve(answer());

      await waitFor(() => expect(toastTitles()).toEqual([CONFIRMED]));
      expect(pageReads).toBe(1);
    },
  );
});

describe('a Timeline restore that did not happen', () => {
  const refused = (rollback: Rollback) =>
    rollback.answer.resolve(
      publicApiError(409, 'CONCURRENT_OVERWRITE_REFUSED', 'Open the page first.'),
    );
  const neverSent = (rollback: Rollback) =>
    rollback.answer.reject(publicApiCallNotSent(new Error('the app is not connected')));

  test.for([
    {
      fate: 'the server refused',
      place: 'the list',
      settle: refused,
      notice: { title: 'Restore failed', description: 'Open the page first.' },
    },
    {
      fate: 'that never left the device',
      place: 'the list',
      settle: neverSent,
      notice: { title: 'Restore failed — document unchanged', description: null },
    },
    {
      fate: 'that never left the device',
      place: 'the open version',
      settle: neverSent,
      notice: { title: 'Restore failed — document unchanged', description: null },
    },
  ] as const)(
    'one $fate says so, with the box opened from $place kept open to try again',
    async ({ place, settle, notice }) => {
      const dialog = await confirmRestoreFrom(place);

      settle(rollbacks[0]);

      await waitFor(() => expect(shownNotices()).toEqual([{ type: 'error', ...notice }]));
      await waitFor(() =>
        expect(within(dialog).getByTestId(`${RESTORE_IN[place]}-confirm`)).not.toHaveAttribute(
          'aria-disabled',
          'true',
        ),
      );
      expect(dialog.hasAttribute('data-closed')).toBe(false);
      expect(pageReads).toBe(0);
    },
  );
});
