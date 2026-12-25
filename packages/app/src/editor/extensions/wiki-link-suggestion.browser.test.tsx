import type { HeadingEntry } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, within } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { setEditorPath } from './doc-context';
import { setEditorSingleFileMode } from './editor-mode-context';
import { WikiLink } from './wiki-link';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-listing')>()),
  listBrainEntries,
}));

const listWikiLinkTargetHeadings = vi.hoisted(() =>
  vi.fn<(target: string) => Promise<HeadingEntry[]>>(),
);
vi.mock('@/lib/document-versions-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-versions-client')>()),
  listWikiLinkTargetHeadings,
}));

const NOTE = 'trip-notes';

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath(NOTE),
  documentPath: NOTE,
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

type Host = 'desktop-single-file' | 'browser-single-file' | 'brain' | 'cloud-file-share';

let editor: Editor | null = null;

beforeEach(() => {
  setAdvertisedServerCapabilities({ linkGraph: false });
});

afterEach(async () => {
  cleanup();
  editor?.destroy();
  editor = null;
  Reflect.deleteProperty(window, 'okDesktop');
  setBrowserSingleFileSession(false);
  switchBrainScope(getBrainScope());
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
  listWikiLinkTargetHeadings.mockReset();
  __resetServerCapabilitiesStoreForTests();
  vi.restoreAllMocks();
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

function listOnlyTheNote(): void {
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: NOTE,
        docExt: '.md',
        title: 'Trip notes',
        isSymlink: false,
        targetPath: null,
      },
    ]),
  );
}

function enterHost(host: Host): void {
  if (host === 'desktop-single-file') {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
  }
  if (host === 'browser-single-file') setBrowserSingleFileSession(true);
}

function Frame({ host, children }: { host: Host; children: ReactNode }) {
  if (host !== 'cloud-file-share') return children;
  return (
    <FileAccessContext value={SHARED_FILE}>
      <SingleFileModeProvider>{children}</SingleFileModeProvider>
    </FileAccessContext>
  );
}

async function openNote(host: Host): Promise<Editor> {
  enterHost(host);
  const created = new Editor({
    content: '<p></p>',
    extensions: [StarterKit, WikiLink.configure({ documentPath: NOTE })],
  });
  editor = created;
  if (host === 'cloud-file-share') setEditorSingleFileMode(created, true);
  renderWithI18n(
    <Frame host={host}>
      <EditorContent editor={created} />
    </Frame>,
  );
  act(() => {
    created.commands.focus('end');
  });
  await vi.waitFor(() => expect(created.view.hasFocus()).toBe(true));
  return created;
}

async function typeWikiQuery(query: string): Promise<void> {
  await userEvent.keyboard(`[[[[${query}`);
}

function announced(note: Editor): string | null {
  return note.view.dom.getAttribute('aria-activedescendant');
}

function wikiLinksIn(content: JSONContent): JSONContent['attrs'][] {
  const own = content.type === 'wikiLink' ? [content.attrs] : [];
  return [...own, ...(content.content ?? []).flatMap(wikiLinksIn)];
}

describe('the [[ fallback row in a local single-file window', () => {
  test.each([
    { host: 'desktop-single-file', by: 'Enter' },
    { host: 'browser-single-file', by: 'a click' },
  ] as const)(
    '$host: offers to insert a link, names no file, is the one announced, and $by inserts the link with the typed text as its label',
    async ({ host, by }) => {
      listOnlyTheNote();
      const note = await openNote(host);

      await typeWikiQuery('Packing List');

      const listbox = await screen.findByRole('listbox');
      const row = within(listbox).getByRole('option');
      expect(row).toHaveAccessibleName('Insert link to “Packing List”');
      expect(listbox.textContent).not.toContain('.md');
      expect(listbox.textContent).not.toContain('Insert unresolved link');
      await expect.poll(() => announced(note)).toBe(row.id);

      if (by === 'Enter') await userEvent.keyboard('{Enter}');
      else await userEvent.click(row);

      expect(wikiLinksIn(note.getJSON())).toEqual([
        expect.objectContaining({ target: 'packing-list', alias: 'Packing List', anchor: null }),
      ]);
    },
  );

  test('a failed page load says so with the row’s wording', async () => {
    listBrainEntries.mockRejectedValue(listingUnreachable());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('desktop-single-file');

    await typeWikiQuery('pack');

    await screen.findByRole('option');
    await vi.waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert a link.',
      ),
    );
  });
});

