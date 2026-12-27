import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListContextBridge, PageListProvider } from '@/components/PageListContext';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { assetItem, documentItem, filePageAnswer } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { openPropertyPage } from '../extensions/property-page.test-helper';
import { getDescriptor } from '../registry/index.ts';
import { disposeLiveDocPool } from './live-doc-pool.ts';
import { PropPanel } from './PropPanel.tsx';

let session: CollaborationSession;
let opened: Map<string, HocuspocusProvider>;
let answerFiles: () => Response | Promise<Response>;
let answerSearch: () => Response;
let answerContent: (path: string | null) => Response | Promise<Response>;

function brainHolds(...files: readonly FileEntry[]): void {
  answerFiles = () => filePageAnswer(files);
}

function searchFinds(...paths: readonly string[]): void {
  answerSearch = () =>
    Response.json({
      items: paths.map((path) => ({ kind: 'document', path, title: path, snippet: null })),
    });
}

beforeEach(() => {
  retryReadsAtOnce();
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  brainHolds();
  searchFinds();
  stubApiRoutes({
    '/v1/brains/local/files': () => answerFiles(),
    '/v1/brains/local/search': () => answerSearch(),
    '/v1/brains/local/documents/content': (url) => answerContent(url.searchParams.get('path')),
  });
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
  queryClient.clear();
  __resetPageListCacheForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function sourceArrives(documentPath: string, markdown: string): Promise<void> {
  const provider = await vi.waitFor(() => {
    const found = opened.get(documentPath);
    if (found === undefined) throw new Error(`${documentPath} was not opened`);
    return found;
  });
  act(() => {
    provider.document.getText('source').insert(0, markdown);
    provider.synced = true;
  });
}

function sources(entries: Readonly<Record<string, string>>): string {
  return `${Object.entries(entries)
    .map(([name, text]) => `<MirrorSource name="${name}">\n\n${text}\n\n</MirrorSource>`)
    .join('\n\n')}\n`;
}

const PLANS = sources({
  plans: 'Starter is free. Team is $8 per seat.',
  faq: 'Can I switch plans?',
});

type Values = Readonly<Record<string, unknown>>;

function Properties({ component, written }: { component: string; written: Values }) {
  const [values, setValues] = useState(written);
  return (
    <PropPanel
      descriptor={getDescriptor(component)}
      values={values}
      onChange={(name, value) => setValues((before) => ({ ...before, [name]: value }))}
    />
  );
}

const inBrain = (children: ReactNode) => (
  <CollaborationSessionContext value={session}>
    <PageListProvider>{children}</PageListProvider>
  </CollaborationSessionContext>
);

function showProperties(component: string, written: Values): void {
  renderWithI18n(inBrain(<Properties component={component} written={written} />));
}

const field = (name: string) => page.getByRole('combobox', { name });
const offered = (name: string | RegExp) => page.getByRole('option', { name });
const offers = () =>
  page
    .getByRole('option')
    .elements()
    .map((row) => row.textContent);

async function leaveWith(name: string, text: string): Promise<void> {
  await userEvent.fill(field(name), text);
  await userEvent.keyboard('{Tab}');
}

test('Src of a board lists every board and no other file, whatever it is set to', async () => {
  const boards = Array.from(
    { length: 12 },
    (_, n) => `plans/board-${String(n + 1).padStart(2, '0')}.excalidraw`,
  );
  brainHolds(
    ...boards.map((path) => documentItem(path)),
    documentItem('plans/notes.md'),
    assetItem('plans/photo.png'),
  );
  showProperties('Excalidraw', { src: '/plans/board-01.excalidraw' });

  await userEvent.click(field('Src'));
  await expect.poll(offers).toEqual(boards.map((path) => `${path.replace('plans/', '')}${path}`));
  await userEvent.click(offered(/^board-12/));

  await expect.element(field('Src')).toHaveValue('/plans/board-12.excalidraw');
});

test('Src of an image shows a direction character of a file name as an escape and still names that file', async () => {
  brainHolds(assetItem('re\u202efused.png', { contentType: 'image/png', assetClass: 'png' }));
  showProperties('img', { src: '' });

  await userEvent.click(field('Src'));
  await expect.poll(offers).toEqual(['re\\u202efused.png']);
  await userEvent.click(page.getByRole('option'));

  await expect.element(field('Src')).toHaveValue('/re\u202efused.png');
});

test('Src of a File lists attachments and text files, not pages or boards', async () => {
  brainHolds(
    documentItem('note.md'),
    documentItem('board.excalidraw'),
    documentItem('data.csv'),
    assetItem('archive.zip'),
  );
  showProperties('File', { src: '' });

  await userEvent.click(field('Src'));
  await expect.poll(offers).toEqual(['archive.zip', 'data.csv']);
  await userEvent.click(offered('data.csv'));

  await expect.element(field('Src')).toHaveValue('/data.csv');
});

test('Target of a ![[file]] takes a listed file, picked or typed, and refuses any other text', async () => {
  brainHolds(
    documentItem('board.excalidraw'),
    documentItem('first.csv'),
    documentItem('second.csv'),
    assetItem('zipped.zip'),
  );
  showProperties('WikiEmbedFile', { src: '/first.csv', target: 'first.csv' });

  await userEvent.click(field('Target'));
  await expect.poll(offers).toEqual(['first.csv', 'second.csv', 'zipped.zip']);
  await userEvent.click(offered('second.csv'));
  await expect.element(field('Target')).toHaveValue('second.csv');

  await leaveWith('Target', 'no such file');
  await expect.element(field('Target')).toHaveValue('second.csv');
  await leaveWith('Target', '/first.csv');
  await expect.element(field('Target')).toHaveValue('first.csv');
});

test('Src of a Mirror lists the pages the search found a source on, and takes any page typed in full', async () => {
  brainHolds(
    documentItem('board.excalidraw'),
    documentItem('guide.md', { title: 'Guide' }),
    documentItem('guide-v2.md', { title: 'Guide v2' }),
    documentItem('notes.md', { title: 'Notes' }),
    documentItem('notes.md.md', { title: 'Copy' }),
    documentItem('team/handbook.mdx', { title: 'Handbook' }),
  );
  searchFinds('board.excalidraw', 'guide-v2.md', 'notes.md.md', 'team/handbook.mdx');
  showProperties('Mirror', { src: '' });

  await userEvent.click(field('Src'));
  await expect
    .poll(offers)
    .toEqual(['Guide v2guide-v2.md', 'Copynotes.md.md', 'Handbookteam/handbook.mdx']);
  await userEvent.fill(field('Src'), 'team/hand');
  await expect.poll(offers).toEqual(['Handbookteam/handbook.mdx']);
  await userEvent.click(page.getByRole('option'));
  await expect.element(field('Src')).toHaveValue('team/handbook.mdx');

  await userEvent.fill(field('Src'), 'guide');
  await expect.poll(offers).toEqual(['Guideguide.md', 'Guide v2guide-v2.md']);
  await userEvent.keyboard('{Enter}');
  await expect.element(field('Src')).toHaveValue('guide.md');

  await leaveWith('Src', '/guide-v2.md');
  await expect.element(field('Src')).toHaveValue('guide-v2.md');
  await leaveWith('Src', 'no such page');
  await expect.element(field('Src')).toHaveValue('guide-v2.md');
});

const SEARCHED_AGAIN_MS = 30_000;

test('Src of a Mirror lists every page while that search fails, and only the found ones again after it', async () => {
  makeTimeSkippable();
  brainHolds(documentItem('notes.md'), documentItem('pricing.md'));
  showProperties('Mirror', { src: '' });
  await userEvent.click(field('Src'));
  await expect.element(page.getByText('No page has a Mirror Source block.').first()).toBeVisible();

  answerSearch = () => Response.json({ message: 'The search is down.' }, { status: 500 });
  await advanceTime(SEARCHED_AGAIN_MS);
  await expect.poll(offers).toEqual(['notesnotes.md', 'pricingpricing.md']);

  searchFinds('pricing.md');
  await advanceTime(SEARCHED_AGAIN_MS);
  await expect.poll(offers).toEqual(['pricingpricing.md']);
});

test('Name of a Mirror lists the sources of its page by name or text, and takes only their names', async () => {
  brainHolds(documentItem('42.md'));
  showProperties('Mirror', { src: 42, name: true });
  await expect.element(field('Name')).toHaveValue('');
  await sourceArrives('42.md', `${PLANS}\n${sources({ ' faq ': 'One hundred pages.' })}`);

  await userEvent.click(field('Name'));
  await expect
    .poll(offers)
    .toEqual([
      'plansStarter is free. Team is $8 per seat.',
      'faqCan I switch plans?',
      ' faq One hundred pages.',
    ]);
  await userEvent.fill(field('Name'), 'seat');
  await expect.poll(offers).toEqual(['plansStarter is free. Team is $8 per seat.']);
  await userEvent.click(page.getByRole('option'));
  await expect.element(field('Name')).toHaveValue('plans');

  for (const [typed, taken] of [
    ['requests', 'plans'],
    ['  plans ', 'plans'],
    ['faq', 'faq'],
    [' faq ', ' faq '],
    ['faq ', 'faq'],
    ['', ''],
  ]) {
    await leaveWith('Name', typed);
    await expect.element(field('Name')).toHaveValue(taken);
  }
});

test('Name of a Mirror takes no unverified text while the page it mirrors loads, and offers to open a page without sources', async () => {
  brainHolds(documentItem('pricing.md'), documentItem('plain.md'));
  showProperties('Mirror', { src: 'pricing.md', name: 'plans' });
  const loading = page.getByText('Loading Mirror Source names…').first();
  const arrow = page.getByRole('button', { name: 'Mirror source names' });
  await userEvent.click(arrow);
  await expect.element(loading).toBeVisible();
  await leaveWith('Name', 'faq');
  await expect.element(field('Name')).toHaveValue('plans');

  await sourceArrives('pricing.md', PLANS);
  await leaveWith('Name', 'faq');
  await expect.element(field('Name')).toHaveValue('faq');

  await leaveWith('Src', 'plain.md');
  await userEvent.click(field('Name'));
  await expect.element(loading).toBeVisible();
  await sourceArrives('plain.md', 'Nothing to mirror here.\n');
  await expect
    .element(page.getByRole('status').filter({ hasText: 'No Mirror Source blocks in plain.md' }))
    .toBeVisible();
  await expect.element(loading).not.toBeInTheDocument();
  await expect.element(arrow).not.toBeInTheDocument();
  await leaveWith('Name', 'limits');
  await expect.element(field('Name')).toHaveValue('faq');
  await expect
    .element(page.getByRole('link', { name: 'Open page' }))
    .toHaveAttribute('href', '#/plain.md');
});

test('Name of a Mirror waits for the page list only when its Src may still be on it', async () => {
  const listed = Promise.withResolvers<Response>();
  answerFiles = () => listed.promise;
  showProperties('Mirror', { src: '', name: 'plans' });
  await leaveWith('Name', 'faq');
  await expect.element(field('Name')).toHaveValue('faq');
  cleanup();

  const savedBefore = pageListDouble({
    pages: new Set(['notes.md']),
    loading: true,
    listed: true,
    savedListing: true,
  });
  renderWithI18n(
    <CollaborationSessionContext value={session}>
      <PageListContextBridge value={savedBefore} listedFilenames={undefined}>
        <Properties component="Mirror" written={{ src: 'pricing.md', name: 'plans' }} />
      </PageListContextBridge>
    </CollaborationSessionContext>,
  );
  await leaveWith('Name', 'faq');
  await expect.element(field('Name')).toHaveValue('plans');
  cleanup();

  showProperties('Mirror', { src: 'pricing.md', name: 'plans' });
  await leaveWith('Name', 'faq');
  await expect.element(field('Name')).toHaveValue('plans');
  await leaveWith('Name', '');
  await expect.element(field('Name')).toHaveValue('');

  listed.resolve(filePageAnswer([documentItem('pricing.md')]));
  await sourceArrives('pricing.md', PLANS);
  await leaveWith('Name', 'unlisted');
  await expect.element(field('Name')).toHaveValue('');
});

test('Name of a Mirror takes typed text when the page list cannot load', async () => {
  answerFiles = () => Response.json({ message: 'The list is down.' }, { status: 500 });
  const logged = vi.spyOn(console, 'error');
  showProperties('Mirror', { src: 'pricing.md', name: 'plans' });
  await vi.waitFor(() =>
    expect(logged.mock.calls.flat().join(' ')).toContain('[PageListContext] Failed to load pages'),
  );

  await leaveWith('Name', 'faq');

  await expect.element(field('Name')).toHaveValue('faq');
});

test('an empty Mermaid block copies the diagram of a file, and names a file it cannot read as the list shows it', async () => {
  brainHolds(documentItem('notes.md'), documentItem('flow.mmd'), documentItem('re\u202eview.mmd'));
  const asked: (string | null)[] = [];
  answerContent = (path) => {
    asked.push(path);
    if (path !== 'flow.mmd') throw new TypeError('Failed to fetch');
    return Response.json({ path, content: 'graph LR\n  Draft-->Review\n', etag: '"1"' });
  };
  const { saved } = openPropertyPage('page.md', 'Before\n\n```mermaid\n```\n', inBrain);
  await userEvent.click(page.getByRole('button', { name: 'Add a Mermaid diagram' }));

  await userEvent.click(field('Copy from a file'));
  await expect.poll(offers).toEqual(['flow.mmd', 're\\u202eview.mmd']);
  await userEvent.click(offered(/^re/));
  await expect.element(page.getByText("Couldn't read re\\u202eview.mmd. Try again.")).toBeVisible();

  await userEvent.click(field('Copy from a file'));
  await userEvent.click(offered('flow.mmd'));
  await expect.element(page.getByText('Draft-->Review')).toBeVisible();
  await userEvent.click(field('Copy from a file'));
  await expect.poll(offers).toContain('flow.mmd');
  await userEvent.keyboard('{Escape}');
  await expect.poll(offers).toEqual([]);
  await expect.element(field('Copy from a file')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await userEvent.click(page.getByRole('button', { name: 'Keep editing' }));
  await expect.element(field('Copy from a file')).toHaveFocus();
  await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
  await expect.poll(saved).toBe('Before\n\n```mermaid\ngraph LR\n  Draft-->Review\n```\n');
  expect(asked).toEqual(['re\u202eview.mmd', 'flow.mmd']);
});

test('a label being typed in the diagram counts as unsaved text, and Escape in it leaves only the label', async () => {
  openPropertyPage(
    'page.md',
    'Before\n\n```mermaid\nsequenceDiagram\n  Alice->>Bob: Hello\n```\n',
    inBrain,
  );
  await userEvent.click(page.getByRole('button', { name: 'Edit Mermaid source' }), { force: true });
  const preview = page.getByTestId('ok-code-preview-edit-modal-preview');
  const message = preview.getByText('Hello', { exact: true });
  const question = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
  const isInLabel = () =>
    document.activeElement instanceof HTMLElement &&
    document.activeElement.isContentEditable &&
    preview.element().contains(document.activeElement);
  await userEvent.dblClick(message);
  await expect.poll(isInLabel).toBe(true);
  await userEvent.keyboard('{Escape}');
  await expect.poll(isInLabel).toBe(false);
  expect(question.query()).toBeNull();

  await userEvent.dblClick(message);
  await expect.poll(isInLabel).toBe(true);
  await userEvent.keyboard('Good morning');
  await userEvent.click(page.getByRole('button', { name: 'Close', exact: true }));
  await userEvent.click(question.getByRole('button', { name: 'Keep editing' }));

  await expect
    .element(page.getByTestId('ok-code-preview-edit-modal-source'))
    .toMatchTextContent('Alice->>Bob: Good morning');
});
