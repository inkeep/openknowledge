export const TRASH_ITEM_REFUSAL_REASONS = [
  'not-found',
  'path-escape',
  'permission-denied',
  'system-error',
] as const;

export type TrashItemRefusalReason = (typeof TRASH_ITEM_REFUSAL_REASONS)[number];
