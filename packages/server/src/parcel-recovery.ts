import type { Event } from '@parcel/watcher';

export const RESCAN_NOTICES: ReadonlySet<string> = new Set([
  'Events were dropped by the FSEvents client. File system must be re-scanned.',
  'Too many events. File system must be re-scanned.',
  'Events were dropped by the kernel. File system must be re-scanned.',
]);

export const FOLDER_GONE_NOTICE = 'The watched folder is gone.';

export type ParcelNotification =
  | { kind: 'batch'; events: Event[] }
  | { kind: 'rescan'; events: Event[]; error: Error }
  | { kind: 'folder-gone'; events: Event[] }
  | { kind: 'error'; error: Error };

export function classifyParcelNotification(err: Error | null, events: Event[]): ParcelNotification {
  if (err === null) return { kind: 'batch', events };
  if (RESCAN_NOTICES.has(err.message)) return { kind: 'rescan', events, error: err };
  if (err.message === FOLDER_GONE_NOTICE) return { kind: 'folder-gone', events };
  return { kind: 'error', error: err };
}
