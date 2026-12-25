import type { LinkGraphNode, LinkGraphSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { queryClient, refreshChannelReads } from '@/lib/data/query-client';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from '@/lib/documents-events';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { brainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { eventually } from './file-tree-window.test-helper';
import { GraphPanel } from './GraphPanel';

type KnownNode = Exclude<LinkGraphNode, { kind: 'unknown' }>;
type DocumentNode = Extract<KnownNode, { kind: 'document' }>;
type PageFields = Partial<
  Pick<DocumentNode, 'title' | 'anchor' | 'cluster' | 'category' | 'tags' | 'managed'>
>;
type Answer = (forward: () => Promise<Response>) => Response | Promise<Response>;

const ALPHA = 'alpha.md';
const BETA = 'beta.md';
const DOCS = 'https://example.com/docs';
const PLAN = 'plan';

const PAGES: Record<string, PageFields> = {
  [ALPHA]: { title: 'Alpha' },
  [BETA]: { title: 'Beta', anchor: 'deep-link' },
  'gamma.md': { title: 'Gamma' },
  'zeta.md': { title: 'Zeta' },
};
const LINKS = [
  [ALPHA, BETA],
  [ALPHA, DOCS],
  [ALPHA, PLAN],
  ['zeta.md', BETA],
] as const;

withAppStylesheet();

beforeEach(async () => {
  onTestFinished(subscribeToDocumentsChanged((channels) => refreshChannelReads(channels)));
  await page.viewport(1200, 800);
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  window.history.replaceState(null, '', '#/alpha.md');
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
  await cdp().send('Emulation.setEmulatedMedia', { features: [] });
});

function serveBrain({
  pages = PAGES,
  links = LINKS,
}: {
  pages?: Record<string, PageFields>;
  links?: readonly (readonly [string, string])[];
} = {}) {
  const files = brainFilesStandIn(Object.keys(pages).map((path) => documentItem(path)));
  const fields = new Map(Object.entries(pages));
  const answers = new Map<string, Answer>();

  const nodeAt = (target: string): KnownNode => {
    if (target.startsWith('https:'))
      return { key: target, kind: 'external', url: target, title: 'Example Docs' };
    const file = files.listed().find(({ path }) => path === target || path === `${target}.md`);
    if (file === undefined) return { key: target, kind: 'missing_document', target };
    if (file.kind === 'folder')
      return { key: file.path, kind: 'folder', target: file.path, path: file.path };
    return {
      key: file.path,
      kind: 'document',
      target: file.path,
      id: file.id,
      path: file.path,
      title: file.path,
      anchor: null,
      cluster: null,
      category: null,
      tags: [],
      managed: false,
      ...fields.get(file.path),
    };
  };
  const graph = (): LinkGraphSuccess => {
    const nodes = [...fields.keys(), ...links.flat()].map(nodeAt);
    return {
      nodes: [...new Map(nodes.map((node) => [node.key, node])).values()],
      links: links.map(([from, to]) => ({ from: nodeAt(from).key, to: nodeAt(to).key })),
      truncated: false,
    };
  };

  const beneath = globalThis.fetch;
  const forward = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin);
    return brainApiRoute(url) === 'links/graph'
      ? Response.json(graph())
      : (files.answer(url, init) ?? beneath(input, init));
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = answers.get(`${init?.method ?? 'GET'} ${brainApiRoute(input)}`);
    return answer === undefined ? forward(input, init) : answer(() => forward(input, init));
  });

  return {
    fields,
    paths: () => files.listed().map(({ path }) => path),
    addPage: (path: string) => files.add(documentItem(path)),
    answer(request: string, answer: Answer | undefined) {
      if (answer === undefined) answers.delete(request);
      else answers.set(request, answer);
    },
  };
}

function panel(activePath: string) {
  return (
    <PageListProvider>
      <BaseToaster />
      <div style={{ width: 420, height: 560 }}>
        <GraphPanel activePath={activePath} />
      </div>
    </PageListProvider>
  );
}

