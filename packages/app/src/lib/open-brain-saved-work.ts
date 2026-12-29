import {
  currentRecoveryFailure,
  editsAreBeingKept,
  editsBeingKeptSettled,
  keepUnkeptEdits,
  subscribeRecoveryFailure,
  UnkeptEditsError,
} from '@/editor/recovery-failure';
import { isAppUpdateRequired } from '@/lib/app-update-required';
import { getBrainScopeSignal, registerBrainScopeReset } from '@/lib/brain-scope';
import {
  DeviceSaveError,
  type SavedWorkResult,
  type SavedWorkSource,
  waitForSavedWork,
} from '@/lib/install-stale-tab-reload-prompt';
import type { UnsavedWorkReport } from '@/lib/unsaved-work';

export interface OpenBrainSavedWork extends SavedWorkSource {
  documentPathsToOpenForSaving(): string[];
  unsavedWorkReport(): UnsavedWorkReport;
  prepareForNavigation(): Promise<void>;
}

let openBrain: OpenBrainSavedWork | null = null;

registerBrainScopeReset(() => {
  openBrain = null;
});

export function setOpenBrainSavedWork(source: OpenBrainSavedWork): () => void {
  openBrain = source;
  return () => {
    if (openBrain === source) openBrain = null;
  };
}

export function getOpenBrainSavedWork(): OpenBrainSavedWork | null {
  return openBrain;
}

export async function waitForOpenBrainSavedWork(timeoutMs: number): Promise<SavedWorkResult> {
  const brain = openBrain;
  if (isAppUpdateRequired()) {
    await keepEditsOnThisDevice(brain, timeoutMs);
    return 'saved';
  }
  return brain === null ? 'saved' : waitForSavedWork(brain, timeoutMs);
}

function deviceCopyMissing(brain: OpenBrainSavedWork | null): boolean {
  return (
    currentRecoveryFailure() !== null ||
    brain?.unsavedWorkReport().sources.includes('unkept-draft') === true
  );
}

async function keepBeforeReload(
  brain: OpenBrainSavedWork | null,
  scope: AbortSignal,
): Promise<void> {
  const checkBrain = () => {
    scope.throwIfAborted();
    if (brain !== openBrain) throw new Error('Page changed during navigation save');
  };
  await brain?.prepareForNavigation();
  await editsBeingKeptSettled();
  checkBrain();
  await keepUnkeptEdits(scope);
  while (!scope.aborted && editsAreBeingKept()) await editsBeingKeptSettled();
  checkBrain();
  if (deviceCopyMissing(brain))
    throw new UnkeptEditsError('Unsent edits are not kept on this device');
}

async function keepEditsOnThisDevice(
  brain: OpenBrainSavedWork | null,
  timeoutMs: number,
): Promise<void> {
  const scope = getBrainScopeSignal();
  const kept = keepBeforeReload(brain, scope);
  const watchRecovery = (onSaved: () => void) => {
    let stopped = false;
    let unsubscribe = () => {};
    const stop = () => {
      stopped = true;
      unsubscribe();
      scope.removeEventListener('abort', stop);
    };
    const check = () => {
      if (stopped || scope.aborted) return;
      if (editsAreBeingKept()) {
        void editsBeingKeptSettled().then(check, stop);
        return;
      }
      if (deviceCopyMissing(brain)) return;
      stop();
      onSaved();
    };
    scope.addEventListener('abort', stop, { once: true });
    void kept.then(check, (error: unknown) => {
      if (stopped || !(error instanceof UnkeptEditsError)) return stop();
      unsubscribe = subscribeRecoveryFailure(check);
      check();
    });
    return stop;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new DeviceSaveError(
            `Keeping edits on this device did not finish within ${timeoutMs}ms`,
            watchRecovery,
          ),
        ),
      timeoutMs,
    );
  });
  try {
    await Promise.race([kept, expired]);
  } catch (err) {
    if (err instanceof DeviceSaveError) throw err;
    throw new DeviceSaveError(
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      err instanceof UnkeptEditsError ? watchRecovery : undefined,
    );
  } finally {
    clearTimeout(timer);
  }
}
