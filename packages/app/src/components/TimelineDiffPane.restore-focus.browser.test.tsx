import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DocPanelToggle } from '@/components/DocPanelToggle';
import { TimelineDiffPane } from '@/components/TimelineDiffPane';
import { TimelineContent } from '@/components/TimelinePanel';
import {
  createRollbackHarness,
  type RollbackHarness,
  restoreRefusal,
} from '@/components/timeline-fixtures.test-helper';
import { Button } from '@/components/ui/base-button';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import {
  closeTimelineDiff,
  getTimelineDiffSnapshot,
  useTimelineDiffView,
} from '@/lib/timeline-diff-store';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentContent,
  documentVersion,
  readsDocumentVersion,
  versionRestoredAnswer,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let rollback: RollbackHarness;
let documentPath: string;

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

function Timeline() {
  const view = useTimelineDiffView();
  const [collapsed, setCollapsed] = useState(false);
  const [tab, setTab] = useState<'timeline' | 'comments'>('timeline');
  const [paneMounted, setPaneMounted] = useState(true);
  const togglePanel = () => setCollapsed((current) => !current);
  return (
    <>
      <DocPanelToggle isPanelCollapsed={collapsed} onTogglePanel={togglePanel} />
      <Button variant="ghost" size="sm" onClick={() => setPaneMounted(false)}>
        Switch document
      </Button>
      <div inert={collapsed}>
        <Button variant="ghost" size="sm" onClick={() => setTab('comments')}>
          Comments
        </Button>
        {tab === 'timeline' ? (
          <TimelineContent documentPath={documentPath} onScreen={!collapsed} />
        ) : null}
      </div>
      <div className="relative h-64">
        {view === null || !paneMounted ? null : <TimelineDiffPane view={view} />}
      </div>
    </>
  );
}

function renderTimeline() {
  renderWithI18n(
    <div className="h-[32rem]">
      <Timeline />
    </div>,
  );
}

async function openDiff(index: number) {
  renderTimeline();
  const rows = await screen.findAllByTestId('timeline-entry-open');
  await userEvent.click(rows[index]);
  return screen.findByTestId('timeline-diff-restore');
}

async function confirmationOf(restore: HTMLElement): Promise<HTMLElement> {
  await userEvent.click(restore);
  return within(await screen.findByRole('dialog')).getByTestId('timeline-diff-restore-confirm');
}

function panelToggle(): HTMLElement {
  const toggle = document.querySelector<HTMLElement>('[data-doc-panel-toggle]');
  if (toggle === null) throw new Error('the panel toggle is missing');
  return toggle;
}

beforeEach(() => {
  rollback = createRollbackHarness();
  documentPath = `notes-${crypto.randomUUID()}.md`;
  vi.stubGlobal('fetch', rollback.answer);
  publishListedDocuments([documentPath]);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  cleanup();
  closeTimelineDiff();
  rollback.resolve(new Response(null, { status: 499 }));
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

test('a page at the same path in the next brain opens without the earlier version', async ({
  onTestFinished,
}) => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const version = readsDocumentVersion(input);
    return version === null
      ? rollback.answer(input)
      : Response.json(documentVersion(documentPath, version, 'Earlier text'));
  });
  switchBrainScope({ brainPath: '/team/a' });
  publishListedDocuments([documentPath]);
  expect(await openDiff(0)).toBeVisible();
  cleanup();
  switchBrainScope({ brainPath: '/team/b' });
  publishListedDocuments([documentPath]);
  renderTimeline();
  expect((await screen.findAllByTestId('timeline-entry-open'))[0]).toBeVisible();
  expect(screen.queryByTestId('timeline-diff-pane')).toBeNull();
});

describe('page Timeline restore controls for each brain role', () => {
  test.each([
    { role: 'viewer', restores: 0 },
    { role: 'editor', restores: 1 },
  ] as const)(
    'a Brain $role opening a past version sees $restores Restore buttons',
    async ({ role, restores }) => {
      setBrowserBrainId('11111111-2222-4333-8444-555555555555');
      bindBrowserBrainPrincipal(brainPrincipalFor(role));
      publishListedDocuments([documentPath]);
      renderTimeline();
      const rows = await screen.findAllByTestId('timeline-entry-open');
      expect(screen.queryAllByRole('button', { name: 'Restore to this point' })).toHaveLength(
        restores * rows.length,
      );

      await userEvent.click(rows[0]);

      const pane = await screen.findByTestId('timeline-diff-pane');
      expect(within(pane).queryAllByRole('button', { name: /^Restore/ })).toHaveLength(restores);
    },
  );
});

describe('page Timeline diff restore', () => {
  test('Cancel and Escape in the confirmation restore nothing and keep the diff open, and confirming after them restores the version on screen', async () => {
    const restore = await openDiff(1);
    for (const dismiss of [
      () => userEvent.click(screen.getByTestId('timeline-diff-restore-cancel')),
      () => userEvent.keyboard('{Escape}'),
    ]) {
      await userEvent.click(restore);
      await screen.findByRole('dialog');

      await dismiss();

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByTestId('timeline-diff-pane')).toBeTruthy();
      expect(rollback.requests()).toBe(0);
    }

    await userEvent.click(restore);
    await userEvent.click(await screen.findByTestId('timeline-diff-restore-confirm'));

    await waitFor(() =>
      expect(rollback.restored()).toEqual([{ documentPath, version: 'b'.repeat(40) }]),
    );
  });

  test('a restore settled after its diff was closed leaves the diff the person opened next alone', async () => {
    const restoredText = 'Restored words.\n';
    const pageRead = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const version = readsDocumentVersion(input);
      if (version !== null)
        return Response.json(documentVersion(documentPath, version, restoredText));
      if (brainApiRoute(input) !== 'documents/content') return rollback.answer(input);
      await pageRead.promise;
      return Response.json(documentContent(documentPath, restoredText));
    });
    await userEvent.click(await openDiff(0));
    await waitFor(() => expect(rollback.requests()).toBe(1));
    await userEvent.click(screen.getByTestId('timeline-diff-close'));
    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    await userEvent.click(screen.getAllByTestId('timeline-entry-open')[1]);
    const restoreNext = await screen.findByTestId('timeline-diff-restore');

    pageRead.resolve();

    await userEvent.click(restoreNext);
    expect(await screen.findByTestId('timeline-diff-restore-confirm')).toBeTruthy();
    expect(getTimelineDiffSnapshot()?.version).toBe('b'.repeat(40));
  });
});

