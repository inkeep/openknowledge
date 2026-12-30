import { autocompletion, completionStatus, startCompletion } from '@codemirror/autocomplete';
import { toggleLineComment } from '@codemirror/commands';
import { foldable } from '@codemirror/language';
import { forEachDiagnostic, setDiagnosticsEffect } from '@codemirror/lint';
import { EditorSelection, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { StrictMode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { MermaidSourceBinding } from '@/editor/components/Mermaid';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { evictCmEditor } from '@/editor/editor-cache';
import { getFullPageCmEntryForDoc, getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import { __resetSyncPromiseCache } from '@/editor/sync-promise';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { dynamicActivate } from '@/lib/activate-locale';
import { isNoticeActive, toast, toastId } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorActivityPool } from './EditorActivityPool';
import {
  acquireMermaidUndoManager,
  MERMAID_DIAGRAM_EDIT_ORIGIN,
  MermaidDocEditor,
} from './MermaidDocEditor';
import { expectPageListDoublesToConform } from './page-list-contract.test-helper';
import { pageListDouble } from './page-list-double.test-helper';
import { sourceUndoManager } from './text-source-collab';

const pool = vi.hoisted(() => ({
  entries: [] as Array<{
    documentPath: string;
    provider: unknown;
    poolEventId: string;
    lastAccessedAt: number;
  }>,
}));

const themeKey = 'mermaid-test-theme';
function switchTheme(newValue: 'light' | 'dark') {
  window.dispatchEvent(new StorageEvent('storage', { key: themeKey, newValue }));
}

vi.mock('@/editor/DocumentContext', () => {
  const documentContext = () => ({
    poolEntries: pool.entries,
    serverRestartRecovery: { kind: 'idle' },
  });
  return { useDocumentContext: documentContext, useOptionalDocumentContext: documentContext };
});
vi.mock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

let diagramEditBinding: MermaidSourceBinding | undefined;

vi.mock('@/editor/components/Mermaid', () => ({
  MermaidView: ({ editBinding }: { editBinding?: MermaidSourceBinding }) => {
    diagramEditBinding = editBinding;
    return null;
  },
}));

const DIAGRAM = 'flowchart.mmd';
const OTHER_DIAGRAM = 'other-flowchart.mmd';

const SOURCE = 'graph TD\n  A --> B';

const LONG_SOURCE = [
  'graph TD',
  ...Array.from({ length: 300 }, (_, index) => `  N${index} --> N${index + 1}`),
].join('\n');

const LINES_ADDED_ABOVE = Array.from(
  { length: 40 },
  (_, index) => `  P${index} --> P${index + 1}\n`,
).join('');

const MOD = /Mac/.test(navigator.platform) ? 'Meta' : 'Control';

afterEach(async () => {
  await act(() => dynamicActivate('en'));
  cleanup();
  document.documentElement.removeAttribute('data-mermaid-theme');
  diagramEditBinding = undefined;
  __resetSyncPromiseCache();
  evictCmEditor(DIAGRAM);
  evictCmEditor(OTHER_DIAGRAM);
  pool.entries.length = 0;
  await userEvent.cleanup();
});

function poolEntry(documentPath: string, source: string, lastAccessedAt: number) {
  const ydoc = new Y.Doc();
  ydoc.getText('source').insert(0, source);
  const awareness = new Awareness(ydoc);
  onTestFinished(() => {
    awareness.destroy();
    ydoc.destroy();
  });
  return {
    documentPath,
    provider: {
      synced: true,
      document: ydoc,
      awareness,
      configuration: { name: documentPath },
      on() {},
      off() {},
      connect() {},
      disconnect() {},
      destroy() {},
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt,
  };
}

function entryHost(documentPath: string): string {
  return `[data-ok-activity-host="${documentPath}"]`;
}

function settled(view: EditorView): Promise<void> {
  return new Promise((resolve) => {
    view.requestMeasure({ read: () => undefined, write: () => resolve() });
  });
}

function lineAtTop(view: EditorView): number {
  return view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from).number;
}

async function mermaidSourceIn(paneMount: HTMLElement, documentPath: string): Promise<EditorView> {
  return vi.waitFor(
    () => {
      const editor = paneMount.querySelector<HTMLElement>(
        `${entryHost(documentPath)} [data-mermaid-doc-editor] .cm-editor`,
      );
      const view = editor ? EditorView.findFromDOM(editor) : null;
      if (!view)
        throw new Error(`${documentPath} has no Mermaid source pane in the visible pane yet`);
      return view;
    },
    { timeout: 10_000 },
  );
}

async function diagramWorkspace(source: string) {
  const entry = poolEntry(DIAGRAM, source, 2);
  pool.entries.push(entry, poolEntry(OTHER_DIAGRAM, SOURCE, 1));
  const paneMount = document.createElement('div');
  paneMount.style.height = '240px';
  const parkingHost = document.createElement('div');
  parkingHost.style.display = 'none';
  parkingHost.inert = true;
  document.body.append(paneMount, parkingHost);
  onTestFinished(() => {
    paneMount.remove();
    parkingHost.remove();
  });
  const workspace = (activePath: string) => (
    <StrictMode>
      <ThemeProvider
        storageKey={themeKey}
        attribute="data-mermaid-theme"
        enableSystem={false}
        enableColorScheme={false}
      >
        <ConflictsProvider>
          <EditorActivityPool
            activePath={activePath}
            activityHosts={new Map([[activePath, paneMount]])}
            parkingHost={parkingHost}
            isSourceMode
            onRecycle={() => {}}
          />
        </ConflictsProvider>
      </ThemeProvider>
    </StrictMode>
  );
  await document.fonts.ready;

  const { rerender } = await act(async () => renderWithI18n(workspace(DIAGRAM)));
  const view = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(view);

  return {
    view,
    ytext: entry.provider.document.getText('source'),
    paneMount,
    parkingHost,
    show: (documentPath: string) => rerender(workspace(documentPath)),
  };
}

async function scrolledLongDiagramWorkspace() {
  const workspace = await diagramWorkspace(LONG_SOURCE);
  const { view } = workspace;
  expect(view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight).toBeGreaterThan(2000);

  let lastReportedScrollTop: number | null = null;
  view.scrollDOM.addEventListener('scroll', () => {
    lastReportedScrollTop = view.scrollDOM.scrollTop;
  });
  await userEvent.wheel(view.scrollDOM, { delta: { y: 1500 } });
  await vi.waitFor(
    () => {
      expect(view.scrollDOM.scrollTop).toBeGreaterThan(1000);
      expect(lastReportedScrollTop).toBe(view.scrollDOM.scrollTop);
    },
    { timeout: 5_000 },
  );
  await settled(view);
  const topLine = lineAtTop(view);
  expect(topLine).toBeGreaterThan(20);

  return { ...workspace, topLine };
}

const grammarWait = { timeout: 10_000 };

function publishedDiagnostics(view: EditorView) {
  const items: { from: number; source: string | undefined; severity: string }[] = [];
  forEachDiagnostic(view.state, (diagnostic, from) => {
    items.push({ from, source: diagnostic.source, severity: diagnostic.severity });
  });
  return items;
}

async function failSequenceOnce(reason = 'offline') {
  const { firstPartyFacets } = await import('@mermaid-js/language-service');
  const sequence = firstPartyFacets.find((entry) => entry.type === 'sequence');
  if (!sequence?.load) throw new Error('Missing sequence grammar');
  const load = vi.spyOn(sequence, 'load').mockRejectedValueOnce(new Error(reason));
  onTestFinished(() => load.mockRestore());
  return load;
}

test('keyboard commands show and announce Mermaid help and syntax errors without moving focus', async () => {
  const { view } = await diagramWorkspace('flowchart LR\n  A[Draft');
  await expect
    .poll(() => view.dom.querySelector('.cm-lintRange-error'), grammarWait)
    .not.toBeNull();
  view.focus();
  view.dispatch({ selection: { anchor: 3 } });
  await userEvent.keyboard('{F1}');
  await expect
    .poll(() => view.dom.querySelector('.cm-mermaid-hover')?.textContent)
    .toContain('flowchart');
  expect(view.dom.querySelector('.cm-announced')?.textContent).toContain('flowchart');
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => view.dom.querySelector('.cm-mermaid-hover')).toBeNull();
  await userEvent.keyboard('{F8}');
  await expect
    .poll(() => view.dom.querySelector('.cm-tooltip-lint')?.textContent)
    .toContain('Unclosed');
  expect(view.dom.querySelector('.cm-announced')?.textContent).toContain('Unclosed');
  expect(document.activeElement).toBe(view.contentDOM);
  const selection = view.state.selection;
  expect(selection.main.empty).toBe(false);
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => view.dom.querySelector('.cm-tooltip-lint')).toBeNull();
  expect(view.state.selection.eq(selection)).toBe(true);
});

