import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';

const live = vi.hoisted(() => ({ provider: null as unknown, cloud: false }));

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeProvider: live.provider,
    activePath: 'notes.md',
  }),
}));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => live.cloud,
}));

import { __resetSyncPromiseCache, retireSyncPromise } from '@/editor/sync-promise';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import {
  closeTimelineDiff,
  openTimelineDiff,
  type TimelineDiffView,
} from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { InThreadDiffWorker } from '@/test-utils/in-thread-diff-worker.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineDiffPane } = await import('./TimelineDiffPane');

const VERSION_ID = 'v'.repeat(40);
const PARENT_ID = 'p'.repeat(40);
const MISSING_ID = 'm'.repeat(40);

const view: TimelineDiffView = {
  documentPath: 'notes.md',
  version: VERSION_ID,
  parentVersion: PARENT_ID,
  laterEdits: 2,
  authorLabel: 'Jane Doe',
  timestamp: '2026-11-10T19:27:00.000Z',
};

const INVITES = 'Jane sent invites to these:\n\n- Example Cloud\n- Example Database\n';

class PageProvider {
  readonly document = new Y.Doc();
  readonly configuration = { websocketProvider: { status: 'connecting' } };
  private readonly listeners = new Map<string, Set<() => void>>();
  synced: boolean;
  constructor(text: string, synced: boolean) {
    this.synced = synced;
    this.document.getText('source').insert(0, text);
  }
  on(event: string, listener: () => void) {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: () => void) {
    this.listeners.get(event)?.delete(listener);
  }
  awaitingSync(): boolean {
    return (this.listeners.get('synced')?.size ?? 0) > 0;
  }
  finishSync(text: string) {
    const source = this.document.getText('source');
    source.delete(0, source.length);
    source.insert(0, text);
    this.synced = true;
    for (const listener of this.listeners.get('synced') ?? []) listener();
  }
}

function openPageWith(current: string, { synced = true } = {}): PageProvider {
  const provider = new PageProvider(current, synced);
  live.provider = provider;
  return provider;
}

function serveVersion(content: string, parent = '', release?: Promise<void>) {
  const requests: string[] = [];
  const stored = new Map([
    [VERSION_ID, content],
    [PARENT_ID, parent],
  ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) {
        requests.push('lookup');
        return metadata;
      }
      const requested = readsDocumentVersion(input) ?? '';
      requests.push(requested);
      const answer = stored.get(requested);
      if (answer === undefined) return new Response(null, { status: 404 });
      if (release) await release;
      return Response.json({ version: requested, content: answer, createdAt: view.timestamp });
    }),
  );
  return requests;
}

let rerenderPane: () => void = () => {};

function renderPane() {
  openTimelineDiff(view);
  const { rerender } = renderWithI18n(<TimelineDiffPane view={view} />);
  rerenderPane = () => rerender(<TimelineDiffPane view={view} />);
  return screen.getByTestId('timeline-diff-pane');
}

function dropConnection(provider: PageProvider) {
  retireSyncPromise('notes.md', provider as unknown as HocuspocusProvider);
  live.provider = null;
  rerenderPane();
}

function reconnectPageWith(current: string) {
  openPageWith(current);
  rerenderPane();
}

async function renderComparedToCurrent() {
  const pane = renderPane();
  await userEvent.click(within(pane).getByTestId('timeline-diff-compare-current'));
  return pane;
}

beforeEach(() => {
  vi.stubGlobal('Worker', InThreadDiffWorker);
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  cleanup();
  closeTimelineDiff();
  __resetSyncPromiseCache();
  (live.provider as PageProvider | null)?.document.destroy();
  live.provider = null;
  live.cloud = false;
  vi.unstubAllGlobals();
});

