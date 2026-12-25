import { expect, test } from 'vitest';
import {
  type CreateFileRequest,
  emitCreateTopLevelFile,
  subscribeToCreateTopLevelFile,
} from './create-file-events';

test('a new-file request says where and what to create, or nothing when neither was chosen', () => {
  const received: CreateFileRequest[] = [];
  const stop = subscribeToCreateTopLevelFile((request) => received.push(request));

  emitCreateTopLevelFile();
  emitCreateTopLevelFile({ initialDir: 'reports', kind: 'folder' });
  stop();

  expect(received).toEqual([{}, { initialDir: 'reports', kind: 'folder' }]);
});
