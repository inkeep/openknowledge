import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import {
  type ResolvedNavigationTarget,
  resolveNavigationTarget,
} from '@/components/navigation-targets';
import {
  hashSelectsPendingNav,
  matchesShareReceiveMiss,
  type PendingReceiveNav,
} from './pending-receive-nav-store';

const DOC_NAV: PendingReceiveNav = { kind: 'doc', path: storedDocumentPath('notes/plan.md') };

function missing(target: string): ResolvedNavigationTarget {
  return { kind: 'missing', target };
}
function doc(documentPath: string): ResolvedNavigationTarget {
  return { kind: 'doc', target: documentPath, documentPath };
}

describe('matchesShareReceiveMiss', () => {
  test.each(['notes/plan.md', 'notes/plan.mdx', 'notes/plan.md.md'])(
    'matches the missing navigation target for the received path %s',
    (path) => {
      const armed: PendingReceiveNav = { kind: 'doc', path: storedDocumentPath(path) };
      const target = resolveNavigationTarget(path, { pages: new Set() });
      expect(matchesShareReceiveMiss(target, armed)).toEqual(armed);
    },
  );

  test('a missing target with no armed nav is not a share-receive miss', () => {
    expect(matchesShareReceiveMiss(missing('notes/plan.md'), null)).toBeNull();
  });

  test.each(['other/doc.md', 'notes/plan', 'notes/plan.mdx', 'notes/plan.md.md'])(
    'does not match %s to the received notes/plan.md',
    (target) => {
      expect(matchesShareReceiveMiss(missing(target), DOC_NAV)).toBeNull();
    },
  );

  test('an armed folder is never a page miss', () => {
    expect(matchesShareReceiveMiss(missing('notes'), { kind: 'folder', path: 'notes' })).toBeNull();
  });

  test('a present doc target is never a miss even while a nav is armed', () => {
    expect(matchesShareReceiveMiss(doc('notes/plan.md'), DOC_NAV)).toBeNull();
  });

  test('a null active target is not a miss', () => {
    expect(matchesShareReceiveMiss(null, DOC_NAV)).toBeNull();
  });
});

describe('hashSelectsPendingNav', () => {
  test('a doc hash still selects the armed doc (branch query ignored)', () => {
    expect(hashSelectsPendingNav('#/notes/plan.md?branch=feature', DOC_NAV)).toBe(true);
    expect(hashSelectsPendingNav('#/notes/plan.md', DOC_NAV)).toBe(true);
  });

  test('a hash naming the page without its extension does not select the armed file', () => {
    expect(hashSelectsPendingNav('#/notes/plan', DOC_NAV)).toBe(false);
  });

  test('a different doc hash does not select the armed doc', () => {
    expect(hashSelectsPendingNav('#/other.md', DOC_NAV)).toBe(false);
  });

  test('an mdx hash selects only the armed mdx file', () => {
    const mdxNav: PendingReceiveNav = { kind: 'doc', path: storedDocumentPath('notes/plan.mdx') };
    expect(hashSelectsPendingNav('#/notes/plan.mdx?branch=main', mdxNav)).toBe(true);
    expect(hashSelectsPendingNav('#/notes/plan.md', mdxNav)).toBe(false);
  });

  test('a folder hash selects the armed folder regardless of trailing slash', () => {
    const folderNav: PendingReceiveNav = { kind: 'folder', path: 'knowledge' };
    expect(hashSelectsPendingNav('#/knowledge/', folderNav)).toBe(true);
    expect(hashSelectsPendingNav('#/', folderNav)).toBe(false);
    expect(hashSelectsPendingNav('#/knowledge.md', folderNav)).toBe(false);
  });

  test('the content-root sentinel selects an armed root-folder share', () => {
    const rootNav: PendingReceiveNav = { kind: 'folder', path: '' };
    expect(hashSelectsPendingNav('#/', rootNav)).toBe(true);
    expect(hashSelectsPendingNav('#/somewhere', rootNav)).toBe(false);
  });
});