const graph = page.getByRole('listbox', { name: 'Graph visualization of document links' });
const card = page.getByLabelText('Selected graph item', { exact: true });
const expandedMode = page.getByRole('group', { name: 'Expanded graph mode' });
const button = (name: string) => page.getByRole('button', { name, exact: true });

async function expand() {
  await button('Expand graph').click();
  await expect.element(expandedMode).toBeVisible();
}

async function pointOf(node: string): Promise<{ x: number; y: number }> {
  let last: { x: number; y: number } | null = null;
  await eventually(async () => {
    const before = window.__graphHarness?.getNodeClickPoint(node) ?? null;
    await new Promise(requestAnimationFrame);
    last = window.__graphHarness?.getNodeClickPoint(node) ?? null;
    const shell = graph.element();
    return (
      shell.querySelector('canvas')?.clientWidth === shell.clientWidth &&
      window.__graphHarness?.isSimulationSettled() === true &&
      last !== null &&
      last.x === before?.x &&
      last.y === before.y
    );
  }).toBe(true);
  return last ?? expect.unreachable(`${node} is not on the canvas`);
}

async function clickNode(node: string, options: { button?: 'middle' } = {}) {
  await graph.click({ ...options, position: await pointOf(node) });
}

const chosen = page.getByRole('option', { selected: true });
const tooltip = () => document.querySelector<HTMLElement>('.float-tooltip-kap');
const background = { position: { x: 5, y: 5 } };

async function tabIntoGraph(from: 'Expand graph' | 'Collapse graph') {
  button(from).element().focus();
  await userEvent.tab();
  await expect.element(graph).toHaveFocus();
}

async function hoverNode(node: string): Promise<string> {
  await graph.hover(background);
  await eventually(() => tooltip()?.checkVisibility()).toBe(false);
  await graph.hover({ position: await pointOf(node) });
  await eventually(() => tooltip()?.checkVisibility()).toBe(true);
  return tooltip()?.textContent ?? '';
}

async function fillOf(node: string): Promise<number[]> {
  const { x, y } = await pointOf(node);
  const canvas = graph.element().querySelector('canvas');
  const context = canvas?.getContext('2d');
  if (!canvas || !context) return expect.unreachable('the graph has no canvas');
  const scale = canvas.width / canvas.clientWidth;
  return [...context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data];
}

async function distanceFromMiddle(node: string): Promise<number> {
  const { x, y } = await pointOf(node);
  const { width, height } = graph.element().getBoundingClientRect();
  return Math.hypot(x - width / 2, y - height / 2);
}

function holdCreate(brain: ReturnType<typeof serveBrain>) {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  brain.answer('POST documents', async (forward) => {
    requests += 1;
    asked.resolve();
    await release.promise;
    return forward();
  });
  return { asked: asked.promise, release: () => release.resolve(), requests: () => requests };
}

test('in the docked graph a click opens a page at its linked heading and a web page once, and a middle click on a page opens nothing', async () => {
  serveBrain();
  renderWithI18n(panel(ALPHA));
  await button('Show external URL nodes').click();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);

  await clickNode(BETA, { button: 'middle' });
  await clickNode(DOCS);
  await pointOf(BETA);
  expect(window.location.hash).toBe('#/alpha.md');

  await clickNode(BETA);

  await eventually(() => window.location.hash).toBe('#/beta.md#deep-link');
  expect(open.mock.calls).toEqual([[DOCS, '_blank', 'noopener,noreferrer']]);
});

