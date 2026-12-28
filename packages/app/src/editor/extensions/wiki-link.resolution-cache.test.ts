import * as wikiLinkResolve from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as linkTargetIntent from '../../components/link-target-intent';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  type PageListCacheSnapshot,
} from '../page-list-cache';
import { getWikiLinkResolutionState } from './wiki-link';
import { toWikiLinkSlug } from './wiki-link-helpers';
import { resolveWikiLinkIntent } from './wiki-link-intent';

function snapshot(names: string[]): PageListCacheSnapshot {
  const pages = new Set(names);
  return {
    pages,
    folderPaths: new Set(),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('wiki-link resolution reuse', () => {
  test('repeated targets in one namespace are resolved once', () => {
    const resolve = vi.spyOn(wikiLinkResolve, 'resolveWikiLinkTarget');
    const intent = vi.spyOn(linkTargetIntent, 'resolveLinkTargetIntent');
    const cache = snapshot(['note']);
    for (let i = 0; i < 4; i++) {
      expect(getWikiLinkResolutionState('note', null, cache)).toBe('resolved');
    }
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(intent).toHaveBeenCalledTimes(1);
  });

  test('a new namespace cannot reuse the previous namespace’s answer', () => {
    expect(getWikiLinkResolutionState('note', null, snapshot([]))).toBe('unresolved');
    expect(getWikiLinkResolutionState('note', null, snapshot(['note']))).toBe('resolved');
  });

  test('resolution reuse remains bounded', () => {
    const resolve = vi.spyOn(wikiLinkResolve, 'resolveWikiLinkTarget');
    const cache = snapshot(['note']);
    expect(getWikiLinkResolutionState('note', null, cache)).toBe('resolved');
    for (let i = 0; i < 512; i++) getWikiLinkResolutionState(`missing-${i}`, null, cache);
    expect(getWikiLinkResolutionState('note', null, cache)).toBe('resolved');
    expect(resolve).toHaveBeenCalledTimes(514);
  });
});

test.each([
  {
    what: 'moved table',
    files: ['archive/Prices.csv'],
    target: 'Prices.csv',
    opens: 'archive/Prices.csv',
  },
  {
    what: 'script at the top',
    files: ['task.py', 'team/task.py'],
    target: 'task.py',
    opens: 'task.py',
  },
  {
    what: 'table named with its folder, now gone',
    files: ['b-a.csv'],
    target: 'b/a.csv',
    opens: 'b/a.csv',
  },
  { what: 'moved diagram', files: ['d/flow.mmd'], target: 'flow.mmd', opens: 'd/flow.mmd' },
  {
    what: 'moved drawing',
    files: ['d/plan.excalidraw'],
    target: 'plan.excalidraw',
    opens: 'd/plan.excalidraw',
  },
])('a wiki link to a $what opens $opens', ({ files, target, opens }) => {
  expect(resolveWikiLinkIntent(target, snapshot(files))).toMatchObject({
    kind: 'navigate',
    hashPath: opens,
  });
});
