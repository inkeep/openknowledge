import { describe, expect, test } from 'vitest';
import {
  createEmptyEditorPane,
  type EditorPaneState,
  type EditorWorkspaceState,
} from './editor-panes';
import { remapTabOpeners, type TabOpener, trackTabOpeners } from './tab-openers';

const PANE = 'pane-1';

function workspaceOf(...panes: EditorPaneState[]): EditorWorkspaceState {
  return { panes, focusedPaneId: panes[0]?.id ?? PANE };
}

function paneWith(
  pane: Partial<Pick<EditorPaneState, 'openTabs' | 'newTabIds' | 'activeTabId' | 'activeNewTabId'>>,
  id = PANE,
): EditorPaneState {
  return { ...createEmptyEditorPane(id, 100), ...pane };
}

function openerAfter(...steps: EditorPaneState[]): TabOpener | undefined {
  let openers: ReadonlyMap<string, TabOpener> = new Map();
  for (const [index, next] of steps.entries()) {
    if (index === 0) continue;
    openers = trackTabOpeners(workspaceOf(steps[index - 1]), workspaceOf(next), openers);
  }
  return openers.get(PANE);
}

const first = paneWith({ openTabs: ['first.md', 'last.md'], activeTabId: 'first.md' });
const blank = paneWith({
  openTabs: ['first.md', 'last.md'],
  newTabIds: ['new-1'],
  activeNewTabId: 'new-1',
});
const beside = paneWith({
  openTabs: ['first.md', 'last.md', 'opened.md'],
  activeTabId: 'opened.md',
});

describe('the tab a closing tab hands the pane back to', () => {
  test.each<{ journey: string; steps: EditorPaneState[]; opener: TabOpener | undefined }>([
    {
      journey: 'a page opened beside the active tab remembers that tab, not its neighbor',
      steps: [first, beside],
      opener: { tabId: 'opened.md', openerTabId: 'first.md' },
    },
    {
      journey: 'a blank tab remembers the tab it was opened from',
      steps: [first, blank],
      opener: { tabId: 'new-1', openerTabId: 'first.md' },
    },
    {
      journey: 'a page that fills a blank tab keeps the opener of the blank tab',
      steps: [first, blank, beside],
      opener: { tabId: 'opened.md', openerTabId: 'first.md' },
    },
    {
      journey:
        'a page that replaces the preview it was clicked from keeps the opener of the preview',
      steps: [
        first,
        beside,
        paneWith({ openTabs: ['first.md', 'last.md', 'next.md'], activeTabId: 'next.md' }),
      ],
      opener: { tabId: 'next.md', openerTabId: 'first.md' },
    },
    {
      journey: 'a second blank tab opened from the first remembers the first',
      steps: [
        blank,
        paneWith({
          openTabs: ['first.md', 'last.md'],
          newTabIds: ['new-1', 'new-2'],
          activeNewTabId: 'new-2',
        }),
      ],
      opener: { tabId: 'new-2', openerTabId: 'new-1' },
    },
    {
      journey: 'going to a tab that is already open forgets the opener',
      steps: [first, beside, { ...beside, activeTabId: 'first.md' }],
      opener: undefined,
    },
    {
      journey: 'another tab leaving the pane keeps the opener of the active tab',
      steps: [first, beside, { ...beside, openTabs: ['first.md', 'opened.md'] }],
      opener: { tabId: 'opened.md', openerTabId: 'first.md' },
    },
    {
      journey: 'an empty pane that opens its first page has nothing to return to',
      steps: [paneWith({}), paneWith({ openTabs: ['first.md'], activeTabId: 'first.md' })],
      opener: undefined,
    },
  ])('$journey', ({ steps, opener }) => {
    expect(openerAfter(...steps)).toEqual(opener);
  });

  test('each pane keeps an opener of its own, and a pane that has just split off has none', () => {
    const otherPane = paneWith({ openTabs: ['other.md'], activeTabId: 'other.md' }, 'pane-2');
    const newPane = paneWith({ openTabs: ['moved.md'], activeTabId: 'moved.md' }, 'pane-3');
    const openers = trackTabOpeners(
      workspaceOf(first, otherPane),
      workspaceOf(beside, otherPane, newPane),
      new Map([['pane-2', { tabId: 'other.md', openerTabId: 'gone.md' }]]),
    );

    expect([...openers]).toEqual([
      [PANE, { tabId: 'opened.md', openerTabId: 'first.md' }],
      ['pane-2', { tabId: 'other.md', openerTabId: 'gone.md' }],
    ]);
  });

  test('a renamed opener is followed to its new name, and a deleted one is forgotten', () => {
    const openers = new Map([[PANE, { tabId: 'opened.md', openerTabId: 'first.md' }]]);

    expect([
      ...remapTabOpeners(openers, (tabId) => (tabId === 'first.md' ? 'renamed.md' : tabId)),
    ]).toEqual([[PANE, { tabId: 'opened.md', openerTabId: 'renamed.md' }]]);
    expect(remapTabOpeners(openers, (tabId) => (tabId === 'first.md' ? null : tabId)).size).toBe(0);
  });
});
