import { describe, expect, onTestFinished, test } from 'vitest';
import {
  documentScrollports,
  FULL_PAGE_CM_HOST_SELECTORS,
  FULL_PAGE_CM_SCROLLPORTS,
  type FullPageCmHost,
  isPinnedToEnd,
  SCROLL_PIN_SLACK_PX,
} from './document-scrollports';

function buildEditorTree(): {
  outer: HTMLElement;
  conflictScroller: HTMLElement;
  hostScrollers: Record<FullPageCmHost, HTMLElement>;
  codeBlockScroller: HTMLElement;
} {
  const container = document.createElement('div');

  const outer = document.createElement('div');
  outer.className = 'editor-doc-scroll';
  container.appendChild(outer);

  const makeHost = (selector: string) => {
    const host = document.createElement('div');
    if (selector.startsWith('[')) host.setAttribute(selector.slice(1, -1), '');
    else host.className = selector.slice(1);
    const scroller = document.createElement('div');
    scroller.className = 'cm-scroller';
    host.appendChild(scroller);
    outer.appendChild(host);
    return scroller;
  };

  const hostScrollers = {
    mermaidDocEditor: makeHost(FULL_PAGE_CM_HOST_SELECTORS.mermaidDocEditor),
    sourceEditor: makeHost(FULL_PAGE_CM_HOST_SELECTORS.sourceEditor),
    textDocEditor: makeHost(FULL_PAGE_CM_HOST_SELECTORS.textDocEditor),
  };

  const conflictScroller = document.createElement('div');
  conflictScroller.className = 'conflict-view';
  outer.appendChild(conflictScroller);

  const codeBlock = document.createElement('div');
  codeBlock.className = 'node-codeBlock';
  const codeBlockScroller = document.createElement('div');
  codeBlockScroller.className = 'cm-scroller';
  codeBlock.appendChild(codeBlockScroller);
  outer.appendChild(codeBlock);

  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  return { outer, conflictScroller, hostScrollers, codeBlockScroller };
}

function makeScrollport(contentHeight: number, viewportHeight: number): HTMLElement {
  const scrollport = document.createElement('div');
  scrollport.style.height = `${viewportHeight}px`;
  scrollport.style.overflowY = 'auto';
  const content = document.createElement('div');
  content.style.height = `${contentHeight}px`;
  scrollport.append(content);
  document.body.append(scrollport);
  onTestFinished(() => scrollport.remove());
  return scrollport;
}

describe('documentScrollports enumerates every surface that reserves the composer inset', () => {
  test('returns the outer document scroller, the conflict scroller and each host scroller that scrolls, and nothing else', () => {
    const { outer, conflictScroller, hostScrollers } = buildEditorTree();

    const found = documentScrollports();

    expect(found).toContain(outer);
    expect(
      found,
      'the conflict surface reserves --ask-composer-height on its own overflow-y-auto scroller, ' +
        'so leaving it out buries the last hunk and its Accept/Reject controls under the card',
    ).toContain(conflictScroller);
    expect(found, 'mermaidDocEditor scrollport must be enumerated').toContain(
      hostScrollers.mermaidDocEditor,
    );
    expect(found, 'textDocEditor scrollport must be enumerated').toContain(
      hostScrollers.textDocEditor,
    );
    expect(found).toHaveLength(4);
  });

  test('returns an element matching two selectors exactly once', () => {
    const host = document.createElement('div');
    host.setAttribute('data-text-doc-editor', '');
    const scroller = document.createElement('div');
    scroller.className = 'cm-scroller editor-doc-scroll';
    host.appendChild(scroller);
    document.body.appendChild(host);
    onTestFinished(() => host.remove());

    expect(documentScrollports().filter((el) => el === scroller)).toHaveLength(1);
  });
});

describe('isPinnedToEnd decides which scrollports the composer may re-clamp', () => {
  test.each([
    ['resting exactly at its scroll end', 1000, 600, 400, true],
    ['parked exactly at the far edge of the slack', 1000, 600, 400 - SCROLL_PIN_SLACK_PX, true],
    ['parked one pixel above the slack', 1000, 600, 400 - (SCROLL_PIN_SLACK_PX + 1), false],
    ['reading the middle of a long document', 1000, 600, 0, false],
    ['unable to scroll at all', 600, 600, 0, false],
  ] as const)('%s', (_label, scrollHeight, clientHeight, scrollTop, expected) => {
    const scrollport = makeScrollport(scrollHeight, clientHeight);
    scrollport.scrollTop = scrollTop;

    expect(scrollport.scrollHeight).toBe(scrollHeight);
    expect(scrollport.clientHeight).toBe(clientHeight);
    expect(scrollport.scrollTop).toBe(scrollTop);
    expect(isPinnedToEnd(scrollport)).toBe(expected);
  });
});

describe('FULL_PAGE_CM_SCROLLPORTS names the element each full-page CodeMirror host actually scrolls', () => {
  test.each([
    { host: 'sourceEditor', scrolls: 'the outer document scroller' },
    { host: 'textDocEditor', scrolls: 'itself' },
    { host: 'mermaidDocEditor', scrolls: 'itself' },
  ] as const)('$host scrolls $scrolls, which reserves the composer inset', ({ host, scrolls }) => {
    const { outer, hostScrollers } = buildEditorTree();
    const own = hostScrollers[host];

    const resolved = own.closest(FULL_PAGE_CM_SCROLLPORTS[host]);

    expect(resolved).toBe(scrolls === 'itself' ? own : outer);
    expect(documentScrollports()).toContain(resolved);
  });
});
