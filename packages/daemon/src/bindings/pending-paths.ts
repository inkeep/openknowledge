import { pathFold } from '../asset-model.ts';
import type { DaemonEvent } from '../events.ts';

export function applyPendingPathEvent(pending: Set<string>, event: DaemonEvent): boolean {
  switch (event.kind) {
    case 'pushed':
      pending.add(pathFold(event.relPath));
      return true;
    case 'acked':
    case 'deleted':
    case 'push-dropped':
      return pending.delete(pathFold(event.relPath));
    case 'renamed':
      if (!pending.delete(pathFold(event.from))) return false;
      pending.add(pathFold(event.to));
      return true;
    default:
      return false;
  }
}
