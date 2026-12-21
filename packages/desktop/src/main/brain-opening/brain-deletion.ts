import { randomUUID } from 'node:crypto';
import type { BrainDeleteRequest } from '@inkeep/openknowledge-core/local-brain-deletion';
import {
  type BrainRef,
  brainKey,
  type DeviceBrainId,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { DeleteOpenBrainAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import type { BackgroundHostClient } from '../background/client/host-client.ts';
import type { DesktopLogger } from '../desktop-logger.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import type { DeviceBrainIdentity } from './brain-opener.ts';

export interface BrainDeletionDeps {
  readonly shownBrain: (window: ShellWindowId) => BrainRef | null;
  readonly movingToCloud: (brainId: DeviceBrainId) => boolean;
  readonly otherWindow: (
    window: ShellWindowId,
    brain: DeviceBrainIdentity,
  ) => ShellWindowId | undefined;
  readonly hasNote: (brain: DeviceBrainIdentity) => boolean;
  readonly send: BackgroundHostClient['deleteOpenLocalBrain'];
  readonly deleted: (brainId: DeviceBrainId, requestId: string) => void;
  readonly unknown: (brainId: DeviceBrainId, requestId: string) => void;
  readonly logger: Pick<DesktopLogger, 'info'>;
}

export type BrainDeletion = (
  window: ShellWindowId,
  request: BrainDeleteRequest,
) => Promise<DeleteOpenBrainAnswer>;

class NotThisWindowsBrainError extends Error {
  constructor() {
    super('A window deletes only the brain it shows.');
    this.name = 'NotThisWindowsBrainError';
  }
}

export function createBrainDeletion(deps: BrainDeletionDeps): BrainDeletion {
  return async (window, request) => {
    const brain: DeviceBrainIdentity = { host: 'device', brainId: request.brainId };
    const shown = deps.shownBrain(window);
    if (shown === null || brainKey(identityOf(shown)) !== brainKey(brain))
      throw new NotThisWindowsBrainError();
    if (deps.movingToCloud(request.brainId))
      return {
        kind: 'refused',
        refusal: { reason: 'busy', message: 'A move of this brain to the Cloud is under way.' },
      };
    const otherWindow = deps.otherWindow(window, brain) !== undefined;
    if (otherWindow || deps.hasNote(brain))
      return {
        kind: 'refused',
        refusal: {
          reason: 'in-use',
          otherWindow,
          message: 'Close the other windows showing this brain before deleting it.',
        },
      };
    const requestId = randomUUID();
    const deletion = await deps.send(request, requestId);
    if (deletion.kind === 'error') {
      deps.unknown(brain.brainId, requestId);
      return deletion;
    }
    if (deletion.kind === 'deleted') deps.deleted(brain.brainId, requestId);
    deps.logger.info(
      {
        event: 'brain-deletion.answered',
        brainId: request.brainId,
        moveFolderToTrash: request.moveFolderToTrash,
        result: deletion.kind,
        ...(deletion.kind === 'refused' ? { reason: deletion.refusal.reason } : {}),
      },
      `a delete of a brain on this computer was answered: ${deletion.kind}`,
    );
    return deletion;
  };
}
