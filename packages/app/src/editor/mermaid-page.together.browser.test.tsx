import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { type ComponentType, Fragment, type ReactNode } from 'react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { saveOpenLabels } from './components/focused-diagram-edit';
import { DocumentEditsContext } from './document-access';
import { EditorContent } from './EditorContent';
import { setEditorSourceMode } from './extensions/editor-mode-context';
import { pageTab } from './extensions/property-page.test-helper';
import { sharedExtensions } from './extensions/shared';
import { fence } from './mermaid-page.test-helper';
import { createChildNode } from './slash-command/component-items';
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
  const content = (editable: boolean) => (
    <Tab>
      <DocumentEditsContext value={editable}>
        <EditorContent editor={mine} />
      </DocumentEditsContext>
    </Tab>
  );
  const view = renderWithPersonalSettings(content(canEdit));
  const makeViewOnly = () => view.rerender(content(false));
  onTestFinished(() => {
    view.unmount();
    mine.destroy();
    theirs.destroy();
    for (const doc of docs) doc.destroy();
  });
  await expect.element(page.getByText('Beta', { exact: true })).toBeVisible();
  const teammateRenames = (from: string, to: string) => renameIn(theirs, from, to);
  return {
    docs,
    mine,
    theirs,
    hearMe,
    hearTeammate,
    synchronize,
    teammateRenames,
    makeViewOnly,
  };
}

function windowThatLags([page]: readonly Y.Doc[]) {
  const document = new Y.Doc();
  document.clientID = 3;
  Y.applyUpdate(document, Y.encodeStateAsUpdate(page));
  const editor = new Editor({
    extensions: [...sharedExtensions, Collaboration.configure({ document })],
  });
  onTestFinished(() => {
    editor.destroy();
    document.destroy();
  });
  return {
    addsGammaIn(docs: readonly Y.Doc[]) {
      renameIn(editor, CHART, `${CHART}\n  B --> C[Gamma]`);
      for (const doc of docs) Y.applyUpdate(doc, Y.encodeStateAsUpdate(document), 'network');
    },
  };
}

async function renameBetaToBrook(within: Pick<typeof page, 'getByText'>) {
  await userEvent.dblClick(within.getByText('Beta', { exact: true }));
  await expect
    .poll(() => document.querySelector('.mw-canvas [contenteditable="true"]'))
    .toBeTruthy();
  await cdp().send('Input.insertText', { text: 'Brook' });
  await userEvent.keyboard('{Enter}');
}

const openLabel = () => document.querySelector<HTMLElement>('.mw-canvas [contenteditable="true"]');
const notice = () => document.querySelector('.mw-action-status')?.textContent;

async function startDraft() {
  await userEvent.dblClick(page.getByText('Beta', { exact: true }));
  await expect.poll(openLabel).toBeTruthy();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

test.each(['Enter', 'Tab', 'outside click', 'tab change'])(
  'a draft survives %s when a teammate edits the same label',
  async (exit) => {
    const { mine, synchronize, teammateRenames } = await sharedPage();
    await startDraft();
    await userEvent.keyboard('Lae{ArrowLeft}');
    teammateRenames('Beta', 'Bay');
    synchronize();
    await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Bay'));
    await userEvent.keyboard('k');
    teammateRenames('Bay', 'Bayside');
    synchronize();
    await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Bayside'));
    expect(openLabel()?.textContent).toBe('Lake');
    expect(document.activeElement).toBe(openLabel());

    vi.useRealTimers();
    if (exit === 'outside click') await page.getByText('Route notes.', { exact: true }).click();
    else if (exit === 'tab change') saveOpenLabels(mine.view.dom);
    else await userEvent.keyboard(`{${exit}}`);
    await expect.poll(notice).toContain('Someone else changed this label');
    teammateRenames('Bayside', 'Bayside Park');
    synchronize();
    const saved = CHART.replace('Beta', 'Bayside Park');
    await expect.poll(() => chartIn(mine)).toBe(saved);
    expect(openLabel()?.textContent).toBe('Lake');
    if (document.activeElement !== openLabel())
      await page.getByRole('textbox', { name: 'Edit label' }).click();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByText('Bayside Park', { exact: true })).toBeVisible();
    expect(openLabel()).toBeNull();
    expect(chartIn(mine)).toBe(saved);
    expect(notice()).toBe('');
  },
);

