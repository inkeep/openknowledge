import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useEffect, useEffectEvent } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent as browserUser, page } from 'vitest/browser';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import type { SiteFailureReason, SitePage, SiteResult, SiteSnapshot } from '@/lib/publish/site-api';
import { loadShareBrain, shareBrainReadOptions } from '@/lib/share/share-reads';
import { type Notice, type NoticeTone, type ToastId, toast } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { clickAndFlush } from '../../../tests/foundation/controlled-time.test-helper';
import { DocumentPageActions } from '../DocumentPageActions';
import { DocumentShare } from '../share/DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  type FakeRole,
  fakeShareApi,
  OTHER_DOCUMENT_ID,
  SARAH,
} from '../share/share-api.test-helper';
import { PublishSiteProvider, usePublishDocument } from './PublishSite';

const PUBLISHED_AT = Date.parse('2026-10-20T09:00:00.000Z');
const MINUTE = 60_000;
const PAGE_ID = '9d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88';
const TITLE = 'Roadmap\u202E';
const TITLE_AS_SHOWN = 'Roadmap\\u202e';
const DESCRIPTION = 'The plan for the quarter.';

const LIVE_PAGE: SitePage = {
  id: PAGE_ID,
  documentId: DOCUMENT_ID,
  documentPath: null,
  url: `https://handbook-calm-river.openknowledge.page/${PAGE_ID}`,
  title: TITLE,
  status: 'published',
  liveSnapshotId: 'n1',
  liveSourceHash: null,
  lastSnapshotId: 'n1',
  publishedAt: new Date(PUBLISHED_AT).toISOString(),
  unpublishedAt: null,
  publishedBy: { id: 'user-alex', name: 'Alex', image: null, email: 'alex@example.test' },
  createdAt: new Date(PUBLISHED_AT).toISOString(),
};

function pageWith(change: Partial<SitePage>): SitePage {
  return { ...LIVE_PAGE, ...change };
}

const UNPUBLISHED_PAGE = pageWith({
  status: 'unpublished',
  liveSnapshotId: null,
  publishedBy: null,
  unpublishedAt: new Date(PUBLISHED_AT + MINUTE).toISOString(),
});
const REPUBLISHING_PAGE = pageWith({ status: 'publishing', lastSnapshotId: 'n2' });
const REPUBLISHED_PAGE = pageWith({ liveSnapshotId: 'n2', lastSnapshotId: 'n2' });
const LIVE_SNAPSHOT: SiteSnapshot = {
  id: 'n2',
  siteId: 'site-handbook',
  pageId: PAGE_ID,
  status: 'ready',
  url: LIVE_PAGE.url,
  errorCode: null,
  startedAt: new Date(PUBLISHED_AT).toISOString(),
  endedAt: new Date(PUBLISHED_AT + MINUTE).toISOString(),
};
const ACCEPTED: SiteSnapshot = {
  ...LIVE_SNAPSHOT,
  status: 'queued',
  url: null,
  endedAt: null,
};
const GAVE_UP: SiteResult<SiteSnapshot> = { ok: false, reason: 'unreachable', status: null };
const UNCONFIRMED =
  "Could not confirm the change. Check the page's publish status before trying again.";
const UNPUBLISH_UNCONFIRMED =
  "It isn't clear whether the page was unpublished. Reload the page to check.";
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;
const EMPTY_SOURCE_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const LINK_WARNING =
  'Some links are shown as plain text on the published page. Review the page before sharing.';
const LINK_ENTRY = { code: 'site_link_unavailable', detail: LINK_WARNING } as const;

function useFakeClock() {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(PUBLISHED_AT + MINUTE);
}

const reads = vi.hoisted(() => ({
  failures: 0,
  failureReason: 'unavailable' as SiteFailureReason,
  page: null as SitePage | null,
  hold: undefined as Promise<void> | undefined,
  started: 0,
  answered: 0,
}));

const snapshots = vi.hoisted(() => ({
  wait: vi.fn(),
  read: vi.fn(),
}));

const writes = vi.hoisted(() => ({
  publishPage: vi.fn(),
  unpublishPage: vi.fn(),
}));

const published = vi.hoisted(() => vi.fn<(notice: Notice, id: ToastId) => void>());

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        const id = actual.toast.show(notice);
        published(notice, id);
        return id;
      },
    },
  };
});

function receipts(tone: NoticeTone) {
  return published.mock.calls.flatMap(([notice]) => {
    if (notice.tone !== tone) return [];
    const title = renderedMessageText(notice.title);
    return [
      notice.description === undefined
        ? { ...notice, title }
        : { ...notice, title, description: renderedMessageText(notice.description) },
    ];
  });
}

function renderNotices() {
  return render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
    </I18nProvider>,
  );
}

vi.mock('@/lib/publish/site-api', () => ({
  readPageForDocument: async () => {
    reads.started += 1;
    await reads.hold;
    reads.answered += 1;
    if (reads.failures === 0) return { ok: true, value: reads.page };
    reads.failures -= 1;
    return { ok: false, reason: reads.failureReason, status: null };
  },
  waitForSnapshot: snapshots.wait,
  readSnapshot: snapshots.read,
  publishPage: writes.publishPage,
  unpublishPage: writes.unpublishPage,
}));

const summary = vi.hoisted(() => ({
  title: '',
  description: '',
  failures: 0,
}));

vi.mock('@/lib/publish/page-summary', () => ({
  pageSummaryOf: async () => {
    if (summary.failures > 0) {
      summary.failures -= 1;
      throw new Error('summary unavailable');
    }
    return { title: summary.title, description: summary.description };
  },
}));

const card = vi.hoisted(() => ({ draw: vi.fn() }));

vi.mock('@/lib/publish/card', () => ({ drawCard: card.draw }));

vi.mock('@/hooks/use-mention-name', () => ({
  useMentionName: () => () => 'Unknown',
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ principal: { id: SARAH.userId } }),
}));

let provider: HocuspocusProvider;

beforeAll(() => {
  installShellClients();
});

beforeAll(async () => {
  await Promise.all([import('@/lib/publish/page-summary'), import('@/lib/publish/card')]);
});

