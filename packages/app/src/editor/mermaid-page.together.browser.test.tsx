import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { type ComponentType, Fragment, type ReactNode } from 'react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { DocumentEditsContext } from './document-access';
import { EditorContent } from './EditorContent';
import { setEditorSourceMode } from './extensions/editor-mode-context';
import { pageTab } from './extensions/property-page.test-helper';
import { sharedExtensions } from './extensions/shared';
import { fence } from './mermaid-page.test-helper';
import { undoManagerOf } from './undo-isolation';

const drawn: string[] = [];

beforeEach(() => {
  drawn.length = 0;
});

vi.mock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const observed = (mermaid: Awaited<ReturnType<typeof actual.loadMermaid>>) => ({
    initialize: mermaid.initialize,
    parse: mermaid.parse,
    render: async (id: string, code: string) => {
      drawn.push(code);
      return mermaid.render(id, code);
    },
  });
  return {
    ...actual,
    loadMermaid: async (doc: Document) => observed(await actual.loadMermaid(doc)),
    loadMermaidInstance: async (doc: Document, signal: AbortSignal) =>
      observed(await actual.loadMermaidInstance(doc, signal)),
  };
});

const CHART = 'flowchart TD\n  A[Alpha] --> B[Beta]';

function fencePosition(editor: Editor): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'jsxComponent') found = pos;
  });
  return found;
}

function chartIn(editor: Editor): unknown {
  return editor.state.doc.nodeAt(fencePosition(editor))?.attrs.props.chart;
}

function renameIn(editor: Editor, from: string, to: string) {
  const pos = fencePosition(editor);
  const attrs = editor.state.doc.nodeAt(pos)?.attrs;
  const chart = String(chartIn(editor)).replace(from, to);
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(pos, undefined, {
      ...attrs,
      props: { ...attrs?.props, chart },
      sourceDirty: true,
    }),
  );
}

async function sharedPage({
  canEdit = true,
  myEditsLose = true,
  Tab = Fragment as ComponentType<{ children: ReactNode }>,
} = {}) {
  const docs = [new Y.Doc(), new Y.Doc()] as const;
  docs[0].clientID = myEditsLose ? 1 : 2;
  docs[1].clientID = myEditsLose ? 2 : 1;
  const [mine, theirs] = docs.map(
    (document) =>
      new Editor({ extensions: [...sharedExtensions, Collaboration.configure({ document })] }),
  );
  if (!mine || !theirs) throw new Error('Both editors must mount');
  mine.commands.setContent(
    new MarkdownManager({ extensions: sharedExtensions }).parse(`Route notes.\n\n${fence(CHART)}`),
  );
  const hearTeammate = () => Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1]), 'network');
  const hearMe = () => Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]), 'network');
  const synchronize = () => {
    hearTeammate();
    hearMe();
  };
  synchronize();
  const view = renderWithPersonalSettings(
    <Tab>
      <DocumentEditsContext value={canEdit}>
        <EditorContent editor={mine} />
      </DocumentEditsContext>
    </Tab>,
  );
  onTestFinished(() => {
    view.unmount();
    mine.destroy();
    theirs.destroy();
    for (const doc of docs) doc.destroy();
  });
  await expect.element(page.getByText('Beta', { exact: true })).toBeVisible();
  const teammateRenames = (from: string, to: string) => renameIn(theirs, from, to);
  return { mine, theirs, hearMe, hearTeammate, synchronize, teammateRenames };
}

async function renameBetaToBrook(within: Pick<typeof page, 'getByText'>) {
  await userEvent.dblClick(within.getByText('Beta', { exact: true }));
  await expect
    .poll(() => document.querySelector('.mw-canvas [contenteditable="true"]'))
    .toBeTruthy();
  await userEvent.keyboard('Brook{Enter}');
}

