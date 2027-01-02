import { JSX_SRC_REF_TAGS, normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  createJsxSrcAttrRe,
  readJsxSrcRefTagAt,
  resolveJsxSrcRefTarget,
} from './jsx-src-ref-tags.ts';

describe('readJsxSrcRefTagAt', () => {
  test('matches a registry tag whose first > is its own self-close', () => {
    const line = '<Mirror src="api-spec" anchor="x" />';
    const match = readJsxSrcRefTagAt(line, 0);
    expect(match?.spec.tagName).toBe('Mirror');
    expect(match?.matchLength).toBe(line.length);
  });

  test('rejects when the first > at-or-after idx is not a self-close', () => {
    expect(readJsxSrcRefTagAt('<Mirror src="a" > <Mirror src="b" />', 0)).toBeNull();
    expect(readJsxSrcRefTagAt('<Mirror src="a"', 0)).toBeNull();
  });
});

describe('createJsxSrcAttrRe', () => {
  test('attribute matcher requires whitespace before the attribute name', () => {
    const re = createJsxSrcAttrRe('src');
    expect(' src="a"'.match(re)).toEqual(['src="a"']);
    expect(' data-src="a"'.match(re)).toBeNull();
  });
});

describe('resolveJsxSrcRefTarget', () => {
  const mirror = JSX_SRC_REF_TAGS.find((tag) => tag.tagName === 'Mirror');
  const excalidraw = JSX_SRC_REF_TAGS.find((tag) => tag.tagName === 'Excalidraw');
  if (!mirror || !excalidraw) throw new Error('registry entries missing');

  test('bare-doc-name values resolve verbatim, without path arithmetic', () => {
    expect(resolveJsxSrcRefTarget(mirror, 'api-spec', 'notes/index')).toBe('api-spec');
    expect(resolveJsxSrcRefTarget(mirror, '', 'notes/index')).toBeNull();
  });

  test('bare-doc-name values are not scheme-filtered — renderer parity', () => {
    expect(resolveJsxSrcRefTarget(mirror, 'https://example.com/x', 'notes/index')).toBe(
      'https://example.com/x',
    );
    expect(resolveJsxSrcRefTarget(mirror, 'meeting:standup', 'notes/index')).toBe(
      'meeting:standup',
    );
  });

  test('doc-relative external-scheme values resolve to null', () => {
    for (const value of ['https://example.com/x', 'mailto:someone@example.com']) {
      expect(resolveJsxSrcRefTarget(excalidraw, value, 'notes/index')).toBeNull();
    }
    expect(resolveJsxSrcRefTarget(mirror, 'notes/board.excalidraw', 'notes/index')).toBe(
      'notes/board.excalidraw',
    );
    expect(resolveJsxSrcRefTarget(excalidraw, '/notes/board.excalidraw', 'notes/index')).toBe(
      'notes/board.excalidraw',
    );
  });

  test('doc-relative values resolve the way the renderer resolves them', () => {
    for (const [value, sourceDocumentPath] of [
      ['board.excalidraw', 'notes/index'],
      ['./board.excalidraw', 'notes/index'],
      ['../diagrams/board.excalidraw', 'notes/index'],
      ['/diagrams/board.excalidraw', 'notes/index'],
    ] as const) {
      expect(resolveJsxSrcRefTarget(excalidraw, value, sourceDocumentPath)).toBe(
        normalizeDocRelativeAssetUrl(value, sourceDocumentPath).slice(1),
      );
    }
  });

  test('an encoded path names the drawing that the editor opens for it', () => {
    expect(resolveJsxSrcRefTarget(excalidraw, '/notes/Board%20One.excalidraw', 'index')).toBe(
      'notes/Board One.excalidraw',
    );
    expect(resolveJsxSrcRefTarget(excalidraw, './R%26D 50%25.excalidraw', 'notes/index')).toBe(
      'notes/R&D 50%.excalidraw',
    );
  });

  test.each([
    ['Sprint #1/index', './board.excalidraw', 'Sprint #1/board.excalidraw'],
    ['Sprint %201/index', './board.excalidraw', 'Sprint %201/board.excalidraw'],
    ['R&D/index', './100%.excalidraw', 'R&D/100%.excalidraw'],
    ['notes/index', './board.excalidraw#a/../b.excalidraw', 'notes/board.excalidraw'],
  ])('a drawing beside %s that is written as %s is found', (page, value, drawing) => {
    expect(resolveJsxSrcRefTarget(excalidraw, value, page)).toBe(drawing);
  });

  test('unresolvable doc-relative values return null', () => {
    expect(resolveJsxSrcRefTarget(excalidraw, '', 'notes/index')).toBeNull();
    expect(
      resolveJsxSrcRefTarget(excalidraw, 'https://example.com/b.excalidraw', 'notes/index'),
    ).toBeNull();
    expect(resolveJsxSrcRefTarget(excalidraw, '../../escape.excalidraw', 'notes/index')).toBeNull();
    expect(resolveJsxSrcRefTarget(excalidraw, '/', 'notes/index')).toBeNull();
  });
});