beforeEach(() => {
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  setBrowserBrainId(BRAIN_ID);
  initializeBrainScope({ brainPath: BRAIN_PATH });
  window.history.pushState(null, '', `${BRAIN_PATH}/roadmap`);
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  provider = { document } as unknown as HocuspocusProvider;
  reads.failures = 0;
  reads.failureReason = 'unavailable';
  reads.page = LIVE_PAGE;
  reads.hold = undefined;
  reads.started = 0;
  reads.answered = 0;
  summary.title = TITLE;
  summary.description = DESCRIPTION;
  summary.failures = 0;
  snapshots.wait.mockReset();
  snapshots.wait.mockImplementation(() => new Promise(() => {}));
  snapshots.read.mockReset();
  snapshots.read.mockResolvedValue({ ok: true, value: LIVE_SNAPSHOT });
  writes.publishPage.mockReset();
  writes.unpublishPage.mockReset();
  card.draw.mockResolvedValue('data:image/png;base64,AAAA');
  published.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(PUBLISHED_AT + MINUTE);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

function readShownBrainAgain() {
  return queryClient.invalidateQueries({
    queryKey: shareBrainReadOptions(pageBrainReadScope(), { includeUsage: false }).queryKey,
    exact: true,
  });
}

function Wrap({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <PublishSiteProvider>{children}</PublishSiteProvider>
      </TooltipProvider>
    </I18nProvider>
  );
}

function shareDialog(documentPath: string, labelled = true) {
  return (
    <Wrap>
      <DocumentShare documentPath={documentPath} provider={provider} labelled={labelled} />
    </Wrap>
  );
}

function renderShare(role: FakeRole = 'owner', documentPath = 'roadmap') {
  vi.stubGlobal('fetch', vi.fn(fakeShareApi({ role, audience: 'restricted', access: [] }).fetch));
  return render(shareDialog(documentPath));
}

function Probe({
  documentPath,
  docId = DOCUMENT_ID,
  shown = false,
}: {
  documentPath: string;
  docId?: string | null;
  shown?: boolean;
}) {
  const publish = usePublishDocument(documentPath, docId, provider, true);
  const showTab = useEffectEvent(() => publish.showTab());
  useEffect(() => {
    if (shown) showTab();
  }, [shown]);
  return (
    <span
      data-testid="publish-probe"
      data-attempt={publish.attempt.kind}
      data-indicator={publish.indicator ?? 'none'}
      data-live-snapshot={publish.page?.liveSnapshotId}
    />
  );
}

function probe(documentPath: string | null, shown = false) {
  return (
    <Wrap>
      {documentPath === null ? null : <Probe documentPath={documentPath} shown={shown} />}
    </Wrap>
  );
}

function renderProbe() {
  return render(probe('roadmap'));
}

async function openPublishTab(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByTestId('share-control'));
  const dialog = await screen.findByTestId('share-dialog');
  await userEvent.click(within(dialog).getByRole('tab', { name: 'Publish' }));
  return within(dialog).findByTestId('publish-tab');
}

async function closeDialog() {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
}

async function liveStatus(): Promise<string> {
  await openPublishTab();
  return (await screen.findByTestId('publish-status')).textContent ?? '';
}

describe('the Share button of a published page', () => {
  test('marks a page on Share while it is public and only then, with the label and without, and opens on the Share tab', async () => {
    const view = renderShare();
    const share = page.getByTestId('share-control');
    const mark = share.getByTestId('share-control-published');
    await expect.element(share).toHaveAccessibleName('Share. Published to the web');
    await expect.element(mark).toBeVisible();
    await expect.element(share).toHaveTextContent('Share');

    view.rerender(shareDialog('roadmap', false));
    await expect.element(share).toHaveTextContent('');
    await expect.element(mark).toBeVisible();
    await userEvent.click(share.element());
    const dialog = within(await screen.findByTestId('share-dialog'));
    expect(dialog.getByRole('tab', { name: 'Share' })).toHaveAttribute('aria-selected', 'true');

    reads.page = UNPUBLISHED_PAGE;
    await userEvent.click(dialog.getByRole('tab', { name: 'Publish' }));
    await dialog.findByRole('button', { name: 'Publish page' });
    await closeDialog();
    await expect.element(share).toHaveAccessibleName('Share. Only people with access');
    await expect.element(mark).not.toBeInTheDocument();
    view.rerender(shareDialog('roadmap'));
    await expect.element(share).toHaveTextContent('Share');
    await expect.element(mark).not.toBeInTheDocument();
  });

  test('More actions marks a folded page as published and says in words that publishing failed', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValueOnce({
      ok: true,
      value: { ...LIVE_SNAPSHOT, status: 'failed', url: null, errorCode: 'page_refused' },
    });
    vi.stubGlobal(
      'fetch',
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }).fetch,
    );
    render(
      <Wrap>
        <QueryClientProvider client={queryClient}>
          <div style={{ width: 48 }}>
            <DocumentShare documentPath="roadmap" provider={provider}>
              {(sharing) => (
                <DocumentPageActions
                  activePath="roadmap.md"
                  isSourceMode={false}
                  sourceDisabled={false}
                  onModeChange={() => {}}
                  showAddPropertyButton
                  onAddProperty={() => {}}
                  sharing={sharing}
                />
              )}
            </DocumentShare>
          </div>
        </QueryClientProvider>
      </Wrap>,
    );
    const more = page.getByRole('button', { name: 'More actions', exact: true });
    await expect.element(more.getByTestId('share-control-published')).toBeVisible();
    await browserUser.click(more);
    const words = 'Published to the web · Publish failed';
    const row = page.getByRole('menuitem', { name: `Share. ${words}`, exact: true });
    await expect.element(row.getByText(words, { exact: true })).toBeVisible();
  });
});

