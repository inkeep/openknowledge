import { expect, test } from 'vitest';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from './documents-events';

test('a change names its channels and what it was limited to, and is a file change by default', () => {
  const received: unknown[] = [];
  const stop = subscribeToDocumentsChanged((channels, scope) => received.push([channels, scope]));

  emitDocumentsChanged();
  emitDocumentsChanged(['files', 'graph'], { dirs: ['notes'] });
  emitDocumentsChanged(['comments'], { reconnect: true });
  stop();

  expect(received).toEqual([
    [['files'], {}],
    [['files', 'graph'], { dirs: ['notes'] }],
    [['comments'], { reconnect: true }],
  ]);
});
