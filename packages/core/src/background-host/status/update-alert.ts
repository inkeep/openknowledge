import { SYNC_RED_AFTER_MS } from '../../sync-tone.ts';
import type { MenuModelFacts } from './model.ts';

export type MenuUpdateAlertBrains = readonly [string, ...string[]];

type UpdateAlertState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting'; readonly due: number }
  | { readonly kind: 'waiting-for-cloud' }
  | { readonly kind: 'shown' };

interface MenuUpdateAlertClock {
  observe(model: MenuModelFacts, now: number): MenuUpdateAlertBrains | null;
  nextAt(): number | null;
}

function brainsToUpdate(model: MenuModelFacts): MenuUpdateAlertBrains | null {
  const [first, ...others] = model.folders
    .flatMap((binding) => (binding.sync?.updateRequired === true ? [binding.name] : []))
    .sort((a, b) => a.localeCompare(b));
  return first === undefined ? null : [first, ...others];
}

export function createMenuUpdateAlertClock(afterMs = SYNC_RED_AFTER_MS): MenuUpdateAlertClock {
  let state: UpdateAlertState = { kind: 'idle' };
  const whileRequired = (offline: boolean, now: number): UpdateAlertState => {
    switch (state.kind) {
      case 'idle':
      case 'waiting': {
        const due = state.kind === 'waiting' ? state.due : now + afterMs;
        if (now < due) return { kind: 'waiting', due };
        return { kind: offline ? 'waiting-for-cloud' : 'shown' };
      }
      case 'waiting-for-cloud':
        return offline ? state : { kind: 'shown' };
      case 'shown':
        return state;
    }
  };
  return {
    observe(model, now) {
      const brains = brainsToUpdate(model);
      state =
        brains === null ? { kind: 'idle' } : whileRequired(model.cloud.reach === 'offline', now);
      return state.kind === 'shown' ? brains : null;
    },
    nextAt: () => (state.kind === 'waiting' ? state.due : null),
  };
}