describe('the Publish tab of a live page', () => {
  test('says how long ago the page was published each time it opens', async () => {
    renderShare();

    expect(await liveStatus()).toBe('Live · Published 1 minute ago');

    await closeDialog();
    vi.setSystemTime(PUBLISHED_AT + 120 * MINUTE);

    expect(await liveStatus()).toBe('Live · Published 2 hours ago');
  });

  test('offers Unpublish and the address to open and copy, also when the status of a served page is new to the app', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    reads.page = pageWith({ status: 'archived' });
    renderShare();
    const tab = await openPublishTab();
    const address = await within(tab).findByRole<HTMLInputElement>('textbox', {
      name: 'Page address',
    });
    expect(address).toHaveValue(LIVE_PAGE.url);
    expect(within(tab).getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(within(tab).queryByTestId('publish-preview')).toBeNull();
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'false',
    );
    expect(address.scrollWidth).toBeGreaterThan(address.clientWidth);
    address.focus();
    expect(address.scrollLeft).toBe(0);
    expect([address.selectionStart, address.selectionEnd]).toEqual([0, LIVE_PAGE.url.length]);
    expect(within(tab).getByRole('link', { name: 'Open page' })).toMatchObject({
      href: LIVE_PAGE.url,
      target: '_blank',
    });
    useFakeClock();

    await clickAndFlush(within(tab).getByRole('button', { name: 'Copy link' }));

    expect(
      within(tab)
        .getAllByRole('status')
        .map((status) => status.textContent),
    ).toContain('Copied');
    expect(written.mock.calls).toEqual([[LIVE_PAGE.url]]);
    expect(receipts('success')).toEqual([]);
  });

  test('a refused copy selects the address and says how to copy it by hand', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    renderShare();
    const tab = await openPublishTab();
    const address = await within(tab).findByRole('textbox', { name: 'Page address' });
    const url = LIVE_PAGE.url;

    await userEvent.click(within(tab).getByRole('button', { name: 'Copy link' }));

    await waitFor(() => expect(document.activeElement).toBe(address));
    expect(address).toHaveProperty('selectionStart', 0);
    expect(address).toHaveProperty('selectionEnd', url.length);
    const lines = within(tab).getAllByText(
      (_content, element) =>
        element?.tagName === 'P' && MANUAL_COPY_INSTRUCTION.test(element.textContent ?? ''),
    );
    expect(lines.filter((line) => line.checkVisibility())).toHaveLength(1);
    expect(within(tab).getByRole('button', { name: 'Copy link' })).toHaveAttribute(
      'data-copy-state',
      'failed',
    );
    expect(receipts('error')).toEqual([]);
  });

  test('publishes changes with the card, holds Unpublish meanwhile, and says when they went live', async ({
    onTestFinished,
  }) => {
    const laterPage = pageWith({
      liveSnapshotId: 'n2',
      lastSnapshotId: 'n2',
      publishedAt: new Date(PUBLISHED_AT + 10 * MINUTE).toISOString(),
    });
    writes.publishPage.mockImplementation(async () => {
      reads.page = REPUBLISHING_PAGE;
      return { ok: true, value: ACCEPTED };
    });
    const built = Promise.withResolvers<void>();
    onTestFinished(() => built.resolve());
    snapshots.wait.mockImplementationOnce(async () => {
      await built.promise;
      reads.page = laterPage;
      return { ok: true, value: LIVE_SNAPSHOT };
    });
    renderShare();
    await openPublishTab();
    vi.setSystemTime(PUBLISHED_AT + 11 * MINUTE);

    const publishChanges = await screen.findByRole('button', { name: 'Publish changes' });
    await userEvent.click(publishChanges);
    await waitFor(() => expect(publishChanges).toHaveTextContent('Publishing'));
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await waitFor(() => expect(card.draw).toHaveBeenCalledWith(TITLE, DESCRIPTION));
    built.resolve();

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: TITLE_AS_SHOWN,
      }),
    );
    expect(writes.publishPage).toHaveBeenCalledWith(
      expect.objectContaining({
        brainId: BRAIN_ID,
        documentId: DOCUMENT_ID,
        card: 'data:image/png;base64,AAAA',
        idempotencyKey: expect.any(String),
      }),
      expect.any(AbortSignal),
    );
    await waitFor(() => expect(publishChanges).toHaveTextContent('Publish changes'));
    expect(publishChanges).toHaveFocus();
    expect(screen.getByTestId('publish-status').textContent).toBe('Live · Published 1 minute ago');
  });

  test('a card that cannot be drawn offers another try, and Reload once a deploy took its code away', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gone = URL.createObjectURL(new Blob());
    URL.revokeObjectURL(gone);
    card.draw
      .mockRejectedValueOnce(new Error('The card did not encode'))
      .mockImplementationOnce(() => import(/* @vite-ignore */ gone));
    const navigations = catchPageNavigations();
    renderShare();
    const tab = await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Publish changes' }));

    expect(await within(tab).findByRole('alert')).toHaveTextContent(
      'The publish did not finish. Try again.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    const reload = await screen.findByRole('button', { name: 'Reload' });
    expect(within(tab).getByRole('alert')).toHaveTextContent(
      'A newer version may have been deployed since this tab opened.',
    );
    await userEvent.click(reload);

    expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
    expect(writes.publishPage).not.toHaveBeenCalled();
  });

  test('unpublishes after the confirmation and offers to publish again', async () => {
    writes.unpublishPage.mockResolvedValue({ ok: true, value: UNPUBLISHED_PAGE });
    renderShare('owner', 'notes/roadmap\u202E');
    await openPublishTab();

    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    const dialog = screen.getByTestId('share-dialog');
    expect(
      within(dialog).getByRole('heading', { name: 'Unpublish roadmap\\u202e?' }),
    ).toBeVisible();
    expect(within(dialog).getByTestId('unpublish-description').textContent).toBe(
      'Visitors will see a not-found page within a few minutes. The address stays reserved for this page.',
    );
    expect(within(dialog).queryByRole('tab')).toBeNull();
    const keep = within(dialog).getByRole('button', { name: 'Keep published' });
    expect(keep).toHaveFocus();
    expect(keep).toHaveAccessibleDescription(
      'Visitors will see a not-found page within a few minutes. The address stays reserved for this page.',
    );
    const before = reads.started;
    await userEvent.click(within(dialog).getByTestId('unpublish-confirm'));

    await vi.waitFor(() =>
      expect(receipts('success')).toEqual([
        { title: 'roadmap\\u202e unpublished', tone: 'success' },
      ]),
    );
    expect(writes.unpublishPage).toHaveBeenCalledWith({ brainId: BRAIN_ID, pageId: PAGE_ID });
    expect(within(dialog).getByRole('tab', { name: 'Publish' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const publishPage = await screen.findByRole('button', { name: 'Publish page' });
    await waitFor(() => expect(publishPage).toHaveFocus());
    expect(screen.queryByTestId('share-control-published')).toBeNull();
    expect(reads.started).toBe(before);
  });

  test('returns focus to Unpublish when the page was published again before the unpublish landed', async () => {
    reads.page = pageWith({ liveSourceHash: EMPTY_SOURCE_HASH });
    writes.unpublishPage.mockResolvedValue({ ok: true, value: REPUBLISHED_PAGE });
    renderShare();
    const tab = await openPublishTab();
    await waitFor(() => expect(tab).toHaveAttribute('data-edits', 'current'));

    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    const before = reads.started;
    await userEvent.click(screen.getByTestId('unpublish-confirm'));

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: 'The page was published again in the meantime, so it stays live.',
        tone: 'warning',
      }),
    );
    await waitFor(() => expect(screen.getByTestId('publish-unpublish')).toHaveFocus());
    expect(screen.getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(screen.getByTestId('publish-tab')).toHaveAttribute('data-edits', 'unknown');
    expect(reads.started).toBe(before);
    expect(receipts('success')).toEqual([]);
  });

  test.for(['read first', 'unpublish first', 'refresh failed'])(
    'reconciles a newer publication with an overlapping unpublish answer: %s',
    async (order, { onTestFinished }) => {
      const tabRead = Promise.withResolvers<void>();
      const unpublish = Promise.withResolvers<SiteResult<SitePage>>();
      onTestFinished(() => tabRead.resolve());
      writes.unpublishPage.mockReturnValue(unpublish.promise);
      renderShare();
      await screen.findByTestId('share-control-published');
      reads.hold = tabRead.promise;
      await openPublishTab();
      await vi.waitFor(() => expect(reads.started).toBe(2));
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));
      expect(writes.unpublishPage).toHaveBeenCalledTimes(1);

      reads.hold = undefined;
      reads.page = { ...REPUBLISHED_PAGE, liveSourceHash: EMPTY_SOURCE_HASH };
      if (order !== 'unpublish first') {
        tabRead.resolve();
        await vi.waitFor(() => expect(reads.answered).toBe(2));
        reads.page = { ...UNPUBLISHED_PAGE, lastSnapshotId: 'n2' };
        if (order === 'refresh failed') reads.failures = 1;
        unpublish.resolve({ ok: true, value: reads.page });
        if (order === 'read first') {
          await screen.findByRole('button', { name: 'Publish page' });
          expect(receipts('success')).toEqual([{ title: 'roadmap unpublished', tone: 'success' }]);
          expect(receipts('warning')).toEqual([]);
          return;
        }
        await waitFor(() => expect(screen.queryByTestId('unpublish-confirm')).toBeNull());
        await waitFor(() => expect(screen.getByTestId('publish-unpublish')).toHaveFocus());
        expect(receipts('warning')).toContainEqual({
          title: UNPUBLISH_UNCONFIRMED,
          tone: 'warning',
        });
      } else {
        unpublish.resolve({ ok: true, value: UNPUBLISHED_PAGE });
        await vi.waitFor(() => expect(reads.started).toBe(3));
        tabRead.resolve();
        await vi.waitFor(() => expect(reads.answered).toBe(3));
        await screen.findByRole('button', { name: 'Unpublish' });
        expect(receipts('warning')).toContainEqual({
          title: 'The page was published again in the meantime, so it stays live.',
          tone: 'warning',
        });
      }
      expect(receipts('success')).toEqual([]);
    },
  );

  test.for([
    { reply: 'received', state: 'pending' },
    { reply: 'received', state: 'failed' },
    { reply: 'lost', state: 'unpublished' },
  ])(
    'uses the newer read when it supersedes the unpublish follow-up ($reply reply, $state)',
    async ({ reply, state }, { onTestFinished }) => {
      const followUp = Promise.withResolvers<void>();
      const newer = Promise.withResolvers<void>();
      onTestFinished(() => {
        followUp.resolve();
        newer.resolve();
      });
      writes.unpublishPage.mockResolvedValue(
        reply === 'lost'
          ? { ok: false, reason: 'unconfirmed', status: null }
          : { ok: true, value: UNPUBLISHED_PAGE },
      );
      const view = renderShare();
      await screen.findByTestId('share-control-published');
      reads.hold = followUp.promise;
      await openPublishTab();
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));
      await vi.waitFor(() => expect(reads.started).toBe(3));

      reads.hold = newer.promise;
      view.rerender(
        <Wrap>
          <DocumentShare documentPath="roadmap" provider={provider} />
          <Probe documentPath="roadmap" shown />
        </Wrap>,
      );
      await vi.waitFor(() => expect(reads.started).toBe(4));
      if (state !== 'pending') {
        if (state === 'failed') reads.failures = 1;
        reads.page = UNPUBLISHED_PAGE;
        newer.resolve();
        await vi.waitFor(() => expect(reads.answered).toBe(2));
      }
      reads.page = REPUBLISHED_PAGE;
      followUp.resolve();
      await waitFor(() => expect(screen.queryByTestId('unpublish-confirm')).toBeNull());
      expect(writes.unpublishPage).toHaveBeenCalledTimes(1);
      if (state === 'unpublished') {
        expect(receipts('success')).toContainEqual({
          title: 'roadmap unpublished',
          tone: 'success',
        });
        expect(receipts('warning')).toEqual([]);
        expect(screen.getByRole('button', { name: 'Publish page' })).toBeVisible();
      } else {
        expect(receipts('warning')).toContainEqual({
          title: UNPUBLISH_UNCONFIRMED,
          tone: 'warning',
        });
        expect(receipts('success')).toEqual([]);
      }
      if (state === 'pending') {
        newer.resolve();
        expect((await screen.findByTestId('publish-status')).textContent).toMatch(/^Live/);
      }
    },
  );

  test.for<[string, SiteResult<SitePage>]>([
    ['a 503', { ok: false, reason: 'unavailable', status: 503 }],
    ['a status new to the app', { ok: true, value: pageWith({ status: 'unpublishing' }) }],
  ])(
    'claims nothing while the page is still there after an unpublish, and says it is unpublished once it is gone, also after %s',
    async ([, answer]) => {
      writes.unpublishPage.mockResolvedValueOnce(answer);
      renderShare();
      await openPublishTab();
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      const dialog = within(screen.getByTestId('share-dialog'));
      await userEvent.click(dialog.getByTestId('unpublish-confirm'));
      expect(await dialog.findByRole('alert')).toHaveTextContent(UNPUBLISH_UNCONFIRMED);
      expect(dialog.getByTestId('unpublish-confirm')).toBeVisible();

      const lost = Promise.withResolvers<SiteResult<SitePage>>();
      writes.unpublishPage.mockReturnValueOnce(lost.promise);
      await userEvent.click(dialog.getByTestId('unpublish-confirm'));
      await waitFor(() => expect(dialog.queryByRole('alert')).toBeNull());
      reads.page = REPUBLISHED_PAGE;
      lost.resolve({ ok: false, reason: 'unconfirmed', status: null });
      expect(await dialog.findByRole('alert')).toHaveTextContent(UNPUBLISH_UNCONFIRMED);
      expect(dialog.getByTestId('unpublish-confirm')).toBeVisible();
      expect(receipts('success')).toEqual([]);

      writes.unpublishPage.mockImplementationOnce(async () => {
        reads.page = UNPUBLISHED_PAGE;
        return answer;
      });
      await userEvent.click(dialog.getByTestId('unpublish-confirm'));
      expect(await dialog.findByRole('button', { name: 'Publish page' })).toBeVisible();
      expect(receipts('success')).toEqual([{ title: 'roadmap unpublished', tone: 'success' }]);
      expect(receipts('warning')).toEqual([]);
    },
  );

  test('a refused unpublish names the page and says why in its confirmation, until a retry or Keep published', async () => {
    renderNotices();
    writes.unpublishPage.mockResolvedValueOnce({
      ok: false,
      reason: 'request-failed',
      status: 500,
    });
    renderShare('owner', 'notes/roadmap');
    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    const dialog = within(screen.getByTestId('share-dialog'));
    await userEvent.click(dialog.getByTestId('unpublish-confirm'));
    const failure = "Couldn't unpublish roadmap. Try again.";
    expect(await dialog.findByRole('alert')).toHaveTextContent(failure);
    expect(dialog.getByRole('heading', { name: 'Unpublish roadmap?' })).toBeVisible();
    await vi.waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([failure]));

    const retry = Promise.withResolvers<SiteResult<SitePage>>();
    writes.unpublishPage.mockReturnValueOnce(retry.promise);
    await userEvent.click(dialog.getByTestId('unpublish-confirm'));
    await waitFor(() => expect(dialog.queryByRole('alert')).toBeNull());
    expect(shownNotices()).toEqual([]);
    retry.resolve({ ok: false, reason: 'forbidden', status: 403 });
    expect(await dialog.findByRole('alert')).toHaveTextContent("You can't unpublish this page.");
    await userEvent.click(dialog.getByRole('button', { name: 'Keep published' }));

    const unpublish = await dialog.findByRole('button', { name: 'Unpublish' });
    await waitFor(() => expect(unpublish).toHaveFocus());
    expect(dialog.getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(writes.unpublishPage).toHaveBeenCalledTimes(2);
    expect(receipts('success')).toEqual([]);
  });

  test.for<[string, SiteResult<SitePage>, NoticeTone, string]>([
    [
      'a refusal as a failure',
      { ok: false, reason: 'forbidden', status: 403 },
      'error',
      "You can't unpublish this page.",
    ],
    [
      'an unclear outcome as a warning',
      { ok: false, reason: 'unconfirmed', status: null },
      'warning',
      UNPUBLISH_UNCONFIRMED,
    ],
  ])(
    'tells %s in a toast when the dialog was closed before the unpublish ended',
    async ([, answer, tone, title]) => {
      const ended = Promise.withResolvers<SiteResult<SitePage>>();
      writes.unpublishPage.mockReturnValue(ended.promise);
      renderShare();
      await openPublishTab();
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(screen.getByTestId('unpublish-confirm'));
      await closeDialog();
      ended.resolve(answer);

      await vi.waitFor(() => expect(published).toHaveBeenCalled());
      expect(receipts(tone)).toEqual([{ title, tone }]);
      expect(published).toHaveBeenCalledTimes(1);
    },
  );

  test('keeps a failure that another try cannot fix until the person leaves the Publish tab', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValueOnce({
      ok: true,
      value: { ...LIVE_SNAPSHOT, status: 'failed', url: null, errorCode: 'publish_unavailable' },
    });
    renderShare();
    await vi.waitFor(() =>
      expect(receipts('error')).toMatchObject([
        { description: expect.stringContaining(TITLE_AS_SHOWN) },
      ]),
    );
    const failedTab = await openPublishTab();
    expect((await within(failedTab).findByRole('alert')).textContent).toContain(
      'Publishing is not set up',
    );
    expect(screen.queryByTestId('publish-changes')).toBeNull();

    await userEvent.click(screen.getByRole('tab', { name: 'Share' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Publish' }));
    const tab = await screen.findByTestId('publish-tab');

    expect(await screen.findByRole('button', { name: 'Publish changes' })).toBeVisible();
    expect(within(tab).queryByRole('alert')).toBeNull();
  });
});

