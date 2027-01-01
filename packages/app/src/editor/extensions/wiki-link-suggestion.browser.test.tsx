import { type HeadingEntry, LinkFidelity } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, within } from '@testing-library/react';
import { Editor, type Extensions, type JSONContent } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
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
import { loadBrainListing } from '@/lib/brain-listing-loader';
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
import { getEditorContentMarkdownManager } from '../utils/md-singleton';
import { setEditorPath } from './doc-context';
import { setEditorSingleFileMode } from './editor-mode-context';
import { sharedExtensions } from './shared';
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

await loadBrainListing();

const NOTE = 'trip-notes';
const WITH_COMPONENTS = sharedExtensions.filter(({ name }) => name !== 'wikiLink');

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

async function openNote(
  host: Host,
  extensions: Extensions = [StarterKit.configure({ link: false }), LinkFidelity],
): Promise<Editor> {
  enterHost(host);
  const created = new Editor({
    content: '<p></p>',
    extensions: [...extensions, WikiLink.configure({ documentPath: NOTE })],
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
    '$host: offers to insert a link, names no file, is the one announced, and $by inserts the link to the name as typed',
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
        expect.objectContaining({ target: 'Packing List', alias: null, anchor: null }),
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

  test.each([
    ['Brand New.md', 'Brand New.md'],
    ['Brand New.mdx', 'Brand New.mdx'],
    ['tools/Makefile', 'tools/Makefile.md'],
  ])('previews the filename that Create page uses for %s', async (name, filename) => {
    listOnlyTheNote();
    await openNote('brain');

    await typeWikiQuery(name);

    expect(await screen.findByRole('option')).toHaveAccessibleName(
      `Insert unresolved link "${name}" ${filename}`,
    );
  });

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
  { picks: 'a page typed in full', query: 'a|b', text: 'a|b', href: '../a%7Cb.md' },
  {
    picks: 'a page with a label',
    query: 'notes|the plan',
    text: 'the plan',
    href: '../C%23%20notes.md',
  },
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
    await screen.findByRole('option', { selected: true });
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

function apartFromFreshness(content: JSONContent): JSONContent {
  const isFreshness = (key: string) => key === 'sourceDirty';
  return JSON.parse(
    JSON.stringify(content, (key, value) => (isFreshness(key) ? undefined : value)),
  );
}

describe('a name picked behind ![[ is what the page shows once it is opened again', () => {
  beforeEach(() => {
    listBrainEntries.mockResolvedValue(
      listingOf([
        { kind: 'document', documentPath: 'Plan.md', docExt: '.md', title: 'Plan' },
        { kind: 'asset', path: 'Bench/Shelf.jpg' },
        { kind: 'asset', path: 'Bench/trip|guide.png' },
        { kind: 'asset', path: 'Bench/Rota.pdf' },
        { kind: 'asset', path: 'Bench/Mark [1].png' },
        { kind: 'asset', path: 'Bench/scan#1.pdf' },
        { kind: 'asset', path: 'Bench/drop-shot.png ' },
      ]),
    );
    publishListedDocuments(['Plan.md']);
    onTestFinished(() => __resetPageListCacheForTests());
  });

  const SHELF = '![[/Bench/Shelf.jpg|Shelf.jpg]]';

  async function pickOn(written: string, typed: string, prepare = (_note: Editor) => {}) {
    const note = await openNote('brain', WITH_COMPONENTS);
    const markdown = getEditorContentMarkdownManager();
    act(() => {
      note.chain().setContent(markdown.parse(written)).focus('end').run();
      prepare(note);
    });
    await userEvent.keyboard(typed);
    await screen.findByRole('option', { selected: true });
    await userEvent.keyboard('{Enter}');
    const [first] = note.getJSON().content ?? [];
    const page = { type: 'doc', content: first ? [first] : [] };
    const saved = markdown.serialize(page).trim();
    return { note, page, saved, reopened: markdown.parseWithFallback(saved) };
  }

  test.each([
    { typed: '![[[[Shelf', saved: SHELF },
    { typed: '![[[[Rota', saved: '![[/Bench/Rota.pdf|Rota.pdf]]' },
    { typed: 'Map ![[[[Shelf.jpg|map [[', saved: `Map ${SHELF}` },
    { typed: '![[[[trip|guide.png', saved: '![trip|guide.png](./Bench/trip%7Cguide.png)' },
    { typed: '![[[[Rota.pdf|Q4 #1', saved: '![[/Bench/Rota.pdf|Q4 #1]]' },
    { typed: '![[[[Shelf.jpg|map', saved: '![[/Bench/Shelf.jpg|map]]' },
    { typed: '![[[[Rota.pdf|guide', saved: '![[/Bench/Rota.pdf|guide]]' },
    { typed: '![[[[Plan', saved: '![[Plan]]' },
    { typed: '![[[[Mark', saved: '![Mark \\[1\\].png](./Bench/Mark%20%5B1%5D.png)' },
    { typed: 'See ![[[[Mark', saved: 'See ![Mark \\[1\\].png](./Bench/Mark%20%5B1%5D.png)' },
    { typed: 'See ![[[[scan', saved: 'See \\![scan#1.pdf](./Bench/scan%231.pdf)' },
    { typed: 'See ![[[[drop', saved: 'See ![drop-shot.png ](./Bench/drop-shot.png%20)' },
    { typed: 'See ![[[[Shelf', saved: `See ${SHELF}` },
    { typed: '- ![[[[Shelf', saved: `- ${SHELF}` },
    { typed: 'Rack{Shift>}{Enter}{/Shift}![[[[Shelf', saved: `Rack\\\n${SHELF}` },
    { typed: '(![[[[Shelf', saved: `(${SHELF}` },
    { typed: '“![[[[Shelf', saved: `“${SHELF}` },
    { written: '看', typed: '![[[[Shelf', saved: `看${SHELF}` },
    { written: 'ดู', typed: '![[[[Shelf', saved: `ดู${SHELF}` },
    { written: `See ${SHELF}`, typed: '![[[[Shelf', saved: `See ${SHELF}${SHELF}` },
    { typed: 'Look![[[[Plan', saved: 'Look\\![[Plan]]' },
    { typed: 'No 7![[[[Shelf', saved: 'No 7\\![[/Bench/Shelf.jpg|Shelf.jpg]]' },
    { written: 'Regardé', typed: '![[[[Plan', saved: 'Regardé\\![[Plan]]' },
    { written: 'See \\!', typed: '[[[[Plan', saved: 'See \\![[Plan]]' },
    { typed: '`(!`[[[[Shelf', saved: '`(!`[[/Bench/Shelf.jpg|Shelf.jpg]]' },
    { typed: '`run()!`[[[[Plan', saved: '`run()!`[[Plan]]' },
    { typed: '**(!**[[[[Plan', saved: '**(!**[[Plan]]' },
  ])('$saved', async ({ written = '', typed, saved }) => {
    const picked = await pickOn(written, typed);
    expect(picked.saved).toBe(saved);
    expect(apartFromFreshness(picked.page).content).toEqual(
      apartFromFreshness(picked.reopened).content,
    );
  });

  test('Enter before the file list arrives keeps the full embed query', async () => {
    const listing = Promise.withResolvers<BrainListing>();
    listBrainEntries.mockReturnValue(listing.promise);
    const note = await openNote('brain', WITH_COMPONENTS);
    await userEvent.keyboard('![[[[Shelf|200{Enter}');
    listing.resolve(listingOf([]));

    expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trim()).toBe(
      '![[shelf-200\\|Shelf\\|200]]',
    );
  });

  test('correcting an embed before its label keeps the label', async () => {
    const { saved } = await pickOn('', 'Pla', (note) => {
      note.commands.setContent('![[|trip plan]]');
      note.commands.setTextSelection(4);
    });
    expect(saved).toBe('![[Plan|trip plan]]');
  });

  test('a component between the caret and the closing brackets stays on the page', async () => {
    const { page } = await pickOn('', 'Pla', (note) => {
      note.commands.insertContent([
        { type: 'text', text: '[[' },
        { type: 'jsxInline' },
        { type: 'text', text: ']]' },
      ]);
      note.commands.setTextSelection(3);
    });
    expect(page.content[0]?.content).toMatchObject([
      { type: 'wikiLink' },
      { type: 'jsxInline' },
      { type: 'text', text: ']]' },
    ]);
  });

  test('a number after a bar keeps the picture’s filename on the embed', async () => {
    const picked = await pickOn('', '![[[[Shelf|200');
    expect(picked.saved).toBe(SHELF);
  });

  test.each([
    { place: 'a cell', prepare: () => {} },
    { place: 'a list in a cell', prepare: (note: Editor) => note.commands.toggleBulletList() },
    { place: 'a quote in a cell', prepare: (note: Editor) => note.commands.toggleBlockquote() },
  ])('in $place it is a picture as well', async ({ prepare }) => {
    const { page, saved } = await pickOn(
      '| Rack |\n| --- |\n| x |',
      '{Backspace}![[[[Shelf',
      (note) => prepare(note),
    );
    expect(saved).toContain('![[/Bench/Shelf.jpg\\|Shelf.jpg]]');
    expect(JSON.stringify(page)).toContain('"componentName":"WikiEmbedImage"');
  });

  test('and one writes on behind a picture in a sentence, with the next name from the list', async () => {
    const { note } = await pickOn('', 'See ![[[[Shelf');
    await userEvent.keyboard(' and [[[[Plan');
    await screen.findByRole('option');
    await userEvent.keyboard('{Enter}, please');

    expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trim()).toBe(
      `See ${SHELF} and [[Plan]], please`,
    );
  });

  test.each([
    { typed: 'See ![[[[foo [[x', text: 'See !', alias: 'foo [x' },
    { typed: '![[[[foo [[x', text: '!', alias: 'foo [x' },
    { typed: 'See ![[[[foo [[x </Bar>', text: 'See !', alias: 'foo [x </Bar>' },
  ])('a missing page no embed can name stays a link: $typed', async ({ typed, text, alias }) => {
    const { note, page } = await pickOn('', typed);
    expect(note.state.doc.textBetween(0, note.state.doc.content.size, '', '')).toBe(text);
    expect(wikiLinksIn(page)).toEqual([expect.objectContaining({ alias })]);
  });

  test.each(['', '\n\n## Next rack', '\n\n##', '\n\n- [ ]'])(
    'and one writes on below the picture, above %j',
    async (below) => {
      const note = await openNote('brain', WITH_COMPONENTS);
      const markdown = getEditorContentMarkdownManager();
      act(() => {
        note
          .chain()
          .setContent(markdown.parse(`Rack${below}`))
          .setTextSelection(5)
          .run();
      });
      await userEvent.keyboard('{Enter}![[[[Shelf');
      await screen.findByRole('option', { selected: true });
      await userEvent.keyboard('{Enter}The rack is new.');

      expect(markdown.serialize(note.getJSON()).trim()).toBe(
        `Rack\n\n![[/Bench/Shelf.jpg|Shelf.jpg]]\n\nThe rack is new.${below}`,
      );
    },
  );
});

describe('[[# lists the headings of the page one is on', () => {
  async function openPageWithHeadings() {
    const note = await openNote('brain', WITH_COMPONENTS);
    const page =
      '# Harbour\n\n## Loan kit\n\n## Rope | knots\n\n## Plan [draft\n\n## [[Costs]]\n\n## Loan kit\n\n## Cabin %%ask Ana%%\n\n## Tide %%late%%\n\n## Tide\n\n## %%to do%%\n\nBring';
    const read = getEditorContentMarkdownManager().parse(page);
    act(() => void note.chain().setContent(read).focus('end').run());
    await userEvent.keyboard(' ');
    return note;
  }
  const options = () => screen.queryAllByRole('option').map((option) => option.textContent);

  test.each([
    { typed: '#loan', offered: ['H2Loan kit', 'H2Loan kit'], picked: '[[#Loan kit]]' },
    { typed: '#loan', offered: ['H2Loan kit', 'H2Loan kit'], down: 1, picked: '[[#loan-kit-1]]' },
    {
      typed: '#loan|the list',
      offered: ['H2Loan kit', 'H2Loan kit'],
      down: 1,
      picked: '[[#loan-kit-1|the list]]',
    },
    { typed: '#rope', offered: ['H2Rope | knots'], picked: '[[#rope-knots]]' },
    { typed: '#plan', offered: ['H2Plan [draft'], picked: '[[#plan-draft]]' },
    { typed: '#cost', offered: ['H2Costs'], picked: '[[#Costs]]' },
    { typed: '#cabin', offered: ['H2Cabin'], picked: '[[#Cabin]]' },
    { typed: '#tide', offered: ['H2Tide', 'H2Tide late'], picked: '[[#Tide]]' },
    { typed: '#tide', offered: ['H2Tide', 'H2Tide late'], down: 1, picked: '[[#Tide late|Tide]]' },
    { typed: '#do', offered: [], picked: '[[#do]]' },
    { typed: '#Mooring', offered: [], picked: '[[#Mooring]]' },
  ])('$typed: Enter writes $picked', async ({ typed, offered, down = 0, picked }) => {
    const note = await openPageWithHeadings();
    await typeWikiQuery(typed);
    await expect.poll(options).toEqual(offered);

    await userEvent.keyboard(`${'{ArrowDown}'.repeat(down)}{Enter} along.`);

    const saved = getEditorContentMarkdownManager().serialize(note.getJSON());
    expect(saved).toContain(`Bring ${picked} along.`);
  });

  test('an unreadable label leaves the heading query editable', async () => {
    listOnlyTheNote();
    const note = await openPageWithHeadings();
    await typeWikiQuery('#loan|under < 5');
    await userEvent.keyboard('{Enter}Next');

    expect(note.state.doc.textBetween(0, note.state.doc.content.size, '\n')).toContain(
      'Bring [[#loan|under < 5\nNext',
    );
  });

  test.each([
    ['#loan', 'loan-kit-1'],
    ['#', 'Loan kit'],
  ])('a label keeps the heading chosen with the arrow keys after %s', async (query, anchor) => {
    listOnlyTheNote();
    const note = await openPageWithHeadings();
    await typeWikiQuery(query);
    await expect.poll(() => options()[1]).toBe('H2Loan kit');

    await userEvent.keyboard('{ArrowDown}|the list{Enter}');

    expect(getEditorContentMarkdownManager().serialize(note.getJSON())).toContain(
      `Bring [[#${anchor}|the list]]`,
    );
  });

  test('Enter behind a query that names no heading begins a new line', async () => {
    const note = await openPageWithHeadings();
    await typeWikiQuery('#^note');
    await expect.element(screen.getByRole('status')).toHaveTextContent('No headings match "^note"');

    await userEvent.keyboard('{Enter}Next');

    expect(note.state.doc.lastChild?.textContent).toBe('Next');
    expect(note.state.doc.textBetween(0, note.state.doc.content.size, '\n')).toContain(
      'Bring [[#^note\nNext',
    );
  });

  test('a page without headings says so', async () => {
    await openNote('brain');
    await typeWikiQuery('#');
    await expect.element(screen.getByRole('status')).toHaveTextContent('No headings yet.');
  });
});

test.each([
  ['[[]] later', '[[Atlas]] later'],
  ['[[as#south|coast]] later', '[[Atlas#south|coast]] later'],
  ['[[|coast is closed later', '[[Atlas]]|coast is closed later'],
  ['[[ <code>end]]</code>', '[[Atlas]] `end]]`'],
  ['[[ stays <span data-escape-mark>]]</span>', '[[Atlas]] stays \\]\\]'],
])('picking a page inside %s leaves one link and the words behind it', async (written, saved) => {
  listBrainEntries.mockResolvedValue(
    listingOf([{ kind: 'document', documentPath: 'Atlas.md', docExt: '.md', title: 'Atlas' }]),
  );
  const note = await openNote('brain', WITH_COMPONENTS);
  act(() => {
    note.commands.setContent(written);
    note.commands.setTextSelection(3);
  });
  await userEvent.keyboard('Atl');
  await userEvent.click(await screen.findByRole('option', { name: /Atlas/ }));
  expect(note.getJSON().content?.[0]?.content?.[0]?.type).toBe('wikiLink');
  expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trimEnd()).toBe(saved);
});

