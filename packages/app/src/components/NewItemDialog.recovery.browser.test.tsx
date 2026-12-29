import { msg } from '@lingui/core/macro';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { readRecoveredEdits, saveRecoveredEdit } from '@/editor/recovered-edits';
import { hostSyncStatus, recoveryCopyOffers } from '@/editor/recovery-copy-offers';
import {
  clearRecoveryFailure,
  editsBeingKeptSettled,
  noteEditsBeingKept,
  reportRecoveryFailure,
} from '@/editor/recovery-failure';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import {
  navigateAfterBrainSave,
  registerBrainSessionRecovery,
  saveBrainWorkBeforeSwitch,
} from '@/lib/brain-session-ended';
import {
  installStaleTabReloadPrompt,
  type StaleTabNotice,
  staleTabReloadPrompt,
  watchForSavedWork,
} from '@/lib/install-stale-tab-reload-prompt';
import { setOpenBrainSavedWork, waitForOpenBrainSavedWork } from '@/lib/open-brain-saved-work';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';
import { StaleTabReloadBanner } from './StaleTabReloadBanner';

afterEach(async () => {
  staleTabReloadPrompt.getSnapshot()?.onDismiss();
  await closeBannerToasts();
  resetAppUpdateRequiredForTests();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  vi.restoreAllMocks();
});

async function refuseDraft() {
  const id = crypto.randomUUID();
  setBrowserBrainId(id);
  const storageScope = localBrainScope(id);
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', { storageScope });
  onTestFinished(() => pool.dispose());
  const draft = pool.startNamedPageDraft('plan.md');
  draft.update('Original');
  await editsBeingKeptSettled();
  const open = indexedDB.open.bind(indexedDB);
  const blocked = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    if (name.endsWith(':recovered-edits-v2')) throw new DOMException('Full', 'QuotaExceededError');
    return open(name, version);
  });
  draft.update('Last revision');
  await editsBeingKeptSettled();
  draft.leave();
  expect(pool.hasUnsavedWork()).toBe(true);
  const saved = () => readRecoveredEdits({ namespace: null, storageScope });
  return { pool, blocked, saved, storageScope };
}

async function showReload(pool: ProviderPool, timeoutMs = 10_000) {
  onTestFinished(setOpenBrainSavedWork(pool));
  let show: (notice: StaleTabNotice) => void = () => {};
  const reload = vi.fn();
  const uninstall = installStaleTabReloadPrompt({
    bridge: undefined,
    notices: (notify) => {
      show = notify;
      return () => {};
    },
    waitForSavedWork: () => waitForOpenBrainSavedWork(timeoutMs),
    watchForSavedWork: (done, pending) => watchForSavedWork(pool, done, pending),
    documentPathsToOpen: () => pool.documentPathsToOpenForSaving(),
    unsavedWorkReport: () => pool.unsavedWorkReport(),
    reload,
  });
  if (!uninstall) throw new Error('Expected a browser reload prompt');
  onTestFinished(uninstall);
  renderWithI18n(
    <>
      <BannerToaster />
      <StaleTabReloadBanner />
    </>,
  );
  show({ drifted: true, body: msg`An update is available` });
  const banner = within(await screen.findByTestId('stale-tab-reload-banner'));
  await userEvent.click(banner.getByRole('button', { name: 'Reload' }));
  return { banner, reload };
}

async function blockedReload(pool: ProviderPool, timeoutMs?: number) {
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
  const { banner, reload } = await showReload(pool, timeoutMs);
  const again = await banner.findByRole('button', { name: 'Try again' });
  return { banner, again, reload };
}

test('the required update banner retries a failed draft write without reloading until it succeeds', async () => {
  const { pool, blocked, saved } = await refuseDraft();
  const { again, reload } = await blockedReload(pool);
  const before = blocked.mock.calls.length;
  await userEvent.click(again);
  await waitFor(() => expect(blocked.mock.calls.length).toBeGreaterThan(before));
  expect(reload).not.toHaveBeenCalled();
  blocked.mockRestore();
  const closedPage = Promise.withResolvers<void>();
  noteEditsBeingKept(closedPage.promise, getBrainScopeSignal());
  try {
    await userEvent.click(again);
    await waitFor(() => expect(pool.hasUnsavedWork()).toBe(false), { timeout: 10_000 });
    expect(reload).not.toHaveBeenCalled();
  } finally {
    closedPage.resolve();
  }
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(await saved()).toMatchObject([{ documentPath: 'plan.md', markdown: 'Last revision' }]);
});

