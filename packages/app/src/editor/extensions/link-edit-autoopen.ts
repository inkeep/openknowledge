import { registerBrainScopeReset } from '@/lib/brain-scope';

const pendingLinkEdits = new Set<string>();

registerBrainScopeReset(() => pendingLinkEdits.clear());

export function setPendingLinkEdit(markId: string): void {
  pendingLinkEdits.add(markId);
}

export function consumePendingLinkEdit(markId: string): boolean {
  return pendingLinkEdits.delete(markId);
}

export function _resetPendingLinkEditForTest(): void {
  pendingLinkEdits.clear();
}
