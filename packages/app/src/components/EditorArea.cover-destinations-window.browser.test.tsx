import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { beforeAll, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { swapEditorSidebars } from '@/lib/sidebar-side-store';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import { nameField } from './file-tree-changes.test-helper';
import { paneButton } from './pane-window.test-helper';
import {
  backToEditor,
  editorSurface,
  filesToggle,
  informationToggle,
  part,
  scrollPageToTop,
  shownCovers,
  takesTheClick,
  versionAnswers,
  widthOf,
} from './side-panel-window.test-helper';

type LinkAnswers = PublicApiOutputs['brains']['links'];

const NOTE = `# Note\n\n${'Long paragraph. '.repeat(180)}\n\n## Destination heading\n\nSee [[target]], [[missing]] and [Attachment](missing.pdf).`;
const PAGES: Readonly<Record<string, string>> = {
  'note.md': NOTE,
  'target.md': '# Target\n\nTarget body.',
  'late.md': '# Late\n\nLate body.',
};
const PHONE_WIDTH = { width: 430, height: 700 };
const unreadableVersion = page
  .getByTestId('timeline-diff-pane')
  .getByText('Diff unavailable', { exact: true });

beforeAll(() => import('@/components/GraphPanel'));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

function graphNode(path: string, title: string) {
  return {
    key: `node:${path}`,
    kind: 'document' as const,
    target: path,
    id: documentItem(path).id,
    path,
    title,
    anchor: null,
    cluster: null,
    category: null,
    tags: [],
    managed: false,
  };
}

function linksAnswer(url: URL): Response | undefined {
  const about = url.searchParams.get('path');
  if (url.pathname.endsWith('/links/forward'))
    return Response.json({
      items:
        about === 'note.md'
          ? [
              ...['Target', 'Late'].map((title) => ({
                kind: 'document' as const,
                target: title.toLowerCase(),
                id: documentItem(`${title.toLowerCase()}.md`).id,
                path: `${title.toLowerCase()}.md`,
                title,
                anchor: null,
              })),
              { kind: 'missing_document', target: 'missing', title: 'missing', anchor: null },
            ]
          : [],
      nextCursor: null,
      assets:
        about === 'note.md'
          ? [
              {
                kind: 'missing',
                target: 'missing.pdf',
                reason: 'not_found',
                references: [{ line: 6, column: 40, role: 'link' }],
              },
            ]
          : [],
    } satisfies LinkAnswers['forward']['list']);
  if (url.pathname.endsWith('/links/backlinks'))
    return Response.json({
      items:
        about === 'target.md'
          ? [{ id: documentItem('note.md').id, path: 'note.md', title: 'Note', anchor: null }]
          : [],
      nextCursor: null,
      unindexedDocuments: [],
      unindexedDocumentCount: 0,
    } satisfies LinkAnswers['backlinks']['list']);
  if (url.pathname.endsWith('/links/graph'))
    return Response.json({
      nodes: [graphNode('note.md', 'Note'), graphNode('target.md', 'Target')],
      links: [{ source: 'node:note.md', target: 'node:target.md', count: 1 }],
      truncated: false,
    });
  return undefined;
}

async function openNote(options: Partial<BrainWindowOptions> = {}) {
  await openBrainWindow({
    viewport: { width: 1600, height: 700 },
    documents: Object.keys(PAGES),
    documentText: (path) => PAGES[path] ?? '',
    threads: [],
    answerRequest: linksAnswer,
    ...options,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(heading('Note')).toBeVisible();
  await page.viewport(PHONE_WIDTH.width, PHONE_WIDTH.height);
}

const heading = (name: string) => page.getByRole('heading', { name, exact: true });

async function openInformation(tab: string) {
  await informationToggle.click();
  await expect.poll(shownCovers).toEqual(['doc-panel']);
  const wanted = page.getByRole('tab', { name: tab });
  if (wanted.element().getAttribute('aria-selected') !== 'true') await wanted.click();
}

async function expectReading(text: string) {
  await expect
    .poll(() => ({
      covers: shownCovers(),
      keyboardInThePage: document.activeElement === editorSurface(),
      page: editorSurface().textContent.includes(text),
    }))
    .toEqual({ covers: [], keyboardInThePage: true, page: true });
}

test('a place picked in the information cover opens in front of it with the keyboard in the page', async () => {
  await openNote();
  for (let visit = 0; visit < 2; visit += 1) {
    editorSurface().focus();
    await userEvent.keyboard('{ControlOrMeta>}{Home}{/ControlOrMeta}{Shift>}{End}{/Shift}');
    expect(getSelection()?.toString()).toBe('Note');
    await openInformation('Outline');
    await page.getByRole('button', { name: 'Destination heading', exact: true }).click();
    await expect.poll(shownCovers).toEqual([]);
    await expect.element(heading('Destination heading')).toBeInViewport();
    const region = page.getByRole('region', { name: 'note.md', exact: true });
    await expect.element(region).toHaveFocus();
    expect(getSelection()?.toString()).toBe('');
    await scrollPageToTop();
    await expect.element(heading('Note')).toBeInViewport();
    await userEvent.keyboard(' x');
    await expect.element(heading('Note')).not.toBeInViewport();
    await expect.element(heading('Note')).toBeInTheDocument();
    await scrollPageToTop();
  }

  await openInformation('Links');
  await page.getByRole('button', { name: /Missing file.*Go to reference/ }).click();
  await expectReading('Attachment');
  await expect.element(page.getByText('Attachment', { exact: true })).toBeInViewport();

  await openInformation('Graph');
  await clickInGraph('target.md');
  await expectReading('Target body.');

  await openInformation('Graph');
  const expand = page.getByRole('button', { name: 'Expand graph' });
  await expand.click();
  await expect.element(page.getByRole('button', { name: 'Collapse graph' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(expand).toBeVisible();
  expect(shownCovers()).toEqual(['doc-panel']);
  await expand.click();
  await clickInGraph('note.md');
  const selected = page.getByRole('status', { name: 'Selected graph item' });
  await expect.element(selected).toBeVisible();
  expect(shownCovers()).toEqual(['doc-panel']);
  expect(editorSurface().textContent).toContain('Target body.');
  await selected.getByRole('button', { name: 'Open', exact: true }).click();
  await expectReading('Long paragraph.');
});

async function clickInGraph(path: string) {
  await expect.poll(() => window.__graphHarness?.getNodeVisualState(path) ?? null).not.toBeNull();
  expect(window.__graphHarness?.clickDoc(path)).toBe(true);
}

const FILES = ['note.md', 'target.md', 'folder/inside.md', 'picture.png'];

test('a file, a folder or a picture picked in the Files cover opens in front of it with the keyboard somewhere usable', async () => {
  await openNote({ documents: FILES });
  const pick = async (name: string) => {
    await filesToggle.click();
    await expect.poll(shownCovers).toEqual(['files']);
    await page.getByRole('treeitem', { name, exact: true }).click();
  };
  await pick('target.md');
  await expectReading('Target body.');
  await pick('target.md');
  await expectReading('Target body.');
  for (const name of ['folder', 'picture.png']) {
    await pick(name);
    await expect
      .poll(() => {
        const focused = document.activeElement;
        return {
          covers: shownCovers(),
          keyboardUsable:
            focused !== null &&
            focused !== document.body &&
            focused.closest('[inert]') === null &&
            widthOf(focused) > 0,
        };
      })
      .toEqual({ covers: [], keyboardUsable: true });
  }

  await pick('note.md');
  await expectReading('Long paragraph.');
  await openInformation('Outline');
  window.location.hash = '#/folder';
  await expect.poll(shownCovers).toEqual([]);
  await expect.element(paneButton('Editor')).toHaveFocus();
  await page
    .getByRole('main')
    .getByRole('link', { name: /inside/ })
    .click();
  await expect.poll(() => window.location.hash).toBe('#/folder/inside.md');
});

test('a file named in the Files cover opens in front of it and takes what is typed at once', async () => {
  const listed = [...FILES];
  await openNote({
    documents: listed,
    answerRequest: (url, init) => {
      if (init.method !== 'POST' || !url.pathname.endsWith('/documents')) return undefined;
      const { path } = JSON.parse(String(init.body)) as { path: string };
      listed.push(path);
      return Response.json({ document: documentItem(path) }, { status: 201 });
    },
  });
  await filesToggle.click();
  await expect.poll(shownCovers).toEqual(['files']);
  await page
    .getByTestId('sidebar-toolbar')
    .getByRole('button', { name: 'New file', exact: true })
    .click();
  await nameField('Untitled.md').fill('Van keys');
  await userEvent.keyboard('{Enter}Nora has them');
  await expectReading('Nora has them');
  expect(window.location.hash).toBe('#/Van%20keys.md');
});

test('a page made from the information cover opens once, and a refused one leaves the cover to try again', async () => {
  const listed = Object.keys(PAGES);
  const refusal = publicApiErrorEnvelope(
    'INSUFFICIENT_STORAGE',
    'Not enough storage to create the page',
    undefined,
    {},
  );
  const answers: (() => Response | Promise<Response>)[] = [];
  const created: string[] = [];
  await openNote({
    documents: listed,
    answerRequest: (url, init) => {
      if (init.method === 'POST' && url.pathname.endsWith('/documents')) {
        const { path } = JSON.parse(String(init.body)) as { path: string };
        created.push(path);
        const answer = answers.shift();
        if (answer === undefined) throw new Error('A create nobody expected');
        return answer();
      }
      return linksAnswer(url);
    },
  });
  await openInformation('Links');
  const create = page.getByRole('button', { name: /^(Missing|Creating) page: missing\./ });
  answers.push(() => new Response(refusal.body, refusal));
  await create.click();
  await expect.element(page.getByText('Not enough storage to create the page')).toBeVisible();
  expect(shownCovers()).toEqual(['doc-panel']);
  await expect
    .element(page.getByRole('tab', { name: 'Links' }))
    .toHaveAttribute('aria-selected', 'true');
  await expect.element(backToEditor).toBeVisible();

  const made = Promise.withResolvers<Response>();
  answers.push(() => made.promise);
  await expect.element(create).toBeEnabled();
  await create.click();
  await expect.element(create).toBeDisabled();
  expect(shownCovers()).toEqual(['doc-panel']);
  listed.push('missing.md');
  made.resolve(Response.json({ document: documentItem('missing.md') }, { status: 201 }));
  await expect.poll(shownCovers).toEqual([]);
  await expect.poll(() => window.location.hash).toBe('#/missing.md');
  await expect.poll(() => document.activeElement === editorSurface()).toBe(true);
  expect(created).toEqual(['missing.md', 'missing.md']);
});

test.each(['create', 'dismiss', 'agents'])(
  'a later Links choice owns the information cover: %s',
  async (choice) => {
    const listed = Object.keys(PAGES);
    const load = Promise.withResolvers<void>();
    const made = Promise.withResolvers<Response>();
    onTestFinished(() => load.resolve());
    await openNote({
      documents: listed,
      documentOpened: (path) => (path === 'target.md' ? load.promise : undefined),
      answerRequest: (url, init) => {
        if (init.method === 'POST' && url.pathname.endsWith('/documents')) return made.promise;
        if (url.pathname.endsWith('/links/forward') && url.searchParams.get('path') === 'target.md')
          return Response.json({
            items: [
              { kind: 'missing_document', target: 'missing', title: 'missing', anchor: null },
            ],
            assets: [],
            nextCursor: null,
          } satisfies LinkAnswers['forward']['list']);
        return linksAnswer(url);
      },
    });
    await openInformation('Links');
    if (choice === 'create') await page.getByRole('link', { name: 'Target' }).click();
    await page.getByRole('button', { name: /^Missing page: missing\./ }).click();
    await expect
      .element(page.getByRole('button', { name: /^Creating page: missing\./ }))
      .toBeVisible();
    if (choice === 'create') {
      load.resolve();
      await expect.poll(() => editorSurface().textContent).toContain('Target body.');
      expect(shownCovers()).toEqual(['doc-panel']);
    } else if (choice === 'dismiss') {
      await backToEditor.click();
      await expect.poll(shownCovers).toEqual([]);
    } else {
      await paneButton('Agents').click();
      await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
    }
    const registered = Promise.withResolvers<void>();
    onTestFinished(
      subscribeToDocumentsChanged((channels) => {
        if (channels.includes('graph') && channels.includes('files')) registered.resolve();
      }),
    );
    listed.push('missing.md');
    made.resolve(Response.json({ document: documentItem('missing.md') }, { status: 201 }));
    await registered.promise;
    if (choice === 'create') {
      await expect.poll(shownCovers).toEqual([]);
      await expect.poll(() => window.location.hash).toBe('#/missing.md');
    } else {
      expect(window.location.hash).toBe('#/note.md');
    }
  },
);

test('a link to a page still loading keeps the cover until the page arrives, and widening the window meanwhile still lands in that page', async () => {
  const loads = new Map<string, () => void>();
  await openNote({
    documentOpened: (path) => {
      if (path === 'note.md') return;
      const { promise, resolve } = Promise.withResolvers<void>();
      loads.set(path, resolve);
      onTestFinished(() => resolve());
      return promise;
    },
  });
  const follow = async (link: string, path: string) => {
    await openInformation('Links');
    await page.getByRole('link', { name: link }).click();
    await expect.poll(() => loads.has(path) && window.location.hash).toBe(`#/${path}`);
    expect(shownCovers()).toEqual(['doc-panel']);
    await expect.element(backToEditor).toBeVisible();
  };
  await follow('Target', 'target.md');
  loads.get('target.md')?.();
  await expectReading('Target body.');

  await openInformation('Links');
  await page.getByRole('link', { name: 'Note' }).click();
  await expectReading('Long paragraph.');
  await follow('Late', 'late.md');
  await page.viewport(1600, 700);
  await expect.poll(shownCovers).toEqual([]);
  loads.get('late.md')?.();
  await expectReading('Late body.');
});

test('a version picked in the Timeline cover opens its diff in front, and one that cannot be read leaves the cover up', async () => {
  const history = versionAnswers('note.md', ['Newer words.', 'Older words.']);
  history.readable = false;
  await openNote({ answerRequest: history.answerRequest });
  await openInformation('Timeline');
  const entry = page.getByTestId('timeline-entry-open').first();
  await entry.click();
  await expect.element(unreadableVersion).toBeVisible();
  expect(shownCovers()).toEqual(['doc-panel']);
  await expect.element(entry).toHaveAttribute('aria-pressed', 'true');

  history.readable = true;
  await backToEditor.click();
  await page.getByTestId('timeline-diff-close').click();
  await openInformation('Timeline');
  await entry.click();
  const diff = page.getByTestId('timeline-diff-pane');
  await expect.element(diff).toMatchTextContent('Newer words.');
  await expect.poll(shownCovers).toEqual([]);
  const close = page.getByTestId('timeline-diff-close');
  await expect.element(close).toHaveFocus();
  await openInformation('Timeline');
  await entry.click();
  await expect.poll(shownCovers).toEqual([]);
  await expect.element(diff).toMatchTextContent('Newer words.');
  await close.click();
  await expect.element(diff).not.toBeInTheDocument();

  await page.viewport(1600, 700);
  await entry.click();
  await expect.element(diff).toMatchTextContent('Newer words.');
  await expect.element(entry).toHaveFocus();
  await page.viewport(PHONE_WIDTH.width, PHONE_WIDTH.height);
  await expect.element(informationToggle).toHaveFocus();
});

test('with the sidebars swapped, a version that cannot be read stays behind the Timeline cover', async () => {
  swapEditorSidebars();
  onTestFinished(() => swapEditorSidebars());
  const history = versionAnswers('note.md', ['Newer words.', 'Older words.']);
  history.readable = false;
  await openNote({ answerRequest: history.answerRequest });
  await openInformation('Timeline');
  const entry = page.getByTestId('timeline-entry-open').first();
  await entry.click();
  await expect.element(unreadableVersion).toBeVisible();
  await expect.element(page.getByTestId('timeline-diff-pane')).toBeInTheDocument();
  const coveredPage = part('[data-editor-workspace-column]');
  expect(coveredPage.inert).toBe(true);
  coveredPage.inert = false;
  expect(takesTheClick(entry.element())).toBe(true);
});