test('after the draft is safe a required update still retries a closed page whose write reported a failure', async () => {
  const { pool, blocked, saved } = await refuseDraft();
  const { again, reload } = await blockedReload(pool);
  blocked.mockRestore();
  const scope = getBrainScopeSignal();
  let full = true;
  const keep = vi.fn(async () => {
    if (full) reportRecoveryFailure('closed.md', scope, keep);
    else clearRecoveryFailure('closed.md', scope);
  });
  noteEditsBeingKept(keep(), scope);
  await userEvent.click(again);
  await waitFor(() => expect(pool.hasUnsavedWork()).toBe(false), { timeout: 10_000 });
  expect(await saved()).toMatchObject([{ markdown: 'Last revision' }]);
  await waitFor(() => {
    expect(reload).not.toHaveBeenCalled();
    expect(again).not.toHaveAttribute('aria-busy', 'true');
  });
  expect(keep).toHaveBeenCalledTimes(2);
  full = false;
  await userEvent.click(again);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(keep).toHaveBeenCalledTimes(3);
});

test('a second required update still waits for a slow closed page and the refusal clears on late success', async () => {
  const { pool, blocked } = await refuseDraft();
  blocked.mockRestore();
  const closed = Promise.withResolvers<void>();
  noteEditsBeingKept(closed.promise, getBrainScopeSignal());
  const { banner, again, reload } = await blockedReload(pool, 100);
  try {
    await waitFor(() => expect(pool.hasUnsavedWork()).toBe(false), { timeout: 10_000 });
    await userEvent.click(again);
    await waitFor(() => {
      expect(reload).not.toHaveBeenCalled();
      expect(again).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(banner.getByText(/couldn't keep your edits/)).toBeVisible();
  } finally {
    closed.resolve();
  }
  expect(await banner.findByRole('button', { name: 'Reload' })).toBeVisible();
  expect(reload).not.toHaveBeenCalled();
});

test.each([true, false])(
  'a timed-out draft clears its refusal without reloading or reopening (dismissed: %s)',
  async (dismiss) => {
    const { pool, blocked, saved } = await refuseDraft();
    blocked.mockRestore();
    const write = Promise.withResolvers<void>();
    const prepare = pool.prepareForNavigation.bind(pool);
    const kept = write.promise.then(() => prepare());
    vi.spyOn(pool, 'prepareForNavigation').mockReturnValueOnce(kept);
    const { banner, reload } = await blockedReload(pool, 50);
    expect(pool.hasUnsavedWork()).toBe(true);
    if (dismiss) await userEvent.click(banner.getByRole('button', { name: 'Close toast' }));
    await act(async () => {
      write.resolve();
      await kept;
    });
    expect(await saved()).toMatchObject([{ markdown: 'Last revision' }]);
    if (dismiss) expect(staleTabReloadPrompt.getSnapshot()).toBeNull();
    else expect(await banner.findByRole('button', { name: 'Reload' })).toBeVisible();
    expect(reload).not.toHaveBeenCalled();
  },
);

test('a required update can keep a closed page even while the draft still does not fit', async () => {
  const { pool, blocked } = await refuseDraft();
  const { again, reload } = await blockedReload(pool);
  const scope = getBrainScopeSignal();
  const keep = vi.fn(async () => {
    clearRecoveryFailure('small.md', scope);
  });
  reportRecoveryFailure('small.md', scope, keep);
  const writes = () => blocked.mock.calls.filter(([name]) => name.endsWith(':recovered-edits-v2'));
  const before = writes().length;
  await userEvent.click(again);
  await act(async () => editsBeingKeptSettled());
  expect(keep).toHaveBeenCalledOnce();
  expect(writes()).toHaveLength(before + 1);
  expect(pool.unsavedWorkReport().sources).toContain('unkept-draft');
  expect(reload).not.toHaveBeenCalled();
  blocked.mockRestore();
  await userEvent.click(again);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce(), { timeout: 10_000 });
  expect(keep).toHaveBeenCalledOnce();
});

test('ordinary Reload replaces the device warning with the remaining sync problem after saving the draft', async () => {
  const { pool, blocked, saved } = await refuseDraft();
  vi.spyOn(pool, 'hasAnyUnsyncedWork').mockReturnValue(true);
  const { banner, reload } = await showReload(pool, 100);
  expect(await banner.findByText(/couldn't keep your edits/)).toBeVisible();
  blocked.mockRestore();
  onTestFinished(
    registerBrainSessionRecovery({ save: () => pool.prepareForNavigation(), resume: () => {} }),
  );
  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(true);
  });
  expect(await saved()).toMatchObject([{ markdown: 'Last revision' }]);
  expect(pool.hasUnsavedWork()).toBe(true);
  expect(await banner.findByText(/haven't reached the server/)).toBeVisible();
  expect(banner.queryByText(/couldn't keep your edits/)).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});

test('ordinary Reload retries the last draft after the connection pool is replaced', async () => {
  const { pool, blocked, saved, storageScope } = await refuseDraft();
  onTestFinished(hostSyncStatus(null));
  pool.dispose();
  blocked.mockRestore();
  const original = await saved();
  expect(original).toMatchObject([{ markdown: 'Original' }]);
  const heldBy = original[0]?.heldBy;
  expect(heldBy).toBeDefined();
  await expect
    .poll(async () => (await navigator.locks.query()).held?.some((lock) => lock.name === heldBy))
    .toBe(false);
  const marker = await saveRecoveredEdit(
    { namespace: null, storageScope },
    {
      documentPath: 'other.md',
      branch: 'main',
      reason: 'named-page-draft',
      markdown: 'Another file',
      editorKind: 'markdown',
    },
  );
  const replacement = new ProviderPool(3, 'ws://localhost:1/collab', { storageScope });
  onTestFinished(() => replacement.dispose());
  const other = new ProviderPool(3, 'ws://localhost:1/collab', {
    storageScope: localBrainScope(crypto.randomUUID()),
  });
  onTestFinished(() => other.dispose());
  expect(other.hasUnsavedWork()).toBe(false);
  expect(replacement.hasUnsavedWork()).toBe(true);
  const offered = () => recoveryCopyOffers().map((offer) => offer.id);
  await expect.poll(offered).toContain(marker.id);
  expect(offered()).toEqual([marker.id]);
  const { reload } = await showReload(replacement);
  await act(async () => editsBeingKeptSettled());
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  const copies = await saved();
  expect(copies.filter((copy) => copy.documentPath === 'plan.md')).toMatchObject([
    { markdown: 'Last revision' },
  ]);
  expect(offered().sort()).toEqual(copies.map((copy) => copy.id).sort());
});

test.each(['sign-out', 'switch'])(
  'Try again after a blocked %s keeps the latest draft on this device',
  async (reason) => {
    const { pool, blocked, saved } = await refuseDraft();
    onTestFinished(
      registerBrainSessionRecovery({ save: () => pool.prepareForNavigation(), resume: () => {} }),
    );
    const { banner, reload } = await blockedReload(pool);
    vi.spyOn(pool, 'hasAnyUnsyncedWork').mockReturnValue(true);
    const navigate = vi.fn(() => undefined);
    await act(async () => {
      const left =
        reason === 'sign-out'
          ? await navigateAfterBrainSave(navigate, 'sign-out')
          : await saveBrainWorkBeforeSwitch();
      expect(left).toBe(false);
    });
    const notice = await screen.findByRole('dialog', {
      name: /Your edits could not be saved on this device/,
    });
    const before = blocked.mock.calls.length;
    await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(blocked.mock.calls.length).toBeGreaterThan(before));
    expect(pool.unsavedWorkReport().sources).toContain('unkept-draft');
    blocked.mockRestore();
    await userEvent.click(await within(notice).findByRole('button', { name: 'Try again' }));
    await act(async () => editsBeingKeptSettled());
    await waitFor(() => expect(pool.unsavedWorkReport().sources).not.toContain('unkept-draft'));
    expect(pool.hasUnsavedWork()).toBe(true);
    expect(await saved()).toMatchObject([{ documentPath: 'plan.md', markdown: 'Last revision' }]);
    expect(await banner.findByRole('button', { name: 'Reload' })).toBeVisible();
    expect(banner.queryByText(/couldn't keep your edits/)).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  },
);
