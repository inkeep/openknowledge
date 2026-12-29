import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { DocumentEditsContext } from './document-access';
import { EditorContent } from './EditorContent';
import { sharedExtensions } from './extensions/shared';
import { fence } from './mermaid-page.test-helper';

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

async function sharedPage({ canEdit = true } = {}) {
  const docs = [new Y.Doc(), new Y.Doc()] as const;
  const [mine, theirs] = docs.map(
    (document) =>
      new Editor({ extensions: [...sharedExtensions, Collaboration.configure({ document })] }),
  );
  if (!mine || !theirs) throw new Error('Both editors must mount');
  mine.commands.setContent(
    new MarkdownManager({ extensions: sharedExtensions }).parse(`Route notes.\n\n${fence(CHART)}`),
  );
  const synchronize = () => {
    Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1]), 'network');
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]), 'network');
  };
  synchronize();
  const view = renderWithPersonalSettings(
    <DocumentEditsContext value={canEdit}>
      <EditorContent editor={mine} />
    </DocumentEditsContext>,
  );
  onTestFinished(() => {
    view.unmount();
    mine.destroy();
    theirs.destroy();
    for (const doc of docs) doc.destroy();
  });
  await expect.element(page.getByText('Beta', { exact: true })).toBeVisible();
  const teammateRenames = (from: string, to: string) => {
    const pos = fencePosition(theirs);
    const attrs = theirs.state.doc.nodeAt(pos)?.attrs;
    const chart = String(chartIn(theirs)).replace(from, to);
    theirs.view.dispatch(
      theirs.state.tr.setNodeMarkup(pos, undefined, {
        ...attrs,
        props: { ...attrs?.props, chart },
        sourceDirty: true,
      }),
    );
  };
  return { mine, synchronize, teammateRenames };
}

async function renameBetaToBrook(within: Pick<typeof page, 'getByText'>) {
  await userEvent.dblClick(within.getByText('Beta', { exact: true }));
  await expect
    .poll(() => document.querySelector('.mw-canvas [contenteditable="true"]'))
    .toBeTruthy();
  await userEvent.keyboard('Brook{Enter}');
}

test('undo in a fence’s diagram takes back your label and keeps the change a teammate made after it', async () => {
  const { mine, synchronize, teammateRenames } = await sharedPage();
  await renameBetaToBrook(page);
  await expect.poll(() => chartIn(mine)).toBe('flowchart TD\n  A[Alpha] --> B[Brook]');
  synchronize();
  teammateRenames('Alpha', 'Anchor');
  synchronize();
  await expect.element(page.getByText('Anchor', { exact: true })).toBeVisible();

  await userEvent.keyboard('{Control>}z{/Control}');

  await expect.poll(() => chartIn(mine)).toBe('flowchart TD\n  A[Anchor] --> B[Beta]');
});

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