test('in the expanded graph a click selects a page without opening it, and Open goes to its linked heading', async () => {
  serveBrain();
  renderWithI18n(panel(ALPHA));
  await expand();
  const [open, plain] = [await fillOf(ALPHA), await fillOf(BETA)];
  expect(open).not.toEqual(plain);

  await clickNode(BETA);
  await eventually(() => fillOf(BETA)).not.toEqual(plain);
  expect(await fillOf(ALPHA)).toEqual(open);

  await expect.element(card).toMatchTextContent(/Beta.*beta\.md/);
  await pointOf(BETA);
  expect(window.location.hash).toBe('#/alpha.md');

  await card.getByRole('button', { name: 'Open', exact: true }).click();

  await expect.element(expandedMode).not.toBeInTheDocument();
  expect(window.location.hash).toBe('#/beta.md#deep-link');
});

test('the card names what is selected, a page already open, a web page or a folder, and opens it', async () => {
  const brain = serveBrain({ links: [...LINKS, [ALPHA, 'guides']] });
  brain.addPage('guides/first.md');
  renderWithI18n(panel(ALPHA));
  await expand();
  await button('Show external URL nodes').click();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);

  const unselected = await fillOf(ALPHA);
  await clickNode(ALPHA);
  await expect.element(card).toMatchTextContent(/Already open.*Alpha/);
  await eventually(() => fillOf(ALPHA)).not.toEqual(unselected);

  await clickNode(DOCS);
  await expect.element(card).toMatchTextContent(/Example Docs.*https:\/\/example\.com\/docs/);
  const openLink = card.getByRole('button', { name: 'Open link', exact: true });
  await openLink.click();
  await expect.element(openLink).toHaveFocus();
  await expect.element(expandedMode).toBeVisible();

  await clickNode('guides');
  await expect.element(card).toMatchTextContent(/^Folder.*Open folder overview/);
  expect(window.location.hash).toBe('#/alpha.md');
  await card.getByRole('button', { name: 'Open', exact: true }).click();

  await expect.element(expandedMode).not.toBeInTheDocument();
  expect(window.location.hash).toBe('#/guides/');
  expect(open.mock.calls).toEqual([[DOCS, '_blank', 'noopener,noreferrer']]);
});

test('a second click, a link, the background, another mode and leaving the expanded graph each clear the selection', async () => {
  const brain = serveBrain();
  brain.answer('GET links/hubs', () => Response.json({ items: [], nextCursor: null }));
  renderWithI18n(panel(ALPHA));
  await expand();
  const select = async () => {
    await clickNode(BETA);
    await expect.element(card).toBeVisible();
  };

  await select();
  await clickNode(BETA);
  await expect.element(card).not.toBeInTheDocument();

  await select();
  const link = window.__graphHarness?.getLinkClickPoint(ALPHA, BETA);
  await graph.click({ position: link ?? expect.unreachable('Alpha links to Beta') });
  await expect.element(card).not.toBeInTheDocument();

  await select();
  await graph.click(background);
  await expect.element(card).not.toBeInTheDocument();

  await select();
  await button('Hubs').click();
  await button('Explore').click();
  await expect.element(graph).toBeVisible();
  await expect.element(card).not.toBeInTheDocument();

  await select();
  await button('Collapse graph').click();
  await expand();
  await expect.element(graph).toBeVisible();
  await expect.element(card).not.toBeInTheDocument();

  await select();
  await userEvent.keyboard('{Escape}');
  await expect.element(expandedMode).not.toBeInTheDocument();
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(button('Expand graph')).toHaveFocus();
});

test('leaving the expanded graph from Hubs shows the docked canvas, and expanding again returns to Hubs', async () => {
  const brain = serveBrain();
  brain.answer('GET links/hubs', () => Response.json({ items: [], nextCursor: null }));
  renderWithI18n(panel(ALPHA));
  await expand();
  await button('Hubs').click();
  await expect.element(graph).not.toBeInTheDocument();

  await button('Collapse graph').click();
  await clickNode(PLAN);
  await expect.element(card.getByRole('button', { name: 'Create page' })).toBeVisible();

  await expand();
  await expect.element(page.getByText('Top linked pages and folders')).toBeVisible();
  await expect.element(card).not.toBeInTheDocument();
});

