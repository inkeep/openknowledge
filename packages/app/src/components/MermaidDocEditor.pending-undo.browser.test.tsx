import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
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

const ORIGINAL = 'flowchart TD\n  A[Alpha] --> B[Beta]\n';
const EARLIER_EDIT = 'flowchart TD\n  A[Amber] --> B[Beta]\n';
const LATER_EDIT = 'flowchart TD\n  A[Amber] --> B[Brook]\n';

async function diagramWithAnEarlierEdit() {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, ORIGINAL);
  const awareness = new Awareness(document);
  const provider = { document, awareness, on() {}, off() {} } as unknown as HocuspocusProvider;
  const mounted = renderWithI18n(
    <MermaidDocEditor documentPath="diagram.mmd" provider={provider} isSourceMode={false} />,
  );
  onTestFinished(() => {
    mounted.unmount();
    awareness.destroy();
    document.destroy();
  });
  await expect.element(page.getByText('Alpha', { exact: true })).toBeVisible();
  act(() =>
    document.transact(() => {
      const at = ytext.toString().indexOf('Alpha');
      ytext.delete(at, 'Alpha'.length);
      ytext.insert(at, 'Amber');
    }, MERMAID_DIAGRAM_EDIT_ORIGIN),
  );
  acquireMermaidUndoManager(provider, ytext).stopCapturing();
  await expect.element(page.getByText('Amber', { exact: true })).toBeVisible();
  return ytext;
}

async function submitLabelWhileValidationIsHeld() {
  await userEvent.dblClick(page.getByText('Beta', { exact: true }));
  await expect.poll(() => document.querySelector('[contenteditable="true"]')).not.toBeNull();
  const held = Promise.withResolvers<void>();
  validation = held.promise;
  onTestFinished(() => {
    held.resolve();
    validation = undefined;
  });
  const before = validating;
  await userEvent.keyboard('Brook');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => validating).toBeGreaterThan(before);
  return held;
}

test.each([
  ['on the diagram', () => {}],
  [
    'elsewhere on the page',
    () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
  ],
])(
  'undo pressed %s while a label is being checked takes back that label, not the edit before it',
  async (_where, moveFocus) => {
    const ytext = await diagramWithAnEarlierEdit();
    const { resolve } = await submitLabelWhileValidationIsHeld();
    const seen: string[] = [];
    ytext.observe(() => seen.push(ytext.toString()));

    act(moveFocus);
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(seen).toEqual([]);
    resolve();

    await expect.poll(() => seen).toEqual([LATER_EDIT, EARLIER_EDIT]);
    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    await expect.poll(() => ytext.toString()).toBe(LATER_EDIT);
  },
);

test('undo pressed while a label is being checked changes nothing when the check refuses the label', async () => {
  const ytext = await diagramWithAnEarlierEdit();
  const { reject } = await submitLabelWhileValidationIsHeld();

  await userEvent.keyboard('{Control>}z{/Control}');
  reject(new Error('Parse error on line 2'));

  await expect
    .poll(() => document.querySelector('.mw-action-status')?.textContent)
    .toContain('Cannot apply this edit safely');
  expect(ytext.toString()).toBe(EARLIER_EDIT);
});

test('undo pressed beside the diagram waits until the open label is closed', async () => {
  const ytext = await diagramWithAnEarlierEdit();
  const openLabel = () => document.querySelector<HTMLElement>('[contenteditable="true"]');
  await userEvent.dblClick(page.getByText('Beta', { exact: true }));
  await expect.poll(openLabel).not.toBeNull();
  const beside = document.createElement('button');
  document.body.append(beside);
  onTestFinished(() => beside.remove());

  act(() => beside.focus());
  expect(openLabel()).not.toBeNull();
  await userEvent.keyboard('{Control>}z{/Control}');
  act(() => openLabel()?.focus());
  await userEvent.keyboard('{Escape}');
  await expect.poll(openLabel).toBeNull();
  expect(ytext.toString()).toBe(EARLIER_EDIT);

  await userEvent.keyboard('{Control>}z{/Control}');
  await expect.poll(() => ytext.toString()).toBe(ORIGINAL);
});

test('a label checked just as a teammate renames another shape is saved beside that rename', async () => {
  const ytext = await diagramWithAnEarlierEdit();
  const { resolve } = await submitLabelWhileValidationIsHeld();

  const at = ytext.toString().indexOf('Amber');
  ytext.doc?.transact(() => {
    ytext.delete(at, 'Amber'.length);
    ytext.insert(at, 'Anchor');
  }, 'teammate');
  resolve();

  await expect.poll(() => ytext.toString()).toBe('flowchart TD\n  A[Anchor] --> B[Brook]\n');
});
