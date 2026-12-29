import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { contributor, editEntry } from '@/components/timeline-fixtures.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import { closeTimelineDiff, useTimelineDiffView } from '@/lib/timeline-diff-store';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  documentVersionsRequest,
  listsDocumentVersions,
  restoredVersionOf,
  versionRestoredAnswer,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { reduceMotionInThisFile } from '../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineContent } = await import('./TimelinePanel');
await import('@inkeep/openknowledge-core/local-api');

reduceMotionInThisFile();

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  globalThis.fetch = originalFetch;
  closeTimelineDiff();
  cleanup();
  setBrowserBrainId(null);
  queryClient.clear();
});

function mockHistory(entries: TimelineEntry[]) {
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return Promise.resolve(metadata);
    if (listsDocumentVersions(input)) {
      return Promise.resolve(
        new Response(JSON.stringify({ items: entries, nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as never;
}

function renderTimeline() {
  return renderWithI18n(<TimelineContent documentPath="notes.md" onScreen />);
}

describe('TimelineContent summaries', () => {
  test('expands explicit summaries in submission order', async () => {
    mockHistory([
      {
        ...editEntry('a'.repeat(40), 'Alice'),
        summaries: ['Added introduction', 'Fixed typo', 'Updated links'],
      },
    ]);
    renderTimeline();

    expect(await screen.findByText('Added introduction')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '• Added introduction',
      '• Fixed typo',
      '• Updated links',
    ]);
  });
});

describe('TimelineContent — recorded edits', () => {
  test('a rename period names the page it was renamed from and to, and an edit period names none', async () => {
    mockHistory([
      { ...editEntry('a'.repeat(40), 'Alice'), rename: { from: 'notes/old', to: 'notes/new' } },
      {
        ...editEntry('c'.repeat(40), 'Carla'),
        rename: { from: 'Trips/München.md', to: 'Archive/Trips/München.md' },
      },
      editEntry('b'.repeat(40), 'Bob'),
    ]);

    renderTimeline();

    await waitFor(() => expect(screen.getAllByTestId('timeline-entry')).toHaveLength(3));
    const [renamed, moved, edited] = screen.getAllByTestId('timeline-entry');
    expect(within(renamed).getByText('Alice')).toBeTruthy();
    expect(within(renamed).getByText('Renamed old → new')).toBeTruthy();
    expect(within(moved).getByText('Moved Trips/ → Archive/Trips/')).toBeTruthy();
    expect(within(edited).getByText('Bob')).toBeTruthy();
    expect(within(edited).queryByText(/^Renamed /)).toBeNull();
  });

  test('a change made on disk reads as an outside change beside the person, in its row and in its diff', async () => {
    mockHistory([
      {
        ...editEntry('a'.repeat(40), 'unused'),
        contributors: [{ ...contributor('alice', 'Alice'), source: 'synced_folder' }],
      },
    ]);

    renderTimeline();
    const row = await screen.findByTestId('timeline-entry');
    expect(
      within(row)
        .getAllByTestId('timeline-entry-contributor-name')
        .map((name) => name.textContent),
    ).toEqual(['Outside change', 'Alice']);

    fireEvent.click(within(row).getByTestId('timeline-entry-open'));

    const { result } = renderHook(() => useTimelineDiffView());
    expect(result.current?.authorLabel).toBe('Outside change, Alice');
  });
});

describe('TimelineContent — restoring an earlier version', () => {
  test('restoring an earlier version (with later edits) confirms, Cancel changes nothing, and confirming restores that version though another arrived meanwhile', async () => {
    const earlierVersion = 'c'.repeat(40);
    const rollbackBodies: unknown[] = [];
    const items = [editEntry('a'.repeat(40), 'Alice'), editEntry(earlierVersion, 'Bob')];
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      if (listsDocumentVersions(input)) {
        return Promise.resolve(Response.json({ nextCursor: null, items }));
      }
      const restored = restoredVersionOf(input);
      if (restored !== null) {
        rollbackBodies.push(restored);
        return Promise.resolve(versionRestoredAnswer(restored.documentPath));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as never;

    renderTimeline();
    await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());

    fireEvent.click(screen.getAllByTestId('timeline-entry-restore')[1]);
    fireEvent.click(await screen.findByTestId('timeline-entry-restore-cancel'));
    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull());
    expect(rollbackBodies).toHaveLength(0);

    fireEvent.click(screen.getAllByTestId('timeline-entry-restore')[1]);
    const confirm = await screen.findByTestId('timeline-entry-restore-confirm');
    expect(rollbackBodies).toHaveLength(0);
    items.unshift(editEntry('d'.repeat(40), 'Dana'));
    await act(() => queryClient.refetchQueries());
    await screen.findByText('Dana');

    fireEvent.click(confirm);

    await waitFor(() => expect(rollbackBodies).toHaveLength(1));
    expect(rollbackBodies[0]).toEqual({ documentPath: 'notes.md', version: earlierVersion });
  });
});

describe('TimelineContent — rows and states', () => {
  test('a skill opened after a page whose history failed shows the empty state, and its history is never asked for', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 }))) as never;
    const { rerender } = renderTimeline();
    expect(queryClient.isFetching()).toBe(1);
    await waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());
    expect(screen.queryByText('No history yet')).toBeNull();

    rerender(<TimelineContent documentPath="__skill__/global/daily-standup" onScreen />);

    expect(queryClient.isFetching()).toBe(0);
    expect(screen.getByText('No history yet')).toBeTruthy();
    expect(screen.queryByText('History unavailable')).toBeNull();
  });
});