test('F1 shows the diagnosis at the end of an underlined word', async () => {
  const { view } = await diagramWorkspace('flowchrt LR');
  await expect
    .poll(() => view.dom.querySelector('.cm-lintRange-error'), grammarWait)
    .not.toBeNull();
  view.focus();
  view.dispatch({ selection: { anchor: 'flowchrt'.length } });
  await userEvent.keyboard('{F1}');
  await expect
    .poll(() => view.dom.querySelector('.cm-tooltip-lint')?.textContent)
    .toContain('flowchrt');
  expect(view.dom.querySelector('.cm-announced')?.textContent).toContain('flowchrt');
});

test('a duplicate commit offers a jump back to the original declaration', async () => {
  const { view } = await diagramWorkspace('gitGraph\n  commit id: "same"\n  commit id: "same"');
  await expect
    .poll(() => publishedDiagnostics(view).map((d) => d.source), grammarWait)
    .toContain('GIT_DUPLICATE_ID');
  view.focus();
  await userEvent.keyboard('{F8}');
  const jump = await within(view.dom).findByRole('button', { name: /Line 2, column/ });
  await userEvent.click(jump);
  expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(2);
});

test('keyword help reads separate paragraphs as separate phrases', async () => {
  const { view } = await diagramWorkspace('---\ntitle: Test\n---\nflowchart LR\n A --> B');
  const { hoverAt } = await import('@mermaid-js/language-service-codemirror');
  await expect.poll(() => hoverAt(view.state, 6)?.markdown, grammarWait).toContain('diagram title');
  view.focus();
  view.dispatch({ selection: { anchor: 6 } });
  await userEvent.keyboard('{F1}');
  expect(view.dom.querySelector('.cm-announced')?.textContent).toMatch(/title\s+The diagram title/);
});

