import { screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import type { SitePage } from '@/lib/publish/site-api';
import { BrainPublishedPagesSection } from './BrainPublishedPagesSection';

const WORKSPACE_ID = 'ws_acme';
const BRAIN_PATH = '/acme/handbook';
const HANDBOOK: SettingsApiBrainSeed = {
  brainId: '4e1c7a2b-8d3f-4b6e-9a0c-1f2e3d4c5b6a',
  workspaceId: WORKSPACE_ID,
  name: 'Handbook',
  alias: 'handbook',
  role: 'owner',
};
const PAGE_ID = '6b2d9f14-3c8e-4a7b-b5d0-2e1f4a3c9d87';
const PAGE_URL = `https://handbook-calm-river.openknowledge.page/${PAGE_ID}`;
const PAGE: SitePage = {
  id: PAGE_ID,
  documentId: '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f',
  documentPath: null,
  url: PAGE_URL,
  title: 'Launch plan',
  status: 'published',
  liveSnapshotId: 'n1',
  liveSourceHash: null,
  lastSnapshotId: 'n1',
  publishedAt: '2026-10-20T09:00:00.000Z',
  unpublishedAt: null,
  createdAt: '2026-10-20T09:00:00.000Z',
  publishedBy: {
    id: SETTINGS_API_ACCOUNT.id,
    name: SETTINGS_API_ACCOUNT.name,
    image: null,
    email: SETTINGS_API_ACCOUNT.email,
  },
};

const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: WORKSPACE_ID,
  brainId: HANDBOOK.brainId,
  brainPath: BRAIN_PATH,
};

function mountPublishedPages(
  role: SettingsApiBrainSeed['role'] = 'owner',
  pages: readonly SitePage[] = [PAGE],
) {
  return mountSettingsSection(
    ({ host }) => (
      <>
        <h1 tabIndex={-1} data-slot="arrival-heading">
          Handbook settings
        </h1>
        <BrainPublishedPagesSection
          host={host}
          scope={SCOPE}
          unavailable={() => <div role="alert">unavailable</div>}
        />
      </>
    ),
    {
      brainPath: BRAIN_PATH,
      workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
      brains: [{ ...HANDBOOK, role }],
      sitePages: { [HANDBOOK.brainId]: pages },
    },
  );
}

async function copyLinkFromRow(h: ReturnType<typeof mountPublishedPages>) {
  await h.user.click(await screen.findByRole('button', { name: 'Actions for Launch plan' }));
  await h.user.click(await screen.findByRole('menuitem', { name: 'Copy link' }));
}

describe('the row menu of a published page', () => {
  test('Copy link puts the page address on the clipboard and the toast shows it', async () => {
    const h = mountPublishedPages();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await copyLinkFromRow(h);

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Link copied', description: PAGE_URL },
      ]),
    );
    expect(written.mock.calls).toEqual([[PAGE_URL]]);
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Actions for Launch plan' }),
      ),
    );
  });

  test('a refused copy says so in a red toast', async () => {
    const h = mountPublishedPages();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await copyLinkFromRow(h);

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: "Couldn't copy the link", description: null },
      ]),
    );
  });
});

