import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as Y from 'yjs';
import type { CollaborationSession } from '@/lib/collaboration-session';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const live = vi.hoisted(() => {
  class FakeProvider {
    static instances: FakeProvider[] = [];
    readonly name: string;
    readonly document: Y.Doc;
    readonly awareness = null;
    private readonly listeners = new Map<string, (() => void)[]>();

    constructor(configuration: { name: string; document: Y.Doc }) {
      this.name = configuration.name;
      this.document = configuration.document;
      FakeProvider.instances.push(this);
    }

    on(event: string, listener: () => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }

    emitSynced() {
      for (const listener of this.listeners.get('synced') ?? []) listener();
    }

    destroy() {}
  }
  const session = { id: 'capacity-session' } as unknown as CollaborationSession;
  return { FakeProvider, session };
});

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => live.session,
}));
vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (configuration: { name: string; document: Y.Doc }) =>
    new live.FakeProvider(configuration),
  manageCollaborationProvider: () => ({ suspended: false, dispose: () => {} }),
}));
vi.mock('@excalidraw/excalidraw', () => ({
  exportToSvg: async () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '640');
    svg.setAttribute('height', '480');
    return svg;
  },
  restoreElements: (elements: unknown) => elements ?? [],
  restoreAppState: () => ({}),
}));

const { acquireLiveDocProvider, disposeLiveDocPool, LIVE_DOC_POOL_MAX, releaseLiveDocProvider } =
  await import('./live-doc-pool.ts');
const { ExcalidrawEmbed } = await import('./ExcalidrawEmbed');
const { Mirror } = await import('./Mirror');
const { JsxComponentHostProvider } = await import('./jsx-host-context');
const { DocumentEditsContext } = await import('../document-access');

const BOARD_SCENE = JSON.stringify({ type: 'excalidraw', elements: [{ id: 'a' }], appState: {} });
const MIRROR_SOURCE = '<MirrorSource name="status">\n\nShipping on Friday.\n\n</MirrorSource>\n';

const POOL_LIMIT_SENTENCE = `Across your open documents, boards and mirrors can load from up to ${LIVE_DOC_POOL_MAX} different files.`;

function inDocument(editable: boolean, children: ReactNode) {
  const editor = new Editor({ extensions: sharedExtensions, editable, content: '<p>Notes</p>' });
  onTestFinished(() => editor.destroy());
  return (
    <JsxComponentHostProvider
      value={{
        editor,
        getPos: () => 0,
        addChild: null,
        updateTextProp: null,
        updateTextPropFrom: null,
        openProperties: null,
        trackChild: null,
      }}
    >
      {children}
    </JsxComponentHostProvider>
  );
}

function fillTheLiveReferencePool(): string[] {
  const others = Array.from({ length: LIVE_DOC_POOL_MAX }, (_, index) => `other/doc-${index}`);
  for (const documentPath of others) {
    const acquired = acquireLiveDocProvider(documentPath, live.session);
    if (!acquired.ok) throw new Error(`the pool refused ${documentPath} while filling it`);
  }
  return others;
}

async function providerFor(documentPath: (name: string) => boolean) {
  return await vi.waitUntil(() => live.FakeProvider.instances.find((p) => documentPath(p.name)));
}

function deliver(provider: InstanceType<typeof live.FakeProvider>, text: string) {
  act(() => {
    provider.document.getText('source').insert(0, text);
    provider.emitSynced();
  });
}

beforeEach(() => {
  live.FakeProvider.instances = [];
});

afterEach(() => {
  disposeLiveDocPool();
});

const CLOSE_OR_REMOVE =
  'Close other documents that show them, or remove some from this document, then try again.';
const CLOSE_ONLY = 'Close other documents that show them, then try again.';

test('a board and a mirror refused while too many are showing say so, and load once others close and the reader tries again', async () => {
  const others = fillTheLiveReferencePool();
  renderWithI18n(
    inDocument(
      true,
      <>
        <ExcalidrawEmbed src="/plans/flow.excalidraw" title="Flow board" />
        <Mirror src="plans/status" name="status" />
      </>,
    ),
  );
  const tryAgain = page.getByRole('button', { name: 'Try again' });
  await expect.element(tryAgain).toHaveLength(2);
  await expect
    .element(page.getByRole('alert'))
    .toMatchTextContent('Too many boards and mirrors are showing at once.');
  await expect.element(page.getByText(POOL_LIMIT_SENTENCE, { exact: false })).toHaveLength(2);
  await expect.element(page.getByText(CLOSE_OR_REMOVE, { exact: false })).toHaveLength(2);
  expect(page.getByText('could not be reached', { exact: false }).query()).toBeNull();
  expect(live.FakeProvider.instances.some(({ name }) => name.startsWith('plans/'))).toBe(false);

  releaseLiveDocProvider(others[0] ?? '', live.session);
  await userEvent.click(tryAgain.first());
  deliver(await providerFor((name) => name.endsWith('flow.excalidraw')), BOARD_SCENE);
  await expect.element(page.getByRole('img', { name: 'Flow board' })).toBeVisible();
  await expect.element(tryAgain).toHaveLength(1);

  releaseLiveDocProvider(others[1] ?? '', live.session);
  await userEvent.click(tryAgain);
  deliver(await providerFor((name) => name === 'plans/status'), MIRROR_SOURCE);
  await expect.element(page.getByText('Shipping on Friday.')).toBeVisible();
  await expect.element(tryAgain).toHaveLength(0);
});

test('a mirror without a name asks for the name and takes a place only while it has one', async () => {
  const others = fillTheLiveReferencePool();
  const statusProviders = () =>
    live.FakeProvider.instances.filter((p) => p.name === 'plans/status');
  const view = renderWithI18n(<Mirror src="plans/status" />);
  const askForName = page.getByText('No Mirror Source name selected for plans/status');
  await expect.element(askForName).toBeVisible();

  releaseLiveDocProvider(others[0] ?? '', live.session);
  view.rerender(<Mirror src="plans/status" name="status" />);
  deliver(await providerFor((name) => name === 'plans/status'), MIRROR_SOURCE);
  await expect.element(page.getByText('Shipping on Friday.')).toBeVisible();

  view.rerender(<Mirror src="plans/status" name="roadmap" />);
  await expect.element(page.getByText('Mirror name not found.')).toBeVisible();
  expect(statusProviders()).toHaveLength(1);

  view.rerender(<Mirror src="plans/status" />);
  await expect.element(askForName).toBeVisible();
  expect(acquireLiveDocProvider('other/next', live.session).ok).toBe(true);
});

test('only a reader who can edit the document is told to remove some from it', async () => {
  fillTheLiveReferencePool();
  renderWithI18n(
    <>
      {inDocument(
        false,
        <>
          <ExcalidrawEmbed src="/plans/flow.excalidraw" title="Flow board" />
          <Mirror src="plans/status" name="status" />
        </>,
      )}
      <DocumentEditsContext value={true}>
        <Mirror src="plans/budget" name="budget" />
      </DocumentEditsContext>
      <ExcalidrawEmbed src="/plans/org.excalidraw" title="Board outside any editor" />
    </>,
  );

  await expect.element(page.getByRole('button', { name: 'Try again' })).toHaveLength(4);
  await expect.element(page.getByText(CLOSE_ONLY, { exact: false })).toHaveLength(3);
  await expect.element(page.getByText(CLOSE_OR_REMOVE, { exact: false })).toHaveLength(1);
});