test('a peer changing the diagram type closes the previous completion menu', async () => {
  const { view, ytext } = await diagramWorkspace('flowchart LR\n  subg');
  const { hoverAt } = await import('@mermaid-js/language-service-codemirror');
  await expect.poll(() => hoverAt(view.state, 2)?.markdown, grammarWait).toContain('flowchart');
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  startCompletion(view);
  const menu = within(view.dom);
  expect(await menu.findByRole('option', { name: /subgraph/ })).toBeVisible();
  await act(async () => {
    ytext.doc?.transact(() => {
      ytext.delete(0, 'flowchart LR'.length);
      ytext.insert(0, 'sequenceDiagram');
    });
  });
  expect(menu.queryByRole('option', { name: /subgraph/ })).toBeNull();
  expect(ytext.toString()).toBe('sequenceDiagram\n  subg');
  await expect
    .poll(() => hoverAt(view.state, 2)?.markdown, grammarWait)
    .toContain('sequenceDiagram');
});

test('retries a failed grammar load on the next edit in the same source pane', async () => {
  const { hoverAt } = await import('@mermaid-js/language-service-codemirror');
  const reload = toastId('mermaid-source-stale-chunk');
  onTestFinished(() => toast.clear(reload));
  const load = await failSequenceOnce('Failed to fetch dynamically imported module: sequence.js');
  const { view } = await diagramWorkspace('sequenceDiagram\n  A->>B: hello');
  await expect
    .poll(() => view.dom.querySelector('.cm-panels')?.textContent, grammarWait)
    .toContain('Some Mermaid syntax checks are unavailable');
  const announcement = view.dom.querySelector('.cm-announced');
  expect(announcement?.getAttribute('aria-live')).toBe('polite');
  expect(announcement?.textContent).toContain('Some Mermaid syntax checks are unavailable');
  expect(isNoticeActive(reload, 'until-closed')).toBe(true);
  await act(() => dynamicActivate('fr'));
  expect(view.dom.querySelector('.cm-panels')?.textContent).toContain('vérifications');
  expect(announcement?.textContent).toContain('vérifications');
  await act(() => dynamicActivate('en'));
  expect(load).toHaveBeenCalledTimes(1);
  view.dispatch({ changes: { from: view.state.doc.length, insert: '!' } });
  await expect
    .poll(() => hoverAt(view.state, 2)?.markdown, grammarWait)
    .toContain('sequenceDiagram');
  expect(load).toHaveBeenCalledTimes(2);
  expect(view.dom.textContent).not.toContain('Some Mermaid syntax checks are unavailable');
  expect(announcement?.textContent).toContain('Mermaid syntax checks are available again');
  expect(isNoticeActive(reload)).toBe(false);
});

