import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock(import('@/lib/document-versions-client'), { spy: true });

import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { listOlderDocumentVersions } from '@/lib/document-versions-client';
import { closeTimelineDiff } from '@/lib/timeline-diff-store';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  documentVersionsRequest,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineContent } = await import('./TimelinePanel');

const PAGE_SIZE = 4;

function historyOf(prefix: string, count: number): TimelineEntry[] {
  return Array.from({ length: count }, (_, index) =>
    editEntry(`${prefix}${index.toString(16).padStart(39, '0')}`, `${prefix} ${index}`),
  );
}

const NOTES = historyOf('a', 10);

let originalFetch: typeof globalThis.fetch;
let histories: Map<string, TimelineEntry[]>;
let olderPageAnswer: () => Response | Promise<Response> | null;
let heldOlderPages: Map<string, PromiseWithResolvers<void>>;
let emptyLastPage: Set<string>;
const originalLocation = `${location.pathname}${location.search}${location.hash}`;

function historyPage(documentPath: string, query: URLSearchParams): Response {
  const history = histories.get(documentPath) ?? [];
  const cursor = query.get('cursor');
  const limit = Math.min(PAGE_SIZE, Number(query.get('limit')));
  const start =
    cursor === null ? 0 : history.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
  const items = history.slice(start, start + limit);
  const last = items.at(-1);
  const more = emptyLastPage.has(documentPath)
    ? start + limit <= history.length
    : start + limit < history.length;
  return Response.json({
    items,
    nextCursor: more && last !== undefined ? `before-${last.version}` : null,
  });
}

function holdOlderPagesOf(documentPath: string): () => void {
  const held = Promise.withResolvers<void>();
  heldOlderPages.set(documentPath, held);
  return () => {
    heldOlderPages.delete(documentPath);
    held.resolve();
  };
}

async function settleOlderPageOf(documentPath: string, release: () => void): Promise<void> {
  const { calls, results } = vi.mocked(listOlderDocumentVersions).mock;
  const index = calls.findLastIndex(([requested]) => requested === documentPath);
  const answered = results[index]?.value;
  expect(answered).toBeInstanceOf(Promise);
  await act(async () => {
    release();
    await Promise.resolve(answered).catch(() => {});
  });
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  olderPageAnswer = () => null;
  histories = new Map([['notes.md', NOTES]]);
  heldOlderPages = new Map();
  emptyLastPage = new Set();
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return metadata;
    const request = documentVersionsRequest(input);
    if (request?.kind !== 'list') return new Response(null, { status: 404 });
    const { documentPath, query } = request;
    if (query.get('cursor') === null) return historyPage(documentPath, query);
    await heldOlderPages.get(documentPath)?.promise;
    return olderPageAnswer() ?? historyPage(documentPath, query);
  }) as never;
  publishListedDocuments(['notes.md', 'other.md']);
});

afterEach(() => {
  for (const held of heldOlderPages.values()) held.resolve();
  globalThis.fetch = originalFetch;
  closeTimelineDiff();
  cleanup();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
  queryClient.clear();
});

function timeline(documentPath: string) {
  return <TimelineContent documentPath={documentPath} onScreen />;
}

function rowOf(version: string | undefined): HTMLElement | undefined {
  return screen
    .getAllByTestId('timeline-entry-open')
    .find((row) => row.dataset.timelineEntryVersion === version);
}

function renderingFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      if (remaining === 0) resolve();
      else requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });
}

function showOlder(): HTMLElement {
  return screen.getByRole('button', { name: 'Show older' });
}

function status(): HTMLElement {
  return screen.getByTestId('timeline-show-older-status');
}

async function newestVersionArrives(author: string): Promise<void> {
  const history = histories.get('notes.md') ?? [];
  histories.set('notes.md', [editEntry(`f${history.length}`, author), ...history]);
  await act(() => queryClient.refetchQueries());
  await screen.findByText(author);
}

