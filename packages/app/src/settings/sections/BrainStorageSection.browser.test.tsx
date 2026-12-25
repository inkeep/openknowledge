import { act, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import {
  markDocRefusedForStorage,
  resetBrainStorageStoreForTests,
} from '@/lib/brain-storage-store';
import { refreshChannelReads } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainOnlyBytes,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiFilesSeed,
  type SettingsApiOperation,
  type SettingsApiStoredBytes,
  type SettingsApiStoredFile,
  type SettingsApiUsageLimits,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import { largestFilesKey } from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { hashFromAssetPath } from '@/lib/doc-hash';
import {
  preferMotion,
  reduceMotionInThisFile,
} from '../../../tests/foundation/preferred-motion.test-helper';
import { BrainStorageSection } from './BrainStorageSection';

reduceMotionInThisFile();

const GB = 1_000_000_000;
const MB = 1_000_000;
const WORKSPACE_ID = 'ws_acme';
const OTHER_BRAINS_ID = '1f7c3a9e-5d2b-4e8f-a6c0-9b4d2e1f3a5c';
const BRAIN_PATH = '/acme/research';
const RESEARCH: SettingsApiBrainSeed = {
  brainId: '7a3c1e2b-9d4f-4c6e-8b0a-2f1e3d4c5b6a',
  workspaceId: WORKSPACE_ID,
  name: 'Research',
  alias: 'research',
  role: 'editor',
};
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: WORKSPACE_ID,
  brainId: RESEARCH.brainId,
  brainPath: BRAIN_PATH,
};

let itemIds = 0;

function nextItemId(): string {
  itemIds += 1;
  return `00000000-0000-4000-8000-${String(itemIds).padStart(12, '0')}`;
}

function item(path: string, size: number, historyBytes = 0): SettingsApiStoredFile {
  return { id: nextItemId(), path, size, historyBytes };
}

const FILES = [
  item('research/customer-notes.md', 120 * MB, 1800 * MB),
  item('research/interviews/log.md', 300 * MB, 1200 * MB),
  item('research/metrics.md', 100 * MB, 900 * MB),
  item('research/competitors.mdx', 60 * MB, 700 * MB),
  item('research/roadmap.md', 40 * MB, 500 * MB),
  item('research/glossary.md', 20 * MB, 200 * MB),
  item('research/archive/2025.md', 10 * MB, 90 * MB),
];
const ASSETS = [item('assets/demo.mp4', 800 * MB, 100 * MB), item('assets/diagram.png', 4 * MB)];

const LISTED: SettingsApiFilesSeed = {
  documents: FILES,
  assets: ASSETS,
};

interface WorkspaceUsageSeed {
  readonly limits: SettingsApiUsageLimits;
  readonly total: Required<SettingsApiStoredBytes>;
}

const WORKSPACE_USAGE: WorkspaceUsageSeed = {
  limits: { documentStorage: 10 * GB, assetStorage: 25 * GB },
  total: { text: 3.4 * GB, files: 18.2 * GB },
};

const COUNTED: SettingsApiStoredBytes = { text: 1.2 * GB, files: 4.62 * GB };

const BRAIN_ONLY: SettingsApiBrainOnlyBytes = {
  databaseStorage: 8_400_000_000,
  retainedAssetStorage: 4.8 * GB,
  historyStorage: 6_870_000_000,
  trashStorage: 0,
};

const REPORTED: SettingsApiBrainSeed = {
  ...RESEARCH,
  storedBytes: COUNTED,
  brainOnlyBytes: BRAIN_ONLY,
};

function percentOf(bytes: number, of: number): string {
  return `${(bytes / of) * 100}%`;
}

function segmentWidths(meter: HTMLElement): [string | null, string][] {
  return [...meter.querySelectorAll<HTMLElement>('[data-segment]')].map((segment) => [
    segment.getAttribute('data-segment'),
    segment.style.getPropertyValue('--segment-width'),
  ]);
}

function segmentColor(meter: HTMLElement, key: string): string {
  const segment = meter.querySelector(`[data-segment="${key}"]`);
  if (segment === null) throw new Error(`no ${key} segment`);
  return getComputedStyle(segment).backgroundColor;
}

function legendItem(meter: HTMLElement, key: string): HTMLElement {
  const item = meter.querySelector<HTMLElement>(`[data-legend="${key}"]`);
  if (item === null) throw new Error(`no ${key} legend item`);
  return item;
}

function legendItems(meter: HTMLElement): (string | null)[][] {
  return [...meter.querySelectorAll('[data-legend]')].map((item) => [
    item.getAttribute('data-legend'),
    ...[...item.children].map((part) => part.textContent).filter((text) => text !== ''),
  ]);
}