describe('TimelineContent — the history poll', () => {
  test.each([
    { status: 503, code: 'SERVICE_UNAVAILABLE' },
    { status: 403, code: 'FORBIDDEN' },
  ])(
    'a first load answered $status is read again more slowly, and stays stated while that read is in flight, until one succeeds',
    async ({ status, code }) => {
      vi.useFakeTimers();
      try {
        const pending: Array<(response: Response) => void> = [];
        let reads = 0;
        globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
          const metadata = documentMetadataAnswer(input);
          if (metadata !== null) return Promise.resolve(metadata);
          if (!listsDocumentVersions(input))
            return Promise.resolve(new Response(null, { status: 404 }));
          reads += 1;
          if (reads === 1) return Promise.resolve(publicApiError(status, code, 'Not read'));
          return new Promise<Response>((resolve) => pending.push(resolve));
        }) as never;

        renderTimeline();
        await vi.waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());

        await act(() => vi.advanceTimersByTimeAsync(15_000));
        expect(queryClient.isFetching()).toBe(0);
        await act(() => vi.advanceTimersByTimeAsync(5_000));
        expect(queryClient.isFetching()).toBe(1);
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        expect(screen.getByText('History unavailable')).toBeTruthy();
        expect(screen.queryByText('Loading timeline history')).toBeNull();

        pending[0](
          Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }),
        );
        await vi.waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
        expect(screen.queryByText('History unavailable')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('a collapsed panel loads its history once and polls again only once it is shown', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        reads += 1;
        return reads === 1
          ? Promise.resolve(
              Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }),
            )
          : new Promise<Response>(() => {});
      }) as never;
      const panel = (onScreen: boolean) => (
        <TimelineContent documentPath="notes.md" onScreen={onScreen} />
      );

      const { rerender } = renderWithI18n(panel(false));
      await vi.waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(queryClient.isFetching()).toBe(0);

      rerender(panel(true));
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(queryClient.isFetching()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TimelineContent — a listed history that can no longer be read', () => {
  const EARLIER = 'c'.repeat(40);
  const listed = () =>
    Response.json({
      items: [editEntry('a'.repeat(40), 'Alice'), editEntry(EARLIER, 'Bob')],
      nextCursor: 'older-page',
    });
  const olderPage = () =>
    Response.json({ items: [editEntry('d'.repeat(40), 'Cleo')], nextCursor: 'still-older' });
  const unavailable = () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  const originalUrl = location.href;
  let listAnswer: () => Response | Promise<Response>;
  let restores: { readonly signal: AbortSignal; readonly answer: (response: Response) => void }[];

  beforeEach(() => {
    listAnswer = listed;
    restores = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      const asked = documentVersionsRequest(input);
      if (asked?.kind === 'list')
        return Promise.resolve(asked.query.has('cursor') ? olderPage() : listAnswer());
      if (asked?.kind !== 'restore') return Promise.resolve(new Response(null, { status: 404 }));
      const { promise, resolve } = Promise.withResolvers<Response>();
      restores.push({ signal: new Request(input, init).signal, answer: resolve });
      return promise;
    }) as never;
  });

  afterEach(() => window.history.replaceState(null, '', originalUrl));

  async function refreshAnswers(answer: () => Response | Promise<Response>): Promise<void> {
    listAnswer = answer;
    await act(() => queryClient.refetchQueries());
  }

  const versionRows = () => screen.queryAllByTestId('timeline-entry-open');

  test('an unreadable first page tells a browser user to reload', async () => {
    listAnswer = () => Response.json({ nextCursor: null });

    renderTimeline();

    expect(await screen.findByText(/Reload the page to get the latest version/)).toBeTruthy();
  });

  test.each([
    { failure: 'answers 503', answer: unavailable, copy: 'History unavailable' },
    {
      failure: 'answers 500',
      answer: () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal error'),
      copy: 'History unavailable',
    },
    {
      failure: 'cannot reach the cloud',
      answer: () => Promise.reject(new TypeError('Failed to fetch')),
      copy: 'Not available offline. This will load when you reconnect.',
    },
  ])(
    'a refresh that $failure keeps the versions, an open restore box and a restore on its way, and says so until one succeeds',
    async ({ answer, copy }) => {
      const brainId = '0195ca00-0000-7000-8000-000000000001';
      window.history.replaceState(null, '', `/projects/${brainId}/`);
      setBrowserBrainId(brainId);
      bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
      publishListedDocuments(['notes.md']);
      renderTimeline();
      await waitFor(() => expect(versionRows()).toHaveLength(2));
      fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
      await waitFor(() => expect(versionRows()).toHaveLength(3));
      fireEvent.click(screen.getAllByTestId('timeline-entry-restore')[1]);
      const confirm = await screen.findByTestId('timeline-entry-restore-confirm');

      await refreshAnswers(answer);
      const said = await screen.findByText(copy);
      const hidden = '[aria-hidden="true"]';
      expect(versionRows()[0].closest(hidden)).not.toBeNull();
      expect(said.closest(hidden)).toBeNull();
      expect(said.closest('[aria-live="polite"]')).not.toBeNull();
      expect(versionRows()).toHaveLength(3);
      expect(screen.getByRole('button', { name: 'Show older', hidden: true })).toBeTruthy();
      await refreshAnswers(listed);
      await waitFor(() => expect(screen.queryByText(copy)).toBeNull());

      fireEvent.click(confirm);
      await waitFor(() => expect(restores).toHaveLength(1));
      await refreshAnswers(answer);
      await screen.findByText(copy);
      expect(restores[0].signal.aborted).toBe(false);

      restores[0].answer(versionRestoredAnswer('notes.md'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await refreshAnswers(listed);
      await waitFor(() => expect(screen.queryByText(copy)).toBeNull());
      expect(versionRows()).toHaveLength(3);
    },
  );

  test.each([
    ['refuses the reader', () => publicApiError(403, 'FORBIDDEN', 'Access denied')],
    ['no longer knows the sign-in', () => publicApiError(401, 'UNAUTHORIZED', 'Sign in again')],
    [
      'has no such brain for the reader',
      () => publicApiError(404, 'NOT_FOUND', 'Brain not found', { resource: 'brain' }),
    ],
  ])(
    'once the server %s, the versions and an open one leave the screen, and only a read that succeeds brings the versions back',
    async (_, refusal) => {
      const { result: opened } = renderHook(() => useTimelineDiffView());
      renderTimeline();
      await waitFor(() => expect(versionRows()).toHaveLength(2));
      fireEvent.click(versionRows()[1]);

      await refreshAnswers(unavailable);
      expect(await screen.findByText('History unavailable')).toBeTruthy();
      expect(opened.current?.version).toBe(EARLIER);

      await refreshAnswers(refusal);
      await waitFor(() => expect(versionRows()).toEqual([]));
      expect(screen.getByText('History unavailable')).toBeTruthy();
      expect(opened.current).toBeNull();

      await refreshAnswers(unavailable);
      expect(screen.getByText('History unavailable')).toBeTruthy();
      expect(versionRows()).toEqual([]);

      await refreshAnswers(listed);
      await waitFor(() => expect(versionRows()).toHaveLength(2));
      expect(screen.queryByText('History unavailable')).toBeNull();
    },
  );
});