test('a diagram without grammar support does not suggest retrying a download', async () => {
  const { view } = await diagramWorkspace('zenuml\n  Alice->Bob: Hi');
  await expect
    .poll(() => view.dom.querySelector('.cm-announced')?.textContent, grammarWait)
    .toContain('not supported');
  expect(view.dom.textContent).not.toMatch(/retry|reload/i);
});

test('a failed starter grammar is retried while finishing the diagram header', async () => {
  await failSequenceOnce();
  const { view } = await diagramWorkspace('seq');
  await expect
    .poll(() => view.dom.textContent, grammarWait)
    .toContain('Some Mermaid syntax checks are unavailable');
  view.dispatch({ changes: { from: 3, insert: 'u' }, selection: { anchor: 4 } });
  await expect
    .poll(() => view.dom.textContent, grammarWait)
    .not.toContain('Some Mermaid syntax checks are unavailable');
  view.focus();
  startCompletion(view);
  expect(await within(view.dom).findByRole('option', { name: /sequenceDiagram/ })).toBeVisible();
});

test('a failed embedded grammar keeps the outer help and never shows the loader error', async () => {
  const { hoverAt } = await import('@mermaid-js/language-service-codemirror');
  const load = await failSequenceOnce();
  const retry = Promise.withResolvers<void>();
  load.mockImplementationOnce(async () => {
    await retry.promise;
    throw new Error('still offline');
  });
  onTestFinished(() => retry.resolve());
  const { view } = await diagramWorkspace(
    'flowchart LR\n  mermaid login["Login"] {\n    sequenceDiagram\n    A->>B: Hello\n  }',
  );
  await expect
    .poll(() => view.dom.textContent, grammarWait)
    .toContain('Some Mermaid syntax checks are unavailable');
  expect(hoverAt(view.state, 2)?.markdown).toContain('flowchart');
  expect(view.dom.querySelector('.cm-lintRange-warning')).toBeNull();
  view.focus();
  const end = view.state.doc.length;
  view.dispatch({ changes: { from: end, insert: '\n  subg' }, selection: { anchor: end + 7 } });
  await expect.poll(() => load.mock.calls.length, grammarWait).toBe(2);
  startCompletion(view);
  const option = await within(view.dom).findByRole('option', { name: /subgraph/ });
  const refreshed = Promise.withResolvers<void>();
  view.dispatch({
    effects: StateEffect.appendConfig.of(
      EditorView.updateListener.of((update) => {
        if (update.transactions.some((tr) => tr.effects.some((e) => e.is(setDiagnosticsEffect))))
          refreshed.resolve();
      }),
    ),
  });
  retry.resolve();
  await refreshed.promise;
  expect(option).toBeVisible();
  await userEvent.click(option);
  expect(view.state.doc.toString()).toMatch(/subgraph$/);
});