test('the canvas fills the panel below its header, docked and expanded', async () => {
  serveBrain();
  renderWithI18n(panel(ALPHA));
  const gapBelowCanvas = () => {
    const canvas = graph.element().querySelector('canvas');
    const shell = graph.element().closest('[data-slot="panel"]');
    const header = shell?.querySelector('[data-slot="panel-header"]');
    if (!canvas || !shell || !header) return expect.unreachable('the graph panel is not drawn');
    const box = canvas.getBoundingClientRect();
    return {
      above: Math.round(box.top - header.getBoundingClientRect().bottom),
      below: Math.round(shell.getBoundingClientRect().bottom - box.bottom),
    };
  };

  await pointOf(ALPHA);
  await eventually(gapBelowCanvas).toEqual({ above: 0, below: 0 });

  await expand();
  await pointOf(ALPHA);
  await eventually(gapBelowCanvas).toEqual({ above: 0, below: 0 });
});

test('a tooltip says what a missing page and a folder are, and shows markup in a title or an address as text', async () => {
  const title = '<i>Zeta</i>';
  const address = 'https://example.com/<i>docs</i>';
  const brain = serveBrain({
    pages: { ...PAGES, 'zeta.md': { title } },
    links: [...LINKS, ['zeta.md', address], [ALPHA, 'guides']],
  });
  brain.addPage('guides/first.md');
  renderWithI18n(panel(ALPHA));
  await expand();
  await button('Show external URL nodes').click();

  expect(await hoverNode(PLAN)).toBe(
    'Broken linkCreate this page, then open it in the editor.plan',
  );
  expect(await hoverNode('guides')).toBe('FolderOpen folder overviewguides');
  for (const [node, shown] of [
    ['zeta.md', title],
    [address, address],
  ] as const) {
    expect(await hoverNode(node)).toBe(shown);
    expect(tooltip()?.children).toHaveLength(0);
  }
});

test('a change to the properties of a page redraws the open graph and moves no node', async () => {
  const fields = { cluster: 'retrieval', category: 'concept', tags: ['search', 'vectors'] };
  const brain = serveBrain({ pages: { ...PAGES, [BETA]: { title: 'Beta', ...fields } } });
  renderWithI18n(panel(ALPHA));
  expect(await hoverNode(BETA)).toBe(
    'Betacluster: retrievalcategory: concepttags: search, vectors',
  );
  await expect.element(page.getByText('retrieval', { exact: true })).toBeVisible();
  const places = [await pointOf(ALPHA), await pointOf(BETA)];
  const canvas = graph.element().querySelector('canvas');
  let fill = await fillOf(BETA);

  for (const { change, shown, recolors } of [
    { change: { cluster: 'planning' }, shown: 'cluster: planning', recolors: true },
    { change: { category: 'method' }, shown: 'category: method', recolors: false },
    {
      change: { tags: ['dense', 'embedding'] },
      shown: 'tags: dense, embedding',
      recolors: false,
    },
  ]) {
    Object.assign(fields, change);
    brain.fields.set(BETA, { title: 'Beta', ...fields });
    emitDocumentsChanged(['graph']);

    await eventually(() => hoverNode(BETA)).toContain(shown);
    expect([await pointOf(ALPHA), await pointOf(BETA)]).toEqual(places);
    const before = fill;
    fill = await fillOf(BETA);
    if (recolors) expect(fill).not.toEqual(before);
    else expect(fill).toEqual(before);
    await expect.element(page.getByText('planning', { exact: true })).toBeVisible();
    await expect.element(page.getByText('retrieval', { exact: true })).not.toBeInTheDocument();
  }

  expect(graph.element().querySelector('canvas')).toBe(canvas);
});

