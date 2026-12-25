import type { LinkGraphSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { GraphPanel } from './GraphPanel';
import { PageListProvider } from './PageListContext';

const PREF_KEY = 'ok-graph-fullscreen-skill-nodes-v1';
const NOTE = 'docs/Notes.md';
const SKILL = '.claude/skills/team-conventions/SKILL.md';
const BUILTIN = '.claude/skills/builtin/SKILL.md';

function node(path: string, title: string, managed: boolean) {
  return {
    key: path,
    kind: 'document' as const,
    target: path,
    path,
    title,
    managed,
    id: crypto.randomUUID(),
    anchor: null,
    cluster: null,
    category: null,
    tags: [],
  };
}

beforeEach(() => {
  const graph = {
    nodes: [
      node(NOTE, 'Notes', false),
      node(SKILL, 'Team conventions', false),
      node(BUILTIN, 'Builtin', true),
    ],
    links: [],
    truncated: false,
  } satisfies LinkGraphSuccess;
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    brainApiRoute(input) === 'links/graph' && (init?.method ?? 'GET') === 'GET'
      ? Response.json(graph)
      : beneath(input, init),
  );
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(PREF_KEY);
  vi.unstubAllGlobals();
});

function renderPanel() {
  return renderWithI18n(
    <PageListProvider enabled={false}>
      <GraphPanel activePath="" />
    </PageListProvider>,
  );
}

const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

function visibleNodes() {
  const graph = window.__graphHarness;
  if (!graph) throw new Error('Graph view is not mounted');
  return [NOTE, SKILL, BUILTIN].filter((path) => graph.getNodeVisualState(path) !== null);
}

function selectNode(path: string) {
  act(() => {
    expect(window.__graphHarness?.clickDoc(path)).toBe(true);
  });
}

test('the docked graph shows every skill, and the expanded one hides built-ins, follows Hide skill nodes and keeps that choice', async () => {
  const { unmount } = renderPanel();
  await screen.findByText('3 nodes');
  expect(visibleNodes()).toEqual([NOTE, SKILL, BUILTIN]);
  expect(screen.queryByRole('button', { name: 'Hide skill nodes' })).toBeNull();

  await press('Expand graph');
  expect(visibleNodes()).toEqual([NOTE, SKILL]);
  expect(localStorage.getItem(PREF_KEY)).toBeNull();

  await press('Hide skill nodes');
  expect(visibleNodes()).toEqual([NOTE]);
  await press('Show skill nodes');
  expect(visibleNodes()).toEqual([NOTE, SKILL]);
  expect(localStorage.getItem(PREF_KEY)).toBeNull();
  await press('Hide skill nodes');
  unmount();

  renderPanel();
  await screen.findByText('3 nodes');
  await press('Expand graph');
  expect(visibleNodes()).toEqual([NOTE]);
});

test('hiding skills drops the selection of a skill and keeps that of a page', async () => {
  renderPanel();
  await screen.findByText('3 nodes');
  await press('Expand graph');
  selectNode(SKILL);
  expect(screen.getByRole('status', { name: 'Selected graph item' })).toMatchTextContent(
    /Team conventions/,
  );

  await press('Hide skill nodes');
  expect(screen.queryByRole('status', { name: 'Selected graph item' })).toBeNull();
  expect(visibleNodes()).toEqual([NOTE]);

  await press('Show skill nodes');
  selectNode(NOTE);
  await press('Hide skill nodes');
  expect(screen.getByRole('status', { name: 'Selected graph item' })).toMatchTextContent(/Notes/);
});