test('Mermaid suggests headers in a new file and flags a misspelled header', async () => {
  const { view, ytext } = await diagramWorkspace('');
  const { mermaidSnapshot } = await import('@mermaid-js/language-service-codemirror');
  await expect
    .poll(() => mermaidSnapshot(view.state)?.completions(0).length, grammarWait)
    .toBeGreaterThan(0);
  expect(view.dom.querySelector('.cm-lintPoint-error')).toBeNull();
  view.focus();
  startCompletion(view);
  expect(await within(view.dom).findByRole('option', { name: /^flowchart$/ })).toBeVisible();
  await userEvent.keyboard('{Escape}flowch');
  startCompletion(view);
  const option = await within(view.dom).findByRole('option', { name: /^flowchart$/ });
  await userEvent.click(option);
  await expect.poll(() => ytext.toString()).toBe('flowchart');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'flowchrt LR' } });
  await expect.poll(() => view.dom.querySelector('.cm-lintRange-error')).not.toBeNull();
});

test('Mermaid loads the grammar inside a flowchart when a block is pasted', async () => {
  const { view } = await diagramWorkspace('flowchart LR\n  A --> B');
  const { hoverAt, lintDiagnostics } = await import('@mermaid-js/language-service-codemirror');
  await expect.poll(() => hoverAt(view.state, 2)?.markdown, grammarWait).toContain('flowchart');
  const block = '\n  mermaid login["Login"] {\n    sequenceDiagram\n    Alice->>Bob: Hello\n  }';
  view.dispatch({ changes: { from: view.state.doc.length, insert: block } });
  await expect.poll(() => lintDiagnostics(view.state), grammarWait).toEqual([]);
  const arrow = view.state.doc.toString().indexOf('->>');
  view.dispatch({ changes: { from: arrow, to: arrow + 3, insert: ' ??? ' } });
  await expect
    .poll(() => publishedDiagnostics(view).some((d) => d.from >= arrow && d.severity === 'error'))
    .toBe(true);
});

test('checks an embedded diagram when its header ends with a comment', async () => {
  const code = 'flowchart LR\n  mermaid box["Map"] {\n    cynefin%% note\n    complex: Probe\n  }';
  const { view } = await diagramWorkspace(code);
  await expect
    .poll(() => publishedDiagnostics(view).map((d) => d.source), grammarWait)
    .toContain('UNEXPECTED_CHARACTER');
  expect(view.dom.textContent).not.toContain('Some Mermaid syntax checks are unavailable');
});

test('Enter ends the line under open suggestions until an arrow key picks one', async () => {
  const { view, ytext } = await diagramWorkspace('flowchart LR\n  A --> B\n  ');
  const { hoverAt } = await import('@mermaid-js/language-service-codemirror');
  await expect.poll(() => hoverAt(view.state, 2)?.markdown, grammarWait).toContain('flowchart');
  view.dispatch({
    effects: StateEffect.appendConfig.of(autocompletion({ interactionDelay: 0 })),
    selection: { anchor: view.state.doc.length },
  });
  view.focus();
  const suggestions = within(view.dom);
  const listIsReady = () => expect.poll(() => completionStatus(view.state)).toBe('active');

  await userEvent.keyboard('E --> F');
  await listIsReady();
  expect(await suggestions.findAllByRole('option')).not.toEqual([]);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => ytext.toString()).toMatch(/E --> F\n/);

  await userEvent.keyboard('subg');
  await listIsReady();
  await suggestions.findByRole('option', { name: /subgraph/ });
  await userEvent.keyboard('{ArrowDown}{Enter}');
  await expect.poll(() => ytext.toString()).toMatch(/E --> F\n\s*subgraph$/);
});