test('a click on a missing page of the docked graph offers to create it, and Dismiss, Escape or the background puts the offer away', async () => {
  const brain = serveBrain();
  renderWithI18n(panel(ALPHA));
  const offered = page.getByRole('group', { name: 'Selected graph item', exact: true });
  const create = offered.getByRole('button', { name: 'Create page', exact: true });
  const offer = async () => {
    await clickNode(PLAN);
    await expect.element(create).toHaveFocus();
    await expect.element(create).toHaveAccessibleDescription(PLAN);
  };

  await offer();
  await card.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(button('Expand graph')).toHaveFocus();

  await offer();
  await userEvent.keyboard('{Escape}');
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(button('Expand graph')).toHaveFocus();

  await offer();
  await graph.click(background);
  await expect.element(card).not.toBeInTheDocument();

  await expect.element(expandedMode).not.toBeInTheDocument();
  expect(window.location.hash).toBe('#/alpha.md');
  expect(brain.paths()).not.toContain('plan.md');
});

test('a create that fails keeps the offer of the docked graph, and a second try creates the page and opens it', async () => {
  const brain = serveBrain();
  renderWithI18n(panel(ALPHA));
  await clickNode(PLAN);
  const create = card.getByRole('button', { name: 'Create page', exact: true });
  brain.answer('POST documents', () => Promise.reject(new TypeError('Failed to fetch')));

  await create.click();

  await expect.element(page.getByText('Network error — please try again')).toBeVisible();
  await expect.element(create).not.toHaveAttribute('aria-disabled');
  await expect.element(card).toMatchTextContent(/Broken link/);
  expect(window.location.hash).toBe('#/alpha.md');
  expect(brain.paths()).not.toContain('plan.md');

  brain.answer('POST documents', undefined);
  await create.click();

  await eventually(() => window.location.hash).toBe('#/plan.md');
  expect(brain.paths()).toContain('plan.md');
});

test('a second Enter or a second click on a missing page while it is created asks once and still opens it', async () => {
  const brain = serveBrain();
  renderWithI18n(panel(ALPHA));
  await clickNode(PLAN);
  const { asked, release, requests } = holdCreate(brain);
  const create = card.getByRole('button', { name: 'Create page', exact: true });
  await create.click();
  await asked;

  await userEvent.keyboard('{Enter}');
  await clickNode(PLAN);

  await expect.element(create).toHaveFocus();
  await expect.element(create).toHaveAttribute('aria-busy', 'true');
  await expect.element(create).toHaveAttribute('aria-disabled', 'true');
  await expect.element(card.getByRole('status')).toHaveTextContent('Creating page');

  release();

  await eventually(() => window.location.hash).toBe('#/plan.md');
  expect(requests()).toBe(1);
});

test.each(['Dismiss', 'another page'])(
  'a page created after %s took its place does not open by itself',
  async (left) => {
    const brain = serveBrain();
    const { rerender } = renderWithI18n(panel(ALPHA));
    await clickNode(PLAN);
    const { asked, release } = holdCreate(brain);
    await card.getByRole('button', { name: 'Create page', exact: true }).click();
    await asked;

    if (left === 'Dismiss') {
      await card.getByRole('button', { name: 'Dismiss', exact: true }).click();
    } else {
      window.location.hash = '#/gamma.md';
      rerender(panel('gamma.md'));
    }
    await expect.element(card).not.toBeInTheDocument();
    const address = window.location.hash;
    await expand();
    await clickNode(PLAN);
    await expect
      .element(card.getByRole('button', { name: 'Create page', exact: true }))
      .toHaveAttribute('aria-busy', 'true');

    release();

    const open = card.getByRole('button', { name: 'Open', exact: true });
    await expect.element(open).not.toHaveAttribute('aria-busy');
    expect(brain.paths()).toContain('plan.md');
    expect(window.location.hash).toBe(address);
    await expect.element(expandedMode).toBeVisible();
  },
);

