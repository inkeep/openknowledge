import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  assetIdOf,
  assetLookupAnswer,
  assetRestoreAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import {
  brainApiQuery,
  localApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN = 'p1';
const PATH = 'files/archive.zip';
const VERSION_DOWNLOAD = new RegExp(
  `^/v1/brains/${BRAIN}/assets/${assetIdOf(PATH)}/versions/[^/]+/download$`,
);
const EDITOR = writtenBy('principal-ada', 'Ada Lovelace');
const AGENT = writtenBy('principal-ada', 'Ada Lovelace', 'Agent');
const BURST = 60;
const BURST_HEAD = versionIdOf(`b${BURST}`);
const OPENED_AT = Date.now();

type Ordering = 'while the dialog is closing' | 'after the dialog has closed';

interface Gate {
  readonly reached: Promise<void>;
  readonly release: () => void;
}

function version(
  id: string,
  secondsAgo: number,
  overrides: Partial<AssetVersion> = {},
): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: 'archive.zip',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...EDITOR,
    createdAt: new Date(OPENED_AT - secondsAgo * 1000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

const LISTED: readonly AssetVersion[] = [
  version(versionIdOf('v2'), 60, { current: true }),
  version(versionIdOf('v1'), 3600),
];
const OLDER = versionIdOf('v1');
const RESTORED = versionIdOf('restore');

function gate(): Gate & { readonly wait: () => Promise<void> } {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  return {
    reached,
    release: open,
    wait: () => {
      reach();
      return opened;
    },
  };
}

let listed: AssetVersion[] = [];
let heldLists: ReturnType<typeof gate> | null = null;
let answeredLists = 0;
let heldRestores: ReturnType<typeof gate> | null = null;
let restoreRequests = 0;

function notCurrent(entry: AssetVersion): AssetVersion {
  return { ...entry, current: false };
}

function agentWrites(count: number): AssetVersion[] {
  return Array.from({ length: count }, (_, index) =>
    version(versionIdOf(`b${count - index}`), index / 100, {
      source: 'agent',
      ...AGENT,
      current: index === 0,
    }),
  );
}

function landBurst() {
  listed = [...agentWrites(BURST), ...listed.map(notCurrent)];
}

function pageOf(query: URLSearchParams) {
  const cursor = query.get('cursor');
  const limit = Number(query.get('limit') ?? listed.length);
  const start =
    cursor === null ? 0 : listed.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
  const items = listed.slice(start, start + limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      start + limit < listed.length && last !== undefined ? `before-${last.version}` : null,
  };
}

function preconditionFailed(etag: string): Response {
  return publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
    type: 'urn:openknowledge:error:precondition-failed',
    etag,
  });
}

function restoreAnswer(from: string, ifMatch: string): Response | Promise<Response> {
  const restoredFrom = listed.find((entry) => entry.version === from);
  if (restoredFrom === undefined) return publicApiError(404, 'NOT_FOUND', 'No version');
  const head = listed[0];
  if (head !== undefined && head.etag !== ifMatch) return preconditionFailed(head.etag);
  const restored = version(RESTORED, 0, {
    etag: restoredFrom.etag,
    source: 'restored',
    restoredFrom: from,
    current: true,
  });
  listed = [restored, ...listed.map(notCurrent)];
  return assetRestoreAnswer(PATH, { version: restored.version, etag: restored.etag });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const url = new URL(request.url);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  const ofFile = versions !== null && versions.assetId === assetIdOf(PATH);
  if (ofFile && versions.kind === 'list') {
    const hold = heldLists;
    if (hold !== null) await hold.wait();
    answeredLists += 1;
    return Response.json(pageOf(brainApiQuery(request)));
  }
  if (ofFile && versions.kind === 'restore') {
    restoreRequests += 1;
    const { ifMatch } = (await request.json()) as { ifMatch: string };
    const hold = heldRestores;
    if (hold !== null) await hold.wait();
    return restoreAnswer(versions.version, ifMatch);
  }
  if (VERSION_DOWNLOAD.test(url.pathname) || url.pathname === `/v1/brains/${BRAIN}/assets/download`)
    return new Response(null, { status: 200 });
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function holdLists(): Gate {
  const hold = gate();
  heldLists = hold;
  return {
    reached: hold.reached,
    release: () => {
      heldLists = null;
      hold.release();
    },
  };
}

function holdDialogExit(): Gate & { readonly heldAnimations: () => number } {
  const held: Animation[] = [];
  let observer: MutationObserver | null = null;
  const reached = new Promise<void>((resolve) => {
    observer = new MutationObserver(() => {
      const closing = document.querySelector<HTMLElement>('[role="dialog"][data-closed]');
      if (closing === null) return;
      observer?.disconnect();
      for (const animation of closing.getAnimations({ subtree: true })) {
        animation.pause();
        held.push(animation);
      }
      resolve();
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-closed'],
      subtree: true,
    });
  });
  onTestFinished(() => {
    observer?.disconnect();
    for (const animation of held) animation.finish();
  });
  return {
    reached,
    heldAnimations: () => held.length,
    release: () => {
      for (const animation of held) animation.finish();
    },
  };
}

async function emulateReducedMotion(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

function afterTimersAlreadyScheduled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function rowButton(versionId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-version="${versionId}"] [data-testid="file-version-row"]`,
  );
}

function currentVersion(): string | null {
  const badge = screen
    .queryAllByText('Current')
    .find((element) => element.closest('[data-version]') !== null);
  return badge?.closest('[data-version]')?.getAttribute('data-version') ?? null;
}

function focusedElement() {
  const element = document.activeElement;
  return {
    element: element?.tagName ?? null,
    testId: element?.getAttribute('data-testid') ?? null,
    version: element?.closest('[data-version]')?.getAttribute('data-version') ?? null,
  };
}

function renderTimeline() {
  renderWithI18n(
    <>
      <div data-testid="viewer" className="relative h-96">
        <FileVersionPreviewHost path={PATH}>{null}</FileVersionPreviewHost>
      </div>
      <div className="h-[32rem]">
        <FileTimeline path={PATH} onScreen />
      </div>
    </>,
  );
}

async function openRestoreDialog(target: string): Promise<HTMLElement> {
  await waitFor(() => expect(currentVersion()).not.toBeNull());
  await clickFileVersionRow(target);
  return restoreFromPreview(target);
}

async function restoreFromPreview(target: string): Promise<HTMLElement> {
  const preview = await waitFor(() => {
    const found = screen
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${target}"]`);
    if (found === null) throw new Error(`no preview of ${target}`);
    return found;
  });
  await userEvent.click(await within(preview).findByTestId('file-version-restore'));
  return screen.findByRole('dialog');
}