test.each([
  ['[Budget [draft, |numbers from Ann]]', '[Budget [draft, [[Atlas]]numbers from Ann]]'],
  [
    'Ask |about ten more words up to here ]] and on',
    'Ask [[Atlas]]about ten more words up to here ]] and on',
  ],
  ['Ask |]] later', 'Ask [[Atlas]] later'],
])('a link typed anew into "%s" leaves the words behind it alone', async (written, saved) => {
  listBrainEntries.mockResolvedValue(
    listingOf([{ kind: 'document', documentPath: 'Atlas.md', docExt: '.md', title: 'Atlas' }]),
  );
  const note = await openNote('brain', WITH_COMPONENTS);
  act(() => {
    note.commands.setContent(written.replace('|', ''));
    note.commands.setTextSelection(1 + written.indexOf('|'));
  });
  await typeWikiQuery('Atl');
  await userEvent.click(await screen.findByRole('option', { name: /Atlas/ }));
  expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trimEnd()).toBe(saved);
});

test.each([
  ['one bracket too many was taken back', '{Backspace}{Backspace}{Backspace}[[Atl'],
  ['a stray bracket was typed and taken back', '{Backspace}{Backspace}[[{Backspace}Atl'],
  ['its line was split and joined again', '{Enter}{Backspace}{Backspace}{Backspace}Atl'],
])('a link keeps its section and label when %s', async (_what, keys) => {
  listBrainEntries.mockResolvedValue(
    listingOf([{ kind: 'document', documentPath: 'Atlas.md', docExt: '.md', title: 'Atlas' }]),
  );
  const note = await openNote('brain', WITH_COMPONENTS);
  act(() => {
    note.commands.setContent('Ask [[as#south|coast]] later');
    note.commands.setTextSelection(1 + 'Ask [[as'.length);
  });

  await userEvent.keyboard(keys);
  await userEvent.click(await screen.findByRole('option', { name: /Atlas/ }));

  expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trimEnd()).toBe(
    'Ask [[Atlas#south|coast]] later',
  );
});