test('with skills hidden, a selection moves no node, and a missing skill page someone else writes stays selected and can be opened', async () => {
  const skill = '.agents/skills/review/SKILL.md';
  const reference = '.agents/skills/review/references/checks';
  const brain = serveBrain({
    pages: { ...PAGES, [skill]: { title: 'Review' } },
    links: [...LINKS, [ALPHA, reference]],
  });
  renderWithI18n(panel(ALPHA));
  await clickNode(reference);
  await expect.element(card).toMatchTextContent(/Broken link/);
  await expand();
  await button('Hide skill nodes').click();
  const places = [await pointOf(ALPHA), await pointOf(BETA)];
  await clickNode(BETA);
  await expect.element(card).toBeVisible();
  expect([await pointOf(ALPHA), await pointOf(BETA)]).toEqual(places);
  await graph.click(background);
  await expect.element(card).not.toBeInTheDocument();
  expect([await pointOf(ALPHA), await pointOf(BETA)]).toEqual(places);
  await button('Collapse graph').click();
  await clickNode(reference);
  await expand();
  await expect.element(button('Show skill nodes')).toBeVisible();
  await expect.element(card.getByRole('button', { name: 'Create page' })).toBeVisible();
  await pointOf(reference);

  brain.addPage(`${reference}.md`);
  emitDocumentsChanged(['files', 'graph']);

  await expect.element(card.getByRole('button', { name: 'Open', exact: true })).toBeVisible();
  await pointOf(`${reference}.md`);
  expect(window.location.hash).toBe('#/alpha.md');
});

test('Tab chooses the first item of the docked graph, arrow keys go round, and Enter opens the chosen one', async () => {
  serveBrain();
  renderWithI18n(panel(ALPHA));
  await button('Show external URL nodes').click();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  await pointOf(DOCS);

  await graph.click(background);
  await expect.element(graph).toHaveFocus();
  await expect.element(chosen).not.toBeInTheDocument();
  await userEvent.tab({ shift: true });

  await userEvent.tab();

  await expect
    .element(graph)
    .toHaveAccessibleDescription(
      'Use the arrow keys to move between items, and Enter to open one.',
    );
  const visited = [];
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowRight']) {
    visited.push(chosen.element().textContent);
    expect(chosen.element()).toHaveAttribute('aria-posinset', String(visited.length));
    expect(chosen.element()).toHaveAttribute('aria-setsize', '6');
    expect(graph.element()).toHaveAttribute('aria-activedescendant', chosen.element().id);
    await userEvent.keyboard(`{${key}}`);
  }
  expect(visited).toEqual(['Alpha', 'Beta', 'Example Docs', 'Gamma', 'plan']);
  await expect.element(chosen).toHaveTextContent('Zeta');
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(chosen).toHaveTextContent('Alpha');
  await userEvent.keyboard('{ArrowLeft}{ArrowUp}{ArrowUp}{ArrowUp}');
  await expect.element(chosen).toHaveTextContent('Example Docs');

  await userEvent.keyboard('{Enter}');
  expect(open.mock.calls).toEqual([[DOCS, '_blank', 'noopener,noreferrer']]);
  await userEvent.keyboard('{Escape}{Enter}');
  await expect.element(chosen).not.toBeInTheDocument();
  expect(open).toHaveBeenCalledTimes(1);
  expect(window.location.hash).toBe('#/alpha.md');

  await userEvent.keyboard('{ArrowRight}{ArrowRight}{Enter}');
  expect(window.location.hash).toBe('#/beta.md#deep-link');
});

test('the item the keyboard chooses comes to the middle of the graph', async () => {
  serveBrain();
  renderWithI18n(panel('zeta.md'));
  expect(await distanceFromMiddle(ALPHA)).toBeGreaterThan(12);

  await tabIntoGraph('Expand graph');
  await expect.element(chosen).toHaveTextContent('Alpha');
  expect(await distanceFromMiddle(ALPHA)).toBeLessThan(1);
  expect(await distanceFromMiddle(BETA)).toBeGreaterThan(12);

  await userEvent.keyboard('{ArrowRight}');
  await expect.element(chosen).toHaveTextContent('Beta');
  expect(await distanceFromMiddle(BETA)).toBeLessThan(1);
});