describe('the Publish tab of a page that is not live', () => {
  test('settles the preview on placeholder lines when the page summary cannot be drawn', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = null;
    summary.failures = 1;
    renderShare('owner', 'roadmap.md');
    const tab = await openPublishTab();

    const preview = await within(tab).findByTestId('publish-preview');
    await waitFor(() => expect(within(preview).getAllByText('roadmap')).toHaveLength(2));
    expect(within(preview).queryByText(DESCRIPTION)).toBeNull();
  });
});

describe('a member who is not a brain Owner', () => {
  test('closes an open Unpublish confirmation and disables both actions on demotion, and only enables them again on promotion', async () => {
    renderShare();
    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    expect(await screen.findByTestId('unpublish-confirm')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep published' })).toHaveFocus();

    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'editor', audience: 'restricted', access: [] }).fetch),
    );
    await readShownBrainAgain();
    expect(await loadShareBrain()).toMatchObject({
      capabilities: expect.objectContaining({
        delete: { allowed: false, reasons: ['insufficient_role'] },
      }),
    });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    expect(screen.getByRole('button', { name: 'Publish changes' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.queryByTestId('unpublish-confirm')).toBeNull();
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveFocus();
    expect(writes.unpublishPage).not.toHaveBeenCalled();

    vi.stubGlobal(
      'fetch',
      vi.fn(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }).fetch),
    );
    await readShownBrainAgain();
    for (const name of ['Publish changes', 'Unpublish'])
      await waitFor(() =>
        expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'false'),
      );
    expect(screen.queryByTestId('unpublish-confirm')).toBeNull();
    expect(writes.unpublishPage).not.toHaveBeenCalled();
  });

  test.for(['goes through', 'is refused'])(
    'keeps a running unpublish on screen through demotion and tells how it ended when it %s',
    async (end) => {
      const pending = Promise.withResolvers<SiteResult<SitePage>>();
      writes.unpublishPage.mockReturnValue(pending.promise);
      renderShare();
      await openPublishTab();
      await userEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
      await userEvent.click(await screen.findByTestId('unpublish-confirm'));

      try {
        notifyManager.setScheduler((notify) => notify());
        vi.stubGlobal(
          'fetch',
          vi.fn(fakeShareApi({ role: 'editor', audience: 'restricted', access: [] }).fetch),
        );
        await act(async () => {
          await readShownBrainAgain();
        });
        expect(await loadShareBrain()).toMatchObject({
          capabilities: expect.objectContaining({
            delete: { allowed: false, reasons: ['insufficient_role'] },
          }),
        });
        await waitFor(() =>
          expect(screen.getByTestId('unpublish-confirm')).toHaveTextContent('Unpublishing'),
        );
        expect(screen.getByTestId('unpublish-progress-status')).toHaveTextContent('Unpublishing');
      } finally {
        notifyManager.setScheduler(defaultScheduler);
        if (end === 'goes through') reads.page = UNPUBLISHED_PAGE;
        pending.resolve(
          end === 'goes through'
            ? { ok: true, value: UNPUBLISHED_PAGE }
            : { ok: false, reason: 'forbidden', status: 403 },
        );
      }

      if (end === 'is refused') {
        const dialog = within(screen.getByTestId('share-dialog'));
        expect(await dialog.findByRole('alert')).toHaveTextContent(
          "You can't unpublish this page.",
        );
        await userEvent.click(dialog.getByRole('button', { name: 'Keep published' }));
        expect(await dialog.findByRole('button', { name: 'Unpublish' })).toHaveAttribute(
          'aria-disabled',
          'true',
        );
        return;
      }
      const publish = await screen.findByRole('button', { name: 'Publish page' });
      expect(publish).toHaveAttribute('aria-disabled', 'true');
      expect(publish).toHaveFocus();
      expect(receipts('success')).toContainEqual({ title: 'roadmap unpublished', tone: 'success' });
    },
  );

  test('keeps the live address and explains inactive publish actions on hover and keyboard focus', async () => {
    reads.page = REPUBLISHING_PAGE;
    renderShare('editor');
    await screen.findByTestId('share-control-published');

    const tab = await openPublishTab();

    const publish = await screen.findByRole('button', { name: 'Publish changes' });
    const unpublish = screen.getByRole('button', { name: 'Unpublish' });
    expect(publish).toHaveAttribute('aria-disabled', 'true');
    expect(unpublish).toHaveAttribute('aria-disabled', 'true');
    expect(within(tab).queryByText('Only brain owners can publish this page.')).toBeNull();
    expect(publish).toHaveAccessibleDescription('Only brain owners can publish this page.');
    expect(unpublish).toHaveAccessibleDescription('Only brain owners can unpublish this page.');

    await userEvent.hover(publish);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can publish this page.',
    );
    await userEvent.click(publish);
    expect(writes.publishPage).not.toHaveBeenCalled();
    await userEvent.unhover(publish);
    await userEvent.click(screen.getByRole('tab', { name: 'Publish' }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    screen.getByRole('link', { name: 'Open page' }).focus();
    await browserUser.tab();
    expect(unpublish).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can unpublish this page.',
    );
    await userEvent.keyboard('{Enter} ');
    await userEvent.click(unpublish);
    expect(screen.queryByTestId('unpublish-confirm')).toBeNull();
    expect(writes.unpublishPage).not.toHaveBeenCalled();
    expect(await within(tab).findByRole('textbox', { name: 'Page address' })).toHaveValue(
      LIVE_PAGE.url,
    );
    expect(within(tab).getByTestId('publish-status').textContent).toMatch(/^Live/);
    expect(screen.getByRole('button', { name: 'Publish changes' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByTestId('share-control-published')).toHaveAttribute('data-state', 'live');
  });

  test('shows an editor no action until the page is read, and moves focus to the page action when Try again reads it', async () => {
    const pending = Promise.withResolvers<void>();
    reads.hold = pending.promise;
    reads.failures = 2;
    renderShare('editor');

    try {
      const tab = await openPublishTab();
      expect(within(tab).getByRole('status')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByRole('button', { name: 'Publish page' })).toBeNull();
    } finally {
      pending.resolve();
    }

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    const publish = await screen.findByRole('button', { name: 'Publish changes' });
    await waitFor(() => expect(publish).toHaveFocus());
    expect(publish).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Unpublish' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('textbox', { name: 'Page address' })).toHaveValue(LIVE_PAGE.url);
  });

  test('can preview an unpublished page but cannot publish it, on this page or the next', async () => {
    reads.page = null;
    const view = renderShare('editor');

    const tab = await openPublishTab();

    expect(await within(tab).findByText('Publish to web')).toBeVisible();
    expect(within(tab).queryByRole('textbox', { name: 'Page address' })).toBeNull();
    const publish = screen.getByRole('button', { name: 'Publish page' });
    expect(publish).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(publish);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can publish this page.',
    );
    await userEvent.click(publish);
    await userEvent.unhover(publish);
    await closeDialog();

    const document = new Y.Doc();
    document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, OTHER_DOCUMENT_ID);
    provider = { document } as unknown as HocuspocusProvider;
    view.rerender(shareDialog('notes'));
    await openPublishTab();
    const publishNext = await screen.findByRole('button', { name: 'Publish page' });
    expect(publishNext).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(publishNext);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Only brain owners can publish this page.',
    );
    await userEvent.click(publishNext);
    expect(writes.publishPage).not.toHaveBeenCalled();
  });
});

