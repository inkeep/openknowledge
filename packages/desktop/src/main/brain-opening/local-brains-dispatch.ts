import type {
  CheckBrainDeletionRequest,
  DeleteUnavailableBrainRequest,
} from '@inkeep/openknowledge-core/local-brain-deletion';
import {
  type CheckBrainDeletionAnswer,
  type DeleteUnavailableBrainAnswer,
  LocalBrainsRequestSchema,
  type LocalBrainsResult,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { IpcMainInvokeEvent } from 'electron';
import type { RequestChannels } from '../../shared/ipc-channels.ts';
import { type ShellWindowRegistry, senderWindow } from '../window-states/registry.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import type { BrainDeletion } from './brain-deletion.ts';
import type { BrainOpener } from './brain-opener.ts';

const CHANNEL = 'ok:local-brains:dispatch';

export interface LocalBrainsDispatchDeps {
  readonly registry: Pick<ShellWindowRegistry, 'windowOf'>;
  readonly opener: BrainOpener;
  readonly deleteOpenBrain: BrainDeletion;
  readonly checkBrainDeletion: (
    window: ShellWindowId,
    request: CheckBrainDeletionRequest,
  ) => Promise<CheckBrainDeletionAnswer>;
  readonly deleteUnavailableBrain: (
    window: ShellWindowId,
    request: DeleteUnavailableBrainRequest,
  ) => Promise<DeleteUnavailableBrainAnswer>;
  readonly focusOtherWindow: (
    window: ShellWindowId,
    brainId: DeleteUnavailableBrainRequest['brainId'],
  ) => void;
}

export function localBrainsDispatch(
  deps: LocalBrainsDispatchDeps,
): (
  event: IpcMainInvokeEvent,
  ...args: RequestChannels[typeof CHANNEL]['args']
) => Promise<LocalBrainsResult> {
  return async (event, raw) => {
    const sender = senderWindow(deps.registry, event, CHANNEL);
    const window = sender.id;
    const request = LocalBrainsRequestSchema.parse(raw);
    if (
      sender.kind !== 'main' &&
      (request.kind === 'delete-open' ||
        request.kind === 'check-deletion' ||
        request.kind === 'delete-unavailable' ||
        request.kind === 'focus-other-window')
    )
      throw new Error('Only a main window can manage brains.');
    switch (request.kind) {
      case 'focus-other-window':
        deps.focusOtherWindow(window, request.brainId);
        return { kind: request.kind, result: null };
      case 'check-deletion':
        return {
          kind: request.kind,
          result: await deps.checkBrainDeletion(window, {
            brainId: request.brainId,
            hintCause: request.hintCause,
          }),
        };
      case 'delete-unavailable':
        return {
          kind: request.kind,
          result: await deps.deleteUnavailableBrain(window, {
            brainId: request.brainId,
            expectedCause: request.expectedCause,
          }),
        };
      case 'open':
        return { kind: 'open', result: await deps.opener.open(window, request) };
      case 'leave':
        deps.opener.end(window, request.waiterId, 'leave');
        return { kind: 'leave', result: null };
      case 'cancel':
        deps.opener.end(window, request.waiterId, 'cancel');
        return { kind: 'cancel', result: null };
      case 'open-folder':
        return { kind: 'open-folder', result: await deps.opener.openFolder(window, request) };
      case 'create-from-folder':
        return {
          kind: 'create-from-folder',
          result: await deps.opener.createFromFolder(window, request),
        };
      case 'create':
        return { kind: 'create', result: await deps.opener.create(window, request) };
      case 'check-create':
        return { kind: 'check-create', result: await deps.opener.checkCreate(request) };
      case 'reveal-folder':
        return {
          kind: 'reveal-folder',
          result: await deps.opener.revealFolder(request.brainId),
        };
      case 'delete-open':
        return {
          kind: 'delete-open',
          result: await deps.deleteOpenBrain(window, {
            brainId: request.brainId,
            moveFolderToTrash: request.moveFolderToTrash,
            confirmedFolder: request.confirmedFolder,
          }),
        };
    }
  };
}