test('losing edit access closes a conflicting draft and names the discarded label', async () => {
  const { mine, synchronize, teammateRenames, makeViewOnly } = await sharedPage();
  await startDraft();
  await userEvent.keyboard('Lake');
  teammateRenames('Beta', 'Bay');
  synchronize();
  vi.useRealTimers();
  await expect.poll(notice).toContain('Someone else changed this label');
  makeViewOnly();
  await expect.poll(openLabel).toBeNull();
  expect(notice()).toContain('Discarded the edit to Beta');
  expect(chartIn(mine)).toBe(CHART.replace('Beta', 'Bay'));
});

test('one click selects the next shape after a teammate renames an untouched label', async () => {
  const { mine, synchronize, teammateRenames } = await sharedPage();
  await userEvent.dblClick(page.getByText('Beta', { exact: true }));
  await expect.poll(openLabel).toBeTruthy();
  teammateRenames('Beta', 'Bay');
  synchronize();
  await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Bay'));
  await page.getByText('Alpha', { exact: true }).click();
  await expect.element(page.getByTitle('Add connected shape')).toBeVisible();
  expect(document.querySelector('.mw-selected')?.getAttribute('data-mw-entity')).toBe('node:A');
  await expect.element(page.getByText('Bay', { exact: true })).toBeVisible();
  expect(openLabel()).toBeNull();
  expect(notice()).toBe('');
  expect(chartIn(mine)).toBe(CHART.replace('Beta', 'Bay'));
});

test.each(['shape', 'arrow'])(
  'a teammate’s rename replaces my already saved %s label',
  async (kind) => {
    const { mine, synchronize, teammateRenames } = await sharedPage();
    const label = kind === 'shape' ? 'Beta' : 'Cross';
    if (kind === 'arrow') {
      teammateRenames('-->', '-->|Cross|');
      synchronize();
    }
    const chart = kind === 'shape' ? CHART : CHART.replace('-->', '-->|Cross|');
    const target = page.getByText(label, { exact: true });
    await expect.element(target).toBeVisible();
    await target.dblClick();
    await expect.poll(openLabel).toBeTruthy();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Lake');
    const saved = chart.replace(label, 'Lake');
    await expect.poll(() => chartIn(mine)).toBe(saved);
    synchronize();
    teammateRenames('Lake', 'Lake shore');
    synchronize();
    await expect.poll(() => openLabel()?.textContent).toBeUndefined();
    await expect.element(page.getByText('Lake shore', { exact: true })).toBeVisible();
    expect(notice()).toBe('');
    expect(chartIn(mine)).toBe(saved.replace('Lake', 'Lake shore'));
  },
);

test('Enter closes a matching draft quietly', async () => {
  const { mine, synchronize, teammateRenames } = await sharedPage();
  await startDraft();
  await userEvent.keyboard('Bay');
  teammateRenames('Beta', 'Bay');
  synchronize();
  await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Bay'));
  expect(openLabel()?.textContent).toBe('Bay');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('Bay', { exact: true })).toBeVisible();
  expect(openLabel()).toBeNull();
  expect(notice()).toBe('');
  expect(chartIn(mine)).toBe(CHART.replace('Beta', 'Bay'));
});

test('a teammate can change the adjacent label while the draft is open', async () => {
  const { mine, synchronize, teammateRenames } = await sharedPage();
  await startDraft();
  await userEvent.keyboard('Lake');
  teammateRenames('Alpha', 'Bay');
  synchronize();
  vi.useRealTimers();
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => chartIn(mine))
    .toBe(CHART.replace('Alpha', 'Bay').replace('Beta', 'Lake'));
});

test('the source window can replace a cleared preview label and save', async () => {
  const { mine } = await sharedPage();
  await userEvent.click(page.getByRole('button', { name: 'Edit Mermaid source' }), { force: true });
  const dialog = page.getByRole('dialog');
  const preview = dialog.getByTestId('ok-code-preview-edit-modal-preview');
  await preview.getByText('Beta', { exact: true }).dblClick();
  await expect.poll(openLabel).toBeTruthy();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
  const source = dialog
    .getByTestId('ok-code-preview-edit-modal-source')
    .getByRole('textbox', { name: 'Edit Mermaid source' });
  await source.click();
  await userEvent.keyboard('{ControlOrMeta>}End{/ControlOrMeta}{ArrowLeft}s');
  await expect.poll(() => source.element().textContent).toContain('Betas');
  await expect.poll(openLabel).toBeNull();
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Betas'));
  await expect.element(dialog).not.toBeInTheDocument();
});

