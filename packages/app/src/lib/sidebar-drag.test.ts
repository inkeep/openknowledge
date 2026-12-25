import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import {
  hasSidebarDragType,
  navigationForSidebarDragPayload,
  OK_SIDEBAR_DRAG_MIME,
  parseSidebarDragPayload,
  type SidebarDragPayload,
  serializeSidebarDragPayload,
} from './sidebar-drag';

function dragged(data: Record<string, string>) {
  return {
    types: Object.keys(data),
    getData: (type: string) => data[type] ?? '',
  };
}

const SETUP: SidebarDragPayload = {
  v: 2,
  kind: 'doc',
  path: storedDocumentPath('guides/setup.md'),
  size: 100,
};
const NOTES: SidebarDragPayload = { v: 2, kind: 'folder', folderPath: 'notes' };
const CAT: SidebarDragPayload = {
  v: 2,
  kind: 'asset',
  assetPath: 'media/cat.png',
  mediaKind: 'image',
};

describe('what is dragged from the sidebar', () => {
  test('is known for a sidebar drag by its type alone, while the browser still hides the rest', () => {
    expect(hasSidebarDragType({ types: [OK_SIDEBAR_DRAG_MIME] })).toBe(true);
    expect(hasSidebarDragType({ types: ['text/plain'] })).toBe(false);
    expect(hasSidebarDragType(null)).toBe(false);
  });

  test.each([SETUP, { ...SETUP, size: null }, NOTES, CAT, { ...CAT, mediaKind: null }])(
    'arrives as it left: %o',
    (payload) => {
      const data = { [OK_SIDEBAR_DRAG_MIME]: serializeSidebarDragPayload(payload) };
      expect(parseSidebarDragPayload(dragged(data))).toEqual(payload);
    },
  );

  test.each([
    ['no JSON', '{'],
    ['another version', { v: 1, kind: 'folder', folderPath: 'notes' }],
    ['an unknown kind', { v: 2, kind: 'unknown' }],
    ['a page without a path', { ...SETUP, path: '' }],
    ['a page with a size that is no number', { ...SETUP, size: '100' }],
    ['a folder without a path', { v: 2, kind: 'folder' }],
    ['a file without a path', { ...CAT, assetPath: '' }],
    ['a file of a kind the app cannot show', { ...CAT, mediaKind: 'toString' }],
  ])('is refused when another page made it with %s', (_what, made) => {
    const data = { [OK_SIDEBAR_DRAG_MIME]: typeof made === 'string' ? made : JSON.stringify(made) };
    expect(parseSidebarDragPayload(dragged(data))).toBeNull();
  });

  test('is nothing when the drag came from elsewhere', () => {
    expect(parseSidebarDragPayload(null)).toBeNull();
    expect(parseSidebarDragPayload(dragged({ 'text/plain': 'notes/Intro.md' }))).toBeNull();
  });
});

describe('what a drop from the sidebar opens', () => {
  test.each([
    [
      SETUP,
      { kind: 'doc', target: 'guides/setup.md', documentPath: 'guides/setup.md' },
      '#/guides/setup.md',
    ],
    [NOTES, { kind: 'folder', target: 'notes', folderPath: 'notes' }, '#/notes/'],
    [
      CAT,
      { kind: 'asset', target: 'media/cat.png', assetPath: 'media/cat.png', mediaKind: 'image' },
      '#/__asset__/media/cat.png',
    ],
  ])('%o opens as what it is', (payload, target, hash) => {
    expect(navigationForSidebarDragPayload(payload)).toEqual({ target, hash });
  });

  test('a page too large to open says so instead', () => {
    const { target, hash } = navigationForSidebarDragPayload({
      ...SETUP,
      size: DOCUMENT_OPEN_BYTE_LIMIT + 1,
    });
    expect(target.kind).toBe('large-file');
    expect(hash).toBe('#/guides/setup.md');
  });
});
