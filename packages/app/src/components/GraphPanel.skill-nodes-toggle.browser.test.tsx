import type { LinkGraphSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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

async function renderPanel() {
  renderWithI18n(
    <PageListProvider enabled={false}>
      <GraphPanel activePath="" />
    </PageListProvider>,
  );
  await screen.findByText('3 nodes');
}

async function expand() {
  await renderPanel();
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
}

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

describe('GraphPanel skill-node visibility control', () => {
  test('docked graph is unfiltered and offers no skill control', async () => {
    await renderPanel();
    expect(visibleNodes()).toEqual([NOTE, SKILL, BUILTIN]);
    expect(screen.queryByRole('button', { name: 'Hide skill nodes' })).toBeNull();
  });

  test('fullscreen hides built-ins by default while still showing user skills', async () => {
    await expand();
    expect(visibleNodes()).toEqual([NOTE, SKILL]);
    expect(localStorage.getItem(PREF_KEY)).toBeNull();
  });

  test('toggling off hides every skill node and persists the deviation', async () => {
    await expand();
    await userEvent.click(screen.getByRole('button', { name: 'Hide skill nodes' }));
    expect(visibleNodes()).toEqual([NOTE]);
    expect(localStorage.getItem(PREF_KEY)).toBe('false');

    await userEvent.click(screen.getByRole('button', { name: 'Show skill nodes' }));
    expect(visibleNodes()).toEqual([NOTE, SKILL]);
    expect(localStorage.getItem(PREF_KEY)).toBeNull();
  });

  test('hiding skills dismisses a selected skill that is no longer drawn', async () => {
    await expand();
    selectNode(SKILL);
    expect(screen.getByRole('status', { name: 'Selected graph item' })).toMatchTextContent(
      /Team conventions/,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Hide skill nodes' }));
    expect(screen.queryByRole('status', { name: 'Selected graph item' })).toBeNull();
    expect(visibleNodes()).toEqual([NOTE]);
  });

  test('hiding skills keeps a selected content document', async () => {
    await expand();
    selectNode(NOTE);
    expect(screen.getByRole('status', { name: 'Selected graph item' })).toMatchTextContent(/Notes/);

    await userEvent.click(screen.getByRole('button', { name: 'Hide skill nodes' }));
    expect(screen.getByRole('status', { name: 'Selected graph item' })).toMatchTextContent(/Notes/);
  });

  test('a stored off preference is restored on mount', async () => {
    localStorage.setItem(PREF_KEY, 'false');
    await expand();
    expect(visibleNodes()).toEqual([NOTE]);
  });
});
