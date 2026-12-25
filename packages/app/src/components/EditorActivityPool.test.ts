import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import { describe, expect, test, vi } from 'vitest';
import { loadSourceEditorModule } from '@/editor/source-editor-module';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  computeActivityMountList,
  computeEditorMountGate,
  computeIsNewDoc,
  getServerRestartRecoveryView,
  LARGE_DOC_CHAR_THRESHOLD,
} from './EditorActivityPool';

const sourceEditorModule = vi.hoisted(() => ({ loads: 0 }));

vi.mock('@/editor/SourceEditor', () => {
  sourceEditorModule.loads += 1;
  return { SourceEditor: () => null };
});

test('the source editor loads only once something asks for it', async () => {
  expect(sourceEditorModule.loads).toBe(0);
  expect(typeof (await loadSourceEditorModule()).SourceEditor).toBe('function');
  expect(sourceEditorModule.loads).toBe(1);
});

describe('getServerRestartRecoveryView', () => {
  test('a page being reopened after a server restart says so', () => {
    const view = getServerRestartRecoveryView('Untitled', {
      kind: 'recovering',
      phase: 'keeping-edits',
      documentPaths: ['Untitled'],
      failedPaths: [],
      startedAt: 1,
    });

    expect(view?.kind).toBe('recovering');
    expect(view?.title).toBe('Reconnecting after server restart');
    expect(renderedMessageText(view?.summary)).toContain('Untitled');
    expect(renderedMessageText(view?.summary)).not.toMatch(/connection|took too long/i);
  });

  test('a page that could not be reopened offers a reload', () => {
    const view = getServerRestartRecoveryView('Untitled', {
      kind: 'failed',
      reason: 'clear-data-timeout',
      documentPaths: ['Untitled'],
      failedPaths: ['Untitled'],
      startedAt: 1,
    });

    expect(view?.kind).toBe('failed');
    expect(view?.title).toBe("Couldn't reconnect after server restart");
    expect(renderedMessageText(view?.summary)).toMatch(/cleared in time/i);
    expect(view && 'actionLabel' in view ? view.actionLabel : null).toBe('Reload');
  });

  test('a page keeps its editor when nothing is recovering or only another page is', () => {
    expect(getServerRestartRecoveryView('Healthy', { kind: 'idle' })).toBeNull();
    expect(
      getServerRestartRecoveryView('Healthy', {
        kind: 'recovering',
        phase: 'reconnecting',
        documentPaths: ['Untitled'],
        failedPaths: [],
        startedAt: 1,
      }),
    ).toBeNull();
  });
});

describe('computeActivityMountList', () => {
  const entry = (documentPath: string, lastAccessedAt: number) => ({
    documentPath,
    lastAccessedAt,
  });
  const entries = [entry('d', 200), entry('a', 100), entry('c', 300), entry('b', 400)];
  const mountedPaths = (visible: string[], pool = entries) =>
    computeActivityMountList(pool, new Set(visible), 3).map((mounted) => mounted.documentPath);

  test('mounts every visible document in pane order, even above the limit', () => {
    expect(mountedPaths(['d', 'a', 'c', 'b'])).toEqual(['d', 'a', 'c', 'b']);
  });

  test('fills up to the limit with the most recently used hidden documents', () => {
    expect(mountedPaths(['a'])).toEqual(['a', 'b', 'c']);
    expect(mountedPaths([])).toEqual(['b', 'c', 'd']);
    expect(mountedPaths(['a'], [entry('a', 100)])).toEqual(['a']);
    expect(mountedPaths(['a'], [])).toEqual([]);
  });

  test('mounts neither the system document nor a visible path the pool does not hold', () => {
    expect(
      mountedPaths([SYSTEM_DOC_NAME, 'gone', 'a'], [entry(SYSTEM_DOC_NAME, 999), entry('a', 100)]),
    ).toEqual(['a']);
  });
});

describe('computeEditorMountGate', () => {
  const VISITS = [
    { visitedSource: false, visitedVisual: false },
    { visitedSource: false, visitedVisual: true },
    { visitedSource: true, visitedVisual: false },
    { visitedSource: true, visitedVisual: true },
  ];
  const mounted = (ytextLength: number, isSourceMode: boolean) =>
    VISITS.map((visits) => {
      const gate = computeEditorMountGate({ ytextLength, isSourceMode, ...visits });
      expect(gate.isLarge).toBe(ytextLength > LARGE_DOC_CHAR_THRESHOLD);
      if (gate.renderSource && gate.renderVisual) return 'both';
      return gate.renderSource ? 'source' : gate.renderVisual ? 'visual' : 'none';
    });

  test('a page up to the size limit mounts both editors', () => {
    expect(mounted(LARGE_DOC_CHAR_THRESHOLD, false)).toEqual(['both', 'both', 'both', 'both']);
    expect(mounted(LARGE_DOC_CHAR_THRESHOLD, true)).toEqual(['both', 'both', 'both', 'both']);
  });

  test('a larger page mounts the editor in use and any already opened', () => {
    expect(mounted(LARGE_DOC_CHAR_THRESHOLD + 1, false)).toEqual([
      'visual',
      'visual',
      'both',
      'both',
    ]);
    expect(mounted(LARGE_DOC_CHAR_THRESHOLD + 1, true)).toEqual([
      'source',
      'both',
      'source',
      'both',
    ]);
  });
});

test('only a Markdown page missing from a loaded listing is new', () => {
  const isNew = (documentPath: string, loading = false) =>
    computeIsNewDoc({ documentPath, pages: new Set(['notes/real']), loading });

  expect({
    draft: isNew('brand-new/idea'),
    listed: isNew('notes/real'),
    whileListingLoads: isNew('brand-new/idea', true),
    globalSkill: isNew('__skill__/global/foo'),
    textFile: isNew('config.json'),
  }).toEqual({
    draft: true,
    listed: false,
    whileListingLoads: false,
    globalSkill: false,
    textFile: false,
  });
});