test('page Undo shows the original label over a cleared field', async () => {
  const { mine } = await sharedPage();
  undoManagerOf(mine.state)?.stopCapturing();
  await renameBetaToBrook(page);
  await expect.poll(() => chartIn(mine)).toBe(CHART.replace('Beta', 'Brook'));
  await page.getByText('Brook', { exact: true }).dblClick();
  await expect.poll(openLabel).toBeTruthy();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
  await page.getByText('Route notes.', { exact: true }).click();
  await expect.poll(notice).toContain('empty');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(() => chartIn(mine)).toBe(CHART);
  expect(openLabel()).toBeNull();
  await expect.element(page.getByText('Beta', { exact: true })).toBeVisible();
});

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

test('two people who fill in a new diagram before they see each other’s lines both keep them', async () => {
  const { mine, theirs, synchronize, teammateRenames } = await sharedPage();
  mine.commands.insertContentAt(mine.state.doc.content.size, createChildNode('MermaidFence'));
  synchronize();
  renameIn(mine, '', CHART);
  renameIn(mine, 'Beta', 'Brook');
  teammateRenames('', `${CHART}\n  B --> C[Gamma]`);

  synchronize();
  synchronize();

  const both = `${CHART.replace('Beta', 'Brook')}\n  B --> C[Gamma]`;
  expect([chartIn(mine), chartIn(theirs)]).toEqual([both, both]);
});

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