describe('the [[ fallback row outside a local single-file window', () => {
  test.each(['brain', 'cloud-file-share'] as const)(
    '%s: the row keeps its unresolved-link wording and the file it would name',
    async (host) => {
      listOnlyTheNote();
      const note = await openNote(host);

      await typeWikiQuery('pack');

      const listbox = await screen.findByRole('listbox');
      const row = within(listbox).getByRole('option');
      expect(row).toHaveAccessibleName('Insert unresolved link "pack" pack.md');
      await expect.poll(() => announced(note)).toBe(row.id);
    },
  );

  test('brain: a failed page load says so in English', async () => {
    listBrainEntries.mockRejectedValue(listingUnreachable());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('brain');

    await typeWikiQuery('pack');

    await screen.findByRole('option');
    expect(screen.getByRole('status').textContent).toContain(
      'Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert an unresolved link.',
    );
  });
});

test.each([
  { picks: 'a page', query: 'notes', text: 'C# notes', href: '../C%23%20notes.md' },
  { picks: 'an uploaded file', query: 'scan', text: 'scan#1.pdf', href: '../scan%231.pdf' },
  { picks: 'a heading', query: 'a|b#', text: 'a|b#gear', href: '../a%7Cb.md#gear' },
])(
  '$picks whose name a wiki link cannot hold becomes a Markdown link that later typing stays out of',
  async ({ query, text, href }) => {
    listBrainEntries.mockResolvedValue(
      listingOf([
        { kind: 'document', documentPath: 'C# notes.md', docExt: '.md', title: 'C# notes' },
        { kind: 'document', documentPath: 'a|b.md', docExt: '.md', title: 'a|b' },
        { kind: 'asset', path: 'scan#1.pdf' },
      ]),
    );
    publishListedDocuments(['C# notes.md', 'a|b.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    listWikiLinkTargetHeadings.mockResolvedValue([{ level: 2, text: 'Gear', slug: 'gear' }]);
    const note = await openNote('brain');
    setEditorPath(note, 'work/today.md');

    await typeWikiQuery(query);
    await screen.findByRole('option');
    await userEvent.keyboard('{Enter} and more');

    expect(note.getJSON().content?.[0]?.content).toEqual([
      {
        type: 'text',
        text,
        marks: [{ type: 'link', attrs: expect.objectContaining({ href }) }],
      },
      { type: 'text', text: ' and more' },
    ]);
  },
);

describe('headings that take a while', () => {
  const heading = (text: string): HeadingEntry => ({ level: 2, text, slug: text.toLowerCase() });
  const options = () => screen.queryAllByRole('option').map((option) => option.textContent);

  test('are asked for once and listed for what was typed meanwhile', async () => {
    const headings = Promise.withResolvers<HeadingEntry[]>();
    listWikiLinkTargetHeadings.mockReturnValue(headings.promise);
    listOnlyTheNote();
    await openNote('brain');
    await typeWikiQuery('alpha#');
    await expect
      .poll(() => screen.queryByRole('status')?.textContent)
      .toContain('Loading headings');
    await userEvent.keyboard('sum');

    headings.resolve([heading('Overview'), heading('Summary')]);

    await expect.poll(options).toEqual([expect.stringContaining('Summary')]);
    expect(screen.getByRole('status').textContent).not.toContain('Loading headings');
    expect(listWikiLinkTargetHeadings.mock.calls).toEqual([['alpha']]);
  });

  test('of another page: Enter links that page, not a heading of the last one', async () => {
    const beta = Promise.withResolvers<HeadingEntry[]>();
    listWikiLinkTargetHeadings.mockImplementation((target) =>
      target === 'beta' ? beta.promise : Promise.resolve([heading('Summary'), heading('Overview')]),
    );
    listOnlyTheNote();
    const note = await openNote('brain');
    await typeWikiQuery('alpha#');
    await expect.poll(options).toHaveLength(2);
    await userEvent.keyboard('{ArrowDown}');
    await vi.waitFor(() =>
      expect(screen.getByRole('option', { selected: true }).textContent).toContain('Overview'),
    );

    const target = 1 + '[['.length;
    act(() => {
      note.view.dispatch(note.state.tr.insertText('beta', target, target + 'alpha'.length));
    });
    await expect.poll(() => listWikiLinkTargetHeadings.mock.calls).toEqual([['alpha'], ['beta']]);
    await userEvent.keyboard('{Enter}');

    expect(note.getJSON().content?.[0]?.content).toEqual([
      {
        type: 'wikiLink',
        attrs: expect.objectContaining({ target: 'beta', alias: null, anchor: null }),
      },
    ]);
    beta.resolve([]);
  });
});

describe('the [[ menu under a non-English locale', () => {
  test('the single-file row and a failed page load are not shown in English', async () => {
    await act(() => dynamicActivate('fr'));
    listBrainEntries.mockRejectedValue(listingUnreachable());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('desktop-single-file');

    await typeWikiQuery('pack');

    const listbox = await screen.findByRole('listbox');
    const row = within(listbox).getByRole('option');
    expect(row.textContent).toContain('pack');
    expect(row.textContent).not.toContain('Insert link to');
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('[[');
    expect(status.textContent).not.toContain('Failed to load pages');
    expect(status.textContent).not.toContain('Press Escape');
  });

  test('the unresolved-link row in a brain window is not shown in English', async () => {
    await act(() => dynamicActivate('fr'));
    listOnlyTheNote();
    await openNote('brain');

    await typeWikiQuery('pack');

    const row = within(await screen.findByRole('listbox')).getByRole('option');
    expect(row.textContent).toContain('pack');
    expect(row.textContent).not.toContain('Insert unresolved link');
  });

  test('a failed heading load is not shown in English', async () => {
    await act(() => dynamicActivate('fr'));
    listOnlyTheNote();
    listWikiLinkTargetHeadings.mockRejectedValue(new Error('headings unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('desktop-single-file');

    await typeWikiQuery('notes#');

    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('[['));
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('notes');
    expect(status.textContent).not.toContain('Failed to load headings');
    expect(status.textContent).not.toContain('Press Escape');
  });
});

test('typing a heading link while the brain is being set up says headings are available when setup finishes, without reporting a failure', async () => {
  const brainId = '11111111-2222-4333-8444-555555555555';
  const errors = vi.spyOn(console, 'error');
  onTestFinished(() => {
    act(() => presentPendingBrain(null));
    setBrowserBrainId(null);
  });
  setBrowserBrainId(brainId);
  bindPendingBrainPrincipal({
    id: 'creator',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    displayName: 'Creator',
    displayEmail: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-14T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  presentPendingBrain(brainId);
  const client = await vi.importActual<typeof import('@/lib/document-versions-client')>(
    '@/lib/document-versions-client',
  );
  listWikiLinkTargetHeadings.mockImplementation(client.listWikiLinkTargetHeadings);
  listOnlyTheNote();
  await openNote('brain');

  await typeWikiQuery('notes#');

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('Available when setup finishes.'),
  );
  expect(document.body.textContent).not.toContain('Failed to load headings');
  expect(errors).not.toHaveBeenCalled();
});
