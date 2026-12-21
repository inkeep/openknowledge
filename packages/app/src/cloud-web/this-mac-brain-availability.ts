import type {
  LocalBrainAvailability,
  LocalBrainUnavailableReason,
} from '@inkeep/openknowledge-core/local-api';
import { UnavailableBrainDeleteCauseSchema } from '@inkeep/openknowledge-core/local-brain-deletion';

const FOLDER_MISSING = 'folder-missing' satisfies LocalBrainUnavailableReason;

export type BrainBadge = 'setting-up' | 'not-found' | 'unavailable';

interface BrainAvailabilityShape {
  readonly badge: BrainBadge | null;
  readonly takesNewFiles: boolean;
  readonly opensNow: boolean;
}

export function brainAvailabilityShape(
  availability: LocalBrainAvailability,
): BrainAvailabilityShape {
  switch (availability.kind) {
    case 'available':
      return { badge: null, takesNewFiles: true, opensNow: true };
    case 'unknown':
    case 'unchecked':
      return availability.kind === 'unchecked' || availability.raw.kind === 'unknown'
        ? { badge: null, takesNewFiles: true, opensNow: false }
        : { badge: 'unavailable', takesNewFiles: false, opensNow: false };
    case 'setup_incomplete':
      return { badge: null, takesNewFiles: false, opensNow: true };
    case 'setting_up':
      return { badge: 'setting-up', takesNewFiles: false, opensNow: true };
    case 'unavailable':
      return {
        badge: availability.reason === FOLDER_MISSING ? 'not-found' : 'unavailable',
        takesNewFiles: false,
        opensNow: false,
      };
    default:
      return assertNeverAvailability(availability);
  }
}

function assertNeverAvailability(availability: never): never {
  throw new Error(`Unhandled brain availability: ${JSON.stringify(availability)}`);
}

export function unavailableCause(availability: LocalBrainAvailability) {
  if (availability.kind !== 'unavailable') return undefined;
  return UnavailableBrainDeleteCauseSchema.safeParse(availability.reason).data;
}

export function focusOrder(ids: readonly string[], id: string, removed: boolean) {
  const index = ids.indexOf(id);
  const neighbors = index < 0 ? [] : [...ids.slice(index + 1), ...ids.slice(0, index).reverse()];
  return removed ? neighbors : [id, ...neighbors];
}
