import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { hashFromStudioPath } from '@/lib/doc-hash';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import {
  documentItem,
  filesListedAt,
  isFileListRequest,
} from '@/test-utils/file-items.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { openBrainWindowWithTabs } from './brain-window-tabs.test-helper';

async function closePanel() {
  const rowWidth = () =>
    document.querySelector('[data-editor-pane-tabs]')?.getBoundingClientRect().width ?? 0;
  const besidePanel = rowWidth();
  await page.getByRole('button', { name: /^Hide panel \(/ }).click();
  await expect.poll(rowWidth).toBeGreaterThan(besidePanel);
}

async function openCrowdedFilePane() {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const chapters = Array.from({ length: 10 }, (_, i) => `part-${i + 1}.md`);
  const textDocuments = ['plain.txt', 'settings.json'];
  const documents = [...chapters, ...textDocuments, 'notes.md'];
  const items = [...documents, 'neighbor.md'].map((path) => documentItem(path, { size: 1 }));
  await openBrainWindowWithTabs(
    {
      viewport: { width: 1900, height: 900 },
      documents: [...documents, 'neighbor.md'],
      answerRequest: (url) =>
        isFileListRequest(url) ? Response.json(filesListedAt(items, url)) : undefined,
    },
    documents,
    'notes.md',
    textDocuments,
    ['neighbor.md'],
  );
  await closePanel();
  const json = page.getByRole('button', { name: 'settings.json', exact: true });
  const plain = page.getByRole('button', { name: 'plain.txt', exact: true });
  const notes = page.getByRole('button', { name: 'notes.md', exact: true });
  const notesGroup = page.getByRole('group', { name: 'pane 1 notes' });
  const download = notesGroup.getByRole('button', { name: 'Copy page' });
  await expect.element(download).toBeVisible();
  const row = download.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  if (!row || !scroll) throw new Error('Expected a scrolling tab strip');
  scroll.scrollLeft = scroll.scrollWidth;
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  return { download, json, notes, notesGroup, plain, row, scroll };
}

test('crowded tabs keep still while the page actions beside them change, until the pointer leaves or the pane resizes', async () => {
  const { download, json, notes, notesGroup, plain, row, scroll } = await openCrowdedFilePane();
  const properties = notesGroup.getByRole('button', { name: 'Add properties' });
  await expect.element(properties).toBeVisible();
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (el) => el.getBoundingClientRect().x,
    );
  const still = positions();
  expect(still).toHaveLength(13);
  const mode = notesGroup.getByRole('button', { name: 'Markdown editor' });
  const modeEdge = mode.element().getBoundingClientRect().right;
  const modifier = primaryModifierKey();
  const switchMode = () => userEvent.keyboard(`{${modifier}>}{Alt>}m{/Alt}{/${modifier}}`);
  await switchMode();
  await expect.element(properties).not.toBeInTheDocument();
  expect(positions()).toEqual(still);
  expect(mode.element().getBoundingClientRect().right).toBe(modeEdge);
  await switchMode();
  await expect.element(properties).toBeVisible();

  const format = page.getByRole('button', { name: 'Format JSON' });
  await json.hover();
  const before = json.element().getBoundingClientRect().left;
  const wide = scroll.clientWidth;
  await json.click();
  await expect.element(format).toBeVisible();
  expect(json.element().getBoundingClientRect().left).toBe(before);
  expect(scroll.clientWidth).toBe(wide);
  await page.getByRole('treeitem', { name: 'settings.json', exact: true }).hover();
  await expect.poll(() => scroll.clientWidth).toBeGreaterThan(wide);
  const narrow = scroll.clientWidth;
  await notes.click();
  await expect.element(notesGroup.getByRole('button', { name: 'More actions' })).toBeVisible();
  await userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
  await expect.element(format).toBeVisible();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.element(download).toBeVisible();
  expect(scroll.clientWidth).toBe(wide);
  await userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
  await expect.element(format).toBeVisible();
  expect(scroll.clientWidth).toBe(narrow);
  const actionSlot = plain
    .element()
    .closest('[data-editor-pane-tabs]')
    ?.querySelector('[data-pane-action-mount]');
  if (!actionSlot) throw new Error('Missing action allocation');
  const reserved = actionSlot.getBoundingClientRect().width;
  expect(reserved).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'New tab', exact: true }).first().click();
  await expect.element(page.getByRole('button', { name: 'Activate new tab' })).toBeVisible();
  expect(actionSlot.getBoundingClientRect().width).toBe(reserved);
  expect(actionSlot.querySelector('button')).toBeNull();
  await page.getByRole('button', { name: 'Close new tab', exact: true }).click();

  const pane = row.parentElement;
  if (!pane) throw new Error('Expected the split pane');
  const plainEditor = page.getByRole('textbox', { name: /plain.txt.*text editor/i });
  const afterLayout = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  const resize = async (width: number) => {
    pane.style.maxInlineSize = `${width}px`;
    await expect.poll(() => row.getBoundingClientRect().width).toBe(width);
    await afterLayout();
  };

  await plain.click();
  await expect.element(plainEditor).toBeVisible();
  await plainEditor.hover();
  expect(row.getBoundingClientRect().width).toBeGreaterThan(510);
  await resize(510);
  scroll.scrollLeft = scroll.scrollWidth;
  await notes.hover();
  const rect = notes.element().getBoundingClientRect();
  const point = { x: rect.right - 30, y: rect.top + rect.height / 2 };
  const hitsNotes = () => notes.element().contains(document.elementFromPoint(point.x, point.y));
  expect(hitsNotes()).toBe(true);
  await userEvent.pointer({ keys: '[MouseLeft]', coords: point });
  await expect.element(notesGroup.getByTestId('page-export')).toBeInTheDocument();
  await afterLayout();
  expect(hitsNotes()).toBe(true);

  await page.getByRole('treeitem', { name: 'notes.md', exact: true }).hover();
  await expect.element(download).toBeVisible();
  await plain.click();
  await expect.element(plainEditor).toBeVisible();
  await plainEditor.hover();
  const lastTab = notes.element().closest('[data-editor-tab-sortable]');
  if (!lastTab) throw new Error('Expected the trailing tab');
  for (const width of [270, 210]) {
    await resize(width);
    scroll.scrollLeft = scroll.scrollWidth;
    const last = lastTab.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    expect(last.left).toBeGreaterThanOrEqual(viewport.left);
    expect(last.right).toBeLessThanOrEqual(viewport.right + 1);
  }
});