test('a link typed anew leaves the words behind it alone while someone else writes in the line', async () => {
  listBrainEntries.mockResolvedValue(
    listingOf([{ kind: 'document', documentPath: 'Atlas.md', docExt: '.md', title: 'Atlas' }]),
  );
  const note = await openNote('brain', WITH_COMPONENTS);
  act(() => {
    note.commands.setContent('Ask about it ]] today');
    note.commands.setTextSelection(1 + 'Ask '.length);
  });
  await typeWikiQuery('At');
  act(() => {
    const { tr, selection, doc, schema } = note.state;
    const line = schema.nodes.paragraph.create(null, schema.text(`Please ${doc.textContent}`));
    tr.replaceWith(0, doc.content.size, line);
    tr.setSelection(TextSelection.create(tr.doc, selection.from + 'Please '.length));
    note.view.dispatch(tr.setMeta(ySyncPluginKey, { isChangeOrigin: true }));
  });

  await userEvent.keyboard('l');
  await userEvent.click(await screen.findByRole('option', { name: /Atlas/ }));

  expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trimEnd()).toBe(
    'Please Ask [[Atlas]]about it ]] today',
  );
});

test('Enter before the page list arrives leaves one corrected link and the words behind it', async () => {
  const listing = Promise.withResolvers<BrainListing>();
  listBrainEntries.mockReturnValue(listing.promise);
  const note = await openNote('brain');
  act(() => {
    note.commands.setContent('[[as#south|coast]] later');
    note.commands.setTextSelection(3);
  });
  await userEvent.keyboard('Atl{Enter}');
  listing.resolve(listingOf([]));
  expect(note.getJSON().content?.[0]?.content?.[0]?.type).toBe('wikiLink');
  expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trimEnd()).toBe(
    '[[Atlas#south|coast]] later',
  );
});