test('Tab into a graph that still loads chooses its first item once the items arrive, unless a press came first', async () => {
  const brain = serveBrain();
  const holdGraph = () => {
    const arrive = Promise.withResolvers<void>();
    brain.answer('GET links/graph', async (forward) => {
      await arrive.promise;
      return forward();
    });
    return () => arrive.resolve();
  };
  const arrive = holdGraph();
  const { unmount } = renderWithI18n(panel(ALPHA));
  await expect.element(graph).toHaveAttribute('aria-busy', 'true');
  await tabIntoGraph('Expand graph');
  await expect.element(chosen).not.toBeInTheDocument();

  arrive();

  await expect.element(chosen).toHaveTextContent('Alpha');
  await expect.element(graph).toHaveFocus();
  unmount();
  queryClient.clear();

  const arriveAgain = holdGraph();
  renderWithI18n(panel(ALPHA));
  await expect.element(graph).toHaveAttribute('aria-busy', 'true');
  await tabIntoGraph('Expand graph');
  await graph.click(background);

  arriveAgain();

  await pointOf(BETA);
  await expect.element(graph).toHaveFocus();
  await expect.element(chosen).not.toBeInTheDocument();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(chosen).toHaveTextContent('Alpha');
});

test('a choice that waits for the items ends when the index is rebuilt', async () => {
  const brain = serveBrain();
  const rebuild = Promise.withResolvers<void>();
  brain.answer('GET links/graph', async () => {
    await rebuild.promise;
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Link index is building', {
      reason: 'index_building',
      retryAfterSeconds: 45,
    });
  });
  renderWithI18n(panel(ALPHA));
  await expect.element(graph).toBeVisible();
  await tabIntoGraph('Expand graph');
  rebuild.resolve();
  await expect.element(page.getByText('Preparing graph')).toBeVisible();

  brain.answer('GET links/graph', undefined);
  emitDocumentsChanged(['graph']);

  await pointOf(BETA);
  await expect.element(chosen).not.toBeInTheDocument();
  await tabIntoGraph('Expand graph');
  await expect.element(chosen).toHaveTextContent('Alpha');
});

test('in the expanded graph the keyboard moves the selection, Enter runs its card, and a closed card leaves Enter nothing to open', async () => {
  serveBrain();
  renderWithI18n(panel(ALPHA));
  await expand();
  await pointOf(BETA);
  await expect.element(card).not.toBeInTheDocument();

  await tabIntoGraph('Collapse graph');
  await expect.element(card).toMatchTextContent(/Alpha/);
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(card).toMatchTextContent(/Beta/);

  await graph.click(background);
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(chosen).not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');
  await expect.element(expandedMode).toBeVisible();
  expect(window.location.hash).toBe('#/alpha.md');

  await userEvent.keyboard('{ArrowRight}{ArrowRight}{Enter}');

  await expect.element(expandedMode).not.toBeInTheDocument();
  expect(window.location.hash).toBe('#/beta.md#deep-link');
});

test('an arrow key moves on from the docked item whose card shows, and closes that card', async () => {
  serveBrain();
  renderWithI18n(panel(ALPHA));
  await clickNode(PLAN);
  await expect.element(card.getByRole('button', { name: 'Create page' })).toHaveFocus();
  await expect.element(chosen).toHaveTextContent('plan');

  await userEvent.tab({ shift: true });
  await userEvent.tab({ shift: true });
  await expect.element(graph).toHaveFocus();
  await userEvent.keyboard('{ArrowRight}');

  await expect.element(card).not.toBeInTheDocument();
  await expect.element(chosen).toHaveTextContent('Zeta');
});