describe('the page the tab reads', () => {
  test('waits for the document ID before reading the page', async () => {
    const view = render(
      <Wrap>
        <Probe documentPath="roadmap" docId={null} />
      </Wrap>,
    );
    expect(reads.started).toBe(0);

    view.rerender(probe('roadmap'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-live-snapshot', 'n1'),
    );
    expect(reads.started).toBe(1);
  });

  test('says why the page could not be read, keeps focus on Try again, and moves it to the page action once read', async () => {
    reads.failures = 3;
    reads.failureReason = 'unauthenticated';
    renderShare();
    await vi.waitFor(() => expect(reads.answered).toBe(1));
    const tab = await openPublishTab();
    expect((await within(tab).findByTestId('publish-read-failure')).textContent).toContain(
      'Sign in again to publish this page.',
    );
    const held = Promise.withResolvers<void>();
    reads.hold = held.promise;
    const tryAgain = within(tab).getByRole('button', { name: 'Try again' });

    await userEvent.click(tryAgain);
    await waitFor(() => expect(tryAgain).toHaveAttribute('aria-disabled', 'true'));
    expect(within(tab).getByRole('status')).toHaveTextContent('Loading');
    reads.failureReason = 'forbidden';
    held.resolve();
    await waitFor(() =>
      expect(within(tab).getByRole('status')).toHaveTextContent(
        'Publishing is unavailable right now. Try again in a moment.',
      ),
    );
    expect(tryAgain).not.toHaveAttribute('aria-disabled');
    expect(tryAgain).toHaveFocus();

    await userEvent.click(tryAgain);
    expect((await within(tab).findByTestId('publish-status')).textContent).toMatch(/^Live/);
    await waitFor(() => expect(screen.getByTestId('publish-changes')).toHaveFocus());
  });
});

describe('a build the app waits for', () => {
  test('keeps the first failed build off the live indicator when the site read fails', async () => {
    reads.page = pageWith({
      status: 'publishing',
      lastSnapshotId: LIVE_SNAPSHOT.id,
      liveSnapshotId: null,
      publishedAt: null,
      publishedBy: null,
    });
    snapshots.wait.mockImplementationOnce(async () => {
      reads.failures = 1;
      return { ok: true, value: { ...LIVE_SNAPSHOT, status: 'failed', url: null } };
    });
    renderProbe();
    const panel = screen.getByTestId('publish-probe');
    await waitFor(() => expect(panel).toHaveAttribute('data-attempt', 'failed'));
    expect(reads.failures).toBe(0);
    expect(panel).toHaveAttribute('data-indicator', 'none');
  });

  test('is followed by a later build of the same page started elsewhere', async () => {
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: LIVE_SNAPSHOT };
    });
    const view = renderProbe();
    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: TITLE_AS_SHOWN,
      }),
    );
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-attempt', 'live');

    reads.page = pageWith({ status: 'publishing', liveSnapshotId: 'n2', lastSnapshotId: 'n3' });
    view.rerender(probe('notes'));
    view.rerender(probe('roadmap'));

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    expect(snapshots.wait.mock.calls[1]?.[1]).toBe('n3');
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-attempt', 'building');
  });

  test('reports a closed document’s build without using it as the live status on reopen', async () => {
    reads.page = REPUBLISHING_PAGE;
    const settle = Promise.withResolvers<SiteResult<SiteSnapshot>>();
    snapshots.wait.mockImplementationOnce(() => settle.promise);
    const view = renderProbe();
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(1));

    view.rerender(probe(null));
    reads.page = UNPUBLISHED_PAGE;
    reads.failures = 2;
    settle.resolve({ ok: true, value: LIVE_SNAPSHOT });

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: TITLE_AS_SHOWN,
      }),
    );
    expect(receipts('success')).toHaveLength(1);
    view.rerender(probe('roadmap'));
    await vi.waitFor(() => expect(reads.failures).toBe(0));
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-indicator', 'none');
  });

  test('offers its changes in a toast that stays until it opens the Publish tab', async () => {
    useFakeClock();
    renderNotices();
    const oneLongWord = 'plan'.repeat(35);
    reads.page = { ...REPUBLISHING_PAGE, title: `${TITLE}${oneLongWord}` };
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: { ...LIVE_SNAPSHOT, warnings: [LINK_ENTRY] } };
    });
    renderShare();
    const notice = page.getByRole('dialog', { name: 'Page updated' });
    const name = notice.getByText(`${TITLE_AS_SHOWN}${oneLongWord}`, { exact: true });
    await expect.element(name).toBeVisible();
    const card = notice.element().getBoundingClientRect();
    expect(name.element().getBoundingClientRect().right).toBeLessThanOrEqual(card.right);
    const details = notice.getByRole('button', { name: 'Show details' });
    await expect.element(details).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    vi.useRealTimers();
    await details.click();

    const dialog = await screen.findByTestId('share-dialog');
    expect(within(dialog).getByRole('tab', { name: 'Publish' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await within(dialog).findByTestId('publish-warnings')).toHaveTextContent(LINK_WARNING);

    await closeDialog();
    await waitFor(() => expect(screen.getByTestId('share-control')).toHaveFocus());
  });

  test('takes back the offer of its changes when the page is published again or the Publish tab has shown them', async ({
    onTestFinished,
  }) => {
    renderNotices();
    const again = Promise.withResolvers<void>();
    onTestFinished(() => again.resolve());
    reads.page = REPUBLISHING_PAGE;
    const live = { ok: true, value: { ...LIVE_SNAPSHOT, warnings: [LINK_ENTRY] } } as const;
    snapshots.wait
      .mockImplementationOnce(async () => {
        reads.page = REPUBLISHED_PAGE;
        return live;
      })
      .mockImplementationOnce(async () => {
        await again.promise;
        return live;
      });
    writes.publishPage.mockResolvedValue({ ok: true, value: { ...ACCEPTED, id: 'n3' } });
    renderShare();
    const offer = page.getByRole('button', { name: 'Show details', includeHidden: true });
    await expect.element(offer).toBeVisible();

    await openPublishTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Publish changes' }));
    await expect.element(offer).not.toBeInTheDocument();
    await closeDialog();
    again.resolve();
    await expect.element(offer).toBeVisible();

    const tab = await openPublishTab();
    expect(await within(tab).findByTestId('publish-warnings')).toHaveTextContent(LINK_WARNING);
    await closeDialog();
    await expect.element(offer).not.toBeInTheDocument();
  });

  test('offers its changes in a toast that closes when another project opens', async () => {
    renderNotices();
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return { ok: true, value: { ...LIVE_SNAPSHOT, warnings: [LINK_ENTRY] } };
    });
    renderProbe();
    const notice = page.getByRole('dialog', { name: 'Page updated' });
    await expect.element(notice.getByRole('button', { name: 'Show details' })).toBeVisible();
    const scope = getBrainScope();
    try {
      switchBrainScope({ brainPath: '/other-project' });
      await expect.element(notice).not.toBeInTheDocument();
    } finally {
      switchBrainScope(scope);
    }
  });

  test('is reported live also when its warnings cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.page = REPUBLISHED_PAGE;
      return GAVE_UP;
    });
    snapshots.read.mockResolvedValue({ ok: false, reason: 'unavailable', status: 503 });
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('success')).toContainEqual({
        title: 'Page updated',
        tone: 'success',
        description: TITLE_AS_SHOWN,
      }),
    );
    expect(receipts('warning')).toEqual([]);
  });
});

