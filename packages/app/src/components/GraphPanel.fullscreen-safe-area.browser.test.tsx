import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { readLinkGraph } from '@/lib/link-graph-client';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { GraphPanel } from './GraphPanel';
import { PageListProvider } from './PageListContext';

vi.mock('@/lib/link-graph-client', { spy: true });

type LinkGraph = PublicApiOutputs['brains']['links']['graph']['get'];

let nodes: LinkGraph['nodes'];

withAppStylesheet();

beforeEach(() => {
  nodes = [];
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    brainApiRoute(input) === 'links/graph' && (init?.method ?? 'GET') === 'GET'
      ? Response.json({
          nodes,
          links: [],
          truncated: false,
        } satisfies LinkGraph)
      : beneath(input, init),
  );
});

afterEach(async () => {
  await Promise.allSettled(vi.mocked(readLinkGraph).mock.results.map(({ value }) => value));
  cleanup();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  document.documentElement.classList.remove('electron-mode');
  vi.unstubAllGlobals();
});

function mountGraphPanel() {
  const { container } = renderWithI18n(
    <PageListProvider enabled={false}>
      <GraphPanel activePath="docs/Active" />
    </PageListProvider>,
  );
  const panel = container.querySelector<HTMLElement>('[data-slot="panel"]');
  const header = container.querySelector<HTMLElement>('[data-slot="panel-header"]');
  const title = container.querySelector<HTMLElement>('[data-slot="graph-title-cluster"]');
  assert(panel && header && title);
  return { container, panel, header, title };
}

async function expand() {
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  expect(screen.getByRole('button', { name: 'Collapse graph' })).toBeTruthy();
}

function appRegion(element: Element) {
  return getComputedStyle(element).getPropertyValue('-webkit-app-region');
}

describe('GraphPanel fullscreen safe-area behavior', () => {
  test('expanded overlay reserves the macOS traffic-light footprint at runtime', async () => {
    const { container, panel, header, title } = mountGraphPanel();
    await expand();

    const bounds = panel.getBoundingClientRect();
    expect([bounds.x, bounds.y, bounds.width, bounds.height]).toEqual([
      0,
      0,
      window.innerWidth,
      window.innerHeight,
    ]);
    const panelStyle = getComputedStyle(panel);
    expect(panelStyle.position).toBe('fixed');
    expect(panelStyle.overflow).toBe('hidden');
    expect(appRegion(panel)).not.toBe('no-drag');

    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const fallbackPadding = Number.parseFloat(getComputedStyle(header).paddingLeft);
    expect(fallbackPadding).toBe(rem);
    const titleLeft = title.getBoundingClientRect().left;
    expect(titleLeft).toBeGreaterThanOrEqual(fallbackPadding);
    container.style.setProperty('--ok-titlebar-reserve-left', '91px');
    expect(getComputedStyle(header).paddingLeft).toBe('91px');
    expect(title.getBoundingClientRect().left - titleLeft).toBe(91 - fallbackPadding);
  });

  test.for([
    { width: 1024, reserve: 138 },
    { width: 380, reserve: 69 },
  ])(
    'expanded graph controls stay clear of the window buttons at $width px',
    async ({ width, reserve }) => {
      const { innerWidth, innerHeight } = window;
      onTestFinished(() => page.viewport(innerWidth, innerHeight));
      await page.viewport(width, 768);
      vi.stubGlobal('okDesktop', { windowKind: 'main', platform: 'win32' });
      const { container } = mountGraphPanel();
      await expand();

      const collapse = screen.getByRole('button', { name: 'Collapse graph' });
      container.style.setProperty('--ok-titlebar-reserve-right', `${reserve}px`);
      expect(collapse.getBoundingClientRect().right).toBeLessThanOrEqual(
        window.innerWidth - reserve,
      );
    },
  );

  test('expanded overlay hides app chrome that sits above the docked graph', async () => {
    renderWithI18n(
      <>
        <PageListProvider enabled={false}>
          <GraphPanel activePath="docs/Active" />
        </PageListProvider>
        <div data-testid="chrome" className="fixed inset-x-0 bottom-0 z-30 h-8" />
      </>,
    );
    const chrome = screen.getByTestId('chrome');
    const { left, top, width, height } = chrome.getBoundingClientRect();
    const topmost = () => document.elementFromPoint(left + width / 2, top + height / 2);
    expect(topmost()).toBe(chrome);
    await expand();

    const panel = document.querySelector('[data-slot="panel"]');
    assert(panel);
    expect(panel.contains(topmost())).toBe(true);
    expect(getComputedStyle(panel).backgroundColor).not.toMatch(/rgba|\//);
  });

  test('fullscreen on Electron scopes window-drag to the header, controls opt out', async () => {
    vi.stubGlobal('okDesktop', { windowKind: 'main', platform: 'darwin' });
    const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    assert(brainId);
    enterBrain({ brain: { host: 'device', brainId }, server: location.origin });
    document.documentElement.classList.add('electron-mode');
    const { panel, header } = mountGraphPanel();
    await expand();

    expect(appRegion(panel)).not.toBe('no-drag');
    expect(getComputedStyle(header).paddingLeft).toBe('78px');
    expect(appRegion(header)).toBe('drag');
    expect(header.getAttribute('data-electron-drag')).toBe('');
    const controls = header.querySelector('[data-slot="graph-controls"]');
    assert(controls);
    expect(controls.children.length).toBeGreaterThan(0);
    expect([...controls.children].map(appRegion)).toEqual(
      Array.from(controls.children, () => 'no-drag'),
    );
  });

  test('fullscreen off Electron declares no drag region', async () => {
    const { header } = mountGraphPanel();
    await expand();

    expect(appRegion(header)).not.toBe('drag');
    expect(header.getAttribute('data-electron-drag')).toBeNull();
  });

  test('docked (non-expanded) graph does not reserve the traffic-light footprint', () => {
    const { container, panel, header, title } = mountGraphPanel();
    expect(screen.getByRole('button', { name: 'Expand graph' })).toBeTruthy();
    const before = {
      padding: getComputedStyle(header).paddingLeft,
      title: title.getBoundingClientRect().left,
    };
    container.style.setProperty('--ok-titlebar-reserve-left', '91px');

    expect(getComputedStyle(panel).position).not.toBe('fixed');
    expect(getComputedStyle(header).paddingLeft).toBe(before.padding);
    expect(title.getBoundingClientRect().left).toBe(before.title);
    expect(Number.parseFloat(before.padding)).toBeLessThan(91);
  });
});

describe('GraphPanel cluster legend', () => {
  test('the docked graph shows the end of a long cluster name', async () => {
    const clusters = ['North shore field crews east', 'North shore field crews west'];
    nodes = clusters.map((cluster, index) => ({
      key: `page-${index}`,
      kind: 'document',
      target: `page-${index}.md`,
      id: `00000000-0000-4000-8000-0000000000c${index}`,
      path: `page-${index}.md`,
      title: `Page ${index}`,
      anchor: null,
      cluster,
      category: null,
      tags: [],
      managed: false,
    }));
    renderWithI18n(
      <PageListProvider enabled={false}>
        <GraphPanel activePath="" />
      </PageListProvider>,
    );

    for (const cluster of clusters) {
      const label = await screen.findByText(cluster);
      const text = document.createRange();
      text.selectNodeContents(label);
      const box = label.getBoundingClientRect();
      expect(text.getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
      expect(text.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.bottom);
    }
  });
});
