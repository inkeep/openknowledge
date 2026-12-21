import type { BrainDeletion } from '@inkeep/openknowledge-core/local-brain-deletion';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { CheckedBrain } from '../../brain-checks/questions.ts';
import type { LocalBrainDeletionEvent } from './local-brain-deletion.ts';

export interface TemporaryBrainPruneOptions {
  readonly isTemporary: (folder: string) => boolean;
  readonly deleteIfFolderMissing: (
    brainId: DeviceBrainId,
    admit: (folder: string) => boolean,
  ) => Promise<BrainDeletion>;
  readonly removed: (count: number) => void;
  readonly logger: {
    info(fields: LocalBrainDeletionEvent, message: string): void;
    warn(fields: LocalBrainDeletionEvent, message: string): void;
  };
}

export interface TemporaryBrainPrune {
  consider(entries: readonly CheckedBrain[]): Promise<void>;
}

export function createTemporaryBrainPrune(
  options: TemporaryBrainPruneOptions,
): TemporaryBrainPrune {
  const tried = new Set<string>();
  let running: Promise<void> = Promise.resolve();

  const candidates = (entries: readonly CheckedBrain[]): DeviceBrainId[] =>
    entries.flatMap(({ entry }) => {
      if (entry.kind !== 'unavailable' || entry.reason !== 'folder-missing') return [];
      if (entry.projectId === undefined || entry.contentRoot === undefined) return [];
      if (tried.has(entry.projectId) || !options.isTemporary(entry.contentRoot)) return [];
      const brainId = parseDeviceBrainId(entry.projectId);
      return brainId === undefined ? [] : [brainId];
    });

  const pass = async (entries: readonly CheckedBrain[]) => {
    const brainIds = candidates(entries);
    if (brainIds.length === 0) return;
    for (const brainId of brainIds) tried.add(brainId);
    let removed = 0;
    for (const brainId of brainIds) {
      try {
        const answer = await options.deleteIfFolderMissing(brainId, options.isTemporary);
        if (answer.kind === 'deleted') removed += 1;
      } catch (error) {
        options.logger.warn(
          {
            event: 'local-brain.prune.failed',
            brainId,
            detail: error instanceof Error ? error.message : String(error),
          },
          'a brain whose temporary folder is gone could not be removed',
        );
      }
    }
    options.logger.info(
      { event: 'local-brain.prune.pass', considered: brainIds.length, removed },
      `removed ${removed} of ${brainIds.length} brains whose temporary folders are gone`,
    );
    if (removed > 0) options.removed(removed);
  };

  return {
    consider(entries) {
      const passed = running.then(() => pass(entries));
      running = passed.catch(() => undefined);
      return passed;
    },
  };
}