test.each([
  { picks: 'a page', query: 'plan|what we do', target: 'Plan', anchor: null },
  { picks: 'a heading', query: 'Plan#ge|what we do', target: 'Plan', anchor: 'gear' },
  { picks: 'a file', query: 'scan|what we do', target: '/scan.pdf', anchor: null },
])('$picks picked behind a bar shows the words typed there', async ({ query, target, anchor }) => {
  listBrainEntries.mockResolvedValue(
    listingOf([
      { kind: 'document', documentPath: 'Plan.md', docExt: '.md', title: 'Plan' },
      { kind: 'document', documentPath: 'What we do.md', docExt: '.md', title: 'What we do' },
      { kind: 'asset', path: 'scan.pdf' },
    ]),
  );
  publishListedDocuments(['Plan.md', 'What we do.md']);
  onTestFinished(() => __resetPageListCacheForTests());
  listWikiLinkTargetHeadings.mockResolvedValue([
    { level: 2, text: 'What we do', slug: 'what-we-do' },
    { level: 2, text: 'Gear', slug: 'gear' },
  ]);
  const note = await openNote('brain');

  await typeWikiQuery(query);
  await screen.findByRole('option', { selected: true });
  await userEvent.keyboard('{Enter}');

  expect(note.getJSON().content?.[0]?.content).toEqual([
    { type: 'wikiLink', attrs: expect.objectContaining({ target, alias: 'what we do', anchor }) },
  ]);
  const chip = within(note.view.dom).getByRole('button');
  expect.soft(chip).toHaveAccessibleName(/what we do/);

  act(() => note.view.dispatch(note.state.tr.setNodeAttribute(1, 'alias', 'next steps')));

  expect(chip).toHaveTextContent('next steps');
  expect(chip).toHaveAccessibleName(/next steps/);
});