test.each([true, false])(
  'two labels renamed at the same moment keep both names, whichever value wins (mine loses: %s)',
  async (myEditsLose) => {
    const { mine, theirs, synchronize } = await sharedPage({ myEditsLose });
    renameIn(mine, 'Beta', 'Brook');
    renameIn(theirs, 'Alpha', 'Anchor');

    synchronize();
    synchronize();

    const both = 'flowchart TD\n  A[Anchor] --> B[Brook]';
    expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
  },
);

test.each(['the page', 'the enlarged diagram'])(
  'a label renamed in %s comes through while a teammate goes on typing',
  async (place) => {
    const { mine, theirs, hearTeammate, synchronize, teammateRenames } = await sharedPage();
    const enlarged = page.getByRole('dialog', { name: 'Mermaid diagram' });
    if (place === 'the enlarged diagram') {
      await page
        .getByRole('toolbar', { name: 'Mermaid diagram controls' })
        .getByRole('button', { name: 'Expand diagram' })
        .click();
      await renameBetaToBrook(enlarged);
    } else await renameBetaToBrook(page);
    await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Brook'));
    if (place === 'the enlarged diagram') {
      await enlarged.getByRole('button', { name: 'Close' }).click();
      await expect.element(enlarged).not.toBeInTheDocument();
    }

    for (const typed of ['Alpha s', 'Alpha st', 'Alpha sta']) {
      teammateRenames(typed === 'Alpha s' ? 'Alpha' : typed.slice(0, -1), typed);
      hearTeammate();
      expect(chartIn(mine)).toBe(CHART.replace('Alpha', typed).replace('Beta', 'Brook'));
    }
    synchronize();
    expect(chartIn(theirs)).toBe(chartIn(mine));
    await expect.element(page.getByText('Alpha sta', { exact: true })).toBeVisible();
  },
);

test('a renamed label that a teammate’s edit crosses while its tab is hidden is there on the way back', async () => {
  const tab = pageTab('river.md');
  const { mine, theirs, synchronize, teammateRenames } = await sharedPage({ Tab: tab.PageTab });
  await renameBetaToBrook(page);
  await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Brook'));

  tab.leave();
  teammateRenames('Alpha', 'Anchor');
  synchronize();
  tab.comeBack();

  const both = 'flowchart TD\n  A[Anchor] --> B[Brook]';
  expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
  await expect.element(page.getByText('Brook', { exact: true })).toBeVisible();
});

test.each([
  ['takes no edits', (editor: Editor, held: boolean) => editor.setEditable(!held, false)],
  ['is in source mode', setEditorSourceMode],
])(
  'a new name that is crossed while the page %s comes back with the teammate’s next edit after it',
  async (_, hold) => {
    const { mine, theirs, hearTeammate, synchronize } = await sharedPage();
    renameIn(mine, 'Beta', 'Brook');
    hold(mine, true);
    renameIn(theirs, 'Alpha', 'Anchor');
    hearTeammate();
    expect(chartIn(mine)).toBe(CHART.replace('Alpha', 'Anchor'));

    hold(mine, false);
    renameIn(theirs, 'Anchor', 'Anchors');
    synchronize();

    const both = 'flowchart TD\n  A[Anchors] --> B[Brook]';
    expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
  },
);

test('of two names for one label the one that arrived stays, and so does everything else that was renamed', async () => {
  const { mine, theirs, synchronize } = await sharedPage();
  renameIn(mine, 'B[Beta]', 'B[Beta]\n  B --> C[Gamma]');
  synchronize();
  renameIn(mine, 'Beta', 'Brook');
  renameIn(mine, 'Gamma', 'Grove');
  renameIn(theirs, 'Beta', 'Bay');

  synchronize();

  const both = 'flowchart TD\n  A[Alpha] --> B[Bay]\n  B --> C[Grove]';
  expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
});

test('a name given after such a pause leaves alone what the teammate changes back', async () => {
  const { mine, theirs, hearTeammate, synchronize } = await sharedPage();
  renameIn(mine, 'Beta', 'Brook');
  setEditorSourceMode(mine, true);
  renameIn(theirs, 'Alpha', 'Anchor');
  hearTeammate();
  setEditorSourceMode(mine, false);

  renameIn(mine, 'Beta', 'Bay');
  renameIn(theirs, 'Anchor', 'Alpha');
  synchronize();

  const both = 'flowchart TD\n  A[Alpha] --> B[Bay]';
  expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
});

