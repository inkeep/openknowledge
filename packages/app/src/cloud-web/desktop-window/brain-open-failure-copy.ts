import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { t } from '@lingui/core/macro';
import { isolatePath } from '@/lib/path-utils';
import { serverLockRefusalMessage } from '@/lib/server-lock-refusal';
import { backgroundProcessNeedsYouTitle } from './background-process-message';

export function brainOpenFailureTitle(failure: BrainOpenFailure): string {
  switch (failure.kind) {
    case 'held-by-another-app':
      return t`This brain is open in another app`;
    case 'not-on-this-computer':
      return t`This brain isn't on this computer`;
    case 'could-not-start':
      return t`This brain couldn't start`;
    case 'moved-to-cloud':
      return failure.conversion.state === 'converted'
        ? t`This brain moved to the cloud`
        : t`This brain is moving to the cloud`;
    case 'background-process-needs-you':
      return backgroundProcessNeedsYouTitle();
    case 'cannot-open':
    case 'folder-not-found':
      return t`Couldn't open this brain`;
  }
}

export function brainOpenFailureMessage(failure: BrainOpenFailure): string | null {
  switch (failure.kind) {
    case 'held-by-another-app':
    case 'could-not-start':
      return failure.message;
    case 'not-on-this-computer':
      return failure.reason === 'absent'
        ? t`If you still have its folder, open that folder instead.`
        : failure.message;
    case 'cannot-open': {
      if (failure.openElsewhere) {
        const { holderFolder } = failure.openElsewhere;
        if (!holderFolder)
          return t`This brain is still open from another folder. Wait a moment, then try again. If that doesn't help, restart your computer.`;
        const folder = isolatePath(escapeNameForDisplay(holderFolder));
        return t`This brain is still open from ${folder}. Wait a moment, then try again. If that doesn't help, restart your computer.`;
      }
      switch (failure.recordRefusal) {
        case 'unfinished':
          return t`OpenKnowledge couldn't finish checking this brain, so it wasn't opened. Try again.`;
        case 'unbound':
          return t`OpenKnowledge no longer knows which folder this brain is in. If you know it, open that folder instead.`;
        case 'unreadable':
          return t`OpenKnowledge couldn't read what this computer has saved about this brain.`;
      }
      return serverLockRefusalMessage(failure.lockRefusal) ?? failure.message;
    }
    case 'moved-to-cloud':
      return movedToCloudMessage(failure.conversion);
    case 'folder-not-found':
    case 'background-process-needs-you':
      return null;
  }
}

function movedToCloudMessage(
  conversion: Extract<BrainOpenFailure, { kind: 'moved-to-cloud' }>['conversion'],
): string {
  if (conversion.state === 'converted') {
    return t`It's in a cloud workspace now, so it no longer opens as a local brain on this computer.`;
  }
  const brainUrl = conversion.projectUrl;
  return t`It can't start as a local brain right now. Cloud brain: ${brainUrl}. Wait for the move to finish in the OpenKnowledge app, or stop the move there.`;
}
