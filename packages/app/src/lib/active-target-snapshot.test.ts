import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { assetNavigationTarget } from '@/components/navigation-targets';
import { documentIndexOf, UNLISTED_DOCUMENT_INDEX } from '@/editor/document-index';
import { activeTargetSnapshot } from './active-target-snapshot';

const LISTED = documentIndexOf(new Set([storedDocumentPath('notes/plan.mdx')]), true);

describe('the active target the desktop menus act on', () => {
  test('a listed page is named by its file path', () => {
    expect(
      activeTargetSnapshot(
        { kind: 'doc', target: 'notes/plan.mdx', documentPath: 'notes/plan.mdx' },
        LISTED,
      ),
    ).toEqual({ kind: 'doc', identifier: 'notes/plan.mdx' });
  });

  test('a page the listing does not name yet, or that does not exist, clears the target rather than keep the previous one', () => {
    expect(
      activeTargetSnapshot(
        { kind: 'doc', target: 'notes/plan.mdx', documentPath: 'notes/plan.mdx' },
        UNLISTED_DOCUMENT_INDEX,
      ),
    ).toEqual({ kind: null });
    expect(activeTargetSnapshot({ kind: 'missing', target: 'notes/gone.md' }, LISTED)).toEqual({
      kind: null,
    });
  });

  test('a folder and a stored file are named by their own paths', () => {
    expect(
      activeTargetSnapshot({ kind: 'folder', target: 'notes', folderPath: 'notes' }, LISTED),
    ).toEqual({ kind: 'folder', identifier: 'notes' });
    expect(activeTargetSnapshot(assetNavigationTarget('img/a.png', undefined), LISTED)).toEqual({
      kind: 'asset',
      identifier: 'img/a.png',
    });
  });
});