test('Mermaid source explains syntax errors, completes a statement and follows a new diagram type', async () => {
  const { view, ytext } = await diagramWorkspace('flowchart LR\n  A[Draft');
  const manager = sourceUndoManager(view);
  if (!manager) throw new Error('No source history');
  manager.captureTimeout = 60_000;
  const error = () => view.dom.querySelector('.cm-lintRange-error');
  await expect.poll(error, grammarWait).not.toBeNull();
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  await userEvent.keyboard(']');
  await expect.poll(error).toBeNull();
  expect(ytext.toString()).toBe('flowchart LR\n  A[Draft]');

  view.dispatch({
    changes: { from: view.state.doc.length, insert: '\n  subg' },
    selection: { anchor: view.state.doc.length + 7 },
  });
  startCompletion(view);
  const option = await within(view.dom).findByRole('option', { name: /subgraph/ });
  await userEvent.click(option);
  await expect.poll(() => ytext.toString()).toBe('flowchart LR\n  A[Draft]\n  subgraph');
  await userEvent.keyboard(`{${MOD}>}z{/${MOD}}`);
  await expect.poll(() => ytext.toString()).toBe('flowchart LR\n  A[Draft]\n  subg');

  await act(async () => {
    ytext.delete(0, ytext.length);
    ytext.insert(0, 'sequenceDiagram\n  loop retry\n    Alice->>Bob: Hello\n  end');
  });
  await expect.poll(error).toBeNull();
  const { hoverAt } = await import('@mermaid-js/language-service-codemirror');
  await expect
    .poll(() => hoverAt(view.state, 2)?.markdown, grammarWait)
    .toContain('sequenceDiagram');
  const loop = view.state.doc.line(2);
  expect(foldable(view.state, loop.from, loop.to)).not.toBeNull();
  expect(within(view.dom).getByTitle('Fold line')).toBeVisible();
  await userEvent.hover(await within(view.contentDOM).findByText('sequenceDiagram'));
  await expect
    .poll(() => view.dom.querySelector('.cm-mermaid-hover')?.textContent)
    .toContain('sequenceDiagram');
  view.dispatch({ selection: { anchor: loop.from } });
  expect(toggleLineComment(view)).toBe(true);
  expect(view.state.doc.line(2).text).toContain('%% loop retry');
});

test('a source-mode Mermaid document keeps its scroll position when its tab is hidden and shown again', async () => {
  const { topLine, paneMount, parkingHost, show } = await scrolledLongDiagramWorkspace();

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  expect(parkingHost.querySelector(entryHost(DIAGRAM))).not.toBeNull();
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(lineAtTop(after)).toBe(topLine);
});

test('a scroll the browser reports after the tab was hidden does not move the restored position', async () => {
  const { view, topLine, paneMount, show } = await scrolledLongDiagramWorkspace();
  let scrollerHeightWhenReported: number | null = null;
  view.scrollDOM.addEventListener(
    'scroll',
    () => {
      scrollerHeightWhenReported = view.scrollDOM.clientHeight;
    },
    { once: true },
  );

  await act(async () => {
    view.scrollDOM.scrollTop += 1;
    show(OTHER_DIAGRAM);
  });
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await vi.waitFor(() => expect(scrollerHeightWhenReported).toBe(0));
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(lineAtTop(after)).toBe(topLine);
});

test('the restored scroll position follows lines added above it while the tab was hidden', async () => {
  const { view, ytext, topLine, paneMount, show } = await scrolledLongDiagramWorkspace();
  const topLineText = view.state.doc.line(topLine).text;

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => {
    ytext.insert(ytext.toString().indexOf('\n') + 1, LINES_ADDED_ABOVE);
  });
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(after.state.doc.line(topLine).text).not.toBe(topLineText);
  expect(after.state.doc.line(lineAtTop(after)).text).toBe(topLineText);
});

test('a source-mode Mermaid document that had focus gets it back when its tab is shown again', async () => {
  const { view, paneMount, show } = await diagramWorkspace(LONG_SOURCE);
  view.focus();
  expect(document.activeElement).toBe(view.contentDOM);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  expect(document.activeElement).not.toBe(view.contentDOM);
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(document.activeElement).toBe(after.contentDOM);
});

test('a source-mode Mermaid document hidden without focus leaves focus where it was when its tab is shown again', async () => {
  const { paneMount, show } = await diagramWorkspace(LONG_SOURCE);
  const elsewhere = document.createElement('button');
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  elsewhere.focus();
  expect(document.activeElement).toBe(elsewhere);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => show(DIAGRAM));

  await mermaidSourceIn(paneMount, DIAGRAM);
  expect(document.activeElement).toBe(elsewhere);
});

