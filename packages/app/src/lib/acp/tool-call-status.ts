import type { RenderedToolCall } from './thread-event-model';

export function isUnfinishedToolStatus(status: RenderedToolCall['status']): boolean {
  return status === 'pending' || status === 'in_progress';
}