function shownValue(meter: HTMLElement): string | null {
  return meter.querySelector('[data-meter-value]')?.textContent ?? null;
}

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

function mountStorage({
  brain: seeded = RESEARCH,
  files = LISTED,
  usage = WORKSPACE_USAGE,
  listed = true,
}: {
  readonly brain?: SettingsApiBrainSeed;
  readonly files?: SettingsApiFilesSeed;
  readonly usage?: WorkspaceUsageSeed;
  readonly listed?: boolean;
} = {}) {
  const brain = { text: seeded.storedBytes?.text ?? 0, files: seeded.storedBytes?.files ?? 0 };
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainStorageSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          workspaceStorageLink={<a href="/acme/~/settings/storage">View</a>}
          fileLink={(hash) => <FileAnchor href={`${BRAIN_PATH}/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Retry</Button>
            </div>
          )}
        />
      ),
    {
      brainPath: BRAIN_PATH,
      workspaces: listed
        ? [
            {
              workspaceId: WORKSPACE_ID,
              name: 'Acme',
              alias: 'acme',
              role: 'owner',
              usageLimits: usage.limits,
            },
          ]
        : [],
      brains: [seeded],
      privateBrains: [
        {
          brainId: OTHER_BRAINS_ID,
          workspaceId: WORKSPACE_ID,
          storedBytes: {
            text: usage.total.text - brain.text,
            files: usage.total.files - brain.files,
          },
        },
      ],
      files: { [seeded.brainId]: files },
    },
  );
}

function region(name: string): Promise<HTMLElement> {
  return screen.findByRole('region', { name });
}

async function itemNames(name = 'Largest documents'): Promise<string[]> {
  const table = await screen.findByRole('table', { name });
  return within(table)
    .getAllByRole('button', { name: /^Actions for / })
    .map((button) => button.getAttribute('aria-label')?.replace('Actions for ', '') ?? '');
}

function sent(fake: SettingsApiFake, operation: SettingsApiOperation) {
  return fake.requests.filter((request) => request.operation === operation);
}

function operationsAfter(fake: SettingsApiFake, index: number): SettingsApiOperation[] {
  return fake.requests.slice(index).map((request) => request.operation);
}

function actionsFor(path: string): Promise<HTMLElement> {
  return screen.findByRole('button', { name: `Actions for ${path}` });
}

async function openMenu(h: ReturnType<typeof mountStorage>, path: string) {
  const brain = settingsKeys(SETTINGS_API_ACCOUNT.id).brain(RESEARCH.brainId);
  await vi.waitFor(() => expect(h.queries.getQueryState(brain)?.status).toBe('success'));
  await h.user.click(await actionsFor(path));
  return screen.findByRole('menu');
}

async function moveToTrash(h: ReturnType<typeof mountStorage>, path: string) {
  await h.user.click(
    within(await openMenu(h, path)).getByRole('menuitem', { name: 'Move to Trash' }),
  );
}

async function confirmPermanentDelete(h: ReturnType<typeof mountStorage>, path: string) {
  await h.user.click(
    within(await openMenu(h, path)).getByRole('menuitem', { name: 'Permanently delete' }),
  );
  const dialog = await screen.findByRole('alertdialog', { name: `Permanently delete ${path}?` });
  await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));
  return dialog;
}

function reportedWith(bytes: SettingsApiBrainOnlyBytes): SettingsApiBrainSeed {
  return { ...REPORTED, brainOnlyBytes: { ...BRAIN_ONLY, ...bytes } };
}

async function usageRead(h: ReturnType<typeof mountStorage>) {
  const key = settingsKeys(SETTINGS_API_ACCOUNT.id).brainUsage(RESEARCH.brainId);
  await vi.waitFor(() => expect(h.queries.getQueryState(key)?.status).toBe('success'));
}

describe('brain capacity', () => {
  test('shows the database used of its limit in one meter with the sizes of its four parts, the uploads kept against theirs, and no notice while both are under their warnings', async () => {
    const h = mountStorage({ brain: REPORTED });
    const section = await region('Brain capacity');

    const meter = await within(section).findByRole('meter', { name: 'Used' });
    expect(meter.getAttribute('aria-valuetext')).toBe(
      '8.4 GB of 9.5 GB: Documents 1.2 GB, History 6.9 GB, Trash 0 B, Other 330 MB',
    );
    expect(section.textContent).toContain('8.4 GB of 9.5 GB');
    expect(section.textContent).toContain(
      "Each brain can hold up to 9.5 GB of pages, history and other brain data, and up to 100 GB of uploads. These limits are separate from Acme's plan and cannot be raised.",
    );
    const rows = [...section.querySelectorAll('[data-segment]')].map((segment) =>
      segment.getAttribute('data-segment'),
    );
    expect(rows).toEqual(['files', 'history', 'other']);
    for (const [label, description, size] of [
      ['Documents', 'Pages and other editable files', '1.2 GB'],
      ['History', 'Earlier versions of files', '6.9 GB'],
      ['Trash', 'Deleted files and their history', '0 B'],
      ['Other', 'Comments, links, search and other brain data', '330 MB'],
    ] as const) {
      const row = within(section).getByText(description).parentElement?.parentElement;
      expect(row?.textContent).toBe(`${label}${description}${size}`);
    }
    expect(
      sent(h.fake, 'brains.get').filter((request) => request.params.includeUsage === 'true'),
    ).not.toEqual([]);
    const uploaded = await within(section).findByRole('meter', { name: 'Uploaded' });
    expect(uploaded.getAttribute('aria-valuetext')).toBe('4.8 GB of 100 GB');
    expect(uploaded.getAttribute('aria-valuenow')).toBe(String(4.8 * GB));
    expect(uploaded.getAttribute('aria-valuemax')).toBe(String(100 * GB));
    expect(uploaded.querySelector('[data-slot="meter-track"]')).not.toBeNull();
    expect(
      within(uploaded).getByText(
        'Uploads, with earlier versions and deleted uploads not yet erased',
      ),
    ).toBeVisible();
    expect(
      within(uploaded).getByText('4.8 GB of 100 GB').closest('[aria-hidden="true"]'),
    ).not.toBeNull();
    expect(within(section).queryByRole('status')).toBeNull();
    expect(within(section).queryByRole('alert')).toBeNull();
  });

  test('a brain whose uploads are near the brain storage limit is told so above the capacity card', async () => {
    mountStorage({ brain: reportedWith({ retainedAssetStorage: 80 * GB }) });
    const section = await region('Brain capacity');
    expect((await within(section).findByRole('status')).textContent).toContain(
      'This brain is close to the 100 GB brain storage limit',
    );
  });

  test('a brain over its upload limit gets an alert that new uploads are refused', async () => {
    mountStorage({ brain: reportedWith({ retainedAssetStorage: 100 * GB + 1 }) });
    const alert = await within(await region('Brain capacity')).findByRole('alert');
    expect(alert.textContent).toContain('This brain has reached the 100 GB brain storage limit');
    expect(alert.textContent).toContain('New uploads are refused.');
  });

  test.each([
    {
      status: 'over',
      databaseStorage: 9_600_000_000,
      role: 'alert',
      text: "This brain is full. Keep this window open so you don't lose unsaved changes.",
    },
    {
      status: 'near',
      databaseStorage: 8_550_000_000,
      role: 'status',
      text: 'This brain is 90% full.',
    },
  ])(
    'a brain whose database is $status its limit says so',
    async ({ databaseStorage, role, text }) => {
      mountStorage({ brain: reportedWith({ databaseStorage }) });
      const section = await region('Brain capacity');
      const notice = await within(section).findByRole(role);
      await vi.waitFor(() => expect(notice.textContent).toContain(text));
    },
  );

  test('a window that had a save refused for storage shows the brain as full while its usage still reads near', async () => {
    markDocRefusedForStorage('research/customer-notes.md');
    onTestFinished(resetBrainStorageStoreForTests);
    mountStorage({ brain: reportedWith({ databaseStorage: 9_300_000_000 }) });
    const section = await region('Brain capacity');
    const notice = await within(section).findByRole('alert');
    await vi.waitFor(() =>
      expect(notice.textContent).toContain(
        "This brain is full. Keep this window open so you don't lose unsaved changes.",
      ),
    );
  });

  test.each([
    {
      status: 'over',
      databaseStorage: 9_600_000_000,
      role: 'alert',
      text: 'This brain is full. Ask a brain Owner or Editor to free space.',
    },
    {
      status: 'near',
      databaseStorage: 8_550_000_000,
      role: 'status',
      text: 'This brain is 90% full.',
    },
  ])(
    'a viewer of a brain $status its limit is told so without advice for editors',
    async ({ databaseStorage, role, text }) => {
      const h = mountStorage({ brain: { ...reportedWith({ databaseStorage }), role: 'viewer' } });
      const section = await region('Brain capacity');
      const notice = await within(section).findByRole(role);
      const brain = settingsKeys(SETTINGS_API_ACCOUNT.id).brain(RESEARCH.brainId);
      await vi.waitFor(() => expect(h.queries.getQueryState(brain)?.status).toBe('success'));
      expect(notice.textContent).toBe(text);
    },
  );

  test('a brain that is not kept in the Cloud lists its largest files without showing Cloud capacity figures or an error', async () => {
    const h = mountStorage({ brain: REPORTED });
    h.fake.replaceEveryAnswer('brains.get', {
      kind: 'federated',
      id: RESEARCH.brainId,
      usage: { bytes: 1024 },
    });
    expect(await itemNames()).toContain('research/customer-notes.md');
    await usageRead(h);
    await vi.waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Brain capacity' })).toBeNull();
      expect(screen.queryByRole('meter', { name: 'Used' })).toBeNull();
    });
    expect(screen.queryByText('unavailable')).toBeNull();
  });
});

describe('workspace capacity', () => {
  test('a failed workspace usage read fails only Workspace capacity, and Retry shows it', async () => {
    const h = mountStorage();
    h.fake.setUsageUnavailable(WORKSPACE_ID, true);
    const failed = await region('Workspace capacity');
    const alert = await within(failed).findByRole('alert', undefined, { timeout: 4000 });
    for (const other of ['Brain capacity', 'Largest items'])
      expect(within(await region(other)).queryByText('unavailable')).toBeNull();
    h.fake.setUsageUnavailable(WORKSPACE_ID, false);
    await h.user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(within(failed).queryByText('unavailable')).toBeNull());
    expect(within(failed).queryByRole('alert')).toBeNull();
    expect(await within(failed).findByRole('meter', { name: 'Documents' })).toBeTruthy();
  });

  test.each([
    ['brains.get', 'Brain capacity'],
    ['brains.files.list', 'Largest items'],
  ] as const)('a failed %s read fails only %s, and Retry shows it', async (operation, name) => {
    const h = mountStorage();
    const recover = h.fake.failEvery(
      operation,
      { status: 500 },
      (request) => operation !== 'brains.get' || request.params.includeUsage === 'true',
    );
    const failed = await region(name);
    const alert = await within(failed).findByRole('alert');
    for (const other of ['Brain capacity', 'Workspace capacity', 'Largest items'].filter(
      (title) => title !== name,
    ))
      expect(within(await region(other)).queryByText('unavailable')).toBeNull();
    recover();
    await h.user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(within(failed).queryByText('unavailable')).toBeNull());
    expect(within(failed).queryByRole('alert')).toBeNull();
  });

  test('shows documents and assets against the plan with a way to workspace storage, and this brain and other brains in a legend under each bar', async () => {
    const h = mountStorage({ brain: { ...RESEARCH, storedBytes: COUNTED } });
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    const assets = within(section).getByRole('meter', { name: 'Assets' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(section.textContent).toContain(
      'Shared by every brain in Acme. Only current documents and assets count, not history or trash.',
    );
    expect(within(section).getByRole('link', { name: 'View' })).toBeTruthy();
    expect(sent(h.fake, 'workspaces.get').map((request) => request.params)).toContainEqual({
      workspaceId: WORKSPACE_ID,
      includeUsage: 'true',
    });
    expect(legendItems(files)).toEqual([
      ['brain', 'This brain', '1.2 GB'],
      ['rest', 'Other brains', '2.2 GB'],
    ]);
    expect(legendItems(assets)).toEqual([
      ['brain', 'This brain', '4.6 GB'],
      ['rest', 'Other brains', '13.6 GB'],
    ]);
    expect(shownValue(files)).toBe('3.4 GB of 10 GB');
    expect(shownValue(assets)).toBe('18.2 GB of 25 GB');
    expect(files.getAttribute('aria-valuetext')).toBe(
      '3.4 GB of 10 GB, this brain 1.2 GB, other brains 2.2 GB',
    );
    expect(assets.getAttribute('aria-valuetext')).toBe(
      '18.2 GB of 25 GB, this brain 4.6 GB, other brains 13.6 GB',
    );
    expect(segmentWidths(files)).toEqual([
      ['brain', percentOf(1.2 * GB, 10 * GB)],
      ['rest', percentOf(3.4 * GB - 1.2 * GB, 10 * GB)],
    ]);
    expect(segmentWidths(assets)).toEqual([
      ['brain', percentOf(4.62 * GB, 25 * GB)],
      ['rest', percentOf(18.2 * GB - 4.62 * GB, 25 * GB)],
    ]);
    for (const meter of [files, assets]) {
      expect(segmentColor(meter, 'rest')).not.toBe(segmentColor(meter, 'brain'));
      for (const key of ['brain', 'rest']) {
        const swatch = legendItem(meter, key).firstElementChild;
        expect(swatch === null ? null : getComputedStyle(swatch).backgroundColor).toBe(
          segmentColor(meter, key),
        );
      }
    }
  });

  test('a brain that has not counted itself yet shows 0 as its share, and the rest as other brains', async () => {
    mountStorage();
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(legendItems(files)).toEqual([
      ['brain', 'This brain', '0 B'],
      ['rest', 'Other brains', '3.4 GB'],
    ]);
    expect(files.getAttribute('aria-valuetext')).toBe(
      '3.4 GB of 10 GB, this brain 0 B, other brains 3.4 GB',
    );
    expect(within(section).queryByText(/Not counted yet/)).toBeNull();
  });

  test.each([
    ['failed', 'error'],
    ['still loading', 'pending'],
  ] as const)(
    'while the read of this brain has %s, the bar is one workspace segment with no legend',
    async (state, status) => {
      const h = mountStorage({ brain: { ...RESEARCH, storedBytes: COUNTED } });
      const first = h.fake.hold('brains.get', { phase: 'request' });
      const second = h.fake.hold('brains.get', { phase: 'request' });
      onTestFinished(() => {
        first.release();
        second.release();
      });
      const [reached] = await Promise.all([first.reached, second.reached]);
      const [usageRead, plainRead] =
        reached.params.includeUsage === 'true' ? [first, second] : [second, first];
      const brainUsage = settingsKeys(SETTINGS_API_ACCOUNT.id).brainUsage(RESEARCH.brainId);
      if (state === 'failed') {
        h.fake.failNext('brains.get', { status: 404 });
        usageRead.release();
        await vi.waitFor(() => expect(h.queries.getQueryState(brainUsage)?.status).toBe(status));
      }
      plainRead.release();
      await vi.waitFor(() => expect(h.queries.getQueryState(brainUsage)?.status).toBe(status));
      const section = await region('Workspace capacity');
      const files = await within(section).findByRole('meter', { name: 'Documents' });
      expect(shownValue(files)).toBe('3.4 GB of 10 GB');
      expect(files.getAttribute('aria-valuetext')).toBe('3.4 GB of 10 GB');
      expect(segmentWidths(files)).toEqual([['rest', percentOf(3.4 * GB, 10 * GB)]]);
      expect(section.querySelector('[data-legend]')).toBeNull();
      expect(within(section).queryByText(/This brain/)).toBeNull();
      expect(within(section).queryByRole('alert')).toBeNull();
    },
  );

  test('a workspace over its plan keeps the overage badge beside the value, and the legend', async () => {
    mountStorage({
      brain: { ...RESEARCH, storedBytes: COUNTED },
      usage: { ...WORKSPACE_USAGE, total: { ...WORKSPACE_USAGE.total, text: 11 * GB } },
    });
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(shownValue(files)).toBe('11 GB of 10 GB1 GB over');
    expect(legendItems(files)).toEqual([
      ['brain', 'This brain', '1.2 GB'],
      ['rest', 'Other brains', '9.8 GB'],
    ]);
    expect(files.getAttribute('aria-valuetext')).toBe(
      '11 GB of 10 GB, 1 GB over the plan, this brain 1.2 GB, other brains 9.8 GB',
    );
    expect(segmentWidths(files)).toEqual([
      ['brain', percentOf(1.2 * GB, 11 * GB)],
      ['rest', percentOf(11 * GB - 1.2 * GB, 11 * GB)],
    ]);
  });

  test('a plan with no limit shows what is used, with no bar and no legend', async () => {
    const h = mountStorage({
      brain: { ...RESEARCH, storedBytes: COUNTED },
      usage: { ...WORKSPACE_USAGE, limits: { ...WORKSPACE_USAGE.limits, assetStorage: null } },
    });
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(
      h.queries.getQueryState(settingsKeys(SETTINGS_API_ACCOUNT.id).brainUsage(RESEARCH.brainId))
        ?.status,
    ).toBe('success');
    const assets = within(section).getByRole('meter', { name: 'Assets' });
    expect(shownValue(assets)).toBe('18.2 GB used');
    expect(assets.getAttribute('aria-valuetext')).toBe('18.2 GB used, no limit');
    expect(assets.querySelector('[data-slot="meter-track"]')).toBeNull();
    expect(legendItems(assets)).toEqual([]);
  });

  test('at phone width the legend wraps inside its row with no horizontal scroll', async () => {
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(390, 844);
    mountStorage({ brain: { ...RESEARCH, storedBytes: COUNTED } });
    const section = await region('Workspace capacity');
    const assets = await within(section).findByRole('meter', { name: 'Assets' });
    await vi.waitFor(() => expect(legendItems(assets)).toHaveLength(2));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    );
    const row = assets.getBoundingClientRect();
    for (const item of assets.querySelectorAll('[data-legend]')) {
      const box = item.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(row.left);
      expect(box.right).toBeLessThanOrEqual(row.right);
    }
  });

  test('is left out for a reader who does not belong to the workspace', async () => {
    const h = mountStorage({ listed: false });
    await vi.waitFor(() =>
      expect(
        sent(h.fake, 'workspaces.get').filter(
          (request) =>
            request.params.workspaceId === WORKSPACE_ID && request.params.includeUsage === 'true',
        ).length,
      ).toBeGreaterThan(0),
    );
    await within(await region('Brain capacity')).findByRole('meter', { name: 'Used' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Workspace capacity' })).toBeNull(),
    );
    expect(await region('Largest items')).toBeTruthy();
  });
});

describe('largest items', () => {
  test('lists the five largest documents with their size and history, and Show more reveals the rest and moves focus there, where a later change to the list leaves it', async () => {
    const h = mountStorage();
    expect(await itemNames()).toEqual([
      'research/customer-notes.md',
      'research/interviews/log.md',
      'research/metrics.md',
      'research/competitors.mdx',
      'research/roadmap.md',
    ]);
    const table = screen.getByRole('table', { name: 'Largest documents' });
    expect(within(table).getByText('customer-notes')).toBeVisible();
    expect(within(table).getByText('research/customer-notes.md')).toBeVisible();
    expect(within(table).getByText('1.9 GB')).toBeVisible();

    await h.user.click(screen.getByRole('button', { name: 'Show more documents' }));

    expect(await itemNames()).toHaveLength(FILES.length);
    expect(screen.queryByRole('button', { name: 'Show more documents' })).toBeNull();
    expect(document.activeElement?.textContent).toBe('glossary');

    h.fake.files.get(RESEARCH.brainId)?.documents.splice(0, 1);
    await h.queries.invalidateQueries({ queryKey: largestFilesKey(SCOPE) });

    await vi.waitFor(async () =>
      expect(await itemNames()).not.toContain('research/customer-notes.md'),
    );
    expect(document.activeElement?.textContent).toBe('glossary');
  });

  test('ranks a small page edited many times above a large page edited once', async () => {
    mountStorage({
      files: {
        ...LISTED,
        documents: [
          item('research/big.md', 500 * MB),
          item('research/edited.md', 10 * MB, 900 * MB),
        ],
      },
    });
    expect(await itemNames()).toEqual(['research/edited.md', 'research/big.md']);
    const table = screen.getByRole('table', { name: 'Largest documents' });
    expect(within(table).getByText('910 MB')).toBeVisible();
    expect(within(table).getByText('500 MB')).toBeVisible();
  });

  test('a capacity signal reads the brain usage and the workspace usage again', async () => {
    const h = mountStorage({ brain: REPORTED });
    await within(await region('Workspace capacity')).findByRole('meter', { name: 'Documents' });
    await region('Brain capacity');
    const brainReads = sent(h.fake, 'brains.get').length;
    const workspaceReads = sent(h.fake, 'workspaces.get').length;
    act(() => refreshChannelReads(['capacity']));
    await vi.waitFor(() => {
      expect(sent(h.fake, 'brains.get').length).toBeGreaterThan(brainReads);
      expect(sent(h.fake, 'workspaces.get').length).toBeGreaterThan(workspaceReads);
    });
  });

  test('a brain with no assets says so', async () => {
    const h = mountStorage({ files: { ...LISTED, assets: [] } });
    await itemNames();
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    expect(await screen.findByText('No assets yet')).toBeVisible();
  });

  test('the toggle switches to assets, read only then, and Open links to the document or the asset', async () => {
    const h = mountStorage();
    await itemNames();
    const file = within(await openMenu(h, 'research/interviews/log.md')).getByRole('menuitem', {
      name: 'Open',
    });
    expect(file.getAttribute('href')).toBe(`${BRAIN_PATH}/#/research/interviews/log.md`);
    await h.user.keyboard('{Escape}');
    const kinds = () =>
      sent(h.fake, 'brains.files.list').map((request) => request.params['kind[0]']);
    expect(kinds()).toEqual(['document']);
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    expect(await itemNames('Largest assets')).toEqual(['assets/demo.mp4', 'assets/diagram.png']);
    expect(screen.queryByRole('button', { name: 'Show more assets' })).toBeNull();
    expect(kinds()).toEqual(['document', 'asset']);
    const asset = within(await openMenu(h, 'assets/demo.mp4')).getByRole('menuitem', {
      name: 'Open',
    });
    expect(asset.getAttribute('href')).toBe(
      `${BRAIN_PATH}/${hashFromAssetPath('assets/demo.mp4')}`,
    );
  });

  test('Move to Trash takes the row out at once, before the server answers, and moves focus to the next row; the path lands in the trash, and the space and the list are read again', async () => {
    const h = mountStorage();
    await itemNames();
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const before = h.fake.requests.length;
    await moveToTrash(h, 'research/metrics.md');
    await answer.reached;

    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    await vi.waitFor(async () =>
      expect(document.activeElement).toBe(await actionsFor('research/competitors.mdx')),
    );

    const reread = h.fake.hold('brains.files.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    answer.release();
    await reread.reached;
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
    expect(await itemNames()).not.toContain('research/metrics.md');
    const after = operationsAfter(h.fake, before);
    expect(after[0]).toBe('brains.documents.delete');
    await vi.waitFor(() =>
      expect(operationsAfter(h.fake, before)).toEqual(
        expect.arrayContaining(['brains.get', 'brains.files.list']),
      ),
    );
    const metrics = FILES.find((file) => file.path === 'research/metrics.md');
    expect(sent(h.fake, 'brains.documents.delete').map((request) => request.params)).toEqual([
      { brainId: RESEARCH.brainId, documentId: metrics?.id },
    ]);
    expect(h.fake.trash.get(RESEARCH.brainId)?.entries.map((entry) => entry.path)).toEqual([
      'research/metrics.md',
    ]);
  });

  test('a move to the trash with motion on takes its row out while its menu is still closing and moves focus to the next row', async () => {
    const h = mountStorage();
    await itemNames();
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    await preferMotion('no-preference');
    const next = await actionsFor('research/competitors.mdx');
    const closing = await openMenu(h, 'research/metrics.md');
    closing.setAttribute('data-test-held-menu-exit', '');
    const heldExit = document.createElement('style');
    heldExit.textContent =
      '[data-test-held-menu-exit][data-closed] { animation-play-state: paused !important; }';
    document.head.append(heldExit);
    onTestFinished(() => heldExit.remove());
    const arrival = new Promise<{ readonly fromMenu: boolean; readonly menuExiting: boolean }>(
      (resolve) => {
        next.addEventListener(
          'focusin',
          ({ relatedTarget }) =>
            resolve({
              fromMenu: relatedTarget instanceof Node && closing.contains(relatedTarget),
              menuExiting:
                closing.hasAttribute('data-closed') && closing.getAnimations().length > 0,
            }),
          { once: true },
        );
      },
    );

    await h.user.click(within(closing).getByRole('menuitem', { name: 'Move to Trash' }));
    await answer.reached;

    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    await vi.waitFor(() => expect(document.activeElement).toBe(next));
    expect(await arrival).toEqual({ fromMenu: true, menuExiting: true });

    answer.release();

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
  });

  test('a move to the trash the server refuses brings its row back before the list is read again, says why, and puts focus back on it', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 403 });
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    await moveToTrash(h, 'research/metrics.md');
    await answer.reached;
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    await vi.waitFor(async () =>
      expect(document.activeElement).toBe(await actionsFor('research/competitors.mdx')),
    );
    const reread = h.fake.hold('brains.files.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    answer.release();

    await reread.reached;
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: "You can't delete files in this brain.", description: null },
      ]),
    );
    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
    await vi.waitFor(async () =>
      expect(document.activeElement).toBe(await actionsFor('research/metrics.md')),
    );
  });

  test('a move to the trash of a file already gone from the brain keeps its row out while the list is read again and says so', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 404, data: { resource: 'document' } });
    const reread = h.fake.hold('brains.files.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await moveToTrash(h, 'research/metrics.md');
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: 'research/metrics.md is no longer in this brain.',
          description: null,
        },
      ]),
    );
    await vi.waitFor(() => expect(h.queries.isMutating()).toBe(0));
    expect(await itemNames()).not.toContain('research/metrics.md');
  });

  test('a move to the trash whose outcome is unknown keeps its row out, says so, and lets the next read decide, and one that did not land asks to try again', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { answer: 'none', applied: false });
    h.fake.failNext('brains.files.list', { answer: 'none', applied: false });
    const check = h.fake.hold('brains.files.list', { phase: 'request' });
    const reread = h.fake.hold('brains.files.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });
    await moveToTrash(h, 'research/metrics.md');
    await check.reached;
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    check.release();
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title:
            "It isn't clear whether research/metrics.md was moved to the trash. Check the Trash in brain settings.",
          description: null,
        },
      ]),
    );
    expect(await itemNames()).not.toContain('research/metrics.md');

    reread.release();

    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));

    h.fake.failNext('brains.documents.delete', { status: 500 });
    await moveToTrash(h, 'research/metrics.md');
    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'error',
        title: "Couldn't move research/metrics.md to the trash. Try again.",
        description: null,
      }),
    );
    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
  });

  test('a move to the trash that landed before its answer was lost counts as moved, and a file the server lists again shows once Storage opens again', async () => {
    const h = mountStorage();
    await itemNames();
    const space = h.fake.files.get(RESEARCH.brainId) ?? expect.unreachable('the brain has a space');
    const at = space.documents.findIndex((item) => item.path === 'research/metrics.md');
    const metrics = space.documents[at] ?? expect.unreachable('metrics is listed');
    h.fake.failNext('brains.documents.delete', { status: 500, applied: true });
    await moveToTrash(h, 'research/metrics.md');
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
    await vi.waitFor(() =>
      expect(h.queries.isFetching({ queryKey: largestFilesKey(SCOPE) })).toBe(0),
    );
    expect(await itemNames()).not.toContain('research/metrics.md');

    h.switchBrain(null);
    await vi.waitFor(() =>
      expect(screen.queryByRole('table', { name: 'Largest documents' })).toBeNull(),
    );
    space.documents.splice(at, 0, metrics);
    h.switchBrain(BRAIN_PATH);

    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
  });

  test('Permanently delete confirms, keeps the row until the server answers, then takes it out while the list is still being read again, having deleted the path for good in one call', async () => {
    const path = 'research/meeting\tminutes.md';
    const displayed = 'research/meeting\\u0009minutes.md';
    const target = item(path, MB);
    const documentId = target.id;
    const h = mountStorage({
      files: { ...LISTED, documents: [target, item('remaining.md', MB)] },
    });
    await itemNames();
    const before = h.fake.requests.length;
    await h.user.click(
      within(await openMenu(h, displayed)).getByRole('menuitem', { name: 'Permanently delete' }),
    );
    const dialog = await screen.findByRole('alertdialog', {
      name: `Permanently delete ${displayed}?`,
    });
    expect(sent(h.fake, 'brains.documents.delete')).toEqual([]);

    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));
    await answer.reached;
    expect(await within(dialog).findByRole('button', { name: 'Deleting' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: `Actions for ${displayed}`, hidden: true }),
    ).toBeInTheDocument();

    const reread = h.fake.hold('brains.files.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    answer.release();
    await reread.reached;

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await itemNames()).not.toContain(displayed);
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: `${displayed} permanently deleted`, description: null },
      ]),
    );
    const after = operationsAfter(h.fake, before);
    expect(after[0]).toBe('brains.documents.delete');
    expect(after).not.toContain('brains.trash.delete');
    await vi.waitFor(() =>
      expect(operationsAfter(h.fake, before)).toEqual(
        expect.arrayContaining(['brains.get', 'brains.files.list']),
      ),
    );
    expect(sent(h.fake, 'brains.documents.delete').map((request) => request.params)).toEqual([
      { brainId: RESEARCH.brainId, documentId, permanent: 'true' },
    ]);
    expect(h.fake.trash.get(RESEARCH.brainId)?.entries ?? []).toEqual([]);
  });

  test('a permanent delete that failed keeps the dialog open with the reason, one whose outcome is unknown says so there, and Cancel leaves the row', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500 });
    const dialog = await confirmPermanentDelete(h, 'research/roadmap.md');

    const failure = await within(dialog).findByRole('alert');
    expect(failure).toBeVisible();
    expect(failure.textContent).toBe("Couldn't permanently delete research/roadmap.md. Try again.");

    h.fake.failNext('brains.documents.delete', { answer: 'none', applied: false });
    h.fake.failNext('brains.files.list', { answer: 'none', applied: false });
    await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));
    await vi.waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(
        "It isn't clear whether research/roadmap.md was deleted. Look for it in Files and the Trash.",
      ),
    );

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await itemNames()).toContain('research/roadmap.md');
  });

  test('Permanently delete of an asset that landed before its answer was lost counts as done and takes only its row out, with nothing put in the trash', async () => {
    const h = mountStorage();
    await itemNames();
    const diagram =
      h.fake.files
        .get(RESEARCH.brainId)
        ?.assets.find((item) => item.path === 'assets/diagram.png') ??
      expect.unreachable('the diagram is listed');
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    expect(await itemNames('Largest assets')).toEqual(['assets/demo.mp4', 'assets/diagram.png']);
    await h.user.click(
      within(await openMenu(h, 'assets/diagram.png')).getByRole('menuitem', {
        name: 'Permanently delete',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Permanently delete assets/diagram.png?',
    });

    h.fake.failNext('brains.assets.delete', { status: 500, applied: true });
    await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));

    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'assets/diagram.png permanently deleted', description: null },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await itemNames('Largest assets')).toEqual(['assets/demo.mp4']),
    );
    expect(sent(h.fake, 'brains.assets.delete').map((request) => request.params)).toEqual([
      { brainId: RESEARCH.brainId, assetId: diagram.id, permanent: 'true' },
    ]);
    expect(sent(h.fake, 'brains.documents.delete')).toEqual([]);
    expect(h.fake.trash.get(RESEARCH.brainId)?.entries ?? []).toEqual([]);
  });

  test('a reader who cannot edit can open items but not delete them', async () => {
    const h = mountStorage({ brain: { ...RESEARCH, role: 'viewer' } });
    await itemNames();
    const menu = await openMenu(h, 'research/interviews/log.md');
    expect(within(menu).getByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: 'Move to Trash' })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: 'Permanently delete' })).toBeNull();
  });
});
