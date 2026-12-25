import { describe, expect, test } from 'vitest';
import { resolveWikiEmbedActivation } from './wiki-link-embed.ts';

describe('resolveWikiEmbedActivation', () => {
  test('keeps percent sequences in a bare wiki target literal', () => {
    expect(resolveWikiEmbedActivation({ target: '100%20done.png', resolvedSrc: null })).toEqual({
      url: '100%20done.png',
      brainRelPath: '100%20done.png',
      ext: 'png',
      title: '100%20done.png',
    });
  });

  test('keeps percent sequences in a drop-time resolvedSrc literal', () => {
    const activation = resolveWikiEmbedActivation({
      target: '100%20done.png',
      resolvedSrc: '/media/100%20done.png',
    });
    expect(activation?.brainRelPath).toBe('media/100%20done.png');
    expect(activation?.brainRelPath).not.toBe('media/100 done.png');
  });

  test('declines a target with no extension and an empty target', () => {
    expect(resolveWikiEmbedActivation({ target: 'no-extension', resolvedSrc: null })).toBeNull();
    expect(resolveWikiEmbedActivation({ target: '', resolvedSrc: null })).toBeNull();
  });
});
