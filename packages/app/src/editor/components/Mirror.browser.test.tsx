import type { HocuspocusProvider } from '@hocuspocus/provider';
import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import { Activity, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListContextBridge } from '@/components/PageListContext';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import { openPropertyPage } from '../extensions/property-page.test-helper';
import { disposeLiveDocPool } from './live-doc-pool.ts';
import { Mirror } from './Mirror.tsx';
import { MirrorSource } from './MirrorSource.tsx';

let session: CollaborationSession;
let opened: Map<string, HocuspocusProvider>;

beforeEach(() => {
  opened = new Map();
  session = new CollaborationSession('ws://127.0.0.1:1/collab', new CollaborationLifecycle());
  vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
  const createProvider = session.createProvider.bind(session);
  vi.spyOn(session, 'createProvider').mockImplementation((configuration) => {
    const provider = createProvider(configuration);
    opened.set(configuration.name, provider);
    return provider;
  });
});

afterEach(() => {
  cleanup();
  disposeLiveDocPool();
  session.dispose();
  vi.restoreAllMocks();
});

const inSession = (children: ReactNode) => (
  <CollaborationSessionContext value={session}>{children}</CollaborationSessionContext>
);

function sourceOf(documentPath: string): HocuspocusProvider {
  const provider = opened.get(documentPath);
  if (provider === undefined) throw new Error(`${documentPath} was not opened`);
  return provider;
}

function sourceHolds(documentPath: string, markdown: string): void {
  const provider = sourceOf(documentPath);
  const text = provider.document.getText('source');
  act(() => {
    provider.document.transact(() => {
      text.delete(0, text.length);
      text.insert(0, markdown);
    });
    provider.synced = true;
  });
}

const block = (name: string, body: string) =>
  `<MirrorSource name="${name}">\n\n${body}\n\n</MirrorSource>\n`;

test('a Mirror shows its source, also when Src leaves out the extension of the page, or a notice, and typing into either leaves it as written', async () => {
  const pageList = pageListDouble({ pages: createTargetNamespace('document', ['status.md']) });
  openPropertyPage(
    'page.md',
    'Release notes.\n\n<Mirror src="status" name="release" />\n\n<Mirror src="status.md" name="gone" />\n',
    (editorContent) => (
      <PageListContextBridge value={pageList} listedFilenames={undefined}>
        {inSession(editorContent)}
      </PageListContextBridge>
    ),
  );
  await vi.waitFor(() => sourceOf('status.md'));
  sourceHolds('status.md', block('release', 'Ready for review'));

  for (const shown of ['Ready for review', 'Mirror name not found.']) {
    const copy = page.getByText(shown, { exact: true });
    await expect.element(copy).toBeVisible();
    await userEvent.click(copy);
    await userEvent.keyboard(' TYPED');
    await expect.element(copy).toBeVisible();
  }
});

test('a Mirror keeps its media and their settings while its page is hidden and its source loads again, and never shows an old block for a new source', async () => {
  const picture = new URL(realShotUrl, location.href).href;
  const clip = `Release clip\n\n<video src="/clip.mp4" />\n\n<img src="${picture}" alt="Release picture" referrerpolicy="no-referrer" />`;
  const shown = (mode: 'visible' | 'hidden', src = 'notes/clips.md') =>
    inSession(
      <Activity mode={mode}>
        <Mirror src={src} name={42} />
        <Mirror src="notes/clips.md" name="note" />
      </Activity>,
    );
  const view = renderWithI18n(shown('visible'));
  sourceHolds('notes/clips.md', `${block('42', clip)}\n${block('note', 'First words')}`);
  await expect.element(page.getByText('Release clip')).toBeVisible();
  const video = view.container.querySelector('video');
  expect(video).not.toBeNull();
  await expect
    .element(page.getByRole('img', { name: 'Release picture' }))
    .toHaveAttribute('referrerpolicy', 'no-referrer');

  act(() => {
    sourceOf('notes/clips.md').synced = false;
    sourceOf('notes/clips.md').synced = true;
  });
  view.rerender(shown('hidden'));
  view.rerender(shown('visible'));
  await expect.element(page.getByText('Release clip')).toBeVisible();
  sourceHolds('notes/clips.md', `${block('42', clip)}\n${block('note', 'Changed words')}`);
  await expect.element(page.getByText('Changed words')).toBeVisible();
  expect(view.container.querySelector('video')).toBe(video);

  view.rerender(shown('visible', 'notes/other.md'));
  await expect.element(page.getByText(/^Mirror loading/)).toBeVisible();
  expect(view.container.querySelector('video')).toBeNull();
});

test('a Mirror Source whose name has no value is labelled as unnamed', async () => {
  renderWithI18n(<MirrorSource name={true}>Body</MirrorSource>);

  await expect.element(page.getByText('(no name)')).toBeInTheDocument();
  await expect.element(page.getByText('Body')).toBeVisible();
});
