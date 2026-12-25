import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { cleanup, screen, within } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TimelineDiffPane } from '@/components/TimelineDiffPane';
import { TimelineContent } from '@/components/TimelinePanel';
import { dynamicActivate } from '@/lib/activate-locale';
import { queryClient } from '@/lib/data/query-client';
import { closeTimelineDiff, useTimelineDiffView } from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

const NOW = Date.UTC(2026, 9, 25, 12, 0, 0);
const ENTRY: TimelineEntry = {
  version: 'd'.repeat(40),
  previousVersion: null,
  startedAt: new Date(NOW - 100_000).toISOString(),
  endedAt: new Date(NOW - 40_000).toISOString(),
  rename: null,
  contributors: [{ createdBy: { id: 'ada', name: 'Ada', image: null, email: '' }, actor: null }],
  summaries: [],
};

const DAY_MS = 86_400_000;
const LAST_WEEK: TimelineEntry = {
  ...ENTRY,
  version: 'e'.repeat(40),
  startedAt: new Date(NOW - 10 * DAY_MS - 60_000).toISOString(),
  endedAt: new Date(NOW - 10 * DAY_MS).toISOString(),
  contributors: [{ createdBy: { id: 'bea', name: 'Bea', image: null, email: '' }, actor: null }],
};

function calendarDate(locale: 'pl' | undefined): string {
  return new Intl.DateTimeFormat(locale).format(new Date(LAST_WEEK.endedAt));
}

function Timeline() {
  const view = useTimelineDiffView();
  return (
    <>
      <TimelineContent documentPath="notes.md" onScreen />
      {view === null ? null : <TimelineDiffPane view={view} />}
    </>
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return metadata;
    if (listsDocumentVersions(input))
      return Response.json({ items: [ENTRY, LAST_WEEK], nextCursor: null });
    if (readsDocumentVersion(input) === ENTRY.version)
      return Response.json({
        version: ENTRY.version,
        content: '# Notes\n',
        createdAt: ENTRY.endedAt,
      });
    return new Response(null, { status: 404 });
  });
  publishListedDocuments(['notes.md']);
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  closeTimelineDiff();
  await act(() => dynamicActivate('en'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openDiff() {
  renderWithI18n(<Timeline />);
  await userEvent.click(await screen.findByRole('button', { name: /Ada/ }));
  const pane = await screen.findByTestId('timeline-diff-pane');
  return within(pane).getByText((_, element) => element?.textContent === 'Ada · now');
}

describe('an open page Timeline diff and its list format their times live', () => {
  test('the relative time advances while the same diff stays open', async () => {
    const header = await openDiff();

    await act(() => vi.advanceTimersByTimeAsync(120_000));

    expect(header.textContent).toBe('Ada · 2 minutes ago');
    expect(
      within(screen.getByRole('button', { name: /Ada/ })).getByText('2 minutes ago'),
    ).toBeTruthy();
  });

  test('the header and the listed versions change language without reopening the diff, a version older than a week included', async () => {
    expect(calendarDate(undefined)).not.toBe(calendarDate('pl'));
    const header = await openDiff();
    const absoluteTime = header.querySelector('time')?.title;

    await act(() => dynamicActivate('pl'));

    expect(header.textContent).toBe('Ada · teraz');
    expect(header.querySelector('time')?.dateTime).toBe(ENTRY.endedAt);
    expect(header.querySelector('time')?.title).not.toBe(absoluteTime);
    expect(screen.getByRole('heading', { name: 'Oś czasu' })).toBeTruthy();
    expect(
      within(screen.getByRole('button', { name: /Bea/ })).getByText(calendarDate('pl')),
    ).toBeTruthy();
  });
});
