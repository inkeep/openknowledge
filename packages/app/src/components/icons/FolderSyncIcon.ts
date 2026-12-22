import { createLucideIcon } from 'lucide-react';

export const FolderSyncIcon = createLucideIcon('folder-sync-centered', [
  [
    'path',
    {
      key: 'folder',
      d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
    },
  ],
  [
    'path',
    {
      key: 'upper-arc',
      strokeWidth: '1.5',
      d: 'M7.95 13a4.05 4.05 0 0 1 4.05-4.05 4.388 4.388 0 0 1 3.033 1.233L16.05 11.2',
    },
  ],
  ['path', { key: 'upper-head', strokeWidth: '1.5', d: 'M16.05 8.95v2.25h-2.25' }],
  [
    'path',
    {
      key: 'lower-arc',
      strokeWidth: '1.5',
      d: 'M16.05 13a4.05 4.05 0 0 1-4.05 4.05 4.388 4.388 0 0 1-3.033-1.233L7.95 14.8',
    },
  ],
  ['path', { key: 'lower-head', strokeWidth: '1.5', d: 'M10.2 14.8H7.95v2.25' }],
]);