const brainSkill = (fields: Record<string, unknown>) => ({
  name: 'review',
  description: null,
  hosts: ['agents'],
  symlinkedHosts: [],
  forks: [],
  filePaths: [],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
  ...fields,
});
const skillList = (skill: ReturnType<typeof brainSkill>) =>
  Response.json({ items: [skill], nextCursor: null, etag: null, hostAliases: {} });
const importedFrom = (source: string) => ({
  source,
  publisher: null,
  skill: null,
  marketplaceUrl: null,
  importedAt: '2026-11-01T00:00:00Z',
});

test('a growing Studio move makes room, and its shorter result keeps the tabs still', async () => {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'source');
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const skillDoc = '.claude/skills/review/SKILL.md';
  const chapters = Array.from({ length: 12 }, (_, i) => `page-${i + 1}.md`);
  const pending = Promise.withResolvers<Response>();
  onTestFinished(() => pending.resolve(Response.error()));
  const skill = brainSkill({ path: skillDoc, hosts: ['claude'] });
  await openBrainWindowWithTabs(
    {
      viewport: { width: 1900, height: 900 },
      documents: [...chapters, skillDoc, 'neighbor.md'],
      answerRequest(url) {
        if (url.pathname.endsWith('/skills/review/move-to-agents')) return pending.promise;
        if (url.pathname.endsWith('/skills')) return skillList(skill);
      },
    },
    chapters,
    'page-12.md',
    [],
    ['neighbor.md'],
  );
  window.location.hash = hashFromStudioPath(skillDoc);
  const move = page.getByRole('button', { name: 'Move to .agents', exact: true });
  await expect.element(move).toBeVisible();
  const row = move.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  const group = page.getByRole('group', { name: 'pane 1 review' });
  const mount = group.element().parentElement;
  if (!scroll || !row || !mount) throw new Error('Missing skill actions or tab row');
  scroll.scrollLeft = scroll.scrollWidth;
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (el) => el.getBoundingClientRect().x,
    );
  expect(positions()).toHaveLength(13);
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  const idleWidth = mount.getBoundingClientRect().width;
  await move.click();
  await expect.element(page.getByRole('button', { name: 'Moving to .agents' })).toBeVisible();
  await expect.poll(() => mount.getBoundingClientRect().width).toBeGreaterThan(idleWidth);
  const moving = mount.getBoundingClientRect().width;
  await expect.element(mount).toHaveStyle({ minWidth: `${moving}px` });
  const before = positions();
  pending.resolve(
    Response.json(
      { type: 'urn:openknowledge:error:concurrent-operation', title: 'changed' },
      { status: 409 },
    ),
  );
  await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(mount.getBoundingClientRect().width).toBe(moving);
  expect(positions()).toEqual(before);
});