test.each([
  { query: 'Plan#cab', row: 'H2Cabin', picked: '[[Plan#cabin]]' },
  { query: 'Plan#late', row: 'H2Tide %%late%%', picked: '[[Plan#tide-late|Plan#Tide]]' },
  { query: 'Plan#late|then', row: 'H2Tide %%late%%', picked: '[[Plan#tide-late|then]]' },
  { query: 'Plan#fare bo', row: 'H2Fare %%ask Bo%%', picked: '[[Plan#fare-ask-bo|Plan#Fare]]' },
])(
  'a heading of another page is linked by the words one sees: $query',
  async ({ query, row, picked }) => {
    listBrainEntries.mockResolvedValue(
      listingOf([{ kind: 'document', documentPath: 'Plan.md', docExt: '.md', title: 'Plan' }]),
    );
    publishListedDocuments(['Plan.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    listWikiLinkTargetHeadings.mockResolvedValue([
      { level: 2, text: 'Cabin %%ask Ana%%', slug: 'cabin-ask-ana' },
      { level: 2, text: 'Tide %%late%%', slug: 'tide-late' },
      { level: 2, text: 'Tide', slug: 'tide' },
      { level: 2, text: 'Fare %%ask Ana%%', slug: 'fare-ask-ana' },
      { level: 2, text: 'Fare %%ask Bo%%', slug: 'fare-ask-bo' },
    ]);
    const note = await openNote('brain');

    await typeWikiQuery(query);
    const [first] = await screen.findAllByRole('option');
    expect(first).toHaveTextContent(row);
    await userEvent.keyboard('{Enter}');

    expect(getEditorContentMarkdownManager().serialize(note.getJSON()).trimEnd()).toBe(picked);
  },
);

