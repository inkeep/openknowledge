import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { createDecoder, readVarString } from 'lib0/decoding';
import { assert, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { appendToParagraph, applyRemoteChange } from '@/editor/pattern-d-provider.test-helper';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { openBrainWindow } from './brain-window.test-helper';

function pageText(text: string) {
  return page.getByRole('main').getByText(text);
}

function holdAnswersAbout(documentPath: string): () => void {
  const receive = FakeCollabSocket.prototype.receive;
  const held: Array<() => void> = [];
  const spy = vi.spyOn(FakeCollabSocket.prototype, 'receive').mockImplementation(function (
    this: FakeCollabSocket,
    data,
  ) {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    if (bytes instanceof Uint8Array && readVarString(createDecoder(bytes)).startsWith(documentPath))
      held.push(() => receive.call(this, data));
    else receive.call(this, data);
  });
  return () => {
    spy.mockRestore();
    expect(held.length, `answers held about ${documentPath}`).toBeGreaterThan(0);
    for (const deliver of held) deliver();
  };
}

test('the page clicked last stays on screen, and one whose editor missed a change opens again with it', async () => {
  await openBrainWindow({
    viewport: { width: 1200, height: 800 },
    documents: ['slow.md', 'quick.md'],
    documentText: (path) => `The words of ${path}`,
  });
  const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
  const release = holdAnswersAbout('slow.md');

  await row('slow.md').click();
  await row('quick.md').click();
  await expect.element(pageText('The words of quick.md')).toBeVisible();
  release();
  await expect
    .poll(() => window.__providerPool?.entries.get('slow.md')?.provider.isSynced)
    .toBe(true);

  await expect.element(pageText('The words of quick.md')).toBeVisible();
  await expect.element(pageText('The words of slow.md')).not.toBeInTheDocument();
  await expect.element(row('quick.md')).toHaveAttribute('aria-selected', 'true');
  await expect.element(row('slow.md')).toHaveAttribute('aria-selected', 'false');

  const provider = window.__activeProvider;
  const view = window.__activeEditor?.view;
  assert(provider && view);
  const dispatch = view.dispatch.bind(view);
  vi.spyOn(view, 'dispatch').mockImplementation((transaction) => {
    if (transaction.getMeta(ySyncPluginKey) === undefined) dispatch(transaction);
  });
  applyRemoteChange(provider.document, (remote) =>
    appendToParagraph(remote.getXmlFragment('default'), 0, ', fixed by an agent'),
  );

  const fixed = pageText('The words of quick.md, fixed by an agent');
  await expect.element(fixed).toBeVisible();
  expect(window.__activeEditor?.view, 'the page has a new editor').not.toBe(view);
  await userEvent.click(fixed);
  await userEvent.keyboard('{End} and by me');
  await expect
    .element(pageText('The words of quick.md, fixed by an agent and by me'))
    .toBeVisible();
  expect(window.__activeProvider?.document.getXmlFragment('default').toString()).toBe(
    '<paragraph>The words of quick.md, fixed by an agent and by me</paragraph>',
  );
});