describe('page Timeline diff restore keyboard focus', () => {
  test.for([
    { restores: 'the latest version, sent at once', index: 0 },
    { restores: 'an earlier version, confirmed first', index: 1 },
  ])(
    'restoring $restores, retains focus while it is sent, ignores duplicates and permits retry',
    async ({ index }) => {
      const restore = await openDiff(index);
      const sender = index === 0 ? restore : await confirmationOf(restore);
      sender.focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(1));
      expect(document.activeElement).toBe(sender);
      await userEvent.keyboard('{Enter} ');
      expect(rollback.requests()).toBe(1);

      rollback.resolve(restoreRefusal('document-not-open'));
      await waitFor(() => expect(sender).not.toHaveAttribute('aria-busy'));
      expect(sender.closest('[data-closed]')).toBeNull();
      expect(document.activeElement).toBe(sender);
      rollback.rearm();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(2));
      rollback.resolve(versionRestoredAnswer(documentPath));
      await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getAllByTestId('timeline-entry-open')[index]),
      );
    },
  );

  test('a confirmed restore with the panel hidden lands on the panel toggle', async () => {
    const restore = await openDiff(1);
    const toggle = panelToggle();
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByTestId('timeline-entry-open')[1].closest('[inert]')).not.toBeNull();
    const confirm = await confirmationOf(restore);
    confirm.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    rollback.resolve(versionRestoredAnswer(documentPath));

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  test('a restore sent at once after switching to another panel tab lands on the panel toggle', async () => {
    const restore = await openDiff(0);
    screen.getByRole('button', { name: 'Comments' }).click();
    await waitFor(() => expect(screen.queryByTestId('timeline-entry-open')).toBeNull());
    expect(screen.getByTestId('timeline-diff-pane')).toBeTruthy();
    restore.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    rollback.resolve(versionRestoredAnswer(documentPath));

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(panelToggle()));
  });

  test('a row Restore success that closes another row’s diff keeps focus on that Restore', async () => {
    renderTimeline();
    const rows = await screen.findAllByTestId('timeline-entry-open');
    await userEvent.click(rows[1]);
    await screen.findByTestId('timeline-diff-pane');
    const [restore] = screen.getAllByTestId('timeline-entry-restore');
    restore.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    rollback.resolve(versionRestoredAnswer(documentPath));

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    await waitFor(() => expect(restore).not.toHaveAttribute('aria-disabled'));
    expect(document.activeElement).toBe(restore);
  });

  test('a pane that unmounts while its diff stays open leaves focus on the body', async () => {
    await openDiff(0);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    expect(document.activeElement).toBe(document.body);

    screen.getByRole('button', { name: 'Switch document' }).click();

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    expect(getTimelineDiffSnapshot()).not.toBeNull();
    expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(2);
    expect(document.activeElement).toBe(document.body);
  });

  test('an unreadable-version refusal returns dialog focus to the surviving close control', async () => {
    const restore = await openDiff(1);
    await userEvent.click(restore);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByTestId('timeline-diff-restore-confirm'));
    await waitFor(() => expect(rollback.requests()).toBe(1));

    rollback.resolve(restoreRefusal('version-unreadable'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(restore.isConnected).toBe(false);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('timeline-diff-close')),
    );
  });
});

describe('page Timeline row restore keyboard focus', () => {
  test('a confirmed restore retains focus while it is sent, ignores duplicates, permits retry and ends on the row’s Restore', async () => {
    renderTimeline();
    const [, restore] = await screen.findAllByTestId('timeline-entry-restore');
    await userEvent.click(restore);
    const confirm = await screen.findByTestId('timeline-entry-restore-confirm');
    confirm.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    expect(document.activeElement).toBe(confirm);
    await userEvent.keyboard('{Enter} ');
    expect(rollback.requests()).toBe(1);

    rollback.resolve(restoreRefusal('document-not-open'));
    await waitFor(() => expect(confirm).not.toHaveAttribute('aria-busy'));
    expect(confirm.closest('[data-closed]')).toBeNull();
    expect(document.activeElement).toBe(confirm);

    rollback.rearm();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(2));
    rollback.resolve(versionRestoredAnswer(documentPath));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restore));
  });

  test('a latest version sent at once retains focus, and pressing or clicking its Restore again sends nothing and opens no diff', async () => {
    renderTimeline();
    const [restore] = await screen.findAllByTestId('timeline-entry-restore');
    restore.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(restore);
    await userEvent.keyboard('{Enter} ');
    await page.getByTestId('timeline-entry-restore').first().click({ force: true });

    expect(rollback.requests()).toBe(1);
    expect(getTimelineDiffSnapshot()).toBeNull();
    expect(document.activeElement).toBe(restore);

    rollback.resolve(versionRestoredAnswer(documentPath));
    await waitFor(() => expect(restore).not.toHaveAttribute('aria-disabled'));
    expect(document.activeElement).toBe(restore);
  });
});