test('a page picked while bold is on is bold, and so is what is typed behind it', async () => {
  listBrainEntries.mockResolvedValue(
    listingOf([{ kind: 'document', documentPath: 'Plan.md', docExt: '.md', title: 'Plan' }]),
  );
  publishListedDocuments(['Plan.md']);
  onTestFinished(() => __resetPageListCacheForTests());
  const note = await openNote('brain');

  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}see ');
  await typeWikiQuery('Plan');
  await screen.findByRole('option');
  await userEvent.keyboard('{Enter} now');

  const bold = [{ type: 'bold' }];
  expect(note.getJSON().content?.[0]?.content).toMatchObject([
    { type: 'text', text: 'see ', marks: bold },
    { type: 'wikiLink', attrs: { target: 'Plan' }, marks: bold },
    { type: 'text', text: ' now', marks: bold },
  ]);
});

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

test.each([
  ['API', 'API'],
  ['{ArrowUp}', 'annual-planning-index'],
  ['annual pla', 'annual-planning-index'],
])(
  'the first Enter for %s distinguishes initials from a name in a new link',
  async (keys, target) => {
    listBrainEntries.mockResolvedValue(
      listingOf([
        {
          kind: 'document',
          documentPath: 'annual-planning-index.md',
          docExt: '.md',
          title: 'Annual Planning Index',
          isSymlink: false,
          targetPath: null,
        },
      ]),
    );
    const note = await openNote('brain');
    await typeWikiQuery(keys === '{ArrowUp}' ? 'API' : keys);
    const list = await screen.findByRole('listbox');
    await vi.waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(2));
    const [match, create] = within(list).getAllByRole('option');
    expect(match.textContent).toContain('Annual Planning Index');
    expect(create.textContent).toContain('Insert unresolved link');
    if (keys === '{ArrowUp}') await userEvent.keyboard(keys);
    await expect.poll(() => announced(note)).toBe(target === 'API' ? create.id : match.id);
    await userEvent.keyboard('{Enter}');
    expect(wikiLinksIn(note.getJSON())).toEqual([expect.objectContaining({ target })]);
  },
);

