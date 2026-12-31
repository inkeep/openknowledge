import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { createBrowserHistory, type RouterHistory } from '@tanstack/react-router';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { browserHistoryAt, cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import { sidebarBrainRowLocator } from './shell-brain-tree.test-helper';
import { openWorkspaceSidebar } from './shell-rail.test-helper';

withAppStylesheet();
beforeEach(startPageSessionAfresh);

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const HANDBOOK = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c63',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const ROADMAP = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const NOTES = '/acme/handbook/~/notes.md';
const LONG = '/acme/handbook/~/long.md';
const COMMENTED = 'Long paragraph 40.';
const TEXTS: Record<string, string> = {
  'notes.md': 'Note line 1.\n\nSee [the lost plan](lost-plan.md) and [the long page](long.md).',
  'long.md': Array.from({ length: 150 }, (_, index) => `Long paragraph ${index + 1}.`).join('\n\n'),
};

type CommentThread = PublicApiOutputs['brains']['comments']['list']['items'][number];

function commentOn(path: string, quote: string): CommentThread {
  const at = '2026-11-03T14:29:52.642Z';
  const { id: documentId } = documentItem(path);
  const { id, name, email, image } = SETTINGS_API_ACCOUNT;
  const createdBy = { id, name, email, image };
  return {
    brainId: HANDBOOK.brainId,
    id: 'thread-1',
    documentId,
    path,
    passage: null,
    target: { kind: 'text', quote, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy,
    actor: null,
    status: 'open',
    createdAt: at,
    updatedAt: null,
    messages: [
      {
        brainId: HANDBOOK.brainId,
        documentId,
        id: 'message-1',
        threadId: 'thread-1',
        createdBy,
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Check this line.',
        createdAt: at,
        updatedAt: null,
      },
    ],
  };
}

function answerPageRead(url: URL, method: string): Response | undefined {
  const [, read, documentId] =
    /\/v1\/brains\/[^/]+\/(?:(comments)|documents\/([^/]+)\/access)$/.exec(url.pathname) ?? [];
  if (method !== 'GET') return undefined;
  if (read !== undefined)
    return Response.json({
      items: [commentOn('long.md', COMMENTED)].filter(
        (thread) => thread.documentId === url.searchParams.get('documentId'),
      ),
      nextCursor: null,
    } satisfies PublicApiOutputs['brains']['comments']['list']);
  if (documentId !== undefined)
    return Response.json({
      documentId,
      etag: '"access-1"',
      generalAccess: 'workspace',
      brain: { audience: 'team', inheritedCount: 0 },
      items: [],
      nextCursor: null,
    } satisfies PublicApiOutputs['brains']['documents']['access']['list']);
  return undefined;
}

const COMMENTS_SERVED: PublicApiOutputs['brains']['bootstrap']['get'] = {
  projectId: HANDBOOK.brainId,
  projectName: HANDBOOK.name,
  collabUrl: 'ws://127.0.0.1:9/collab',
  previewUrl: null,
  port: 443,
  singleFile: false,
  runtimeProfile: 'store-backed',
  searchProvider: null,
  commentsProvider: 'sqlite-comments-v1',
  suspendHiddenCollaboration: false,
  collabLiveness: null,
  agentThreads: null,
  serverSkillMoves: false,
  account: null,
  localIdentity: null,
};

function handbookPages(): typeof WebSocket {
  return brainDocumentSocket(
    (path) => TEXTS[path] ?? path,
    undefined,
    (path) => documentItem(path).id,
  );
}

function storedPages() {
  return Object.entries(TEXTS).map(([path, text]) => ({
    id: documentItem(path).id,
    path,
    size: text.length,
    historyBytes: 0,
  }));
}

interface HandbookWindow {
  readonly history: RouterHistory;
  readonly pages?: typeof WebSocket;
  readonly prepare?: (fake: SettingsApiFake) => void;
}

async function openHandbook({ history, pages = handbookPages(), prepare }: HandbookWindow) {
  await page.viewport(1440, 900);
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal('WebSocket', pages);
  onTestFinished(cleanupCloudWeb);
  return renderCloudWebAt(
    shownAddress(),
    {
      workspaces: [ACME],
      brains: [HANDBOOK, ROADMAP],
      files: Object.fromEntries(
        [HANDBOOK, ROADMAP].map(({ brainId }) => [
          brainId,
          { documents: storedPages(), assets: [] },
        ]),
      ),
    },
    (url, init) => {
      const answer = answerPageRead(url, init.method ?? 'GET');
      return answer && Promise.resolve(answer);
    },
    prepare,
    { history },
  );
}

const shownAddress = () => `${location.pathname}${location.search}`;
const settingsAt = (section: string) => page.getByRole('dialog', { name: section, exact: true });
const settingsLink = page.getByRole('link', { name: 'Brain settings', exact: true });
const line = (text: string) => page.getByText(text, { exact: true });

function editorAround(text: string): Element {
  const editor = line(text).element().closest('.ProseMirror');
  if (editor === null) throw new Error(`"${text}" is not in an editor.`);
  return editor;
}

async function closeSettings(section: string): Promise<void> {
  await settingsAt(section).getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
}

function editorScroller(): Element {
  const scroller = document.querySelector('[data-testid="editor-scroll-container"]');
  if (scroller === null) throw new Error('The editor has no scroll container.');
  return scroller;
}

function topParagraph() {
  const scroller = editorScroller();
  const top =
    scroller.getBoundingClientRect().top +
    Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop);
  const first = [...scroller.querySelectorAll('.ProseMirror > p')].find(
    (paragraph) => paragraph.getBoundingClientRect().bottom > top,
  );
  if (first === undefined) throw new Error('No paragraph is on screen.');
  return { text: first.textContent, offset: first.getBoundingClientRect().top - top };
}

test('brain settings open over the page being read and close back onto it, with its comment marker and the paragraph at its top still there', async ({
  signal,
}) => {
  await openHandbook({
    history: browserHistoryAt(LONG),
    prepare: (fake) => fake.replaceEveryAnswer('brains.bootstrap.get', COMMENTS_SERVED),
  });
  await expect.element(line('Long paragraph 1.')).toBeVisible();
  const editor = editorAround('Long paragraph 1.');
  const scrolled = new Promise((resolve) => {
    editorScroller().addEventListener('scrollend', resolve, { once: true });
  });
  await userEvent.wheel(line('Long paragraph 1.'), { delta: { y: 1_200 } });
  await scrolled;
  const marker = page.getByRole('button', { name: 'Open comment', exact: true });
  await expect.element(marker).toBeVisible();
  await framesPassed(signal);
  const reading = topParagraph();
  expect(reading.text).not.toBe('Long paragraph 1.');
  const shownMarker = marker.element();

  await settingsLink.click();
  await expect.element(settingsAt('General')).toBeVisible();
  expect(shownAddress()).toBe(`${LONG}?settings=general`);
  expect(line(COMMENTED).element()).toBeVisible();
  expect(editorAround(COMMENTED)).toBe(editor);
  expect(shownMarker.isConnected).toBe(true);

  await closeSettings('General');
  expect(shownAddress()).toBe(LONG);
  expect(editorAround(COMMENTED)).toBe(editor);
  await framesPassed(signal);
  const after = topParagraph();
  expect(after.text, 'the paragraph at the top of the page').toBe(reading.text);
  expect(Math.abs(after.offset - reading.offset)).toBeLessThanOrEqual(1);
  await expect.element(marker).toBeVisible();

  await settingsLink.click();
  await settingsAt('General').getByRole('link', { name: 'Storage', exact: true }).click();
  await expect.element(settingsAt('Storage')).toBeVisible();
  await page.getByRole('button', { name: 'Actions for notes.md' }).click();
  await page.getByRole('menuitem', { name: 'Open', exact: true }).click();
  await expect.element(settingsAt('Storage')).not.toBeInTheDocument();
  await expect.element(line('Note line 1.')).toBeVisible();
  expect(shownAddress()).toBe(NOTES);
  expect(editor.checkVisibility()).toBe(false);
});

test('brain settings are still open over the page after a reload, where Back closes them, and open again over that page from workspace Storage', async () => {
  const pages = handbookPages();
  const beforeReload = browserHistoryAt(NOTES);
  await openHandbook({ history: beforeReload, pages });
  const note = line('Note line 1.');
  await expect.element(note).toBeVisible();
  await settingsLink.click();
  await settingsAt('General').getByRole('link', { name: 'Files and links', exact: true }).click();
  await expect.element(settingsAt('Files and links')).toBeVisible();
  expect(shownAddress()).toBe(`${NOTES}?settings=preferences`);

  cleanupCloudWeb();
  beforeReload.destroy();
  const { router } = await openHandbook({ history: createBrowserHistory(), pages });
  await expect.element(settingsAt('Files and links')).toBeVisible();
  await expect.element(note).toBeVisible();
  history.back();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await expect.element(note).toBeVisible();
  expect(shownAddress()).toBe(NOTES);

  await router.navigate({
    to: '/$workspace/~/settings/$',
    params: { workspace: ACME.alias, _splat: 'storage' },
  });
  await page
    .getByRole('list', { name: 'Storage by brain' })
    .getByRole('link', { name: /^Handbook/ })
    .click();
  await expect.element(settingsAt('General')).toBeVisible();
  expect(shownAddress()).toBe(`${NOTES}?settings=general`);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(shownAddress()).toBe(NOTES);
  await expect.element(note).toBeVisible();
});

test('brain settings over a page that gets a new name close onto it under that name', async () => {
  const { fake } = await openHandbook({ history: browserHistoryAt(NOTES) });
  await expect.element(line('Note line 1.')).toBeVisible();
  await settingsLink.click();
  await expect.element(settingsAt('General')).toBeVisible();
  const renamed = window.__providerPool?.peek('notes.md')?.provider;
  if (renamed === undefined) throw new Error('The page is not open');

  const files = fake.files.get(HANDBOOK.brainId);
  if (files === undefined) throw new Error('The brain lists no files');
  files.documents = files.documents.map((stored) =>
    stored.path === 'notes.md' ? { ...stored, path: 'minutes.md' } : stored,
  );
  emitProviderEvent(renamed, 'authenticationFailed', { reason: 'rename-redirect:minutes.md' });
  await expect.element(page.getByText('minutes.md', { exact: true }).first()).toBeInTheDocument();
  expect(shownAddress()).toBe('/acme/handbook/~/minutes.md?settings=general');
  await closeSettings('General');

  expect(shownAddress()).toBe('/acme/handbook/~/minutes.md');
});

const brokenLinks = settingsAt('Files and links').getByRole('combobox', {
  name: 'Broken internal links',
});
const lostPlan = line('the lost plan');

async function expectLostPlanUnmarked(): Promise<void> {
  await expect.element(line('the long page')).toHaveAttribute('data-resolution-state', 'resolved');
  await expect.element(lostPlan).not.toHaveAttribute('data-resolution-state', 'unresolved');
}

async function switchTo({ name, alias }: typeof HANDBOOK): Promise<void> {
  await sidebarBrainRowLocator(name).click();
  await expect.element(page.getByRole('button', { name: `Search ${name}` })).toBeVisible();
  expect(shownAddress().startsWith(`/${ACME.alias}/${alias}/`)).toBe(true);
}

async function openFilesAndLinks(): Promise<void> {
  await settingsLink.click();
  await settingsAt('General').getByRole('link', { name: 'Files and links', exact: true }).click();
  await expect.element(brokenLinks).toBeVisible();
}

test('a broken-links choice still being saved lands in the brain it was made in after a switch to another brain and back, and only that brain stops marking broken links', async () => {
  const { fake } = await openHandbook({ history: browserHistoryAt(NOTES) });
  await expect.element(lostPlan).toHaveAttribute('data-resolution-state', 'unresolved');
  const save = fake.hold('brains.settings.update');
  onTestFinished(save.release);
  await openFilesAndLinks();
  await expect.element(brokenLinks).toMatchTextContent('Default (Show)');
  await brokenLinks.click();
  await page.getByRole('option', { name: "Don't show", exact: true }).click();
  expect((await save.reached).params.brainId).toBe(HANDBOOK.brainId);
  await closeSettings('Files and links');

  await openWorkspaceSidebar();
  await switchTo(ROADMAP);
  await page.getByRole('treeitem', { name: 'notes.md', exact: true }).click();
  await expect.element(lostPlan).toHaveAttribute('data-resolution-state', 'unresolved');
  await openFilesAndLinks();
  await expect.element(brokenLinks).toMatchTextContent('Default (Show)');
  await closeSettings('Files and links');

  await switchTo(HANDBOOK);
  await openFilesAndLinks();
  save.release();
  await expect.element(brokenLinks).toMatchTextContent("Don't show");
  await expect
    .poll(() => fake.brainSettings.get(HANDBOOK.brainId)?.stored)
    .toEqual({ 'validation.links': 'off' });
  expect(fake.brainSettings.get(ROADMAP.brainId)?.stored ?? {}).toEqual({});
  await closeSettings('Files and links');
  await expectLostPlanUnmarked();

  await switchTo(ROADMAP);
  await expect.element(lostPlan).toHaveAttribute('data-resolution-state', 'unresolved');
  await switchTo(HANDBOOK);
  await openFilesAndLinks();
  await expect.element(brokenLinks).toMatchTextContent("Don't show");
  await closeSettings('Files and links');
  await expectLostPlanUnmarked();
  const levelReads = fake.requests.filter(({ operation }) => operation === 'brains.settings.get');
  expect(
    new Set(
      levelReads.map(({ init }) =>
        new Headers(init.headers).get('openknowledge-expected-principal-id'),
      ),
    ),
  ).toEqual(new Set([SETTINGS_API_ACCOUNT.id]));
});