describe('a build whose wait gave up', () => {
  test('keeps watching when opening the tab supersedes the build status read', async ({
    onTestFinished,
  }) => {
    useFakeClock();
    reads.page = REPUBLISHING_PAGE;
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    snapshots.wait.mockImplementationOnce(async () => {
      reads.hold = held.promise;
      return GAVE_UP;
    });
    const view = renderProbe();
    await vi.waitFor(() => expect(reads.started).toBe(2));
    reads.hold = undefined;
    view.rerender(probe('roadmap', true));
    await vi.waitFor(() => expect(reads.answered).toBe(2));
    held.resolve();

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    expect(receipts('warning')).toEqual([]);
  });

  test('is waited for again when the Publish tab opens again after the dialog closed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = pageWith({
      title: '',
      status: 'publishing',
      liveSnapshotId: null,
      lastSnapshotId: 'n2',
    });
    const firstWait = Promise.withResolvers<SiteResult<SiteSnapshot>>();
    snapshots.wait.mockImplementationOnce(() => firstWait.promise);
    renderShare();
    await openPublishTab();
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(1));

    reads.failures = 1;
    firstWait.resolve(GAVE_UP);
    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: 'roadmap',
      }),
    );
    await closeDialog();
    await openPublishTab();

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    expect(snapshots.wait.mock.calls[1]?.[1]).toBe('n2');
    expect(await screen.findByRole('button', { name: 'Publishing' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('ends unconfirmed once it has run past the allowance, without the server ending it', async () => {
    useFakeClock();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementation(
      async (_siteId: string, _snapshotId: string, _signal: AbortSignal, onRead) => {
        onRead?.({
          ...LIVE_SNAPSHOT,
          status: 'building',
          startedAt: new Date(Date.now() - 80 * MINUTE).toISOString(),
        });
        return GAVE_UP;
      },
    );
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: TITLE_AS_SHOWN,
      }),
    );
    expect(snapshots.wait).toHaveBeenCalledTimes(1);
  });

  test('waits again after a pause that doubles each round, and reports the build once it is live', async () => {
    useFakeClock();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait
      .mockResolvedValueOnce(GAVE_UP)
      .mockResolvedValueOnce(GAVE_UP)
      .mockImplementationOnce(async () => {
        reads.page = REPUBLISHED_PAGE;
        return { ok: true, value: LIVE_SNAPSHOT };
      });
    renderProbe();
    await vi.waitFor(() => expect(reads.answered).toBe(2));

    await vi.advanceTimersByTimeAsync(25_000);
    expect(snapshots.wait).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(reads.answered).toBe(3));

    await vi.advanceTimersByTimeAsync(50_000);
    expect(snapshots.wait).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('publish-probe')).toHaveAttribute('data-attempt', 'building');
    expect(receipts('warning')).toEqual([]);
    await vi.advanceTimersByTimeAsync(11_000);
    await vi.waitFor(() =>
      expect(receipts('success')).toEqual([
        { title: 'Page updated', tone: 'success', description: TITLE_AS_SHOWN },
      ]),
    );
  });

  test('waits again at once when the Publish tab shows during a pause', async () => {
    useFakeClock();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockResolvedValue(GAVE_UP);
    const view = renderProbe();
    await vi.waitFor(() => expect(reads.answered).toBe(2));
    expect(snapshots.wait).toHaveBeenCalledTimes(1);

    view.rerender(probe('roadmap', true));

    await vi.waitFor(() => expect(snapshots.wait).toHaveBeenCalledTimes(2));
  });

  test.each([
    ['the site read fails', { failures: 1, page: REPUBLISHING_PAGE }],
    [
      'the site shows the build no longer running',
      { failures: 0, page: pageWith({ status: 'published', lastSnapshotId: 'n2' }) },
    ],
  ])('ends unconfirmed when %s', async (_name, next) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.page = REPUBLISHING_PAGE;
    snapshots.wait.mockImplementationOnce(async () => {
      reads.failures = next.failures;
      reads.page = next.page;
      return GAVE_UP;
    });
    renderProbe();

    await vi.waitFor(() =>
      expect(receipts('warning')).toContainEqual({
        title: UNCONFIRMED,
        tone: 'warning',
        description: TITLE_AS_SHOWN,
      }),
    );
    expect(snapshots.wait).toHaveBeenCalledTimes(1);
  });
});