test.each([
  {
    change: 'rewrites the diagram as another kind',
    start: CHART,
    mineNow: `${CHART}\n  C[Gamma]`,
    theirsNow: 'sequenceDiagram\n  Una->>Vic: Hello',
    stands: 'sequenceDiagram\n  Una->>Vic: Hello',
  },
  {
    change: 'rewrites it below a remark and a title',
    start: `%% Plan\n---\ntitle: Route\n---\n${CHART}`,
    mineNow: `%% Plan\n---\ntitle: Route\n---\n${CHART}\n  C[Gamma]`,
    theirsNow: '%% Plan\n---\ntitle: Route\n---\nsequenceDiagram\n  Una->>Vic: Hello',
    stands: '%% Plan\n---\ntitle: Route\n---\nsequenceDiagram\n  Una->>Vic: Hello',
  },
  {
    change: 'moves the line that I move',
    start: 'sequenceDiagram\n  U->>V: one\n  V->>U: two\n  U->>V: three\n  V->>U: four',
    mineNow: 'sequenceDiagram\n  U->>V: one\n  U->>V: three\n  V->>U: four\n  V->>U: two',
    theirsNow: 'sequenceDiagram\n  U->>V: one\n  U->>V: three\n  V->>U: two\n  V->>U: four',
    stands: 'sequenceDiagram\n  U->>V: one\n  U->>V: three\n  V->>U: two\n  V->>U: four',
  },
  {
    change: 'writes flowchart for graph',
    start: 'graph TD\n  A[Alpha] --> B[Beta]',
    mineNow: 'graph TD\n  A[Alpha] --> B[Brook]',
    theirsNow: 'flowchart TD\n  A[Alpha] --> B[Beta]',
    stands: 'flowchart TD\n  A[Alpha] --> B[Brook]',
  },
])(
  'when a teammate $change at the same moment, both see a diagram that one of them could have made',
  async ({ start, mineNow, theirsNow, stands }) => {
    const { mine, theirs, synchronize } = await sharedPage();
    renameIn(mine, CHART, start);
    synchronize();
    renameIn(mine, start, mineNow);
    renameIn(theirs, start, theirsNow);

    synchronize();

    expect([chartIn(mine), chartIn(theirs)]).toEqual([stands, stands]);
  },
);

test('a second name still on its way stays when the teammate has seen only the first', async () => {
  const { mine, theirs, hearMe, synchronize } = await sharedPage();
  renameIn(mine, 'Beta', 'Brook');
  hearMe();
  renameIn(mine, 'Brook', 'Brooklyn');
  renameIn(theirs, 'Alpha', 'Anchor');

  synchronize();

  const both = 'flowchart TD\n  A[Anchor] --> B[Brooklyn]';
  expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
});

test.each(['saw the new name', 'typed the same name'])(
  'a teammate who %s can change it back',
  async (teammate) => {
    const { mine, theirs, synchronize } = await sharedPage();
    renameIn(mine, 'Beta', 'Brook');
    if (teammate === 'typed the same name') renameIn(theirs, 'Beta', 'Brook');
    synchronize();

    renameIn(theirs, 'Brook', 'Beta');
    synchronize();

    expect([chartIn(mine), chartIn(theirs)]).toEqual([CHART, CHART]);
  },
);

test('one Undo takes back a whole word, also when a crossed name came back in the middle of it', async () => {
  const { mine, hearTeammate, teammateRenames } = await sharedPage();
  renameIn(mine, 'Beta', 'Brook');
  const history = undoManagerOf(mine.state);
  if (!history) throw new Error('The page must have an Undo history');
  history.stopCapturing();
  history.captureTimeout = Number.POSITIVE_INFINITY;

  mine.commands.insertContentAt(1, 'New');
  teammateRenames('Alpha', 'Anchor');
  hearTeammate();
  expect(chartIn(mine)).toBe('flowchart TD\n  A[Anchor] --> B[Brook]');
  mine.commands.insertContentAt(4, 'est ');
  expect(mine.state.doc.textContent).toBe('Newest Route notes.');
  mine.commands.undo();

  expect(mine.state.doc.textContent).toBe('Route notes.');
});