describe('unpublishing a page', () => {
  test('an unpublished page leaves the list as soon as the unpublish is confirmed, while the list refreshes, with focus on the page heading', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
    await reread.reached;

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(trigger.isConnected).toBe(false);
    expect(screen.getByText('No published pages yet')).toBeVisible();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Handbook settings' }),
      ),
    );
    expect(
      h.fake.requests.filter((r) => r.operation === 'brains.site.pages.unpublish'),
    ).toHaveLength(1);
    expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(0);
  });

  test('an unpublish that a later publish overtook keeps the page listed while the list refreshes', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    h.fake.replaceEveryAnswer('brains.site.pages.unpublish', {
      ...PAGE,
      liveSnapshotId: 'n2',
      lastSnapshotId: 'n2',
    });
    const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: 'The page was published again in the meantime, so it stays live.',
          description: null,
        },
      ]),
    );
    expect(trigger.isConnected).toBe(true);
    expect(screen.queryByText('No published pages yet')).toBeNull();
  });

  test('unpublishes the version live at confirmation when the list refreshed with the dialog open', async () => {
    const h = mountPublishedPages();
    await h.user.click(await screen.findByRole('button', { name: 'Actions for Launch plan' }));
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
    h.fake.replaceEveryAnswer('brains.site.pages.list', {
      items: [{ ...PAGE, liveSnapshotId: 'n2', lastSnapshotId: 'n2' }],
      nextCursor: null,
    });
    await h.queries.invalidateQueries({ queryKey });
    const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
    await reread.reached;

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByText('No published pages yet')).toBeVisible();
    expect(shownToasts()).toEqual([
      { type: 'success', title: 'Launch plan unpublished', description: null },
    ]);
  });

  test.each(['received during unpublish', 'in flight during unpublish', 'pending at confirmation'])(
    'checks the page when a replacement list response is %s',
    async (listState) => {
      const h = mountPublishedPages();
      const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
      await h.user.click(trigger);
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      const answer = h.fake.hold('brains.site.pages.unpublish', { phase: 'answer' });
      onTestFinished(() => answer.release());
      const confirm = async () => {
        await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
        await answer.reached;
      };
      if (listState !== 'pending at confirmation') await confirm();

      const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
      const replacement = { ...PAGE, liveSnapshotId: 'n2', lastSnapshotId: 'n2' };
      h.fake.replaceEveryAnswer('brains.site.pages.list', {
        items: [replacement],
        nextCursor: null,
      });
      h.fake.replaceEveryAnswer('brains.site.pages.get', replacement);
      const refresh = h.fake.hold('brains.site.pages.list', { phase: 'answer' });
      onTestFinished(() => refresh.release());
      const refreshing = h.queries.invalidateQueries({ queryKey });
      await refresh.reached;
      if (listState === 'pending at confirmation') await confirm();
      if (listState === 'received during unpublish') {
        refresh.release();
        await refreshing;
      }
      const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
      onTestFinished(() => reread.release());
      answer.release();
      await reread.reached;

      await vi.waitFor(() =>
        expect(shownToasts()).toEqual([
          {
            type: 'warning',
            title: 'The page was published again in the meantime, so it stays live.',
            description: null,
          },
        ]),
      );
      expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(
        1,
      );
      expect(trigger.isConnected).toBe(true);
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    },
  );

  test.each(['confirmed', 'lost', 'cut off', 'unreadable'])(
    'reconciles a list refreshed before the server removes the page when the result is %s',
    async (result) => {
      const h = mountPublishedPages();
      await h.user.click(await screen.findByRole('button', { name: 'Actions for Launch plan' }));
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      const write = h.fake.hold('brains.site.pages.unpublish', { phase: 'request' });
      onTestFinished(() => write.release());
      if (result === 'lost')
        h.fake.failNext('brains.site.pages.unpublish', { status: 503, applied: true });
      if (result === 'cut off')
        h.fake.failNext('brains.site.pages.unpublish', { answer: 'none', applied: true });
      if (result === 'unreadable') h.fake.failNext('brains.site.pages.get', { status: 500 });
      await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
      await write.reached;

      const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
      h.fake.replaceEveryAnswer('brains.site.pages.list', {
        items: [{ ...PAGE, liveSnapshotId: 'n2', lastSnapshotId: 'n2' }],
        nextCursor: null,
      });
      await h.queries.invalidateQueries({ queryKey });
      const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
      onTestFinished(() => reread.release());
      write.release();
      await reread.reached;

      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(
        1,
      );
      if (result === 'unreadable') {
        expect(shownToasts()).toEqual([
          {
            type: 'warning',
            title: "It isn't clear whether the page was unpublished. Reload the page to check.",
            description: null,
          },
        ]);
      } else {
        expect(shownToasts()).toEqual([
          { type: 'success', title: 'Launch plan unpublished', description: null },
        ]);
        expect(await screen.findByText('No published pages yet')).toBeVisible();
      }
    },
  );

  test.each([
    {
      status: 'unpublishing',
      liveSnapshotId: 'n1',
      type: 'warning',
      title: "It isn't clear whether the page was unpublished. Reload the page to check.",
    },
    {
      status: 'publishing',
      liveSnapshotId: 'n2',
      type: 'warning',
      title: 'The page was published again in the meantime, so it stays live.',
    },
    {
      status: 'publishing',
      liveSnapshotId: null,
      type: 'success',
      title: 'Launch plan unpublished',
    },
  ])(
    'an unpublish answered with $status and live snapshot $liveSnapshotId keeps the page listed and reports $type',
    async ({ status, liveSnapshotId, type, title }) => {
      const h = mountPublishedPages();
      const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
      await h.user.click(trigger);
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      h.fake.replaceEveryAnswer('brains.site.pages.unpublish', {
        ...PAGE,
        status,
        liveSnapshotId,
        lastSnapshotId: 'n3',
      });
      const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
      onTestFinished(() => reread.release());

      await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
      await reread.reached;

      await vi.waitFor(() => {
        expect(shownToasts()).toEqual([{ type, title, description: null }]);
        expect(trigger.isConnected).toBe(liveSnapshotId !== null);
        if (status === 'publishing') expect(screen.getByText('Publishing')).toBeVisible();
        expect(screen.queryByText('No published pages yet')).toBeNull();
      });
    },
  );

  test.each([503, 500])(
    'an unpublish answered with %s checks the page and reports an unclear outcome if still live',
    async (status) => {
      const h = mountPublishedPages();
      const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
      await h.user.click(trigger);
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      h.fake.failNext('brains.site.pages.unpublish', { status });

      await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));

      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        "It isn't clear whether the page was unpublished. Reload the page to check.",
      );
      expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(
        1,
      );
      expect(
        h.fake.requests.filter((r) => r.operation === 'brains.site.pages.unpublish'),
      ).toHaveLength(1);
      expect(trigger.isConnected).toBe(true);
    },
  );

  test('an unpublish the server refuses says so in the confirmation and keeps the page listed', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    h.fake.setBrainRole(HANDBOOK.brainId, 'viewer');

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "You can't unpublish this page.",
    );
    expect(
      h.fake.requests.filter((r) => r.operation === 'brains.site.pages.unpublish'),
    ).toHaveLength(1);
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(trigger).toBeVisible();
  });

  test('says what unpublishing does, and returns focus to the row menu when Cancel closes the confirmation', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Unpublish Launch plan?' });
    expect(
      within(dialog).getByText(/^Visitors will see a not-found page within a few minutes\./),
    ).toBeVisible();

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.unpublish')).toEqual(
      [],
    );
  });
});