test('Show older follows each continuation to the oldest version, keeping focus on the trigger until the last page', async () => {
  const { container: pane } = renderWithI18n(timeline('notes.md'));
  Object.assign(pane.style, { position: 'relative', height: '12rem', overflow: 'hidden' });
  await screen.findByText('a 3');
  expect(screen.queryByText('a 4')).toBeNull();

  await userEvent.click(showOlder());
  await screen.findByText('a 7');
  expect(screen.queryByText('a 8')).toBeNull();
  await waitFor(() => expect(status().textContent).toBe('4 older versions loaded'));
  await renderingFrames(3);
  expect(document.activeElement).toBe(showOlder());

  await userEvent.click(showOlder());
  await screen.findByText('a 9');
  expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(NOTES.length);
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(rowOf(NOTES[8]?.version)));
  expect(screen.getAllByRole('status')).toContain(status());
  expect(status().textContent).toBe('2 older versions loaded No earlier versions.');
  expect(pane.scrollHeight, 'older versions scroll inside the Timeline list').toBe(
    pane.clientHeight,
  );
});

test('a list that ends above an earlier version does not say there are none', async () => {
  const oldest = { ...editEntry('b'.repeat(40), 'a 4'), previousVersion: 'c'.repeat(40) };
  histories.set('notes.md', [...NOTES.slice(0, PAGE_SIZE), oldest]);
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');

  await userEvent.click(showOlder());

  await screen.findByText('a 4');
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  await waitFor(() => expect(status().textContent).toBe('1 older version loaded'));
});

test('a last page that adds no versions moves focus to the last version listed', async () => {
  histories.set('notes.md', NOTES.slice(0, 2 * PAGE_SIZE));
  emptyLastPage.add('notes.md');
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');
  await userEvent.click(showOlder());
  await screen.findByText('a 7');

  await userEvent.click(showOlder());

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(rowOf(NOTES[7]?.version)));
});

test('a last page that arrives after the reader moved focus elsewhere leaves focus where it is', async () => {
  histories.set('notes.md', NOTES.slice(0, 6));
  const release = holdOlderPagesOf('notes.md');
  renderWithI18n(
    <>
      <input aria-label="Editor stand-in" />
      {timeline('notes.md')}
    </>,
  );
  await screen.findByText('a 3');
  await userEvent.click(showOlder());
  const elsewhere = screen.getByRole('textbox', { name: 'Editor stand-in' });
  await userEvent.click(elsewhere);

  await settleOlderPageOf('notes.md', release);

  expect(screen.getByText('a 5')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  expect(document.activeElement).toBe(elsewhere);
});

test('another document shows none of the versions of the one the reader left, not even an older page still on its way', async () => {
  histories.set('other.md', historyOf('c', 6));
  const releaseNotes = holdOlderPagesOf('notes.md');
  const { rerender } = renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');
  await userEvent.click(showOlder());

  rerender(timeline('other.md'));
  expect(screen.queryByText('a 3')).toBeNull();
  await screen.findByText('c 3');
  await userEvent.click(showOlder());
  await screen.findByText('c 5');

  await settleOlderPageOf('notes.md', releaseNotes);

  expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(6);
  expect(screen.getByText('c 5')).toBeTruthy();
  expect(screen.queryByText('a 4')).toBeNull();
});

test('a request still loading when the panel is hidden and shown again still lands', async () => {
  const release = holdOlderPagesOf('notes.md');
  const inActivity = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>{timeline('notes.md')}</Activity>
  );
  const { rerender } = renderWithI18n(inActivity('visible'));
  await screen.findByText('a 3');
  await userEvent.click(showOlder());

  rerender(inActivity('hidden'));
  rerender(inActivity('visible'));
  await settleOlderPageOf('notes.md', release);

  expect(await screen.findByText('a 7')).toBeTruthy();
  expect(showOlder().getAttribute('aria-disabled')).toBeNull();
});