async function confirmWithRelistWhileTheDialogCloses(
  dialog: HTMLElement,
  head: string,
  lists: Gate,
): Promise<void> {
  const exit = holdDialogExit();
  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await exit.reached;
  expect(exit.heldAnimations()).toBeGreaterThan(0);
  lists.release();
  await waitFor(() => expect(currentVersion()).toBe(head));
  expect(screen.queryByRole('dialog')).not.toBeNull();
  exit.release();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

async function confirmAndCloseBeforeTheRelist(dialog: HTMLElement, lists: Gate): Promise<void> {
  await emulateReducedMotion();
  const listedBefore = answeredLists;
  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await lists.reached;
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(answeredLists).toBe(listedBefore);
  await afterTimersAlreadyScheduled();
}

async function confirmAndRelist(
  dialog: HTMLElement,
  lists: Gate,
  ordering: Ordering,
  head: string,
): Promise<void> {
  if (ordering === 'while the dialog is closing') {
    await confirmWithRelistWhileTheDialogCloses(dialog, head, lists);
    return;
  }
  await confirmAndCloseBeforeTheRelist(dialog, lists);
  lists.release();
  await waitFor(() => expect(currentVersion()).toBe(head));
}

function holdListsForThisTest(): Gate {
  const lists = holdLists();
  onTestFinished(() => lists.release());
  return lists;
}

const RESTORED_COPY =
  'Restored. Others see it when their view refreshes; synced folders update on their next sync.';
const CHANGED_COPY = 'This file changed since you opened its history';

async function refuseAfterABurstLandsWhileTheDialogIsOpen(ordering: Ordering): Promise<void> {
  listed = [...LISTED];
  renderTimeline();
  const dialog = await openRestoreDialog(OLDER);
  const lists = holdListsForThisTest();
  landBurst();
  await confirmAndRelist(dialog, lists, ordering, BURST_HEAD);
  await expect
    .poll(() => screen.getByTestId('file-restore-status').textContent, { timeout: 5_000 })
    .toBe(CHANGED_COPY);
  expect(rowButton(OLDER)).toBeNull();
}

function focusOnRow(versionId: string) {
  return { element: 'BUTTON', testId: 'file-version-row', version: versionId };
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  listed = [];
  heldLists = null;
  answeredLists = 0;
  heldRestores = null;
  restoreRequests = 0;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  heldLists?.release();
  heldRestores?.release();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('restoring an older version of a file for each brain role', () => {
  test.each([
    { role: 'viewer', restores: 0 },
    { role: 'editor', restores: 1 },
  ] as const)(
    'a Brain $role previewing an older version sees $restores Restore buttons',
    async ({ role, restores }) => {
      bindBrowserBrainPrincipal(brainPrincipalFor(role));
      listed = [...LISTED];
      renderTimeline();
      await waitFor(() => expect(currentVersion()).not.toBeNull());

      await clickFileVersionRow(OLDER);

      const preview = await waitFor(() => {
        const found = screen
          .getByTestId('viewer')
          .querySelector<HTMLElement>(`[data-file-version-preview="${OLDER}"]`);
        if (found === null) throw new Error('no preview');
        return found;
      });
      await within(preview).findByTestId('file-version-download');
      expect(within(preview).queryAllByTestId('file-version-restore')).toHaveLength(restores);
      expect(screen.queryAllByRole('button', { name: /^Restore/ })).toHaveLength(restores);
    },
  );
});

describe('keyboard focus after a restore confirmed in the file Timeline', () => {
  const ORDERINGS: readonly Ordering[] = [
    'while the dialog is closing',
    'after the dialog has closed',
  ];

  for (const ordering of ORDERINGS)
    test(`when ${BURST} versions land while the dialog is open, so the restore is refused because the file changed, and the list refreshes ${ordering}, focus ends on the Current row`, async () => {
      await refuseAfterABurstLandsWhileTheDialogIsOpen(ordering);

      await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(BURST_HEAD));
      expect(currentVersion()).toBe(BURST_HEAD);
      expect(rowButton(BURST_HEAD)?.checkVisibility()).toBe(true);
    });

  test(`when the restore succeeds from the preview kept open after ${BURST} newer versions replaced the list, and the list refreshes after the dialog has closed, focus moves on from the row that was Current to the one that now is`, async () => {
    await refuseAfterABurstLandsWhileTheDialogIsOpen('while the dialog is closing');
    const dialog = await restoreFromPreview(OLDER);
    const lists = holdListsForThisTest();
    await confirmAndCloseBeforeTheRelist(dialog, lists);
    await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(BURST_HEAD));

    lists.release();
    await waitFor(() => expect(currentVersion()).toBe(RESTORED));

    expect(screen.getByTestId('file-restore-status').textContent).toBe(RESTORED_COPY);
    expect(rowButton(OLDER)).toBeNull();
    await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(RESTORED));
  });

  test('a restore finishes without taking focus back from a row chosen during the exit', async () => {
    listed = [...LISTED];
    renderTimeline();
    const dialog = await openRestoreDialog(OLDER);
    const lists = holdListsForThisTest();
    const exit = holdDialogExit();
    await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
    await exit.reached;
    expect(exit.heldAnimations()).toBeGreaterThan(0);
    const chosen = versionIdOf('v2');
    rowButton(chosen)?.focus();
    expect(focusedElement()).toEqual(focusOnRow(chosen));

    exit.release();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    lists.release();
    await waitFor(() => expect(currentVersion()).toBe(RESTORED));
    await afterTimersAlreadyScheduled();
    expect(screen.getByTestId('file-restore-status').textContent).toBe(RESTORED_COPY);
    expect(focusedElement()).toEqual(focusOnRow(chosen));
  });

  test('when focus moves to another row before the list refreshes, focus stays on that row', async () => {
    listed = [...LISTED];
    renderTimeline();
    const dialog = await openRestoreDialog(OLDER);
    const lists = holdListsForThisTest();
    await confirmAndCloseBeforeTheRelist(dialog, lists);
    await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(OLDER));
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.poll(focusedElement).toEqual(focusOnRow(versionIdOf('v2')));

    lists.release();
    await waitFor(() => expect(currentVersion()).toBe(RESTORED));
    await afterTimersAlreadyScheduled();

    expect(focusedElement()).toEqual(focusOnRow(versionIdOf('v2')));
  });
});

describe('keyboard focus while a restore confirmed in the file Timeline is answering', () => {
  test('Restore pressed with Enter keeps focus inside the dialog until the answer arrives, and a second Enter restores nothing more', async () => {
    listed = [...LISTED];
    renderTimeline();
    const dialog = await openRestoreDialog(OLDER);
    const restores = gate();
    heldRestores = restores;
    const confirm = within(dialog).getByTestId('file-version-restore-confirm');
    confirm.focus();

    await userEvent.keyboard('{Enter}');
    await restores.reached;
    await expect.poll(() => confirm.matches('[aria-disabled="true"], :disabled')).toBe(true);
    const focusWhileAnswering = document.activeElement;
    await userEvent.keyboard('{Enter}');
    const requestsWhileAnswering = restoreRequests;
    restores.release();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(focusWhileAnswering).toBe(confirm);
    expect(requestsWhileAnswering).toBe(1);
    await waitFor(() => expect(currentVersion()).toBe(RESTORED));
    expect(restoreRequests).toBe(1);
  });
});
