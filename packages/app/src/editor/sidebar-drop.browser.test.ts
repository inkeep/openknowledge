import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { readManagedHashHistoryEntry } from '@/lib/doc-hash';
import { openSidebarDropPayload, type SidebarOpenTarget } from './sidebar-drop';

test('a page dropped from the sidebar opens in its own tab, takes the blank tab, and puts itself in the address', () => {
  const start = window.location.href;
  onTestFinished(() => window.history.replaceState(null, '', start));
  window.history.replaceState(null, '', '/app?workspace=ok#/old');
  const openTarget = vi.fn<SidebarOpenTarget>();

  openSidebarDropPayload(
    { v: 2, kind: 'doc', path: storedDocumentPath('notes/Intro.md'), size: null },
    openTarget,
    true,
  );

  expect(openTarget).toHaveBeenCalledWith(
    { kind: 'doc', target: 'notes/Intro.md', documentPath: 'notes/Intro.md' },
    { disposition: 'permanent', consumeActiveNewTab: true },
  );
  const { pathname, search, hash } = window.location;
  expect(`${pathname}${search}${hash}`).toBe('/app?workspace=ok#/notes/Intro.md');
  expect(readManagedHashHistoryEntry(window.history.state)).toEqual({ disposition: 'permanent' });
});