test.each([
  { query: 'API', path: 'Capital plan.pdf', target: 'API' },
  { query: 'API', path: 'Annual planning index.png', target: 'API' },
  { query: 'plan.pdf', path: 'Projektplan.pdf', target: '/Projektplan.pdf' },
  { query: 'png', path: 'photos/lake.png', target: 'png' },
  { query: 'photos/lake.png', path: 'photos/lake.png', target: '/photos/lake.png' },
  { query: 'lake.pn', path: 'photos/lake.png', target: '/photos/lake.png' },
  { query: 'guides/setup.md', path: 'guides/setup.mdx', target: 'guides/setup.md' },
])('Enter on $query beside the file $path links to $target', async ({ query, path, target }) => {
  listBrainEntries.mockResolvedValue(
    listingOf([
      path.endsWith('.mdx')
        ? {
            kind: 'document',
            documentPath: path,
            docExt: '.mdx',
            title: 'setup',
            isSymlink: false,
            targetPath: null,
          }
        : { kind: 'asset', path },
    ]),
  );
  const note = await openNote('brain');
  await typeWikiQuery(query);
  const list = await screen.findByRole('listbox');
  await vi.waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(2));
  const [file, create] = within(list).getAllByRole('option');
  expect(file.textContent).toContain(path.replace(/\.mdx$/, ''));
  expect(create.textContent).toContain('Insert unresolved link');
  await userEvent.keyboard('{Enter}');
  expect(wikiLinksIn(note.getJSON())).toEqual([expect.objectContaining({ target })]);
});

test.each(['Home/Planning/2027 budget', '2027 budget'])(
  'a folder alone never completes a link to its page with title %s',
  async (title) => {
    listBrainEntries.mockResolvedValue(
      listingOf([
        {
          kind: 'document',
          documentPath: 'Home/Planning/2027 budget.md',
          docExt: '.md',
          title,
          isSymlink: false,
          targetPath: null,
        },
      ]),
    );
    const note = await openNote('brain');
    await typeWikiQuery('Plan');
    const list = await screen.findByRole('listbox');
    await vi.waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(2));
    expect(within(list).getAllByRole('option')[0].textContent).toContain('2027 budget');
    await userEvent.keyboard('{Enter}');
    expect(wikiLinksIn(note.getJSON())).toEqual([expect.objectContaining({ target: 'Plan' })]);
  },
);