describe('TimelineContent for a page not yet on the server', () => {
  const PAGE_NOT_ON_SERVER = () =>
    publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' });

  function watchForText(text: string): { seen: () => boolean; stop: () => void } {
    let seen = document.body.textContent?.includes(text) ?? false;
    const observer = new MutationObserver(() => {
      if (document.body.textContent?.includes(text)) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return { seen: () => seen, stop: () => observer.disconnect() };
  }

  test('reads No history yet while the server has no such page, then shows its entries once it does', async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unavailable = watchForText('History unavailable');
    try {
      let reads = 0;
      globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        if (!listsDocumentVersions(input))
          return Promise.resolve(new Response(null, { status: 404 }));
        reads += 1;
        return Promise.resolve(
          reads === 1
            ? PAGE_NOT_ON_SERVER()
            : Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }),
        );
      }) as never;

      renderTimeline();
      await vi.waitFor(() => expect(screen.getByText('No history yet')).toBeTruthy());
      expect(reads).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await vi.waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
      expect(reads).toBe(2);
      expect(screen.queryByText('No history yet')).toBeNull();
      expect(unavailable.seen()).toBe(false);
      expect(
        logged.mock.calls.some((args) =>
          String(args[0]).includes('"event":"ok-timeline-history-request-failed"'),
        ),
      ).toBe(false);
    } finally {
      unavailable.stop();
      logged.mockRestore();
      vi.useRealTimers();
    }
  });

  test.for([
    {
      missing: 'the brain',
      answer: () => publicApiError(404, 'NOT_FOUND', 'Brain not found', { resource: 'brain' }),
    },
    { missing: 'the route', answer: () => new Response(null, { status: 404 }) },
  ])(
    'a server without $missing reads History unavailable, not No history yet',
    async ({ answer }) => {
      globalThis.fetch = vi.fn(() => Promise.resolve(answer())) as never;

      renderTimeline();

      await waitFor(() => expect(screen.getByText('History unavailable')).toBeTruthy());
      expect(screen.queryByText('No history yet')).toBeNull();
    },
  );
});