test('a source-mode Mermaid document keeps the selection the user left in it when its tab is hidden and shown again', async () => {
  const { view, paneMount, show } = await diagramWorkspace(SOURCE);
  view.focus();
  view.dispatch({ selection: EditorSelection.range(2, 7) });

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(after.state.selection.main.anchor).toBe(2);
  expect(after.state.selection.main.head).toBe(7);
});

test('the undo shortcut in a source-mode Mermaid document undoes the edit typed before its tab was hidden', async () => {
  const { view, ytext, paneMount, show } = await diagramWorkspace(SOURCE);
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
  view.focus();
  await userEvent.keyboard(';');
  await vi.waitFor(() => expect(ytext.toString()).toBe(`${SOURCE};`));

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  after.focus();
  await userEvent.keyboard(`{${MOD}>}z{/${MOD}}`);
  await vi.waitFor(() => expect(ytext.toString()).toBe(SOURCE));
});

test('a source-mode Mermaid document shows edits that arrived while its tab was hidden', async () => {
  const { ytext, paneMount, show } = await diagramWorkspace(SOURCE);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => {
    ytext.insert(ytext.length, '\n  B --> C');
  });
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(after.state.doc.toString()).toBe(`${SOURCE}\n  B --> C`);
});

test('a source-mode Mermaid document follows the app theme, including a switch made while its tab was hidden', async () => {
  const { view, paneMount, show } = await diagramWorkspace(SOURCE);
  expect(view.state.facet(EditorView.darkTheme)).toBe(false);

  await act(async () => switchTheme('dark'));
  const dark = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(dark.state.facet(EditorView.darkTheme)).toBe(true);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => switchTheme('light'));
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(after.state.facet(EditorView.darkTheme)).toBe(false);
});

test('a source-mode Mermaid document follows the app language, including a switch made while its tab was hidden', async () => {
  const { view, paneMount, show } = await diagramWorkspace(SOURCE);
  expect(within(paneMount).getByRole('textbox', { name: 'Mermaid diagram' })).toBe(view.contentDOM);

  await act(() => dynamicActivate('es'));
  expect(within(paneMount).getByRole('textbox', { name: 'Diagrama de Mermaid' })).toBe(
    view.contentDOM,
  );

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(() => dynamicActivate('en'));
  await act(async () => show(DIAGRAM));

  await mermaidSourceIn(paneMount, DIAGRAM);
  expect(within(paneMount).getByRole('textbox', { name: 'Mermaid diagram' })).toBe(view.contentDOM);
});

const HOST_SELECTOR = FULL_PAGE_CM_HOST_SELECTORS.mermaidDocEditor;

function mountMermaidDocEditor(isSourceMode: boolean, initial = '') {
  const entry = poolEntry(DIAGRAM, initial, 1);
  const provider = entry.provider as unknown as HocuspocusProvider;
  const { container, unmount } = renderWithI18n(
    <MermaidDocEditor documentPath={DIAGRAM} provider={provider} isSourceMode={isSourceMode} />,
  );
  return { container, unmount, provider, ytext: provider.document.getText('source') };
}