test('versions that arrive while an older page loads and after it has landed join the list, and Show older keeps focus', async () => {
  const release = holdOlderPagesOf('notes.md');
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');
  await userEvent.click(showOlder());

  await newestVersionArrives('an edit while it loads');
  expect(document.activeElement).toBe(showOlder());
  await settleOlderPageOf('notes.md', release);
  expect(screen.getByText('a 7')).toBeTruthy();

  await newestVersionArrives('an edit after it landed');
  expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(2 + 2 * PAGE_SIZE);
  expect(screen.getByText('a 7')).toBeTruthy();
  expect(document.activeElement).toBe(showOlder());
});

test('an older page asked for while newer versions keep arriving stays announced as loading, then as refused, and can be asked for again', async () => {
  const release = holdOlderPagesOf('notes.md');
  olderPageAnswer = () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');
  await userEvent.click(showOlder());

  await newestVersionArrives('newest edit');

  expect(showOlder().getAttribute('aria-disabled')).toBe('true');
  await waitFor(() => expect(status().textContent).toBe('Loading'));
  expect(status().getAttribute('role')).toBe('status');

  await settleOlderPageOf('notes.md', release);
  await waitFor(() => expect(status().textContent).toBe('Temporarily unavailable, try again.'));
  await newestVersionArrives('newer edit');

  expect(status().textContent).toBe('Temporarily unavailable, try again.');
  expect(screen.getByText('a 1')).toBeTruthy();
  expect(screen.queryByText('a 2')).toBeNull();

  olderPageAnswer = () => null;
  await userEvent.click(showOlder());

  expect(await screen.findByText('a 5')).toBeTruthy();
  expect(showOlder().getAttribute('aria-disabled')).toBeNull();
});

test.for([
  {
    refusal: 'the reader is no longer allowed to read',
    answer: () => publicApiError(403, 'FORBIDDEN', 'Project access denied'),
    copy: 'Access was refused. Check your sign-in and brain permissions.',
  },
  {
    refusal: 'the reader must sign in again to read',
    answer: () => publicApiError(401, 'UNAUTHORIZED', 'Sign in again'),
    copy: 'Access was refused. Check your sign-in and brain permissions.',
  },
  {
    refusal: 'this build cannot read',
    answer: () =>
      Response.json({ items: [editEntry('e'.repeat(40), 'unreadable')], nextCursor: 42 }),
    copy: "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
  },
  {
    refusal: 'something other than the server answers',
    answer: () =>
      new Response('<!doctype html><html><body>A sign-in page</body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
    copy: 'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
  },
])(
  'an older page $refusal says what to do instead of a plain retry, and the older versions already loaded stay',
  async ({ answer, copy }) => {
    renderWithI18n(timeline('notes.md'));
    await screen.findByText('a 3');
    await userEvent.click(showOlder());
    await screen.findByText('a 7');
    olderPageAnswer = answer;

    await userEvent.click(showOlder());

    await waitFor(() => expect(status().textContent).toBe(copy));
    expect(screen.getByText('a 7')).toBeTruthy();
  },
);

test('an older page whose document is gone ends the list without a failure or a log', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  olderPageAnswer = () =>
    publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' });
  const release = holdOlderPagesOf('notes.md');
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');
  histories.set('notes.md', []);

  await userEvent.click(showOlder());
  await settleOlderPageOf('notes.md', release);

  await screen.findByText('No history yet');
  expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  expect(screen.queryByTestId('timeline-show-older-status')).toBeNull();
  expect(logged).not.toHaveBeenCalledWith(
    expect.stringContaining('ok-timeline-history-request-failed'),
  );
});

test('an older page that cannot reach the cloud says it will load on reconnect, and does', async () => {
  window.history.replaceState(null, '', '/projects/p1/');
  olderPageAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
  renderWithI18n(timeline('notes.md'));
  await screen.findByText('a 3');

  await userEvent.click(showOlder());

  await waitFor(() =>
    expect(status().textContent).toBe('Not available offline. This will load when you reconnect.'),
  );

  olderPageAnswer = () => null;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
  });

  await waitFor(() => expect(screen.getByText('a 7')).toBeTruthy(), { timeout: 5_000 });
});