test.each([
  ['same key', 'yaml', 'owner', 'owner', false],
  ['different keys', 'yaml', 'owner', 'reviewer', true],
  ['direction', 'yaml\ndirection LR', 'owner', 'reviewer', true],
  ['existing duplicate', 'yaml\nold: A\nold: B', 'owner', 'reviewer', true],
  ['header comment', 'yaml%% note', 'owner', 'owner', false],
  ['key spelling', 'yaml-beta', '1', '"1"', false],
] as const)(
  'crossed YAML additions keep independent keys but do not introduce duplicates: %s',
  async (_, header, myKey, theirKey, keepBoth) => {
    const { mine, theirs, synchronize } = await sharedPage();
    const base = `${header}\nteam:\n  name: Maps`;
    renameIn(mine, CHART, base);
    synchronize();
    const added = `  ${myKey}: Alex`;
    const peer = `  ${theirKey}: Sam`;
    renameIn(mine, base, [base, added].join('\n'));
    renameIn(theirs, base, [base, peer].join('\n'));
    synchronize();
    const expected = (keepBoth ? [base, peer, added] : [base, peer]).join('\n');
    expect([chartIn(mine), chartIn(theirs)]).toEqual([expected, expected]);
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
  {
    change: 'colors the arrow to a shape that I delete',
    start: `${CHART}\n  B --> C[Gamma]`,
    mineNow: CHART,
    theirsNow: `${CHART}\n  B --> C[Gamma]\n  linkStyle 1 stroke:#f00`,
    stands: `${CHART}\n  B --> C[Gamma]\n  linkStyle 1 stroke:#f00`,
  },
  {
    change: 'deletes a shape whose arrow I color',
    start: `${CHART}\n  B --> C[Gamma]`,
    mineNow: `${CHART}\n  B --> C[Gamma]\n  linkStyle 1 stroke:#f00`,
    theirsNow: CHART,
    stands: CHART,
  },
  {
    change: 'colors one of two arrows in a line that I shorten',
    start: `${CHART} & C[Gamma]`,
    mineNow: CHART,
    theirsNow: `${CHART} & C[Gamma]\n  linkStyle 1 stroke:#f00`,
    stands: `${CHART} & C[Gamma]\n  linkStyle 1 stroke:#f00`,
  },
  {
    change: 'colors an arrow while I shorten a name with arrows in it',
    start: 'flowchart TD\n  A["Salt & pepper --> soup"] --> B[Beta]',
    mineNow: 'flowchart TD\n  A["Soup"] --> B[Beta]',
    theirsNow: 'flowchart TD\n  A["Salt & pepper --> soup"] --> B[Beta]\n  linkStyle 0 stroke:#f00',
    stands: 'flowchart TD\n  A["Soup"] --> B[Beta]\n  linkStyle 0 stroke:#f00',
  },
  {
    change: 'colors the second arrow while I delete the first',
    start: `${CHART}\n  B --> C[Gamma]\n  %% C --> D`,
    mineNow: 'flowchart TD\n  A[Alpha]\n  B[Beta] --> C[Gamma]\n  %% C --> D',
    theirsNow: `${CHART}\n  B --> C[Gamma]\n  linkStyle 1 stroke:#f00\n  %% C --> D`,
    stands: `${CHART}\n  B --> C[Gamma]\n  linkStyle 1 stroke:#f00\n  %% C --> D`,
  },
  {
    change: 'renames a shape beside a colored arrow while I delete another',
    start: `${CHART}\n  B --> C[Gamma]\n  linkStyle 0 stroke:#f00`,
    mineNow: `${CHART}\n  linkStyle 0 stroke:#f00`,
    theirsNow: `${CHART}\n  B --> C[Gamma]\n  linkStyle 0 stroke:#f00`.replace('Alpha', 'Anchor'),
    stands: `${CHART}\n  linkStyle 0 stroke:#f00`.replace('Alpha', 'Anchor'),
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

test.each([
  { more: 'typed no further', name: 'Brook' },
  { more: 'typed on', name: 'Brooklyn' },
])(
  'a name the teammate has seen stays when an older diagram arrives after it and I have $more',
  async ({ name }) => {
    const { docs, mine, theirs, hearTeammate, synchronize, teammateRenames } = await sharedPage();
    const late = windowThatLags(docs);
    renameIn(mine, 'Beta', 'Brook');
    synchronize();
    teammateRenames('Alpha', 'Anchor');
    hearTeammate();
    if (name !== 'Brook') renameIn(mine, 'Brook', name);

    late.addsGammaIn(docs);
    synchronize();
    synchronize();

    const all = `flowchart TD\n  A[Anchor] --> B[${name}]\n  B --> C[Gamma]`;
    expect([chartIn(mine), chartIn(theirs)]).toEqual([all, all]);
  },
);

test.each([
  {
    order: 'the teammate changes my name back',
    edits: [
      ['mine', 'Beta', 'Brook'],
      ['theirs', 'Brook', 'Beta'],
    ],
    stands: 'A[Alpha] --> B[Beta]',
  },
  {
    order: 'the teammate removes the shape that I have renamed',
    edits: [
      ['mine', 'Beta', 'Brook'],
      ['theirs', ' --> B[Brook]', ''],
    ],
    stands: 'A[Alpha]',
  },
  {
    order: 'the teammate gives another name after mine',
    edits: [
      ['mine', 'Beta', 'Brook'],
      ['theirs', 'Brook', 'Bay'],
    ],
    stands: 'A[Alpha] --> B[Bay]',
  },
  {
    order: 'the teammate changes the shape around my name',
    edits: [
      ['mine', 'Beta', 'Brook'],
      ['theirs', 'B[Brook]', 'B(Brook)'],
    ],
    stands: 'A[Alpha] --> B(Brook)',
  },
  {
    order: 'I give a second name after the teammate has changed the first one back',
    edits: [
      ['mine', 'Beta', 'Brook'],
      ['theirs', 'Brook', 'Beta'],
      ['mine', 'Beta', 'Bay'],
    ],
    stands: 'A[Alpha] --> B[Bay]',
  },
  {
    order: 'the teammate changes back one of two names that I have given',
    edits: [
      ['mine', 'Alpha', 'Anchor'],
      ['mine', 'Beta', 'Brook'],
      ['theirs', 'Brook', 'Beta'],
    ],
    stands: 'A[Anchor] --> B[Beta]',
  },
] as const)(
  'when $order, an older diagram that arrives later changes nothing about that',
  async ({ edits, stands }) => {
    const { docs, mine, theirs, synchronize } = await sharedPage();
    const late = windowThatLags(docs);
    for (const [who, from, to] of edits) {
      renameIn(who === 'mine' ? mine : theirs, from, to);
      synchronize();
    }

    late.addsGammaIn(docs);
    synchronize();
    synchronize();

    const all = `flowchart TD\n  ${stands}\n  B --> C[Gamma]`;
    expect([chartIn(mine), chartIn(theirs)]).toEqual([all, all]);
  },
);

test('a name that is changed back while I look at the Markdown does not return with an older diagram', async () => {
  const { docs, mine, theirs, synchronize } = await sharedPage();
  const late = windowThatLags(docs);
  renameIn(mine, 'Beta', 'Brook');
  synchronize();
  setEditorSourceMode(mine, true);
  renameIn(theirs, 'Brook', 'Beta');
  synchronize();
  setEditorSourceMode(mine, false);

  late.addsGammaIn(docs);
  synchronize();
  synchronize();

  const all = `${CHART}\n  B --> C[Gamma]`;
  expect([chartIn(mine), chartIn(theirs)]).toEqual([all, all]);
});

test('a page where nothing was changed leaves an arriving older diagram as it is', async () => {
  const { docs, mine, hearTeammate, teammateRenames } = await sharedPage();
  const late = windowThatLags(docs);
  teammateRenames('Alpha', 'Anchor');
  hearTeammate();

  late.addsGammaIn(docs.slice(0, 1));

  expect(chartIn(mine)).toBe(`${CHART}\n  B --> C[Gamma]`);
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
