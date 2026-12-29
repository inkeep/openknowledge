import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act } from '@testing-library/react';
import type { MermaidCanvasView } from '@visimer/dom';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { pageTab } from '@/editor/extensions/property-page.test-helper';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  acquireMermaidUndoManager,
  MERMAID_DIAGRAM_EDIT_ORIGIN,
  MermaidDocEditor,
} from './MermaidDocEditor';

let validation: Promise<void> | undefined;
let validating = 0;

vi.mock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  return {
    ...actual,
    loadMermaid: async (doc: Document) => {
      const mermaid = await actual.loadMermaid(doc);
      return {
        initialize: mermaid.initialize,
        render: mermaid.render,
        parse: async (...args: Parameters<typeof mermaid.parse>) => {
          validating += 1;
          await validation;
          return mermaid.parse(...args);
        },
      };
    },
  };
});

let canvas: MermaidCanvasView | undefined;

vi.mock('@visimer/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@visimer/dom')>();
  return {
    ...actual,
    MermaidCanvasView: class extends actual.MermaidCanvasView {
      constructor(options: ConstructorParameters<typeof actual.MermaidCanvasView>[0]) {
        super(options);
        canvas = this;
      }
    },
  };
});

const ORIGINAL = 'flowchart TD\r\n  A[Harbor] --> B[Road]\r\n';
const WITHOUT_ROAD = 'flowchart TD\r\n  A[Harbor]\r\n';

async function leaveWhileADeleteIsChecked(beforeLeaving = async () => {}) {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, ORIGINAL.replace('Harbor', 'Haven'));
  const awareness = new Awareness(document);
  const provider = { document, awareness, on() {}, off() {} } as unknown as HocuspocusProvider;
  const tab = pageTab('diagram.mmd');
  const mounted = renderWithI18n(
    <tab.PageTab>
      <MermaidDocEditor documentPath="diagram.mmd" provider={provider} isSourceMode={false} />
    </tab.PageTab>,
  );
  const held = Promise.withResolvers<void>();
  onTestFinished(() => {
    held.resolve();
    validation = undefined;
    mounted.unmount();
    awareness.destroy();
    document.destroy();
  });
  await expect.element(page.getByRole('button', { name: 'Zoom in' })).toBeEnabled();
  act(() =>
    document.transact(() => {
      const at = ORIGINAL.indexOf('Harbor');
      ytext.delete(at, 'Haven'.length);
      ytext.insert(at, 'Harbor');
    }, MERMAID_DIAGRAM_EDIT_ORIGIN),
  );
  acquireMermaidUndoManager(provider, ytext).stopCapturing();
  await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
  await userEvent.click(page.getByText('Road', { exact: true }));
  await expect.element(page.getByTitle(/^Duplicate/)).toBeVisible();
  validation = held.promise;
  const before = validating;
  await userEvent.keyboard('{Delete}');
  await expect.poll(() => validating).toBeGreaterThan(before);
  await beforeLeaving();
  tab.leave();
  expect(ytext.toString()).toBe(ORIGINAL);
  const finishCheck = async () => {
    held.resolve();
    expect(await canvas?.whenWritesSettle()).toBe(true);
  };
  return { ytext, tab, finishCheck };
}

test('a change to a diagram file still being checked is saved when its tab is left', async () => {
  const { ytext, tab, finishCheck } = await leaveWhileADeleteIsChecked();
  await finishCheck();
  expect(ytext.toString()).toBe(WITHOUT_ROAD);
  tab.comeBack();
  await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Road', { exact: true })).not.toBeInTheDocument();
});

test('a delete checked after its tab was left keeps the connection someone else drew meanwhile', async () => {
  const { ytext, tab, finishCheck } = await leaveWhileADeleteIsChecked();
  const at = ORIGINAL.indexOf('B[Road]');
  ytext.delete(at, 'B[Road]'.length);
  ytext.insert(at, 'D[Dock]');
  const theirs = ytext.toString();
  await finishCheck();
  tab.comeBack();
  await expect.element(page.getByText('Dock', { exact: true })).toBeVisible();
  expect(ytext.toString()).toBe(theirs);
});

test('a change checked after its tab was left is not written once the file is view only', async () => {
  const { ytext, tab, finishCheck } = await leaveWhileADeleteIsChecked();
  onTestFinished(() => act(() => setBrowserBrainEntryAccess(null)));
  act(() => setBrowserBrainEntryAccess({ canEdit: false, canComment: false }));
  await finishCheck();
  tab.comeBack();
  await expect.element(page.getByText('Road', { exact: true })).toBeVisible();
  expect(ytext.toString()).toBe(ORIGINAL);
});

test('undo pressed before leaving does not take back an earlier edit when the late change is dropped', async () => {
  const { ytext, finishCheck } = await leaveWhileADeleteIsChecked(() =>
    userEvent.keyboard('{Control>}z{/Control}'),
  );
  ytext.insert(ytext.length, '  C[Dock]\r\n');
  const theirs = ytext.toString();
  await finishCheck();
  await new Promise((resolve) => setTimeout(resolve));
  expect(ytext.toString()).toBe(theirs);
});

test('undo pressed before leaving takes back the late change once it is saved', async () => {
  const { ytext, finishCheck } = await leaveWhileADeleteIsChecked(() =>
    userEvent.keyboard('{Control>}z{/Control}'),
  );
  const seen: string[] = [];
  ytext.observe(() => seen.push(ytext.toString()));
  await finishCheck();
  await expect.poll(() => seen).toEqual([WITHOUT_ROAD, ORIGINAL]);
});
