import type { CommentMessage, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { setCommentsAvailable } from '@/comments/provider';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Command } from '@/components/ui/command';
import { currentRoute } from '@/lib/app-route';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { CommandPalette } from './CommandPalette';
import { CommandPaletteCommentResults } from './CommandPaletteCommentResults';

const viewer = vi.hoisted(() => ({
  principal: null as { id: string } | null,
  threads: [] as CommentThread[],
  status: 'ready' as 'ready' | 'cached',
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () =>
    viewer.principal === null ? null : { principal: viewer.principal },
  useDocumentContext: () => ({
    activePath: 'notes.md',
    activeTarget: { kind: 'doc', target: 'notes.md', documentPath: 'notes.md' },
  }),
  useOpenBlobRunner: () => null,
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble(),
}));
vi.mock('@/components/handoff/useHandoffDispatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>()),
  useHandoffDispatch: () => ({ dispatch: async () => {} }),
}));
vi.mock('@/comments/v1-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/v1-store')>()),
  useCommentThreads: (documentId: string | null) => ({
    status: viewer.status,
    threads: documentId === null ? viewer.threads : [],
    refreshing: viewer.status === 'cached',
    failure: null,
  }),
}));

const LOCAL_USER = { id: 'principal-me', name: 'Local User', image: null, email: '' };

const TEAMMATE = { id: 'principal-pip', name: 'Pip', image: null, email: '' };

function messageOf(
  id: string,
  createdBy: CommentMessage['createdBy'],
  actor: CommentMessage['actor'],
  body: string,
): CommentMessage {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc-1',
    id,
    threadId: 'thread-1',
    createdBy,
    actor,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
  };
}

function threadOf(messages: CommentMessage[]): CommentThread {
  const [first] = messages;
  if (first === undefined) throw new Error('a thread needs a message');
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc-1',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: first.createdBy,
    actor: first.actor,
    status: 'open',
    createdAt: first.createdAt,
    updatedAt: null,
    path: 'Product notes.md',
    passage: null,
    messages,
  };
}

function threadBy(actor: CommentThread['actor']): CommentThread {
  return threadOf([messageOf('message-1', LOCAL_USER, actor, 'Can we make this line shorter?')]);
}

function renderResults(query = '') {
  renderWithI18n(
    <Command label="Search" query="" onQueryChange={() => {}} resetHighlightKey="">
      <CommandPaletteCommentResults
        query={query}
        unavailable={false}
        capNoticeSlot={null}
        onOpenThread={() => {}}
      />
    </Command>,
  );
}

afterEach(() => {
  viewer.principal = null;
  viewer.threads = [];
  viewer.status = 'ready';
});

test('a search with no match among loaded comments says none match', async () => {
  viewer.threads = [threadBy(null)];
  renderResults('zebra');

  await expect.element(page.getByText('No comments match "zebra".')).toBeVisible();
});

test('a search with no match among comments still being read says they are loading, not that none match', async () => {
  viewer.threads = [threadBy(null)];
  viewer.status = 'cached';
  renderResults('zebra');

  await expect.element(page.getByText('Loading comments')).toBeVisible();
  expect(page.getByText('No comments match "zebra".').query()).toBeNull();
});

test('a comment you wrote lists you as You, as its thread does', async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [threadBy(null)];
  renderResults();

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Can we make this line shorter?');
  expect(text).toContain('You');
  expect(text).not.toContain('Local User');
});

test('a comment your agent wrote keeps its agent label', async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [threadBy({ name: 'Claude' })];
  renderResults();

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Claude');
  expect(text).not.toContain('You');
  expect(text).not.toContain('Local User');
});

test("a teammate's comment keeps the teammate's name", async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [
    threadOf([messageOf('message-1', TEAMMATE, null, 'Can we make this line shorter?')]),
  ];
  renderResults();

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Pip');
  expect(text).not.toContain('You');
});

test('a match in a reply names who wrote that reply, not who started the thread', async () => {
  viewer.principal = { id: 'principal-me' };
  viewer.threads = [
    threadOf([
      messageOf('message-1', LOCAL_USER, null, 'Can we make this line shorter?'),
      messageOf(
        'message-2',
        LOCAL_USER,
        { name: 'Claude' },
        'Try: keeps your team on the same page.',
      ),
    ]),
  ];
  renderResults('same page');

  const row = page.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toBeVisible();
  const text = row.element().textContent;
  expect(text).toContain('Try: keeps your team on the same page.');
  expect(text).toContain('Claude');
  expect(text).not.toContain('You');
});

function Palette() {
  const [open, setOpen] = useState(true);
  return <CommandPalette open={open} onOpenChange={setOpen} />;
}

