import { describe, expect, test } from 'vitest';
import { parseApiError, parseStrandedDocs } from './parse-api-error.ts';

describe('parseApiError', () => {
  test('reads the title of a problem answer', () => {
    expect(
      parseApiError({
        type: 'urn:openknowledge:error:document-already-exists',
        title: 'Exists.',
        status: 409,
        colliding: [{ existing: 'a', incoming: 'b' }],
      }),
    ).toBe('Exists.');
  });

  test.each([
    ['null', null],
    ['text', 'a string body'],
    ['an object with no title', { status: 400, error: 'non-conforming field' }],
    ['a title that is not text', { title: 42 }],
    ['an empty title', { title: '' }],
  ])('finds no title in %s', (_body, body) => {
    expect(parseApiError(body)).toBeUndefined();
  });
});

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