describe('MermaidDocEditor host contract', () => {
  test('MermaidDocEditor host contract names the source-mode CodeMirror textbox', async () => {
    const { container, unmount } = mountMermaidDocEditor(true);

    await waitFor(() => {
      expect(container.querySelector('.cm-content')).not.toBeNull();
    });
    const content = container.querySelector('.cm-content');
    expect(within(container).getByRole('textbox', { name: /\S/ })).toBe(content);

    unmount();
  });

  test('renders the host attribute used by the composer-inset selector', () => {
    const { container, unmount } = mountMermaidDocEditor(false);

    expect(container.querySelector(HOST_SELECTOR)).not.toBeNull();

    unmount();
  });

  test('registers its source pane CodeMirror under the mermaidDocEditor host in source mode', () => {
    const { container, unmount } = mountMermaidDocEditor(true);

    const entry = getFullPageCmEntryForDoc(DIAGRAM);

    expect(
      entry,
      'a mermaid doc in source mode that registers nothing is unreachable from the composer caret ' +
        'reveal, so opening the composer over a mid-document caret buries it',
    ).not.toBeNull();
    expect(entry?.host).toBe('mermaidDocEditor');
    expect(
      entry?.view.scrollDOM,
      'the registered view must be the CodeMirror the source pane mounted, and its scrollDOM must ' +
        'be the element the mermaidDocEditor scrollport selector matches',
    ).toBe(container.querySelector(`${HOST_SELECTOR} .cm-scroller`));

    unmount();
  });

  test('leaves the markdown source-editor accessor empty in source mode', () => {
    const { unmount } = mountMermaidDocEditor(true);

    expect(
      getMarkdownSourceViewForDoc(DIAGRAM),
      'a mermaid source pane holds no markdown, so the markdown outline and landing resolvers must ' +
        'not find it here',
    ).toBeNull();

    unmount();
  });

  test('registers nothing in diagram mode, where there is no caret to reveal', () => {
    const { unmount } = mountMermaidDocEditor(false);

    expect(getFullPageCmEntryForDoc(DIAGRAM)).toBeNull();

    unmount();
  });

  test('unregisters its source pane CodeMirror when it unmounts', () => {
    const { unmount } = mountMermaidDocEditor(true);
    expect(getFullPageCmEntryForDoc(DIAGRAM)).not.toBeNull();

    unmount();

    expect(
      getFullPageCmEntryForDoc(DIAGRAM),
      'a registration that outlives its view leaves the reveal scrolling a destroyed CodeMirror',
    ).toBeNull();
  });

  test('diagram insertion uses the CRLF source envelope and remains one undoable splice', () => {
    const initial = '\uFEFFflowchart TD\r\n    A[Start] --> B[Center]\r\n    B --> C[End]\r\n';
    const next = 'flowchart TD\n    A[Start] --> B[Center]\n    B --> C[End]\n    D[Added]\n';
    const expected = `${initial}    D[Added]\r\n`;
    const { provider, ytext, unmount } = mountMermaidDocEditor(false, initial);
    const transactions: Array<{ delta: Y.YTextEvent['delta']; origin: unknown }> = [];
    ytext.observe((event, transaction) => {
      transactions.push({ delta: event.delta, origin: transaction.origin });
    });
    const binding = diagramEditBinding;
    if (!binding) throw new Error('the diagram did not expose its edit binding');

    act(() => binding.commitChart(next, [{ start: 56, end: 56, text: '\n    D[Added]' }]));

    expect(ytext.toString()).toBe(expected);
    expect(transactions).toEqual([
      {
        delta: [{ retain: 59 }, { insert: '\r\n    D[Added]' }],
        origin: MERMAID_DIAGRAM_EDIT_ORIGIN,
      },
    ]);
    const undoManager = acquireMermaidUndoManager(provider, ytext);
    expect(undoManager.canUndo()).toBe(true);
    act(() => undoManager.undo());
    expect(ytext.toString()).toBe(initial);

    unmount();
  });

  test('diagram insertion uses the first line ending in a dominant tie without touching mixed bytes', () => {
    const initial = '\uFEFFflowchart TD\r\n    A --> B\n    B --> C';
    const next = 'flowchart TD\n    A --> B\n    X --> Y\n    B --> C';
    const expected = '\uFEFFflowchart TD\r\n    A --> B\n    X --> Y\r\n    B --> C';
    const { ytext, unmount } = mountMermaidDocEditor(false, initial);
    const binding = diagramEditBinding;
    if (!binding) throw new Error('the diagram did not expose its edit binding');

    const insertionPoint = 'flowchart TD\n    A --> B\n'.length;
    act(() =>
      binding.commitChart(next, [
        { start: insertionPoint, end: insertionPoint, text: '    X --> Y\n' },
      ]),
    );

    expect(ytext.toString()).toBe(expected);
    expect(ytext.toString().startsWith('\uFEFFflowchart TD\r\n    A --> B\n')).toBe(true);
    expect(ytext.toString().endsWith('    B --> C')).toBe(true);

    unmount();
  });
});
