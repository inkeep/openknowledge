import type { UpdateBlobMood } from '@/components/UpdateBlob';
import type { ReadyUpdate } from '@/components/UpdateNotices.shared';
import type {
  RelaunchStage,
  UpdateActivity,
  UpdateCheckAnswer,
  UpdateDownload,
} from '@/lib/update-activity';

export type SyncPausedUpdateStep =
  | ({ readonly kind: 'relaunch' } & Readonly<ReadyUpdate>)
  | RelaunchStage
  | { readonly kind: 'checking' }
  | UpdateDownload
  | UpdateCheckAnswer
  | { readonly kind: 'checks-unavailable' }
  | { readonly kind: 'update' };

export function syncPausedUpdateStep({
  activity,
  ready,
  answer,
  available,
}: {
  readonly activity: UpdateActivity;
  readonly ready: ReadyUpdate | null;
  readonly answer: UpdateCheckAnswer | null;
  readonly available: boolean;
}): SyncPausedUpdateStep {
  if (activity.relaunch !== null) return activity.relaunch;
  if (ready !== null) return { kind: 'relaunch', ...ready };
  return activity.check ?? answer ?? { kind: available ? 'update' : 'checks-unavailable' };
}

export function answersCheck({ kind }: SyncPausedUpdateStep): boolean {
  return kind !== 'checking' && kind !== 'update' && kind !== 'checks-unavailable';
}

export type SyncPausedControls = 'button' | 'link' | 'button-and-link' | null;

export function offeredControls(step: SyncPausedUpdateStep): SyncPausedControls {
  switch (step.kind) {
    case 'getting-latest':
    case 'downloading':
    case 'relaunching':
      return null;
    case 'manual-download':
    case 'checks-unavailable':
      return 'link';
    case 'none-newer':
      return 'button-and-link';
    case 'failed':
      return step.reason === 'restart-needed' ? 'link' : 'button-and-link';
    case 'relaunch':
    case 'checking':
    case 'ready':
    case 'update':
      return 'button';
  }
}

export function updateStepMood(step: SyncPausedUpdateStep | null): UpdateBlobMood {
  switch (step?.kind) {
    case 'checking':
    case 'getting-latest':
      return 'look';
    case 'relaunch':
    case 'ready':
      return 'hop';
    case 'relaunching':
      return 'sleep';
    case 'failed':
      return 'worried';
    default:
      return 'idle';
  }
}
