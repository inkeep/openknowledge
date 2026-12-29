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

test.each([
  ['Windows line endings', '---\r\ntitle: a # note\r\n---\r\n'],
  ['no line break after the closing dashes', '---\ntitle: a # note\n---'],
])('%s alone are no change to the text of the properties', (_, other) => {
  const page = '---\ntitle: a # note\n---\n';
  expect(timelineSnapshots(page, other).properties.sourceOnly).toBeUndefined();
  expect(timelineSnapshots(page, other.replace('note', 'memo')).properties.sourceOnly).toEqual({
    before: page,
    after: other.replace('note', 'memo'),
  });
});