describe('the list of published pages', () => {
  const HOUR_MS = 3_600_000;
  const LENA = {
    id: 'user_lena_00000000000000000000000',
    name: 'Lena Park',
    image: null,
    email: 'lena@acme.test',
  };

  function sitePage(title: string, hoursAgo: number, change: Partial<SitePage> = {}): SitePage {
    const id = crypto.randomUUID();
    return {
      ...PAGE,
      id,
      url: `https://handbook-calm-river.openknowledge.page/${id}`,
      title,
      publishedAt: new Date(Date.now() - hoursAgo * HOUR_MS).toISOString(),
      ...change,
    };
  }

  test('shows the last published first, and for each page where it lives, when it was published, its state and who published it', async () => {
    mountPublishedPages('owner', [
      sitePage('Launch plan', 50, {
        documentPath: 'engineering/launch-plan.md',
        publishedBy: LENA,
      }),
      sitePage('Old notes', 1, { status: 'unpublished', liveSnapshotId: null, publishedBy: null }),
      sitePage('Search relevance', 74, {
        status: 'failed',
        liveSnapshotId: null,
        publishedBy: null,
      }),
      sitePage('Launch plan', 2, { documentPath: 'marketing/launch-plan.md' }),
    ]);

    const table = await screen.findByRole('table', { name: 'Published pages' });
    const rows = within(table).getAllByRole('row').slice(1);
    const shown = rows.map((row) =>
      within(row)
        .getAllByRole('cell')
        .slice(0, 4)
        .map((cell) => cell.innerText.split('\n')),
    );
    expect(shown).toEqual([
      [['Launch plan', 'marketing/launch-plan.md'], ['2 hours ago'], ['Live'], ['S', 'You']],
      [['Launch plan', 'engineering/launch-plan.md'], ['2 days ago'], ['Live'], ['L', 'Lena Park']],
      [['Search relevance'], ['3 days ago'], ['Publish failed'], ['']],
    ]);
    expect(rows.map((row) => within(row).queryByRole('button') !== null)).toEqual([
      true,
      true,
      false,
    ]);
  });

  test('takes the page whose menu was used offline, also after the question for another page was cancelled', async () => {
    const pricing = sitePage('Pricing', 2);
    const roadmap = sitePage('Roadmap', 5);
    const h = mountPublishedPages('owner', [pricing, roadmap]);
    const askToUnpublish = async (title: string) => {
      await h.user.click(await screen.findByRole('button', { name: `Actions for ${title}` }));
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      return within(await screen.findByRole('alertdialog', { name: `Unpublish ${title}?` }));
    };

    await h.user.click((await askToUnpublish('Pricing')).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await h.user.click(
      (await askToUnpublish('Roadmap')).getByRole('button', { name: 'Unpublish' }),
    );

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Actions for Pricing' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Actions for Roadmap' })).toBeNull();
    expect(
      h.fake.requests
        .filter((r) => r.operation === 'brains.site.pages.unpublish')
        .map((r) => r.params.pageId),
    ).toEqual([roadmap.id]);
  });

  test('lets a viewer copy and open a live page while it is published again, but not unpublish it', async () => {
    const pricing = sitePage('Pricing', 2, { status: 'publishing' });
    const h = mountPublishedPages('viewer', [pricing]);

    await h.user.click(await screen.findByRole('button', { name: 'Actions for Pricing' }));

    expect(screen.getByText('Publishing')).toBeVisible();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Copy link', 'Open page']);
    expect(items[1]).toHaveAttribute('href', pricing.url);
  });
});

describe('a page whose status the app does not know', () => {
  test('is listed as live while the server names a live snapshot for it', async () => {
    mountPublishedPages('owner', [{ ...PAGE, status: 'archived' }]);

    expect(await screen.findByRole('button', { name: 'Actions for Launch plan' })).toBeVisible();
    expect(screen.getByText('Live')).toBeVisible();
  });

  test('is left out of the list when no snapshot of it is live', async () => {
    mountPublishedPages('owner', [{ ...PAGE, status: 'archived', liveSnapshotId: null }]);

    expect(await screen.findByText('No published pages yet')).toBeVisible();
  });
});

describe('a brain with no published pages', () => {
  test('tells an Owner that pages they publish show up here', async () => {
    mountPublishedPages('owner', []);

    expect(
      await screen.findByText('Pages you publish from the Share dialog show up here.'),
    ).toBeVisible();
  });

  test('tells a Viewer where published pages show up without saying they can publish', async () => {
    mountPublishedPages('viewer', []);

    expect(await screen.findByText('Pages published from this brain show up here.')).toBeVisible();
    expect(screen.queryByText('Pages you publish from the Share dialog show up here.')).toBeNull();
  });
});
