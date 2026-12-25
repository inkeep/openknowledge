import { expect, test } from 'vitest';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import {
  emitFileTreeMenuActionDelete,
  emitFileTreeMenuActionDuplicate,
  emitFileTreeMenuActionRename,
  subscribeToFileTreeMenuActionDelete,
  subscribeToFileTreeMenuActionDuplicate,
  subscribeToFileTreeMenuActionRename,
} from './file-tree-menu-action-events';

const FOLDER: ResolvedNavigationTarget = {
  kind: 'folder',
  target: 'reports',
  folderPath: 'reports',
};

const DOC: ResolvedNavigationTarget = {
  kind: 'doc',
  target: 'specs/foo',
  documentPath: 'specs/foo',
};

test('delete, duplicate and rename each reach only their own listener, rename with the new name', () => {
  const received: unknown[] = [];
  const stops = [
    subscribeToFileTreeMenuActionDelete((target) => received.push(['delete', target])),
    subscribeToFileTreeMenuActionDuplicate((target) => received.push(['duplicate', target])),
    subscribeToFileTreeMenuActionRename((target, nextName) =>
      received.push(['rename', target, nextName]),
    ),
  ];

  emitFileTreeMenuActionDelete(FOLDER);
  emitFileTreeMenuActionDuplicate(DOC);
  emitFileTreeMenuActionRename(DOC, 'renamed.md');
  emitFileTreeMenuActionRename(FOLDER);
  for (const stop of stops) stop();

  expect(received).toEqual([
    ['delete', FOLDER],
    ['duplicate', DOC],
    ['rename', DOC, 'renamed.md'],
    ['rename', FOLDER, undefined],
  ]);
});
