export type UnsavedWorkSourceKind =
  | 'unkept-draft'
  | 'unacknowledged'
  | 'pending-sync'
  | 'unreadable-record'
  | 'buffered-replay'
  | 'replay-in-flight';

export interface UnsavedWorkReport {
  readonly sources: readonly UnsavedWorkSourceKind[];
  readonly documentPaths: readonly string[];
}
