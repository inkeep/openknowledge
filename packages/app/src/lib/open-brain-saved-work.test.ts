import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { DeviceSaveError } from './install-stale-tab-reload-prompt';
import {
  type OpenBrainSavedWork,
  setOpenBrainSavedWork,
  waitForOpenBrainSavedWork,
} from './open-brain-saved-work';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAppUpdateRequiredForTests();
});

function refuseThisTabAsTooOld(): void {
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
}

function brainWithEditsTheServerNeverTakes(
  keepOnDevice: () => Promise<void> = () => Promise.resolve(),
) {
  const prepareForNavigation = vi.fn(keepOnDevice);
  const brain: OpenBrainSavedWork = {
    awaitMismatchSettled: () => Promise.resolve(),
    isMismatchRecycleInFlight: () => false,
    hasUnsavedWork: () => true,
    resyncUnsavedWork: () => {},
    addUnsyncedWorkListener: () => () => {},
    documentPathsToOpenForSaving: () => ['notes'],
    unsavedWorkReport: () => ({ sources: ['pending-sync'], documentPaths: ['notes'] }),
    prepareForNavigation,
  };
  onTestFinished(setOpenBrainSavedWork(brain));
  return { prepareForNavigation };
}

test('a tab with nothing open has nothing to save', async () => {
  expect(await waitForOpenBrainSavedWork(5_000)).toBe('saved');
});

test('edits that have not reached the server hold the reload', async () => {
  const { prepareForNavigation } = brainWithEditsTheServerNeverTakes();

  const answer = waitForOpenBrainSavedWork(5_000);
  await vi.advanceTimersByTimeAsync(5_000);

  expect(await answer).toBe('unsaved');
  expect(prepareForNavigation).not.toHaveBeenCalled();
});

test('once the server has refused this tab as too old, its edits are kept on this device and the reload goes ahead', async () => {
  const { prepareForNavigation } = brainWithEditsTheServerNeverTakes();
  refuseThisTabAsTooOld();

  expect(await waitForOpenBrainSavedWork(5_000)).toBe('saved');
  expect(prepareForNavigation).toHaveBeenCalledOnce();
});

test('a too-old tab that cannot finish keeping its edits on this device refuses at the deadline', async () => {
  brainWithEditsTheServerNeverTakes(() => new Promise<void>(() => {}));
  refuseThisTabAsTooOld();

  const refusal = expect(waitForOpenBrainSavedWork(5_000)).rejects.toThrow(DeviceSaveError);
  await vi.advanceTimersByTimeAsync(5_000);
  await refusal;
});

test('a too-old tab whose edits cannot be kept on this device refuses at once and says why', async () => {
  brainWithEditsTheServerNeverTakes(() =>
    Promise.reject(new Error('Pending edits do not have local persistence')),
  );
  refuseThisTabAsTooOld();

  await expect(waitForOpenBrainSavedWork(5_000)).rejects.toThrow(
    new DeviceSaveError('Error: Pending edits do not have local persistence'),
  );
});
