export type HeldSaveReason =
  | 'pending-conflict'
  | 'pending-not-utf8'
  | 'pending-held-path'
  | 'pending-write-error'
  | 'pending-excluded'
  | 'pending-writer'
  | 'pending-branch-pause';