test('typing that was undone can still be redone after a teammate’s edit has crossed a new name', async () => {
  const { mine, hearTeammate, teammateRenames } = await sharedPage();
  renameIn(mine, 'Beta', 'Brook');
  undoManagerOf(mine.state)?.stopCapturing();
  mine.commands.insertContentAt(1, 'New ');
  mine.commands.undo();
  expect(mine.state.doc.textContent).toBe('Route notes.');

  teammateRenames('Alpha', 'Anchor');
  hearTeammate();
  expect(chartIn(mine)).toBe('flowchart TD\n  A[Anchor] --> B[Brook]');
  mine.commands.redo();

  expect(mine.state.doc.textContent).toBe('New Route notes.');
});

test.each(['after it', 'at the same moment'])(
  'undo in a fence’s diagram takes back your label and keeps the change a teammate made %s',
  async (moment) => {
    const { mine, synchronize, teammateRenames } = await sharedPage();
    await renameBetaToBrook(page);
    await expect.poll(() => chartIn(mine)).toBe('flowchart TD\n  A[Alpha] --> B[Brook]');
    if (moment === 'after it') synchronize();
    teammateRenames('Alpha', 'Anchor');
    synchronize();
    await expect.element(page.getByText('Anchor', { exact: true })).toBeVisible();
    expect(chartIn(mine)).toBe('flowchart TD\n  A[Anchor] --> B[Brook]');

    await userEvent.keyboard('{Control>}z{/Control}');

    await expect.poll(() => chartIn(mine)).toBe('flowchart TD\n  A[Anchor] --> B[Beta]');
  },
);

test('undo in the source window’s preview keeps a teammate’s change, and Save stores it', async () => {
  const { mine, synchronize, teammateRenames } = await sharedPage();
  await userEvent.click(page.getByRole('button', { name: 'Edit Mermaid source' }), { force: true });
  const dialog = page.getByRole('dialog');
  await expect.poll(() => document.querySelector('[role="dialog"] .mw-canvas svg')).toBeTruthy();
  const sourceText = () => dialog.getByRole('textbox').element().textContent;
  const preview = dialog.getByTestId('ok-code-preview-edit-modal-preview');
  await renameBetaToBrook(preview);
  await expect.poll(sourceText).toContain('Brook');
  teammateRenames('Alpha', 'Anchor');
  synchronize();
  await expect.element(preview.getByText('Anchor', { exact: true })).toBeVisible();

  await userEvent.keyboard('{Control>}z{/Control}');
  await expect.poll(sourceText).toContain('Beta');
  await dialog.getByRole('button', { name: 'Save changes' }).click();

  await expect.poll(() => chartIn(mine)).toBe('flowchart TD\n  A[Anchor] --> B[Beta]');
});

test('undo on a view-only page never draws the diagram as it was before a teammate’s change', async () => {
  const { synchronize, teammateRenames } = await sharedPage({ canEdit: false });
  await expect.poll(() => document.querySelector('.mw-canvas.mw-readonly')).toBeTruthy();
  teammateRenames('Alpha', 'Anchor');
  synchronize();
  await expect.element(page.getByText('Anchor', { exact: true })).toBeVisible();
  drawn.length = 0;

  document.querySelector<HTMLElement>('.mw-canvas')?.focus();
  await userEvent.keyboard('{Control>}z{/Control}');
  teammateRenames('Beta', 'Bay');
  synchronize();

  await expect.element(page.getByText('Bay', { exact: true })).toBeVisible();
  expect(drawn).toEqual(['flowchart TD\n  A[Anchor] --> B[Bay]']);
});
