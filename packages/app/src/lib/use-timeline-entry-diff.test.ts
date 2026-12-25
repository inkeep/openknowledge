import { expect, test } from 'vitest';
import { timelineEntryCacheKey, timelineSnapshots } from './use-timeline-entry-diff';

test('two pages never share the text cached for one version', () => {
  expect(timelineEntryCacheKey('foo', 'abc')).not.toBe(timelineEntryCacheKey('bar', 'abc'));
});

test('a version is compared body with body, its properties apart', () => {
  expect(timelineSnapshots('---\ntitle: a\n---\nold body', '---\ntitle: b\n---\nnew body')).toEqual(
    {
      before: 'old body',
      after: 'new body',
      properties: {
        changes: [expect.objectContaining({ key: 'title' })],
        unparseable: null,
      },
    },
  );
});