test('Cmd+K searches the comments of the whole brain by a badge that comes and goes, and opens the thread it finds', async () => {
  const address = window.location.href;
  setCommentsAvailable(true);
  vi.stubGlobal('fetch', async () => Response.json({ items: [], skills: [], truncated: false }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
    setCommentsAvailable(false);
    window.history.replaceState(null, '', address);
  });
  const found = threadBy(null);
  viewer.threads = [
    { ...found, id: 'thread-2', messages: [messageOf('message-2', LOCAL_USER, null, 'Other.')] },
    found,
  ];
  renderWithI18n(<Palette />);
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const input = palette.getByRole('combobox');
  const filter = palette.getByRole('button', { name: 'In comments', exact: true });
  const badge = palette.getByTestId('command-palette-badge-comment');

  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('comment:');
  await expect.element(badge).toBeVisible();
  await expect.element(input).toHaveValue('');
  await expect.element(filter).toHaveAttribute('aria-pressed', 'true');
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge).not.toBeInTheDocument();
  await expect.element(filter).toHaveAttribute('aria-pressed', 'false');

  await filter.click();
  await expect.element(badge).toBeVisible();
  await expect.element(input).toHaveFocus();
  await expect.element(input).toHaveAttribute('placeholder', 'Search comments');
  await userEvent.keyboard('shorter');
  await expect.element(palette.getByText('Comments matching "shorter"')).toBeVisible();
  const row = palette.getByTestId('command-palette-comment-thread-1');
  await expect.element(row).toMatchTextContent('Can we make this line shorter?');
  await expect.element(row).toMatchTextContent('Product notes.md');
  await expect.element(palette.getByTestId(/^command-palette-comment-/)).toHaveLength(1);

  await userEvent.keyboard('{Enter}');
  await expect.element(palette).not.toBeInTheDocument();
  expect(currentRoute()).toBe('#/?thread=thread-1');
});

test('a comment search that matches more comments than it lists says so, and stops saying so once it lists them all', async () => {
  setCommentsAvailable(true);
  vi.stubGlobal('fetch', async () => Response.json({ items: [], skills: [], truncated: false }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
    setCommentsAvailable(false);
  });
  viewer.threads = Array.from({ length: 51 }, (_, index) => ({
    ...threadOf([
      messageOf(
        `message-${index}`,
        LOCAL_USER,
        null,
        index === 0 ? 'The launch plan.' : `The travel plan, stop ${index}.`,
      ),
    ]),
    id: `thread-${index}`,
  }));
  renderWithI18n(<Palette />);
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const rows = palette.getByTestId(/^command-palette-comment-/);
  const notice = palette.getByText('More comments match than this list shows.', { exact: false });

  await palette.getByRole('button', { name: 'In comments', exact: true }).click();
  await expect.element(palette.getByRole('combobox')).toHaveFocus();
  await expect.element(rows).toHaveLength(50);
  await expect.element(notice).not.toBeInTheDocument();
  await userEvent.keyboard('plan');
  await expect.element(palette.getByText('Comments matching "plan"')).toBeVisible();
  await expect.element(rows).toHaveLength(50);
  await expect.element(notice).toBeVisible();

  await userEvent.keyboard(', stop');
  await expect.element(palette.getByText('Comments matching "plan, stop"')).toBeVisible();
  await expect.element(rows).toHaveLength(50);
  await expect.element(notice).not.toBeInTheDocument();
});

describe('what the search marks', () => {
  withAppStylesheet();

  for (const theme of THEMES) {
    test(`the active filter and the matching words are readable in the ${theme} theme`, async () => {
      applyTheme(theme);
      setCommentsAvailable(true);
      vi.stubGlobal('fetch', async () =>
        Response.json({ items: [], skills: [], truncated: false }),
      );
      onTestFinished(() => {
        vi.unstubAllGlobals();
        setCommentsAvailable(false);
      });
      viewer.threads = [threadBy(null)];
      renderWithI18n(<Palette />);
      const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
      const filter = palette.getByRole('button', { name: 'In comments', exact: true });
      const row = palette.getByTestId('command-palette-comment-thread-1');

      await filter.click();
      await userEvent.keyboard('shorter');
      await expect.element(row).toHaveAttribute('aria-selected', 'true');
      await expect.element(filter).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(() => row.element().querySelector('mark')?.textContent).toBe('shorter');
      await palette.getByRole('combobox').hover();
      await settleAnimations();

      for (const marked of [filter, row]) {
        const contrast = await colorContrastOf(marked.element());
        expect(contrast.checked).not.toEqual([]);
        expect(contrast.failing).toEqual([]);
        expect(contrast.undetermined).toEqual([]);
      }
    });
  }
});