test('checking for and applying a skill update keeps the tabs in place', async () => {
  const skillDoc = '.agents/skills/review/SKILL.md';
  const source = 'example/field-kit';
  const chapters = Array.from({ length: 12 }, (_, i) => `chapter-${i + 1}.md`);
  const check = Promise.withResolvers<void>();
  onTestFinished(() => check.resolve());
  let available = true;
  let checking = false;
  await openBrainWindowWithTabs(
    {
      viewport: { width: 1440, height: 900 },
      documents: [...chapters, skillDoc],
      answerRequest: (url) => {
        if (url.pathname.endsWith('/skills/review/upstream')) {
          checking = true;
          return check.promise.then(() =>
            Response.json({
              updateAvailable: available,
              source,
              localBody: null,
              upstreamBody: null,
            }),
          );
        }
        if (url.pathname.endsWith('/skills/review/reimport')) {
          const applied = Response.json({ updated: available, source, warnings: [] });
          available = false;
          return applied;
        }
        if (url.pathname.endsWith('/skills'))
          return skillList(brainSkill({ path: skillDoc, origin: importedFrom(source) }));
      },
    },
    chapters,
    'chapter-12.md',
  );
  window.location.hash = hashFromStudioPath(skillDoc);
  const group = page.getByRole('group', { name: 'pane 1 review' });
  await expect.element(group.getByRole('button', { name: 'New file in this skill' })).toBeVisible();
  await expect.poll(() => checking).toBe(true);
  const row = group.element().closest('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  if (!scroll) throw new Error('Missing skill tab strip');
  scroll.scrollLeft = scroll.scrollWidth;
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (tab) => tab.getBoundingClientRect().x,
    );
  const before = positions();
  expect(before).toHaveLength(13);
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  const width = scroll.clientWidth;
  const update = group.getByRole('button', { name: 'Update', exact: true });
  expect(update.query()).toBeNull();
  check.resolve();
  await expect.element(update).toBeEnabled();
  expect(scroll.clientWidth).toBe(width);
  expect(positions()).toEqual(before);
  await update.click();
  await expect
    .element(page.getByRole('dialog', { name: 'Updated review from example/field-kit' }))
    .toBeVisible();
  await expect.element(group.getByRole('button', { name: /^Updat/ })).not.toBeInTheDocument();
  expect(scroll.clientWidth).toBe(width);
  expect(positions()).toEqual(before);
});

test('an up-to-date imported skill gives its Update room back once the pane resizes', async () => {
  const skillDoc = '.agents/skills/review/SKILL.md';
  const source = 'example/field-kit';
  let answered = false;
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['notes.md', skillDoc],
    answerRequest: (url) => {
      if (url.pathname.endsWith('/skills/review/upstream')) {
        answered = true;
        return Response.json({
          updateAvailable: false,
          source,
          localBody: null,
          upstreamBody: null,
        });
      }
      if (url.pathname.endsWith('/skills'))
        return skillList(brainSkill({ path: skillDoc, origin: importedFrom(source) }));
    },
  });
  window.location.hash = hashFromStudioPath(skillDoc);
  const group = page.getByRole('group', { name: 'pane 1 review' });
  await expect.element(group.getByRole('button', { name: 'New file in this skill' })).toBeVisible();
  await expect.poll(() => answered).toBe(true);
  const row = group.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  const pane = row?.parentElement;
  const mount = group.element().parentElement;
  if (!row || !pane || !mount) throw new Error('Missing skill actions or tab row');
  pane.style.maxInlineSize = '700px';
  await expect.poll(() => Math.round(row.getBoundingClientRect().width)).toBe(700);
  let width = 700;
  await expect
    .poll(() => {
      const spare =
        mount.getBoundingClientRect().width - group.element().getBoundingClientRect().width;
      width = width === 700 ? 701 : 700;
      pane.style.maxInlineSize = `${width}px`;
      return spare;
    })
    .toBeCloseTo(0, 1);
  expect(group.getByRole('button', { name: 'Update', exact: true }).query()).toBeNull();
});
