import { describe, expect, test } from 'vitest';
import { parseStrandedDocs } from './parse-api-error.ts';

describe('parseStrandedDocs', () => {
  test('reads the asset and its pages, leaving out entries that name no page', () => {
    expect(
      parseStrandedDocs({ strandedDocs: ['notes/a', 1, '', null, 'b'], assetPath: 'notes/x.png' }),
    ).toEqual({ assetPath: 'notes/x.png', docs: ['notes/a', 'b'] });
  });

  test.each([
    ['null', null],
    ['no stranded pages', { title: 'x' }],
    ['stranded pages that are not a list', { strandedDocs: 'a', assetPath: 'p' }],
    ['a list that names no page', { strandedDocs: [1, ''], assetPath: 'p' }],
    ['no asset path', { strandedDocs: ['a'] }],
    ['an empty asset path', { strandedDocs: ['a'], assetPath: '' }],
  ])('reads nothing from a body with %s', (_body, body) => {
    expect(parseStrandedDocs(body)).toBeNull();
  });
});