describe('a Timeline version is compared with the current page', () => {
  test('the diff shows what restoring the version would change on the page', async () => {
    openPageWith(`## #Hello\n\n${INVITES}`);
    serveVersion(`## Logins you need to know about\n\n${INVITES}`);
    const pane = await renderComparedToCurrent();

    const rendered = await within(pane).findByTestId('rendered-diff-view');
    await waitFor(() =>
      expect(rendered.querySelector('.ok-diff-ins, .ok-diff-ins-block')?.textContent).toContain(
        'Logins you need to know about',
      ),
    );
    expect(rendered.querySelector('[data-diff-deleted]')?.textContent).toContain('#Hello');

    await userEvent.click(within(pane).getByTestId('timeline-diff-render-source'));
    await waitFor(() =>
      expect(within(pane).getByTestId('timeline-diff-stat').getAttribute('aria-label')).toBe(
        '1 added, 1 removed',
      ),
    );
  });

  test('a version that already matches the page says so instead of showing changes', async () => {
    const page = `## #Hello\n\n${INVITES}`;
    openPageWith(page);
    serveVersion(page);
    const pane = await renderComparedToCurrent();

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
    expect(within(pane).queryByTestId('timeline-diff-stat')).toBeNull();
  });

  test('Select All takes both excerpts of a version too large to compare', async () => {
    openPageWith('');
    serveVersion('New pears\n'.repeat(25_000), 'Old figs\n');
    const pane = renderPane();
    pane.parentElement?.setAttribute('data-editor-pane-focused', '');
    await within(pane).findByRole('heading', { name: 'After' }, { timeout: 10_000 });
    within(pane).getByTestId('timeline-diff-close').focus();

    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');

    const selected = document.getSelection()?.toString() ?? '';
    const after = pane.querySelector('pre:last-of-type')?.textContent ?? '';
    expect(selected).toMatch(/^Before\s+Old figs\s+After\s+(New pears\s*)+$/);
    expect(after).toContain('New pears\nNew pears');
    expect(selected.trimEnd().endsWith(after.trimEnd())).toBe(true);
  });

  test('a page still syncing is compared only once its synced text arrives', async () => {
    const synced = `## #Hello\n\n${INVITES}`;
    const provider = openPageWith('## Stale local copy\n', { synced: false });
    serveVersion(synced);
    const pane = await renderComparedToCurrent();

    await waitFor(() => expect(provider.awaitingSync()).toBe(true));
    expect(within(pane).getByRole('status').textContent).toContain('Loading diff');
    expect(within(pane).queryByTestId('rendered-diff-view')).toBeNull();

    provider.finishSync(synced);

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
    expect(within(pane).queryByText(/Stale local copy/)).toBeNull();
  });

  test('a page whose connection is replaced before it first syncs is compared with what the new connection holds', async () => {
    const synced = `## #Hello\n\n${INVITES}`;
    const dropped = openPageWith('## Stale local copy\n', { synced: false });
    serveVersion(synced);
    const pane = await renderComparedToCurrent();
    await waitFor(() => expect(dropped.awaitingSync()).toBe(true));

    dropConnection(dropped);
    expect(dropped.awaitingSync()).toBe(false);
    expect(within(pane).getByRole('status').textContent).toContain('Loading diff');
    reconnectPageWith(synced);

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
  });

  test('a page between two connections is compared once it has one again, not with nothing', async () => {
    const synced = `## #Hello\n\n${INVITES}`;
    const dropped = openPageWith(synced);
    serveVersion(synced, synced);
    const pane = renderPane();
    await within(pane).findByText('No content changes in this version');

    dropConnection(dropped);
    await userEvent.click(within(pane).getByTestId('timeline-diff-compare-current'));
    await waitFor(() =>
      expect(within(pane).queryByText('No content changes in this version')).toBeNull(),
    );
    reconnectPageWith(synced);

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
    expect(pane.querySelector('.ok-diff-ins, .ok-diff-ins-block')).toBeNull();
  });

  test('a comparison tried again after an outage survives a replaced connection too', async () => {
    live.cloud = true;
    const synced = `## #Hello\n\n${INVITES}`;
    const dropped = openPageWith('## Stale local copy\n', { synced: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const pane = await renderComparedToCurrent();
    await within(pane).findByText('Not available offline. This will load when you reconnect.');

    serveVersion(synced);
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(dropped.awaitingSync()).toBe(true));
    dropConnection(dropped);
    reconnectPageWith(synced);

    await waitFor(() =>
      expect(within(pane).getByText('This version matches the current page')).toBeTruthy(),
    );
  });

  test('a finished comparison stays as it is when the connection is replaced', async () => {
    const synced = `## #Hello\n\n${INVITES}`;
    const first = openPageWith(synced);
    serveVersion(synced);
    const pane = await renderComparedToCurrent();
    const matches = await within(pane).findByText('This version matches the current page');

    dropConnection(first);
    reconnectPageWith('## Typed since\n');
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(matches).toBeVisible();
    expect(within(pane).queryByText(/Typed since/)).toBeNull();
  });
});

describe('a Timeline version whose properties differ from the current page', () => {
  const current = '---\nstatus: draft\n---\nSame body.\n';
  const version = '---\nstatus: ready\n---\nSame body.\n';

  test('says only its properties differ, in both views', async () => {
    openPageWith(current);
    serveVersion(version);
    const pane = await renderComparedToCurrent();

    expect(await within(pane).findAllByTestId('property-diff-row')).toHaveLength(1);
    await waitFor(() =>
      expect(within(pane).getByText('Only properties differ from the current page')).toBeTruthy(),
    );
    await userEvent.click(within(pane).getByTestId('timeline-diff-render-source'));
    await waitFor(() =>
      expect(within(pane).getByText('Only properties differ from the current page')).toBeTruthy(),
    );
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });

  test('shows the property notes a restore would replace and the ones an edit replaced', async () => {
    const original = '---\nteam:\n  - Robin # mornings\n---\n';
    const selected = '---\nteam:\n  - Robin # early shift\n---\n';
    const latest = '---\nteam:\n  - Robin # opening shift\n---\n';
    openPageWith(latest);
    serveVersion(selected, original);
    const pane = within(renderPane());

    for (const comparison of ['view-edits', 'compare-current']) {
      await userEvent.click(pane.getByTestId(`timeline-diff-${comparison}`));
      const previous = comparison === 'view-edits';
      for (const mode of ['rendered', 'source']) {
        await userEvent.click(pane.getByTestId(`timeline-diff-render-${mode}`));
        await pane.findByText(
          mode === 'rendered' ? 'Rendered comparison ready.' : 'Source comparison ready.',
        );
        expect(pane.getAllByText(/^---/).map((region) => region.textContent)).toEqual([
          previous ? original : latest,
          selected,
        ]);
        expect(pane.queryByText(/could not be compared/)).toBeNull();
        expect(
          pane.getByText(
            previous
              ? 'No body changes in this version'
              : 'Only properties differ from the current page',
          ),
        ).toBeVisible();
      }
    }
  });

  test('properties folded away stay folded in the other comparison', async () => {
    openPageWith('---\nstatus: ready # signed off\n---\n');
    serveVersion('---\nstatus: ready\n---\n', '---\nstatus: draft\n---\n');
    const pane = within(renderPane());
    await pane.findByTestId('property-diff-row');
    await userEvent.click(pane.getByRole('button', { name: /Properties/ }));
    await waitFor(() => expect(pane.queryByTestId('property-diff-row')).toBeNull());

    await userEvent.click(pane.getByTestId('timeline-diff-compare-current'));
    await pane.findByText('Only properties differ from the current page');
    const properties = pane.getByRole('button', { name: 'Properties' });
    expect(properties).toHaveAttribute('aria-expanded', 'false');
    expect(pane.queryByText(/signed off/)).toBeNull();

    await userEvent.click(properties);
    expect(await pane.findByText(/signed off/)).toBeVisible();
  });

  test('frontmatter that differs only in key order is not called a match', async () => {
    openPageWith('---\ntitle: Notes\nstatus: draft\n---\nSame body.\n');
    serveVersion('---\nstatus: draft\ntitle: Notes\n---\nSame body.\n');
    const pane = await renderComparedToCurrent();

    await waitFor(() =>
      expect(within(pane).getByText('Only properties differ from the current page')).toBeTruthy(),
    );
    expect(within(pane).queryAllByTestId('property-diff-row')).toHaveLength(0);
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });
});

describe('a Timeline version compared with the version before it', () => {
  const ADDED = 'Jane sent invites to these:\n\n- Example Cloud\n- Example Database\n';
  const BEFORE = 'Jane sent invites to these:\n\n- Example Cloud\n';

  test('Copy immediately after Select All takes the whole rendered version after a smaller selection', async () => {
    const line = 'Send the invoice.';
    serveVersion(
      `# Dispatch\n\n${line}\n\nPay by **Friday**.\n`,
      `# Dispatch\n\n${line}\n\nPay by **Monday**.\n`,
    );
    const pane = renderPane();
    pane.parentElement?.setAttribute('data-editor-pane-focused', '');
    const rendered = page.getByTestId('rendered-diff-view');
    await expect.element(rendered.getByText('Monday')).toBeVisible();
    const heading = rendered.getByRole('heading', { name: 'Dispatch' }).element();
    const sentence = rendered.getByText(line).element();
    const selection = document.getSelection();
    if (!selection) throw new Error('Cannot select the comparison');
    onTestFinished(() => selection.removeAllRanges());

    function copy(target: Element) {
      const clipboardData = new DataTransfer();
      target.dispatchEvent(
        new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }),
      );
      const html = new DOMParser().parseFromString(clipboardData.getData('text/html'), 'text/html');
      return {
        plain: clipboardData.getData('text/plain').trim().split(/\n+/),
        rich: Array.from(html.body.children, (block) => block.textContent),
        bold: html.querySelector('strong')?.textContent,
      };
    }

    selection.selectAllChildren(sentence);
    document.dispatchEvent(new Event('selectionchange'));
    expect(copy(sentence)).toEqual({ plain: [line], rich: [line], bold: undefined });

    const modifier = primaryModifierKey();
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'a',
        ctrlKey: modifier === 'Control',
        metaKey: modifier === 'Meta',
        bubbles: true,
        cancelable: true,
      }),
    );
    const lines = ['Dispatch', line, 'Pay by Friday.'];
    expect(selection.toString().trim().split(/\n+/)).toEqual(lines);
    const immediate = copy(heading);
    document.dispatchEvent(new Event('selectionchange'));
    const full = { plain: lines, rich: lines, bold: 'Friday' };
    expect(copy(heading)).toEqual(full);
    expect(immediate).toEqual(full);
  });

  test('closing the comparison during lookup cancels the request and sends neither version read', async () => {
    openPageWith(ADDED);
    const lookup = Promise.withResolvers<AbortSignal | undefined | null>();
    const release = Promise.withResolvers<void>();
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata === null) return new Response(null, { status: 404 });
      lookup.resolve(init?.signal);
      await release.promise;
      return metadata;
    });
    vi.stubGlobal('fetch', fetch);
    renderPane();
    const signal = await lookup.promise;
    cleanup();
    await act(async () => release.resolve());
    expect(fetch).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
  });

  test('reads both versions together after one lookup and reuses them when switching comparisons', async () => {
    openPageWith(`## #Hello\n\n${ADDED}`);
    const release = Promise.withResolvers<void>();
    const requests = serveVersion(
      `## Accounts you need\n\n${ADDED}`,
      `## Accounts you need\n\n${BEFORE}`,
      release.promise,
    );
    const pane = renderPane();
    try {
      await waitFor(() => expect(requests).toEqual(['lookup', VERSION_ID, PARENT_ID]));
    } finally {
      release.resolve();
    }
    const rendered = () => within(pane).getByTestId('rendered-diff-view');
    const editsShown = () =>
      waitFor(() => {
        expect(rendered().querySelector('.ok-diff-ins, .ok-diff-ins-block')?.textContent).toContain(
          'Example Database',
        );
        expect(rendered().querySelector('[data-diff-deleted]')).toBeNull();
      });

    await editsShown();
    expect(within(pane).queryAllByTestId('property-diff-row')).toHaveLength(0);
    expect(within(pane).queryByTestId('timeline-diff-property-stat')).toBeNull();

    await userEvent.click(within(pane).getByTestId('timeline-diff-compare-current'));
    await waitFor(() =>
      expect(rendered().querySelector('[data-diff-deleted]')?.textContent).toContain('#Hello'),
    );

    await userEvent.click(within(pane).getByTestId('timeline-diff-view-edits'));
    await editsShown();
    expect(requests).toHaveLength(3);
  });

  test('an entry that changed nothing says so', async () => {
    const page = `---\nstatus: draft\n---\n${ADDED}`;
    openPageWith(`## #Hello\n\n${ADDED}`);
    serveVersion(page, page);
    const pane = renderPane();

    await waitFor(() =>
      expect(within(pane).getByText('No content changes in this version')).toBeTruthy(),
    );
    expect(within(pane).queryAllByTestId('property-diff-row')).toHaveLength(0);
    expect(within(pane).queryByText('This version matches the current page')).toBeNull();
  });

  test('an entry that changed only a property names it and says the body, not the version, is unchanged, in both views', async () => {
    serveVersion('---\nstatus: ready\n---\nSame body.\n', '---\nstatus: draft\n---\nSame body.\n');
    const pane = renderPane();

    const [row, ...others] = await within(pane).findAllByTestId('property-diff-row');
    expect(others).toEqual([]);
    expect(row.textContent).toMatch(/status.*draft.*ready/);
    for (const view of ['rendered', 'source']) {
      await userEvent.click(within(pane).getByTestId(`timeline-diff-render-${view}`));
      await waitFor(() =>
        expect(within(pane).getByText('No body changes in this version')).toBeTruthy(),
      );
      expect(within(pane).queryByText('No content changes in this version')).toBeNull();
    }
  });

  test('an entry that changed properties and body counts them apart', async () => {
    serveVersion(
      '---\nstatus: ready\nowner: shelby\n---\nOne.\n\nTwo.\n',
      '---\nstatus: draft\n---\nOne.\n',
    );
    const pane = renderPane();
    await userEvent.click(within(pane).getByTestId('timeline-diff-render-source'));

    const stat = await within(pane).findByTestId('timeline-diff-property-stat');
    expect(stat.textContent).toBe('2 properties');
    const bodyStat = await within(pane).findByTestId('timeline-diff-stat');
    expect(bodyStat.getAttribute('aria-label')).toBe('2 added, 0 removed');
  });
});

test('a version that failed to open does not settle the one opened next as failed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const opened = Promise.withResolvers<void>();
  const requests = serveVersion('present\n', '', opened.promise);
  const onDestinationComplete = vi.fn();
  const onDestinationFailed = vi.fn();
  const pane = (version: string) => (
    <TimelineDiffPane
      view={{ ...view, version, parentVersion: null }}
      onDestinationComplete={onDestinationComplete}
      onDestinationFailed={onDestinationFailed}
    />
  );
  const { rerender } = renderWithI18n(pane(MISSING_ID));
  await waitFor(() => expect(onDestinationFailed).toHaveBeenCalledTimes(1));

  rerender(pane(VERSION_ID));
  await waitFor(() => expect(requests).toContain(VERSION_ID));
  expect(onDestinationFailed).toHaveBeenCalledTimes(1);
  expect(onDestinationComplete).not.toHaveBeenCalled();
  await act(async () => opened.resolve());

  await waitFor(() => expect(onDestinationComplete).toHaveBeenCalledTimes(1));
  expect(onDestinationFailed).toHaveBeenCalledTimes(1);
});
