import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseMarkdownToMdast } from '@inkeep/openknowledge-core/markdown';
import { matchMarkdownLinks } from '@inkeep/openknowledge-core/markdown/inline-link';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { EditorFooter } from '@/components/EditorFooter';
import { OUTLINE_NAV_EVENT, type OutlineNavDetail } from '@/components/OutlinePanel';
import { documentIndexOf } from '@/editor/document-index';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { useSelectionStats } from '@/hooks/use-selection-stats';
import { dynamicActivate } from '@/lib/activate-locale';
import { pushRoute } from '@/lib/app-route';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { i18n } from '@/lib/i18n';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { writeSidebarDragPayload } from '@/lib/sidebar-drag';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { evictCmEditor, subscribePoolEviction } from './editor-cache';
import { docTabId } from './editor-tabs';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  uploadRefusal,
} from './image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  hasPendingCloudUploads,
} from './image-upload/cloud-upload-queue';
import { subscribePreviewTabPromotion } from './preview-tab-promotion';
import { ProviderPool } from './provider-pool.test-helper';
import { markReadOnlyDocumentProvider } from './read-only-document';
import { applyRawMdxNavigation, SourceEditor } from './SourceEditor';
import {
  __resetScrollRestoreCoordination,
  registerLandingScrollOwner,
} from './scroll-restore-coordination';
import { getSelectionContext, readCurrentSelectionContext } from './selection-context';
import { SELECTION_STATS_DEBOUNCE_MS } from './selection-stats';
import { SIDEBAR_DROP_INSERT_ATTRIBUTE } from './sidebar-drop';
import {
  clearPendingSourceNavigationsForTest,
  peekPendingSourceNavigation,
  rememberPendingSourceNavigation,
} from './source-editor-navigation';
import { getSharedMarkdownManager } from './utils/md-singleton';

function listPages(...documentPaths: readonly string[]): void {
  setPageListCache({
    pages: new Set(documentPaths),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Set(documentPaths.map((documentPath) => storedDocumentPath(documentPath))),
      true,
    ),
  });
  onTestFinished(__resetPageListCacheForTests);
}

function pageHash(documentPath: string, anchor?: string | null): string {
  return hashFromDocPath(storedDocumentPath(documentPath), anchor);
}

const listBrainEntries = vi.hoisted(() =>
  vi.fn(async (): Promise<BrainListing> => ({ entries: [] })),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

vi.mock(import('@/lib/document-versions-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  listWikiLinkTargetHeadings: async () => [
    { level: 2, text: 'Gear', slug: 'gear' },
    { level: 2, text: 'Cabin %%ask Ana%%', slug: 'cabin-ask-ana' },
    { level: 2, text: 'Nodejs %%draft%%', slug: 'nodejs-draft' },
    { level: 2, text: 'Node.js', slug: 'node-js' },
  ],
}));

const originalFetch = globalThis.fetch;
const mountedPaths = new Set<string>();

function makeProvider(
  documentPath: string,
  content = '# heading\n\nbody',
): { provider: HocuspocusProvider; ytext: Y.Text; awareness: Awareness } {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, content);
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    configuration: { name: documentPath },
    destroy: () => {
      awareness.destroy();
      document.destroy();
    },
  } as unknown as HocuspocusProvider;
  mountedPaths.add(documentPath);
  return { provider, ytext, awareness };
}

function Harness({
  provider,
  ytext,
  wordWrap,
  sourceModeActive = true,
  isSlideDeck = false,
}: {
  provider: HocuspocusProvider;
  ytext: Y.Text;
  wordWrap: boolean;
  sourceModeActive?: boolean;
  isSlideDeck?: boolean;
}) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': wordWrap }}>
      <SourceEditor
        documentPath={provider.configuration.name ?? 'test-source'}
        ytext={ytext}
        provider={provider}
        isSourceModeActive={sourceModeActive}
        isSlideDeck={isSlideDeck}
      />
    </PersonalSettingsTestProvider>
  );
}

async function findCmContent(container: HTMLElement): Promise<HTMLElement> {
  return waitFor(() => {
    const content = container.querySelector<HTMLElement>('.cm-content');
    if (content === null) throw new Error('the source editor has not mounted');
    return content;
  });
}

describe('SourceEditor host contract', () => {
  test('renames the mounted CodeMirror textbox when the app language changes', async () => {
    const { provider, ytext } = makeProvider('source-editor-language-switch');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    expect(within(container).getByRole('textbox', { name: 'Markdown source' })).toBe(content);

    await act(() => dynamicActivate('fr'));

    expect(within(container).getByRole('textbox', { name: 'Source markdown' })).toBe(content);
  });

  const heldUploads: (() => void)[] = [];

  afterEach(async () => {
    for (const release of heldUploads.splice(0)) release();
    try {
      await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
    } finally {
      cleanup();
      i18n.activate('en');
      for (const documentPath of mountedPaths) {
        evictCmEditor(documentPath);
      }
      mountedPaths.clear();
    }
  });

  async function openForPictures(text: string, at: number, end = at, isSlideDeck = false) {
    const path = 'docs/note.md';
    const { provider, ytext } = makeProvider(path, text);
    const editor = (sourceModeActive: boolean) => (
      <Harness
        provider={provider}
        ytext={ytext}
        wordWrap
        sourceModeActive={sourceModeActive}
        isSlideDeck={isSlideDeck}
      />
    );
    const { container, rerender } = render(editor(true));
    const content = await findCmContent(container);
    const entry = getFullPageCmEntryForDoc(path);
    if (!entry) throw new Error('Expected the Markdown editor');
    const { view } = entry;
    view.dispatch({ selection: { anchor: at, head: end } });
    view.focus();
    const cloud = lifecycleCloud();
    installTestCloudUploadQueue();
    vi.stubGlobal('fetch', cloud.fetch);
    onTestFinished(() => {
      __resetCloudUploadQueueForTests();
      setBrowserBrainId(null);
      vi.unstubAllGlobals();
    });
    const pictures = (...names: string[]) => {
      const transfer = new DataTransfer();
      for (const name of names) {
        transfer.items.add(new File([assetBytes('png')], name, { type: 'image/png' }));
      }
      return transfer;
    };
    const paste = (clipboardData = pictures('map.png')) =>
      content.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    const pasteWeb = (html: string, data = pictures('map.png')) => {
      data.setData('text/html', html);
      paste(data);
    };
    const drop = (x: number, y: number) =>
      content.dispatchEvent(
        new DragEvent('drop', {
          dataTransfer: pictures('map.png'),
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
        }),
      );
    const addPropertyInPageView = () => {
      rerender(editor(false));
      ytext.doc?.transact(() => ytext.insert(0, properties), 'page view');
      rerender(editor(true));
    };
    const placeholders = () => content.querySelectorAll('[data-upload-widget]').length;
    return {
      view,
      content,
      ytext,
      cloud,
      paste,
      pasteWeb,
      drop,
      pictures,
      placeholders,
      addPropertyInPageView,
    };
  }

  function holdUpload(name: string) {
    const { promise, resolve } = Promise.withResolvers<void>();
    heldUploads.push(resolve);
    const { fetch } = globalThis;
    globalThis.fetch = async (input, init) => {
      const answer = await fetch(input, init);
      if (answer.status === 201 && (await answer.clone().json()).name === name) await promise;
      return answer;
    };
    return resolve;
  }

  function holdBytes({ refused }: { readonly refused: boolean }) {
    const { promise, resolve } = Promise.withResolvers<void>();
    heldUploads.push(resolve);
    const { fetch } = globalThis;
    globalThis.fetch = async (input, init) => {
      if (init?.method !== 'PUT') return fetch(input, init);
      await promise;
      return refused ? uploadRefusal('urn:openknowledge:error:file-too-large') : fetch(input, init);
    };
    return resolve;
  }

  const caret = ({ state }: EditorView) => state.selection.main.head;
  const uploadsSettle = () => vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));

  const properties = '---\ntitle: Coast\n---\n';
  const image = '<img src="/docs/map.png" />';
  const secondImage = '<img src="/docs/bay.png" />';
  const undo = () => userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  const redo = () => userEvent.keyboard('{ControlOrMeta>}{Shift>}Z{/Shift}{/ControlOrMeta}');

  test('a pasted web picture keeps its description, title and link on the saved copy', async () => {
    const { ytext, pasteWeb } = await openForPictures('', 0);
    pasteWeb(
      '<a href="https://example.org/Route_(map_(north))"><img src="/trail.png" alt="Trail map" title="North loop"></a>',
    );
    const saved =
      '[![Trail map](/docs/map.png "North loop")](https://example.org/Route_(map_(north)))\n';
    await vi.waitFor(() => expect(ytext.toString()).toBe(saved));
    await uploadsSettle();
  });

  test.each([
    ['<b title="', '>', '>'],
    ['{', '} north', '} north'],
    ['Admission $10', '*Pine* & _oak_', '*Pine* & _oak_'],
    ['Market $$', 'Stall', 'Stall'],
    ['Market $$$', 'Stall $$', 'Stall $$'],
    ['Trail', 'Cove\'s "pine" (west)', "Cove's 'pine' (west)"],
  ])(
    'a pasted web picture described as %s keeps its words as words and can be found for renaming',
    async (alt, copied, title) => {
      const { ytext, pasteWeb } = await openForPictures('See it.', 4);
      pasteWeb(`<img src="/trail.png" alt='${alt}' title="${copied.replaceAll('"', '&quot;')}">`);
      await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
      await uploadsSettle();
      const saved = ytext.toString();
      expect(parseMarkdownToMdast(saved).children).toMatchObject([
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: 'See ' },
            { type: 'image', url: '/docs/map.png', alt, title },
            { type: 'text', value: 'it.' },
          ],
        },
      ]);
      expect(matchMarkdownLinks(saved)).toMatchObject([{ image: true, href: '/docs/map.png' }]);
      const page = getSharedMarkdownManager();
      expect(page.serialize(page.parse(saved)).trimEnd(), 'as the page view writes it').toBe(saved);
    },
  );

  test.each([
    ['## See ‸it.\n', 'north_map'],
    ['## See ‸it.\n', 'Market $$'],
    ['Lunch $$$ with ‸it.\n', 'Market $$'],
    ['Lunch $$ or ‸dinner.\n', 'Market $$'],
    ['- Lunch $$$ with it.‸\n', 'Market $$'],
    ['Lunch ![Market \\$$$](/stall.png) or ‸dinner.\n', 'Dinner $$'],
  ])(
    'the next edit in the page view leaves the pictures as they were written in %s',
    async (text, alt) => {
      const { ytext, pasteWeb } = await openForPictures(text.replace('‸', ''), text.indexOf('‸'));
      pasteWeb(`<img src="/trail.png" alt="${alt}">`);
      await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
      await uploadsSettle();
      const saved = ytext.toString();
      const pictures = matchMarkdownLinks(saved).map(({ start, end }) => saved.slice(start, end));
      const page = getSharedMarkdownManager();
      const shown = page.parse(saved);
      expect(JSON.stringify(shown)).toContain(`"alt":"${alt}"`);
      expect(pictures.at(-1)).toContain('/docs/map.png');
      const written = page.serialize(shown);
      for (const picture of pictures) expect(written).toContain(picture);
    },
  );

  test('a pasted web picture whose title would pair up with a price goes on its own line', async () => {
    const { ytext, pasteWeb } = await openForPictures('Lunch $$$ or dinner.\n', 13);
    pasteWeb('<img src="/trail.png" alt="Stall" title="$$$$">');
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
    await uploadsSettle();
    expect(ytext.toString()).toContain('or \n\n![Stall]');
  });

  test('a web picture whose file the page shows already never lands in a formula', async () => {
    const before = 'Lunch ![Gate](/docs/map.png) and ';
    const { ytext, pasteWeb } = await openForPictures(`${before}$$x y$$.\n`, before.length + 4);
    pasteWeb('<img src="/trail.png" alt="Trail">');
    await vi.waitFor(() => expect(ytext.toString()).toContain('Trail'));
    await uploadsSettle();
    expect(ytext.toString()).toBe(`${before}$$x \n\n![Trail](/docs/map.png)\n\ny$$.\n`);
  });

  test('a pasted web picture whose title would close an open brace goes on its own line', async () => {
    const { ytext, pasteWeb } = await openForPictures('Set { here.', 6);
    pasteWeb(`<img src="/trail.png" alt="Trail" title="}<br/>">`);
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
    await uploadsSettle();
    expect(ytext.toString()).toBe('Set { \n\n![Trail](/docs/map.png "}\\<br/>")\n\nhere.');
  });

  test('a pasted web picture keeps its letters and link in one table cell', async () => {
    const row = '| Route |\n| --- |\n| ';
    const { ytext, pasteWeb, pictures } = await openForPictures(`${row} |\n`, row.length);
    const words = '*Pine* _Path_ `map` &copy; [2] | {west}';
    const label = words.replace('&', '&amp;').replace(' `map`', '\n`map`');
    pasteWeb(
      `<a href="https://grove.example/west path/*_[2]&amp;copy;"><img src="/trail.png" alt="${label}" title="${label}"></a>`,
      pictures('trail map.png'),
    );
    await vi.waitFor(() => expect(ytext.toString()).toContain('map.png'));
    await uploadsSettle();
    const picture = { type: 'image', url: '/docs/trail%20map.png', alt: words, title: words };
    const link = {
      type: 'link',
      url: 'https://grove.example/west%20path/*_[2]&copy;',
      children: [picture],
    };
    expect(parseMarkdownToMdast(ytext.toString()).children).toMatchObject([
      { type: 'table', children: [{}, { children: [{ type: 'tableCell', children: [link] }] }] },
    ]);
  });

  test.each(['javascript:noop()', 'javascript&amp;colon;noop()', '/routes'])(
    'a pasted web picture that leads to %s comes without the link',
    async (href) => {
      const { ytext, pasteWeb } = await openForPictures('See it.', 4);
      pasteWeb(`<a href="${href}"><img src="/trail.png" alt="Trail"></a>`);
      await vi.waitFor(() => expect(ytext.toString()).toBe('See ![Trail](/docs/map.png)it.'));
      await uploadsSettle();
    },
  );

  test.each(
    [
      { text: '- [x]‸ Dock\n', written: '- [x] ‸\n\n   Dock\n' },
      { text: '- ‸Coast\n', written: '- ‸\n\n  Coast\n' },
    ].flatMap((place) => [
      { ...place, kind: 'picture file', html: '', saved: image },
      {
        ...place,
        kind: 'web picture',
        html: '<img src="/trail.png" alt="Trail">',
        saved: '![Trail](/docs/map.png)',
      },
    ]),
  )(
    'a $kind goes on a line of its own at the mark in $text',
    async ({ text, written, html, saved }) => {
      const at = text.indexOf('‸');
      const { ytext, paste, pasteWeb, pictures } = await openForPictures(text.replace('‸', ''), at);
      if (html) pasteWeb(html);
      else paste(pictures('map.png'));
      await vi.waitFor(() => expect(ytext.toString()).toBe(written.replace('‸', saved)));
      await uploadsSettle();
    },
  );

  const inTable = (words: string) => `| Route |\n| --- |\n| ${words} |\n`;
  const details = '![Trail](/docs/map.png "North loop")';
  test.each([
    'Run `ls‸ now` here\n',
    'Run `‸ls now` here\n',
    '- Run `ls‸ now` here\n',
    '```\nls‸ now\n```\n',
    'Run:\n\n    ls‸ now\n',
    '[Map](/ma‸p) of it\n',
    '[Map](‸/map) of it\n',
    '![Old ‸pier](/old.png) here\n',
    '![‸Old pier](/old.png) here\n',
    '![Old **pi‸er** east](/old.png) here\n',
    '![Old ‸pier][old] here\n\n[old]: /old.png\n',
    'See https://exa‸mple.org/map here\n',
    'See <img alt="Old‸ pier" src="/old.png" /> here\n',
    'Lunch $$ or ‸dinner $$ today.\n',
    'See [[Riv‸er]] here\n',
    inTable('[Map](/ma‸p)'),
    'See https://example.org/map‸ for it\n',
    'Www.example.org‸ has it\n',
    'See https://example.org/map.‸ Next\n',
    '**https://example.org/map**‸ now\n',
    '**HTTPS://example.org/map‸** now\n',
    'See C:\\‸maps here\n',
    inTable('https://example.org/map‸ now'),
    inTable('East \\‸| West'),
  ])('a web picture stands where a picture file does at the mark in %s', async (text) => {
    const written: string[] = [];
    for (const html of ['', '<img src="/trail.png" alt="Trail" title="North loop">']) {
      const { ytext, paste, pasteWeb, pictures } = await openForPictures(
        text.replace('‸', ''),
        text.indexOf('‸'),
      );
      if (html) pasteWeb(html);
      else paste(pictures('map.png'));
      await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
      await uploadsSettle();
      written.push(ytext.toString().replace(details, image));
      cleanup();
      evictCmEditor('docs/note.md');
    }
    expect(written[1]).toBe(written[0]);
  });

  test.each([
    ['its description and title', 'See `ls‸ now`\n', details],
    ['nothing but the file', '```\nls‸ now\n```\n', image],
  ])('a web picture that code has no room for keeps %s in %s', async (_, text, tag) => {
    const { ytext, pasteWeb } = await openForPictures(text.replace('‸', ''), text.indexOf('‸'));
    pasteWeb('<img src="/trail.png" alt="Trail" title="North loop">');
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
    await uploadsSettle();
    expect(ytext.toString()).toContain(tag);
  });

  test.each([
    [
      'open a formula',
      'Lunch ‸or dinner $$ today.',
      '$$$',
      '$$$ each',
      'Lunch ($$$)or dinner $$ today.',
    ],
    ['close one', 'Dinner \\$$$ or ‸lunch.', '$$', '', 'Dinner $$$ or ($$)lunch.'],
  ])('dollar signs of a pasted web picture never %s', async (_, text, alt, title, shown) => {
    const { ytext, pasteWeb } = await openForPictures(text.replace('‸', ''), text.indexOf('‸'));
    pasteWeb(`<img src="/trail.png" alt="${alt}" title="${title}">`);
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
    await uploadsSettle();
    const [paragraph] = parseMarkdownToMdast(ytext.toString()).children;
    if (paragraph?.type !== 'paragraph') throw new Error('Expected a paragraph');
    const parts = paragraph.children.map((part) => {
      if (part.type === 'text') return part.value;
      return part.type === 'image' ? `(${part.alt})` : part.type;
    });
    expect(parts.join('')).toBe(shown);
  });

  const linked = '[![Trail](/docs/map.png)](https://grove.example/trail)';
  const NAMED_IN_TABLE = `${inTable('[the ‸guide][g]')}\n`;
  test.each([
    ['in the words of', 'Read [the ‸guide](/guide).\n', `\n\n${linked}\n\n`],
    ['in a table, in the words of', inTable('[the ‸guide](/guide)'), image],
    ['in a table, in the words of a named address of', `${NAMED_IN_TABLE}[g]: /guide\n`, image],
    ['beside an address named on two lines by', `${NAMED_IN_TABLE}[g]:\n  /guide\n`, image],
    [
      'beside an address named in a list in a quote by',
      `${NAMED_IN_TABLE}> - [g]: /guide\n`,
      image,
    ],
    ['behind a backslash and above', '- C:\\‸\n\n[the guide](/guide)\n', `\n  ${image}`],
    ['right in front of', 'Read ‸[the guide](/guide).\n', linked],
  ])('a web picture that is a link, pasted %s another link', async (_where, text, written) => {
    const { ytext, pasteWeb } = await openForPictures(text.replace('‸', ''), text.indexOf('‸'));
    pasteWeb('<a href="https://grove.example/trail"><img src="/trail.png" alt="Trail"></a>');
    await vi.waitFor(() => expect(ytext.toString()).toBe(text.replace('‸', written)));
    await uploadsSettle();
  });

  test('a web picture and a file waiting at one caret each get their own line', async () => {
    const { ytext, pasteWeb, paste, pictures } = await openForPictures('**Coast Road**\n', 7);
    const releaseFile = holdUpload('bay.png');
    const refuse = holdBytes({ refused: true });
    pasteWeb('<img src="/trail.png" alt="Trail">');
    paste(pictures('bay.png'));
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
    releaseFile();
    await vi.waitFor(() => expect(ytext.toString()).toContain(secondImage));
    expect(ytext.toString()).toBe(
      `**Coast\n\n![Trail](/docs/map.png)\n\n${secondImage}\n\n Road**\n`,
    );
    refuse();
    await uploadsSettle();
    expect(ytext.toString()).toBe('**Coast Road**\n');
  });

  test('a refused web picture leaves the line break typed right in front of it', async () => {
    const { view, ytext, pasteWeb } = await openForPictures('Coast Road\n', 5);
    const refuse = holdBytes({ refused: true });
    pasteWeb('<img src="/trail.png" alt="Trail">');
    await vi.waitFor(() => expect(ytext.toString()).toBe('Coast![Trail](/docs/map.png) Road\n'));
    view.dispatch({ selection: { anchor: 5 } });
    await userEvent.keyboard('{Enter}');
    expect(ytext.toString()).toBe('Coast\n![Trail](/docs/map.png) Road\n');
    refuse();
    await uploadsSettle();
    expect(ytext.toString()).toBe('Coast\n Road\n');
  });

  test.each([
    ['one picture', ''],
    ['two pictures', '<img src="/bay.png" alt="Cove">'],
  ])(
    'several pictures share no description or link when the HTML contains %s',
    async (_count, second) => {
      const { ytext, pasteWeb, pictures } = await openForPictures('', 0);
      pasteWeb(
        `<a href="https://grove.example"><img src="/trail.png" alt="Trail"></a>${second}`,
        pictures('map.png', 'bay.png'),
      );
      await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/bay.png'));
      await uploadsSettle();
      expect(ytext.toString()).toBe(`${image}\n\n${secondImage}\n`);
    },
  );

  test('a web picture in a slide deck keeps the same file name and spacing', async () => {
    const { ytext, pasteWeb } = await openForPictures('Coast Road\n', 5, 5, true);
    pasteWeb('<img src="/trail.png" alt="Trail">');
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/map.png'));
    await uploadsSettle();
    expect(ytext.toString()).toBe('Coast\n\n![map](/docs/map.png)\n\n Road\n');
  });

  test('a screenshot is saved as a bare picture on its own line', async () => {
    const { ytext, paste, pictures } = await openForPictures('Coast Road\n', 5);
    paste(pictures('image.png'));
    await vi.waitFor(() => expect(ytext.toString()).toContain('/docs/image.png'));
    await uploadsSettle();
    expect(ytext.toString()).toBe('Coast\n\n<img src="/docs/image.png" />\n\n Road\n');
  });

  test.each([
    ['<img src="/trail.png">', image],
    ['<img src="/trail.png" alt="Trail">', '![Trail](/docs/map.png)'],
    [
      '<a href="https://grove.example/trail"><img src="/trail.png"></a>',
      '[![](/docs/map.png)](https://grove.example/trail)',
    ],
    ['<img src="/trail.png" alt="Blue&#10;trail">', '![Blue trail](/docs/map.png)'],
  ])('a pasted web picture stays between bold words for %s', async (html, saved) => {
    const { ytext, pasteWeb } = await openForPictures('**Take this path**\n', '**Take '.length);
    pasteWeb(html);
    await vi.waitFor(() => expect(ytext.toString()).toBe(`**Take ${saved}this path**\n`));
    await uploadsSettle();
  });

  test.each([
    { text: '', at: 0, saved: `${image}\n` },
    { text: 'Coast\n', at: 5, saved: `Coast\n\n${image}\n` },
    { text: '- Coast\n', at: 7, saved: `- Coast\n  ${image}\n` },
    { text: 'Coast\n', at: 0, end: 5, saved: `${image}\n\nCoast\n` },
    { text: '| A |\n| - |\n| B |\n', at: 15, saved: `| A |\n| - |\n| B${image} |\n` },
    {
      text: '---\ntitle: Coast\n---\nBay\n',
      at: 0,
      saved: `---\ntitle: Coast\n---\n${image}\n\nBay\n`,
    },
  ])(
    'a picture pasted at $at in "$text" is stored beside the page and linked without losing words',
    async ({ text, at, end, saved }) => {
      const { ytext, cloud, paste } = await openForPictures(text, at, end);
      paste();
      await vi.waitFor(() => expect(ytext.toString()).toBe(saved));
      expect(cloud.createBodies[0]?.target).toMatchObject({
        name: 'map.png',
        parentDocumentPath: 'docs/note.md',
        naming: 'paste',
      });
      await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
      await undo();
      expect(ytext.toString()).toBe(text);
    },
  );

  test.each([
    {
      where: 'above a list',
      text: 'Check these:‸\n- [ ] Dock\n',
      page: `Check these:\n\n${image}Fig. 1\n\n- [ ] Dock\n`,
    },
    {
      where: 'on the empty line above a list',
      text: 'Check these:\n‸\n- [ ] Dock\n',
      page: `Check these:\n\n${image}Fig. 1\n\n- [ ] Dock\n`,
    },
    {
      where: 'in front of a title',
      text: '‸# Coast\n',
      page: `${image}Fig. 1\n\n# Coast\n`,
    },
    {
      where: 'on the second line of a step',
      text: '1. Open\n   Compare‸\n   Close\n2. Pack\n',
      page: `1. Open\n   Compare\n   ${image}Fig. 1\n   Close\n2. Pack\n`,
    },
    {
      where: 'on an empty line of a warning',
      text: '> [!WARNING]\n> Look.\n> ‸\n> Leave it on.\n',
      page: `> [!WARNING]\n> Look.\n> \n> ${image}Fig. 1\n>\n> Leave it on.\n`,
    },
    {
      where: 'in a sentence of a quote',
      text: '> Look at it.‸ Leave it on.\n',
      page: `> Look at it.\n>\n> ${image}Fig. 1\n>\n>  Leave it on.\n`,
    },
    {
      where: 'behind a step in a quote',
      text: '> 1. Open‸\n> 2. Pack\n',
      page: `> 1. Open\n>    ${image}Fig. 1\n> 2. Pack\n`,
    },
    {
      where: 'behind code that only looks like a step',
      text: 'Run:\n\n    ls‸\n\nDone\n',
      page: `Run:\n\n    ls\n\n${image}Fig. 1\n\nDone\n`,
    },
    {
      where: 'behind indented code of a step',
      text: '- Open\n\n      ls‸\n- Pack\n',
      page: `- Open\n\n      ls\n\n  ${image}Fig. 1\n- Pack\n`,
    },
    {
      where: 'in front of a to-do inside a step',
      text: '- Open\n\n  ‸- [ ] Dock\n',
      page: `- Open\n\n  ${image}Fig. 1\n\n  - [ ] Dock\n`,
    },
    {
      where: 'on the empty line above a to-do inside a step',
      text: '1. Open\n\n   ‸\n   - [ ] Dock\n',
      page: `1. Open\n\n   ${image}Fig. 1\n\n   - [ ] Dock\n`,
    },
    {
      where: 'on the second line of a step indented with a tab',
      text: '1. Open\n\tCompare‸\n\tClose\n2. Pack\n',
      page: `1. Open\n\tCompare\n\t${image}Fig. 1\n\tClose\n2. Pack\n`,
    },
    {
      where: 'on a line with a tab above a to-do with spaces',
      text: '1. Open\n\n\t‸\n    - [ ] Dock\n',
      page: `1. Open\n\n\t${image}Fig. 1\n\n    - [ ] Dock\n`,
    },
    {
      where: 'on a second line of a step that hangs far in',
      text: '- Open\n      Compare‸\n      Close\n- Pack\n',
      page: `- Open\n      Compare\n      ${image}Fig. 1\n      Close\n- Pack\n`,
    },
    {
      where: 'in front of indented code of a step',
      text: '- Open\n\n      ‸ls\n',
      page: `- Open\n\n      \n  ${image}Fig. 1\n\n      ls\n`,
    },
    {
      where: 'behind code that reads like a list',
      text: 'Run:\n\n    - flag‸\n\nDone\n',
      page: `Run:\n\n    - flag\n\n${image}Fig. 1\n\nDone\n`,
    },
    {
      where: 'behind a title in a step',
      text: '- # Open‸\n  - [ ] Dock\n',
      page: `- # Open\n\n  ${image}Fig. 1\n\n  - [ ] Dock\n`,
    },
    {
      where: 'behind a code block in a step',
      text: '- Open\n\n  ```\n  ls\n  ```‸\n  - [ ] Dock\n',
      page: `- Open\n\n  \`\`\`\n  ls\n  \`\`\`\n\n  ${image}Fig. 1\n\n  - [ ] Dock\n`,
    },
    {
      where: 'on the empty line between two parts of a step',
      text: '1. Open\n‸\n   Compare\n2. Pack\n',
      page: `1. Open\n\n   ${image}Fig. 1\n\n   Compare\n2. Pack\n`,
    },
    {
      where: 'above code, below a sentence whose second line reads like a step',
      text: 'Paragraph\n42. second\n‸\n    ls\n',
      page: `Paragraph\n42. second\n\n${image}Fig. 1\n\n    ls\n`,
    },
    {
      where: 'between two parts of a step with a wide number',
      text: '42. second\n‸\n    ls\n',
      page: `42. second\n\n    ${image}Fig. 1\n\n    ls\n`,
    },
    {
      where: 'in a sentence that hangs in',
      text: '   Coast‸ Road\n',
      page: `   Coast\n\n${image}Fig. 1\n\n Road\n`,
    },
    {
      where: 'between two words further down in a tab',
      text: '<Tab>\n    Pack.\n\n    Coast ‸Road\n</Tab>\n',
      page: `<Tab>\n    Pack.\n\n    Coast \n\n${image}Fig. 1\n\n    Road\n</Tab>\n`,
    },
    {
      where: 'in front of a paragraph further down in a tab',
      text: '<Tab>\n    Pack.\n\n    ‸Coast Road\n</Tab>\n',
      page: `<Tab>\n    Pack.\n\n    \n${image}Fig. 1\n\n    Coast Road\n</Tab>\n`,
    },
    {
      where: 'in front of a word with a nonbreaking space',
      text: '‸\u00A0Coast\n',
      page: `${image}Fig. 1\n\n\u00A0Coast\n`,
    },
    {
      where: 'in front of a title behind a byte-order mark',
      text: '\uFEFF‸# Coast\n',
      page: `\uFEFF${image}Fig. 1\n\n# Coast\n`,
    },
  ])(
    'a picture pasted $where leaves what follows apart, with its caption',
    async ({ text, page }) => {
      const at = text.indexOf('‸');
      const { ytext, paste } = await openForPictures(text.replace('‸', ''), at);
      paste();
      await vi.waitFor(() => expect(ytext.toString()).toContain(image));
      await userEvent.keyboard('Fig. 1');
      expect(ytext.toString()).toBe(page);
      await uploadsSettle();
    },
  );

  test.each(
    [
      {
        where: 'in front of a step',
        text: '- ‸Coast\n',
        page: `- ${image}\n\n  ${secondImage}1\n\n  Coast\n`,
      },
      {
        where: 'above a list',
        text: 'Check these:‸\n- [ ] Dock\n',
        page: `Check these:\n\n${image}\n\n${secondImage}1\n\n- [ ] Dock\n`,
      },
      {
        where: 'on an empty line of a quote',
        text: '> Look.\n> ‸\n> - [ ] Dock\n',
        page: `> Look.\n> \n> ${image}\n>\n> ${secondImage}1\n>\n> - [ ] Dock\n`,
      },
    ].flatMap((place) => [
      { ...place, order: ['map', 'bay'] },
      { ...place, order: ['bay', 'map'] },
    ]),
  )(
    'two pictures pasted $where take a caption behind both, and leave the page as it was when both are refused, arriving as $order',
    async ({ text, page, order }) => {
      const before = text.replace('‸', '');
      const { ytext, paste, pictures } = await openForPictures(before, text.indexOf('‸'));
      const arrivals = order.map((name) => ({ name, release: holdUpload(`${name}.png`) }));
      const refuse = holdBytes({ refused: true });
      paste(pictures('map.png', 'bay.png'));
      for (const { name, release } of arrivals) {
        release();
        await vi.waitFor(() => expect(ytext.toString()).toContain(`/docs/${name}.png`));
      }
      await userEvent.keyboard('1');
      expect(ytext.toString()).toBe(page);
      await userEvent.keyboard('{Backspace}');
      refuse();
      await uploadsSettle();
      expect(ytext.toString()).toBe(before);
    },
  );

  test('a refused picture leaves another one that still waits at its place', async () => {
    const { view, ytext, paste, pictures } = await openForPictures('', 0);
    const { fetch } = globalThis;
    const answerBytes = holdBytes({ refused: true });
    const releaseSecond = holdUpload('bay.png');
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toContain(image));
    view.dispatch({ selection: { anchor: 0 } });
    paste(pictures('bay.png'));
    answerBytes();
    await vi.waitFor(() => expect(ytext.toString()).toBe(''));
    globalThis.fetch = fetch;
    releaseSecond();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`${secondImage}\n`));
    await uploadsSettle();
    expect(ytext.toString()).toBe(`${secondImage}\n`);
  });

  test('when only the first of two pictures is refused, the second stands in the sentence as if it came alone', async () => {
    const { ytext, paste, pictures } = await openForPictures('Coast Road\n', 5);
    const releaseSecond = holdUpload('bay.png');
    const { promise: isAnswered, resolve: refuseFirst } = Promise.withResolvers<void>();
    heldUploads.push(refuseFirst);
    const { fetch } = globalThis;
    let sent = 0;
    globalThis.fetch = async (input, init) => {
      if (init?.method !== 'PUT' || ++sent > 1) return fetch(input, init);
      await isAnswered;
      return uploadRefusal('urn:openknowledge:error:file-too-large');
    };
    paste(pictures('map.png', 'bay.png'));
    await vi.waitFor(() => expect(sent).toBe(1));
    releaseSecond();
    await vi.waitFor(() => expect(ytext.toString()).toContain(secondImage));
    refuseFirst();
    await uploadsSettle();
    expect(ytext.toString()).toBe(`Coast\n\n${secondImage}\n\n Road\n`);
  });

  test('two pictures pasted one after the other in front of a step leave it as it was when both are refused', async () => {
    const { ytext, paste, pictures } = await openForPictures('- Coast\n', 2);
    const refuse = holdBytes({ refused: true });
    for (const name of ['map', 'bay']) {
      paste(pictures(`${name}.png`));
      await vi.waitFor(() => expect(ytext.toString()).toContain(`/docs/${name}.png`));
    }
    refuse();
    await uploadsSettle();
    expect(ytext.toString()).toBe('- Coast\n');
  });

  test('a refused picture leaves a title a title when somebody typed in front of the picture', async () => {
    const { ytext, paste } = await openForPictures('# Coast\n', 0);
    const refuse = holdBytes({ refused: true });
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toContain(image));
    ytext.doc?.transact(() => ytext.insert(0, 'North'), 'peer');
    refuse();
    await uploadsSettle();
    expect(ytext.toString()).toBe('North\n\n# Coast\n');
  });

  test('words typed over a selection while its picture waits replace nothing', async () => {
    const { ytext, paste } = await openForPictures('Coast\n', 0, 5);
    const release = holdUpload('map.png');
    paste();
    await userEvent.keyboard('F');
    expect(ytext.toString()).toBe('FCoast\n');
    release();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`${image}\n\nFCoast\n`));
    await uploadsSettle();
  });

  test('with two passages marked, words typed while a picture waits replace neither', async () => {
    const { view, ytext, paste } = await openForPictures('Coast Road Bay\n', 0);
    const release = holdUpload('map.png');
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.range(0, 5),
        EditorSelection.range(11, 14),
      ]),
    });
    paste();
    await userEvent.keyboard('F');
    expect(ytext.toString()).toBe('FCoast Road Bay\n');
    release();
    await uploadsSettle();
  });

  test('a picture dropped into the second of two marked passages leaves nothing marked', async () => {
    const { view, ytext, drop } = await openForPictures('Coast Road Bay\n', 0);
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.range(0, 5),
        EditorSelection.range(6, 14),
      ]),
    });
    const rect = view.coordsAtPos(10);
    if (!rect) throw new Error('Expected a visible line');
    drop(rect.left, (rect.top + rect.bottom) / 2);
    await vi.waitFor(() => expect(ytext.toString()).toContain(image));
    await userEvent.keyboard('F');
    expect(ytext.toString()).toBe(`Coast Road\n\n${image}F\n\n Bay\n`);
    await uploadsSettle();
  });

  test('words typed after pasting over a selection go behind the picture and replace nothing', async () => {
    const { ytext, paste } = await openForPictures('Coast\n', 0, 5);
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toContain(image));
    await userEvent.keyboard('Fig. 1');
    expect(ytext.toString()).toBe(`${image}Fig. 1\n\nCoast\n`);
    await uploadsSettle();
  });

  test('a refused picture leaves a quote as it was', async () => {
    const text = '> Look.\n> Leave it on.\n';
    const { ytext, paste } = await openForPictures(text, 7);
    const answerBytes = holdBytes({ refused: true });
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toContain(image));
    answerBytes();
    await uploadsSettle();
    expect(ytext.toString()).toBe(text);
  });

  test('pending pictures follow edits above them and undo together, after the words typed below them', async () => {
    const { view, ytext, paste, pictures } = await openForPictures('Coast\n\nSouth\n', 5);
    const releaseFirst = holdUpload('map.png');
    paste(pictures('map.png', 'bay.png'));
    ytext.doc?.transact(() => ytext.insert(0, 'North\n\n'), 'peer');
    view.dispatch({ changes: { from: ytext.length, insert: 'Wind' }, userEvent: 'input.type' });
    await vi.waitFor(() => expect(ytext.toString()).toContain('bay.png'));
    releaseFirst();
    await vi.waitFor(() =>
      expect(ytext.toString()).toBe(
        `North\n\nCoast\n\n${image}\n\n<img src="/docs/bay.png" />\n\nSouth\nWind`,
      ),
    );
    await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
    await undo();
    expect(ytext.toString()).toBe(
      `North\n\nCoast\n\n${image}\n\n<img src="/docs/bay.png" />\n\nSouth\n`,
    );
    await undo();
    expect(ytext.toString()).toBe('North\n\nCoast\n\nSouth\n');
  });

  type PicturePage = Awaited<ReturnType<typeof openForPictures>>;

  test.each<{
    meanwhile: string;
    names?: string[];
    act?: (page: PicturePage, answerBytes: () => void) => void | Promise<void>;
    above?: string;
  }>([
    { meanwhile: 'nothing else happened' },
    {
      meanwhile: 'a letter was typed and erased',
      act({ view, ytext }) {
        ytext.doc?.transact(() => {
          view.dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' });
          view.dispatch({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' });
        });
      },
    },
    {
      meanwhile: 'the first picture of the paste was refused',
      names: ['map.png', 'bay.png'],
      async act({ ytext }, answerBytes) {
        await vi.waitFor(() => expect(ytext.toString()).toContain(image));
        answerBytes();
        await vi.waitFor(() => expect(ytext.toString()).toBe('Coast Road\n'));
      },
    },
    {
      meanwhile: 'a property was added in the page view',
      act: ({ addPropertyInPageView }) => addPropertyInPageView(),
      above: properties,
    },
  ])(
    'Undo while a pasted picture waits takes back the paste, not the words before it, when $meanwhile',
    async ({ act: meantime, names = ['bay.png'], above = '' }) => {
      const page = await openForPictures('Coast\n', 5);
      const { view, ytext, paste, pictures, placeholders } = page;
      const release = holdUpload('bay.png');
      const answerBytes = holdBytes({ refused: true });
      view.dispatch({ changes: { from: 5, insert: ' Road' }, userEvent: 'input.type' });
      paste(pictures(...names));
      await meantime?.(page, answerBytes);
      expect(placeholders()).toBe(1);
      await undo();
      expect(placeholders()).toBe(0);
      view.dispatch({ changes: { from: ytext.length, insert: 'Bay' }, userEvent: 'input.type' });
      await vi.waitFor(() => expect(page.cloud.createBodies).toHaveLength(names.length));
      release();
      answerBytes();
      await uploadsSettle();
      expect(ytext.toString()).toBe(`${above}Coast Road\nBay`);
      await undo();
      expect(ytext.toString()).toBe(`${above}Coast Road\n`);
      if (above) return;
      await undo();
      expect(ytext.toString()).toBe('Coast\n');
      await redo();
      expect(ytext.toString()).toBe('Coast Road\n');
    },
  );

  test('Undo and Redo follow the order of pasting and typing, whenever the pictures arrive', async () => {
    const { view, ytext, paste, pictures, placeholders } = await openForPictures('Coast\n', 5);
    const releaseFirst = holdUpload('map.png');
    const releaseSecond = holdUpload('bay.png');
    paste();
    paste(pictures('bay.png'));
    expect(placeholders()).toBe(2);
    view.dispatch({ selection: { anchor: 6 } });
    view.dispatch({
      changes: { from: 6, insert: 'Wind' },
      userEvent: 'input.type',
    });
    view.dispatch({ selection: { anchor: 2 } });
    await undo();
    expect(ytext.toString()).toBe('Coast\n');
    expect(caret(view)).toBe(6);
    releaseFirst();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`Coast\n\n${image}\n`));
    releaseSecond();
    const both = `Coast\n\n${image}\n\n${secondImage}\n`;
    await vi.waitFor(() => expect(ytext.toString()).toBe(both));
    await redo();
    expect(ytext.toString()).toBe(`${both}Wind`);
    expect(caret(view)).toBe(2);
    await undo();
    expect(ytext.toString()).toBe(both);
    await undo();
    expect(ytext.toString()).toBe(`Coast\n\n${image}\n`);
    await undo();
    expect(ytext.toString()).toBe('Coast\n');
    await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
  });

  test('Undo partway through a paste keeps later pictures out, and Redo restores the first ones', async () => {
    const { ytext, paste, pictures } = await openForPictures('Coast\n', 5);
    const releaseSecond = holdUpload('bay.png');
    paste(pictures('map.png', 'bay.png'));
    await vi.waitFor(() => expect(ytext.toString()).toBe(`Coast\n\n${image}\n`));
    await undo();
    releaseSecond();
    await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
    expect(ytext.toString()).toBe('Coast\n');
    await redo();
    expect(ytext.toString()).toBe(`Coast\n\n${image}\n`);
  });

  test('a picture dropped on an unfocused editor stands at the pointer, takes a caption and not the words marked before, and Undo takes it back', async () => {
    const { view, content, drop, cloud, ytext } = await openForPictures('Coast\n', 0, 5);
    const rect = view.coordsAtPos(5);
    if (!rect) throw new Error('Expected a visible line');
    content.blur();
    drop(rect.right, (rect.top + rect.bottom) / 2);
    await vi.waitFor(() => expect(ytext.toString()).toBe(`Coast\n\n${image}\n`));
    await userEvent.keyboard('1');
    expect(ytext.toString()).toBe(`Coast\n\n${image}1\n`);
    await undo();
    expect(cloud.createBodies[0]?.target).not.toHaveProperty('naming');
    await uploadsSettle();
    await undo();
    expect(ytext.toString()).toBe('Coast\n');
  });

  test('a picture pasted into a slide deck is an image that the deck can show', async () => {
    const { ytext, paste } = await openForPictures('# Coast\n', 7, 7, true);
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toBe('# Coast\n\n![map](/docs/map.png)\n'));
    await uploadsSettle();
  });

  test.each([
    { text: '- Coast', after: '\n', order: ['sea', 'map', 'bay'] },
    { text: '- Coast Road', after: '\n   Road', order: ['map', 'sea', 'bay'] },
  ])(
    'three pictures pasted behind "Coast" in "$text" stay in the step with all its words when they arrive as $order',
    async ({ text, after, order }) => {
      const { ytext, paste, pictures } = await openForPictures(text, 7);
      const arrivals = order.map((name) => ({ name, release: holdUpload(`${name}.png`) }));
      paste(pictures('map.png', 'bay.png', 'sea.png'));
      for (const { name, release } of arrivals) {
        release();
        await vi.waitFor(() => expect(ytext.toString()).toContain(`/docs/${name}.png`));
      }
      expect(ytext.toString()).toBe(
        `- Coast\n  ${image}\n  ${secondImage}\n  <img src="/docs/sea.png" />${after}`,
      );
      await uploadsSettle();
    },
  );

  test('pictures waiting at the top go in below properties that somebody adds meanwhile', async () => {
    const { ytext, paste, pictures } = await openForPictures('Bay\n', 0);
    const releaseFirst = holdUpload('map.png');
    const releaseSecond = holdUpload('bay.png');
    paste(pictures('map.png', 'bay.png'));
    ytext.doc?.transact(() => ytext.insert(0, properties), 'peer');
    releaseFirst();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`${properties}${image}\n\nBay\n`));
    releaseSecond();
    await vi.waitFor(() =>
      expect(ytext.toString()).toBe(`${properties}${image}\n\n${secondImage}\n\nBay\n`),
    );
    await uploadsSettle();
  });

  test('an arriving picture keeps the words selected meanwhile and every further caret', async () => {
    const { view, ytext, paste } = await openForPictures('Coast\n', 0);
    const release = holdUpload('map.png');
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(6)]),
    });
    paste();
    expect(view.state.selection.ranges.map(({ from }) => from)).toEqual([0, 6]);
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.cursor(6)]),
    });
    release();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`${image}\n\nCoast\n`));
    const { ranges } = view.state.selection;
    expect(ranges.map(({ from, to }) => view.state.sliceDoc(from, to))).toEqual(['Coast', '']);
    expect(ranges[1]?.from).toBe(view.state.doc.length);
    await uploadsSettle();
  });

  test('a folder on this computer is told which files the Markdown links, so a new picture takes none of their names', async () => {
    const { ytext, paste, pictures } = await openForPictures(
      '---\ncover: /covers/top.png\n---\n![](diagram.png)\n',
      45,
    );
    const host = installDesktopCloudHost({ bound: true });
    onTestFinished(() => host.uninstall());
    host.answer({ ok: true, path: 'docs/map.png', deduped: true });
    paste(pictures('map.png'));
    await vi.waitFor(() => expect(ytext.toString()).toContain(image));
    expect(host.writes.map(({ target }) => target.linkedAssetPaths)).toEqual([
      ['docs/diagram.png', 'covers/top.png'],
    ]);
  });

  test.each([
    { text: '', edit: { from: 27, to: 28 }, refused: true, saved: '' },
    { text: '', edit: { from: 27, to: 28 }, refused: false, saved: image },
    { text: '', edit: { from: 27, insert: '> ' }, refused: true, saved: '> \n' },
    {
      text: 'Coast',
      edit: { from: 35, insert: 'Bay' },
      refused: true,
      saved: 'Coast\n\nBay',
    },
    { text: 'Coast\r', edit: { from: 34, insert: 'Bay' }, refused: true, saved: 'Coast\r\nBay' },
  ])(
    'an edit right below a link in "$text" keeps the link followed and other words apart (refused: $refused)',
    async ({ text, edit, refused, saved }) => {
      const { view, ytext, paste } = await openForPictures(text, text.length);
      const { fetch } = globalThis;
      globalThis.fetch = async (input, init) => {
        const answer = await fetch(input, init);
        if (answer.status !== 201) return answer;
        const created = { ...(await answer.json()), path: 'docs/new.png', name: 'new.png' };
        return Response.json(created, { status: 201 });
      };
      const answerBytes = holdBytes({ refused });
      paste();
      await vi.waitFor(() => expect(ytext.toString()).toContain('<img src="/docs/new.png" />'));
      view.dispatch({ changes: edit, userEvent: 'input' });
      answerBytes();
      await uploadsSettle();
      expect(ytext.toString()).toBe(saved);
    },
  );

  test('Undo never brings back a refused picture once a property edit in the page view cleared the history', async () => {
    const { ytext, paste, addPropertyInPageView } = await openForPictures('Coast\n', 5);
    const answerBytes = holdBytes({ refused: true });
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`Coast\n\n${image}\n`));
    addPropertyInPageView();
    answerBytes();
    await uploadsSettle();
    await undo();
    expect(ytext.toString()).toBe(`${properties}Coast\n`);
  });

  test('a picture refused after the link appeared removes only the new link, even after more typing', async () => {
    const text = `${image}\n\nCoast\n`;
    const { view, ytext, paste } = await openForPictures(text, text.length - 1);
    const answerBytes = holdBytes({ refused: true });
    const notices = vi.spyOn(toast, 'show');
    onTestFinished(() => notices.mockRestore());
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`${image}\n\nCoast\n\n${image}\n`));
    view.dispatch({ changes: { from: 0, insert: 'North\n\n' }, userEvent: 'input.type' });
    answerBytes();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`North\n\n${text}`));
    expect(notices).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
    await undo();
    expect(ytext.toString()).toBe(text);
  });

  test('a picture gets its final name in front of the caret, and one undo removes the whole link', async () => {
    const { view, ytext, paste, cloud } = await openForPictures('Coast\n', 5);
    globalThis.fetch = async (input, init) => {
      const answer = await cloud.fetch(input, init);
      if (answer.status !== 201) return answer;
      return Response.json(
        { ...(await answer.json()), path: 'docs/provisional.png', name: 'provisional.png' },
        { status: 201 },
      );
    };
    const states: string[] = [];
    ytext.observe(() => states.push(ytext.toString()));
    paste();
    await vi.waitFor(() => expect(ytext.toString()).toBe(`Coast\n\n${image}\n`));
    expect(states).toContain('Coast\n\n<img src="/docs/provisional.png" />\n');
    expect(caret(view)).toBe(ytext.length - 1);
    await undo();
    expect(ytext.toString()).toBe('Coast\n');
  });

  test.each([
    {
      event: 'closing',
      leave: (pool: ProviderPool) => pool.close('docs/note.md'),
      why: 'you left the page.',
    },
    {
      event: 'renaming',
      leave: (pool: ProviderPool) =>
        pool.renameAndClearPersistence('docs/note.md', 'docs/renamed.md'),
      why: 'the page was moved or renamed. Add it again.',
    },
  ])(
    '$event a page cancels a picture that still waits and tells the writer why',
    async ({ leave, why }) => {
      const { content, paste, cloud } = await openForPictures('Coast\n', 5);
      const pool = new ProviderPool(3, 'ws://localhost:1/collab');
      onTestFinished(() => pool.dispose());
      pool.open('docs/note.md');
      onTestFinished(subscribePoolEviction(pool));
      const offline = installOfflineCloudUploadQueue(cloud.fetch);
      const notices = vi.spyOn(toast, 'show');
      onTestFinished(() => notices.mockRestore());
      paste();
      await vi.waitFor(() =>
        expect(content.querySelector('[data-upload-widget="waiting"]')).not.toBeNull(),
      );
      await leave(pool);
      await vi.waitFor(() =>
        expect(notices).toHaveBeenCalledWith(
          expect.objectContaining({
            title: `Upload of map.png was cancelled because ${why}`,
          }),
        ),
      );
      expect(offline.queue.hasPending()).toBe(false);
      expect(cloud.routes).toEqual([]);
    },
  );

  test('a picture alongside words or pasted with Shift never starts an upload', async () => {
    const { view, paste, pictures, ytext, cloud } = await openForPictures('Coast\n', 0, 5);
    const data = pictures('map.png');
    data.setData('text/plain', 'Bay');
    paste(data);
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    await userEvent.keyboard('{Shift>}');
    try {
      paste();
    } finally {
      await userEvent.keyboard('{/Shift}');
    }
    expect(ytext.toString()).toBe('Bay\n');
    expect(hasPendingCloudUploads()).toBe(false);
    expect(cloud.routes).toEqual([]);
  });

  test('a file Viewer can select raw source but cannot modify it', async () => {
    const documentPath = 'viewer-source';
    const { provider, ytext } = makeProvider(documentPath);
    markReadOnlyDocumentProvider(provider);
    const before = ytext.toString();
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap />);
    const content = await findCmContent(container);
    expect(content.getAttribute('contenteditable')).toBe('false');
    const entry = getFullPageCmEntryForDoc(documentPath);
    if (entry === null) throw new Error('Expected normal source editor');
    act(() => entry.view.dispatch({ changes: { from: 0, insert: 'not allowed' } }));
    expect(entry.view.state.doc.toString()).toBe(before);
    expect(ytext.toString()).toBe(before);
    act(() => entry.view.dispatch({ selection: { anchor: 0, head: before.length } }));
    expect(entry.view.state.selection.main.to).toBe(before.length);
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(provider.document));
    remote.getText('source').insert(0, 'Live ');
    act(() => Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(remote), provider));
    expect(entry.view.state.doc.toString()).toBe(`Live ${before}`);
    act(() => entry.view.dispatch({ changes: { from: 0, insert: 'still not allowed' } }));
    expect(entry.view.state.doc.toString()).toBe(`Live ${before}`);
    remote.destroy();
  });

  test('a shared file stays read-only in source mode even when its answer says your brain role edits it, since its connection cannot send edits', async () => {
    const documentPath = 'brain-editor-file-view';
    const { provider, ytext } = makeProvider(documentPath);
    const file: FileAccess = {
      kind: 'file',
      workspaceId: 'review-team',
      brainId: '11111111-2222-4333-8444-555555555555',
      documentId: '22222222-2222-4333-8444-555555555555',
      path: storedDocumentPath(documentPath),
      documentPath,
      docExt: '.md',
      principalId: 'principal-editor',
      capabilities: documentCapabilities({
        kind: 'brain_role',
        standing: 'member',
        role: 'editor',
        workspaceReadOnly: false,
      }).capabilities,
    };
    markReadOnlyDocumentProvider(provider);
    const before = ytext.toString();
    const { container } = render(
      <FileAccessContext value={file}>
        <Harness provider={provider} ytext={ytext} wordWrap />
      </FileAccessContext>,
    );
    const content = await findCmContent(container);
    expect(content.getAttribute('contenteditable')).toBe('false');
    const entry = getFullPageCmEntryForDoc(documentPath);
    if (entry === null) throw new Error('Expected normal source editor');
    act(() => entry.view.dispatch({ changes: { from: 0, insert: 'typed on a read-only file' } }));
    expect(entry.view.state.doc.toString()).toBe(before);
    expect(ytext.toString()).toBe(before);
  });

  test('keeps a previewed file open once the person edits it, even when Enter adds no line to see', async () => {
    const documentPath = 'source-previewed.md';
    const { provider, ytext } = makeProvider(documentPath, 'a\rb');
    const keptOpen: string[] = [];
    onTestFinished(subscribePreviewTabPromotion((tabId) => keptOpen.push(tabId)));
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    const secondLine = content.querySelectorAll('.cm-line')[1];
    if (!secondLine) throw new Error('The second line is not shown');
    await userEvent.click(secondLine);
    await userEvent.keyboard('{Home}');
    expect(keptOpen).toEqual([]);

    await userEvent.keyboard('{Enter}');

    expect(ytext.toString()).toBe('a\r\nb');
    expect(content.querySelectorAll('.cm-line')).toHaveLength(2);
    expect(keptOpen).toEqual([docTabId(documentPath)]);
  });

  test('registers its CodeMirror under the sourceEditor host while it is mounted', async () => {
    const documentPath = 'source-full-page-cm-host';
    const { provider, ytext } = makeProvider(documentPath);
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);

    await findCmContent(container);
    const entry = getFullPageCmEntryForDoc(documentPath);

    expect(
      entry?.host,
      'the host this component records is what picks its scrollport, and `sourceEditor` is the ' +
        'only one that resolves through an ANCESTOR. Recording any other host sends the caret ' +
        'reveal at this surface own `.cm-scroller`, which never scrolls, and drops markdown out ' +
        'of `getMarkdownSourceViewForDoc` so the outline and the mode-switch landing anchor go ' +
        'with it',
    ).toBe('sourceEditor');
    expect(
      entry?.view.scrollDOM,
      'the registered view must be the CodeMirror this component mounted',
    ).toBe(container.querySelector(`${FULL_PAGE_CM_HOST_SELECTORS.sourceEditor} .cm-scroller`));
  });

  test('inserts a sidebar document dropped on its content, linked relative to this page', async () => {
    const documentPath = 'notes/source-sidebar-drop';
    const { provider, ytext } = makeProvider(documentPath, 'Bravo\n\nCharlie\n');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('the source editor must register its CodeMirror view');
    vi.spyOn(view, 'posAtCoords').mockReturnValue('Bravo\n'.length);
    const dataTransfer = new DataTransfer();
    writeSidebarDragPayload(dataTransfer, {
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('diagrams/flow.mmd'),
      size: 1,
    });

    expect(content.hasAttribute(SIDEBAR_DROP_INSERT_ATTRIBUTE)).toBe(true);
    const target = content.querySelector('.cm-line') ?? content;
    act(() => {
      target.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
      );
    });

    expect(ytext.toString()).toBe('Bravo\n\n[flow.mmd](../diagrams/flow.mmd)\n\nCharlie\n');
  });

  function dropChartAtEnd(content: HTMLElement, view: EditorView, ytext: Y.Text): void {
    vi.spyOn(view, 'posAtCoords').mockReturnValue(ytext.length);
    const dataTransfer = new DataTransfer();
    writeSidebarDragPayload(dataTransfer, {
      v: 2,
      kind: 'asset',
      assetPath: 'images/chart.png',
      mediaKind: 'image',
    });
    const target = content.querySelector('.cm-line') ?? content;
    act(() => {
      target.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
      );
    });
    vi.restoreAllMocks();
  }

  test.each([
    { picks: 'C# notes', query: 'notes', saved: '[C# notes](../C%23%20notes.md)' },
    { picks: 'scan#1.pdf', query: 'scan', saved: '[scan#1.pdf](../scan%231.pdf)' },
    { picks: 'Gear', query: 'a|b#', saved: '[a|b#gear](../a%7Cb.md#gear)' },
    { picks: 'plain', query: 'plain', saved: '[[plain.md]]', key: 'Enter' },
    { picks: 'Gear', query: 'plain#G', saved: '[[plain#gear]]', key: 'Tab', next: 'e' },
    { picks: 'Gear', query: 'plain#G', saved: '[[plain#gear]]', key: 'Enter', next: 'e' },
    { picks: 'Gear', query: 'plain#', saved: '[[plain#gear]]', key: 'Tab' },
    { picks: 'Gear', query: 'plain #', saved: '[[plain#gear]]' },
    { picks: 'Gear', query: 'plain#Gear|the gear', saved: '[[plain#gear|the gear]]' },
    { picks: 'Cabin', query: 'plain#cab', saved: '[[plain#cabin]]' },
    { picks: 'Nodejs', query: 'plain#nod', saved: '[[plain#nodejs-draft|plain#Nodejs]]' },
    { picks: 'plain', query: 'plain', saved: '[[plain.md]]', behind: 'Today' },
  ])(
    'picking $picks for "$query" with $key in front of "$behind" writes a link that names it, and typing goes on behind it',
    async ({ picks, query, saved, behind = '', key, next = '' }) => {
      switchBrainScope(getBrainScope());
      listBrainEntries.mockResolvedValue(
        listingOf([
          { kind: 'document', documentPath: 'C# notes.md', docExt: '.md', title: 'C# notes' },
          { kind: 'document', documentPath: 'a|b.md', docExt: '.md', title: 'a|b' },
          { kind: 'document', documentPath: 'plain.md', docExt: '.md', title: 'plain' },
          { kind: 'asset', path: 'scan#1.pdf' },
        ]),
      );
      onTestFinished(() => {
        listBrainEntries.mockReset();
        switchBrainScope(getBrainScope());
      });
      await fetchDocumentListShared();
      listPages('C# notes.md', 'a|b.md', 'plain.md');
      setAdvertisedServerCapabilities({ linkGraph: false });
      onTestFinished(__resetServerCapabilitiesStoreForTests);
      const { provider, ytext } = makeProvider(`work/pick-${query}${behind}.md`, behind);
      const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
      await userEvent.click(await findCmContent(container));
      if (key) {
        vi.setSystemTime(new Date());
        onTestFinished(() => {
          vi.useRealTimers();
        });
      }

      await userEvent.keyboard(`{Home}[[[[${query}`);
      const option = await waitFor(() => {
        const menu = document.querySelector<HTMLElement>(
          '.cm-tooltip-autocomplete:not(.cm-tooltip-autocomplete-disabled)',
        );
        if (menu === null) throw new Error('No menu takes a pick');
        return within(menu).getByRole('option', { name: (name) => name.startsWith(picks) });
      });
      if (next) useControlledTime();
      await (key ? userEvent.keyboard(`${next}{${key}}`) : userEvent.click(option));
      await userEvent.keyboard(' and more');

      expect(ytext.toString()).toBe(`${saved} and more${behind}`);
    },
  );

  test('a sidebar image dropped into a deck lands as a Markdown image the deck can show', async () => {
    const documentPath = 'talks/source-deck-drop';
    const { provider, ytext } = makeProvider(documentPath, 'Bravo\n');
    const { container } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} isSlideDeck={true} />,
    );
    const content = await findCmContent(container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('the source editor must register its CodeMirror view');

    dropChartAtEnd(content, view, ytext);

    expect(ytext.toString()).toBe('Bravo\n\n![chart](/images/chart.png)\n');
  });

  test('a page that becomes a deck while its source editor is open takes a Markdown image on the next sidebar drop', async () => {
    const documentPath = 'talks/source-page-turns-deck';
    const { provider, ytext } = makeProvider(documentPath, 'Bravo\n');
    const { container, rerender } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} isSlideDeck={false} />,
    );
    const content = await findCmContent(container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('the source editor must register its CodeMirror view');
    dropChartAtEnd(content, view, ytext);
    expect(ytext.toString()).toBe('Bravo\n\n<img src="/images/chart.png" />\n');

    rerender(<Harness provider={provider} ytext={ytext} wordWrap={true} isSlideDeck={true} />);
    dropChartAtEnd(content, view, ytext);

    expect(ytext.toString()).toBe(
      'Bravo\n\n<img src="/images/chart.png" />\n\n![chart](/images/chart.png)\n',
    );
  });
});

describe('SourceEditor presence', () => {
  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
    vi.restoreAllMocks();
  });

  test('does not publish source selections through awareness', async () => {
    const documentPath = 'source-presence-disabled';
    const { provider, ytext, awareness } = makeProvider(documentPath, 'original');
    const publish = vi.spyOn(awareness, 'setLocalStateField');
    const rendered = render(<Harness provider={provider} ytext={ytext} wordWrap />);
    await findCmContent(rendered.container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('Source view missing');

    act(() =>
      view.dispatch({ changes: { from: 8, insert: ' updated' }, selection: { anchor: 15 } }),
    );

    expect(publish.mock.calls.filter(([field]) => field === 'cursor')).toHaveLength(0);
  });
});

describe('SourceEditor selection read at the moment of a keypress', () => {
  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
  });

  async function mountedSourceView(documentPath: string): Promise<EditorView> {
    const { provider, ytext } = makeProvider(documentPath, '# heading\n\nbody');
    const rendered = render(<Harness provider={provider} ytext={ytext} wordWrap />);
    await findCmContent(rendered.container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('Source view missing');
    return view;
  }

  test('a same-path page shows no previous selection while its source editor loads', async () => {
    const path = 'notes.md';
    function Footer() {
      const selectionStats = useSelectionStats(path, 'source');
      return (
        <EditorFooter stats={{ words: 0, chars: 0, tokens: 0 }} selectionStats={selectionStats} />
      );
    }
    switchBrainScope({ brainPath: '/team/a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const view = await mountedSourceView(path);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    view.dispatch({ selection: EditorSelection.range(2, 9) });
    vi.advanceTimersByTime(SELECTION_STATS_DEBOUNCE_MS);
    expect(renderWithI18n(<Footer />).getByLabelText('Selection statistics')).toBeVisible();
    view.dispatch({ selection: EditorSelection.range(2, 15) });
    cleanup();
    evictCmEditor(path);
    switchBrainScope({ brainPath: '/team/b' });

    const footer = renderWithI18n(<Footer />).getByRole('region');
    expect.soft(footer).toHaveAccessibleName('Document statistics');
    act(() => {
      vi.advanceTimersByTime(SELECTION_STATS_DEBOUNCE_MS);
    });
    expect(footer).toHaveAccessibleName('Document statistics');
  });

  test('a read of the source selection right after the person selects text returns that text', async () => {
    const documentPath = 'source-selection-read-after-select';
    const view = await mountedSourceView(documentPath);
    expect(getSelectionContext(documentPath, 'source')).toBeNull();

    view.dispatch({ selection: EditorSelection.range(2, 9) });
    const atRead = readCurrentSelectionContext(documentPath, 'source');

    expect(view.state.sliceDoc(2, 9)).toBe('heading');
    expect(atRead?.markdown).toBe('heading');
  });

  test('text selected in the source while others type without a pause is offered about a second later', async () => {
    const documentPath = 'source-selection-while-others-type';
    const view = await mountedSourceView(documentPath);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    view.dispatch({ selection: EditorSelection.range(2, 9) });

    for (let passed = 0; passed < 1_050; passed += 100) {
      view.dispatch({ changes: { from: view.state.doc.length, insert: 'a' } });
      vi.advanceTimersByTime(100);
    }

    expect(getSelectionContext(documentPath, 'source')?.markdown).toBe('heading');
  });

  test('a read of the source selection right after the person collapses it to a caret returns no selection', async () => {
    const documentPath = 'source-selection-read-after-collapse';
    const view = await mountedSourceView(documentPath);
    view.dispatch({ selection: EditorSelection.range(2, 9) });
    await expect
      .poll(() => getSelectionContext(documentPath, 'source')?.markdown ?? null)
      .toBe('heading');

    view.dispatch({ selection: EditorSelection.cursor(9) });
    const atRead = readCurrentSelectionContext(documentPath, 'source');

    expect(view.state.selection.main.empty).toBe(true);
    expect(atRead).toBeNull();
  });
});

describe('SourceEditor word-wrap preference wiring', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  test('hot-swaps source CodeMirror line wrapping without remounting', async () => {
    const { provider, ytext } = makeProvider('source-word-wrap-hot-swap');
    const { container, rerender } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} />,
    );

    const content = await findCmContent(container);
    const cmEditor = container.querySelector('.cm-editor');
    expect(getComputedStyle(content).whiteSpace).toBe('break-spaces');

    rerender(<Harness provider={provider} ytext={ytext} wordWrap={false} />);

    await waitFor(() => {
      expect(getComputedStyle(content).whiteSpace).toBe('pre');
    });
    expect(container.querySelector('.cm-editor')).toBe(cmEditor);
  });
});

describe('SourceEditor outline navigation', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  async function dispatchOutlineNav(
    documentPath: string,
    index: number,
    slug: string,
    occurrence = 0,
  ): Promise<void> {
    const detail: OutlineNavDetail = { documentPath, index, slug, occurrence, mode: 'source' };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT, { detail }));
    });
  }

  test('Back in Markdown returns to a heading after a jump to the next, then to the passage before the first jump', async () => {
    const settles = { timeout: 10_000 };
    const documentPath = 'garden.md';
    const original = window.location.href;
    onTestFinished(() => window.history.replaceState(null, '', original));
    window.history.replaceState(null, '', pageHash(documentPath));
    const body = 'Notes\n'.repeat(35);
    const { provider, ytext } = makeProvider(
      documentPath,
      `${body}## First\n${body}## Last\n${body}`,
    );
    const { container } = render(
      <div>
        <Harness provider={provider} ytext={ytext} wordWrap />
      </div>,
    );
    container.dataset.testid = 'editor-scroll-container';
    container.style.cssText = 'height: 180px; overflow: auto';
    const view = EditorView.findFromDOM(await findCmContent(container));
    if (!view) throw new Error('Source editor unavailable');
    const caret = () => view.state.selection.main.head;
    const first = ytext.toString().indexOf('## First');
    container.scrollTop = 87;

    pushHashWithoutNavigation(pageHash(documentPath, 'first'), 'permanent');
    await dispatchOutlineNav(documentPath, 0, 'first');
    await expect.poll(() => container.scrollTop, settles).toBeGreaterThan(300);
    const atFirst = container.scrollTop;
    container.scrollTop += 90;
    pushRoute(pageHash(documentPath, 'last'));
    await expect.poll(() => container.scrollTop, settles).toBeGreaterThan(atFirst + 300);

    window.history.back();
    await expect.poll(() => container.scrollTop, settles).toBe(atFirst);
    expect(caret()).toBe(first);
    window.history.back();
    await expect.poll(() => container.scrollTop, settles).toBe(87);

    view.dispatch({ selection: EditorSelection.cursor(0) });
    await act(async () => ytext.insert(ytext.length, 'A colleague adds this.'));
    expect(view.state.doc.toString()).toMatch(/A colleague adds this\.$/);
    expect(caret()).toBe(0);
    expect(container.scrollTop).toBe(87);

    window.history.forward();
    await expect.poll(() => container.scrollTop, settles).toBe(atFirst);
  });

  test('heading hash traversal preserves duplicate-heading ordinals and ignores other documents', async () => {
    const documentPath = 'source-outline-history.md';
    listPages(documentPath, 'another-doc.md');
    const { provider, ytext } = makeProvider(documentPath, '# Same\n\n## Same\n\n## Last');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull());
    const content = container.querySelector<HTMLElement>('.cm-content');
    const view = content && EditorView.findFromDOM(content);
    if (!view) throw new Error('Source editor unavailable');
    await act(async () => {
      window.history.replaceState(null, '', pageHash(documentPath, 'same-1'));
    });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
    await act(async () => {
      window.history.replaceState(null, '', pageHash(documentPath, 'last'));
    });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(5).from);
    await act(async () => {
      window.history.replaceState(null, '', pageHash('another-doc.md', 'same'));
    });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(5).from);
  });

  test('a GitHub link in Markdown lands on the second matching heading', async () => {
    const documentPath = 'source-sections.md';
    window.history.replaceState(null, '', pageHash(documentPath, 'cicd-1'));
    const { provider, ytext } = makeProvider(
      documentPath,
      '---\ntitle: Builds\n---\n\n## [CI/CD][plan]\n\n## `CI/CD`\n\n[plan]: ./plan.md',
    );
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const view = EditorView.findFromDOM(await findCmContent(container));
    expect(view?.state.selection.main.head).toBe(ytext.toString().indexOf('## `'));
  });

  test('a copied section hash lands when the heading arrives, before the file list has', async () => {
    const documentPath = 'source-outline-cold-link.md';
    window.history.replaceState(null, '', pageHash(documentPath, 'target'));
    const { provider, ytext } = makeProvider(documentPath, '');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull());
    const content = container.querySelector<HTMLElement>('.cm-content');
    const view = content && EditorView.findFromDOM(content);
    if (!view) throw new Error('Source editor unavailable');
    await act(async () => {
      ytext.insert(0, '# First\n\n## Target\n\nBody');
    });
    await waitFor(() => expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from));
    const selection = view.state.selection.main.head;
    await act(async () => {
      ytext.insert(ytext.length, '\nMore content');
    });
    expect(view.state.selection.main.head).toBe(selection);
  });

  test('only the source editor matching the navigation document moves its cursor', async () => {
    const first = makeProvider('source-outline-owner', '# First\n\n## First target');
    const second = makeProvider('source-outline-bystander', '# Second\n\n## Second target');
    const { container } = render(
      <>
        <Harness provider={first.provider} ytext={first.ytext} wordWrap={true} />
        <Harness provider={second.provider} ytext={second.ytext} wordWrap={true} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll('.cm-content')).toHaveLength(2);
    });
    const [firstContent, secondContent] = container.querySelectorAll<HTMLElement>('.cm-content');
    const firstView = EditorView.findFromDOM(firstContent);
    const secondView = EditorView.findFromDOM(secondContent);
    expect(firstView).toBeTruthy();
    expect(secondView).toBeTruthy();
    if (!firstView || !secondView) return;

    const secondSelectionBefore = secondView.state.selection.main.head;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(OUTLINE_NAV_EVENT, {
          detail: {
            documentPath: 'source-outline-owner',
            index: 1,
            slug: 'first-target',
            occurrence: 0,
            mode: 'source',
          } satisfies OutlineNavDetail,
        }),
      );
    });

    expect(firstView.state.selection.main.head).toBe(firstView.state.doc.line(3).from);
    expect(secondView.state.selection.main.head).toBe(secondSelectionBefore);
  });

  test('jumps to the Nth heading after the properties', async () => {
    const content = [
      '---',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '---',
      '',
      '# First',
      '',
      '## Second',
    ].join('\n');
    const { provider, ytext } = makeProvider('source-outline-nav-fm-bare', content);
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);

    const cmContent = await findCmContent(container);
    const view = EditorView.findFromDOM(cmContent);
    expect(view).toBeTruthy();
    if (!view) return;

    await dispatchOutlineNav('source-outline-nav-fm-bare', 1, 'second');

    const headingLine = view.state.doc.line(8);
    expect(headingLine.text).toBe('## Second');
    expect(view.state.selection.main.head).toBe(headingLine.from);
  });

  test('an outline row leads to its own heading while a section added above has yet to reach the outline', async () => {
    const documentPath = 'source-outline-behind';
    const { provider, ytext } = makeProvider(documentPath, '# New\n\n# First\n\n## Pricing\n');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const view = EditorView.findFromDOM(await findCmContent(container));
    if (!view) throw new Error('The Markdown editor is not showing');

    await dispatchOutlineNav(documentPath, 1, 'pricing');
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe('## Pricing');

    await dispatchOutlineNav(documentPath, 1, 'renamed-since');
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe('# First');
  });

  test('two outline rows that share a link name lead to their own headings while a section was added above', async () => {
    const documentPath = 'source-outline-same-names';
    const { provider, ytext } = makeProvider(
      documentPath,
      '# New\n\n# Notes\n\n# Notes\n\n# Notes 1\n',
    );
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const view = EditorView.findFromDOM(await findCmContent(container));
    if (!view) throw new Error('The Markdown editor is not showing');
    const line = () => view.state.doc.lineAt(view.state.selection.main.head).number;

    await dispatchOutlineNav(documentPath, 1, 'notes-1', 0);
    expect(line()).toBe(5);
    await dispatchOutlineNav(documentPath, 2, 'notes-1', 1);
    expect(line()).toBe(7);
  });

  test('a jump another navigation holds back, or one to a heading that is gone, moves nothing', async () => {
    const documentPath = 'source-outline-refused';
    const { provider, ytext } = makeProvider(documentPath, '# First\n\n## Second');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await findCmContent(container);
    const caret = () => getFullPageCmEntryForDoc(documentPath)?.view.state.selection.main.head;

    await dispatchOutlineNav(documentPath, 7, 'nowhere');
    expect(caret()).toBe(0);

    onTestFinished(__resetScrollRestoreCoordination);
    const landing = registerLandingScrollOwner(documentPath, {
      yieldsToNavigation: false,
      supersede: () => {},
    });
    await dispatchOutlineNav(documentPath, 1, 'second');
    expect(caret()).toBe(0);

    landing.release();
    await dispatchOutlineNav(documentPath, 1, 'second');
    expect(caret()).toBe('# First\n\n'.length);
  });
});

describe('SourceEditor raw-MDX replay mode re-check', () => {
  interface FakeCmView {
    state: { doc: { length: number } };
    dispatch: (spec: unknown) => void;
    focus: () => void;
    dispatched: unknown[];
  }

  function fakeCmView(docLength = 100): FakeCmView {
    const dispatched: unknown[] = [];
    return {
      state: { doc: { length: docLength } },
      dispatch: (spec) => {
        dispatched.push(spec);
      },
      focus: () => {},
      dispatched,
    };
  }

  const nextFrame = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

  const NAV_DOC = 'raw-mdx-doc';

  beforeEach(() => {
    __resetScrollRestoreCoordination();
  });

  afterEach(() => {
    __resetScrollRestoreCoordination();
  });

  test('does not dispatch when the editor left source mode before the frame ran', async () => {
    const view = fakeCmView();
    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => false, NAV_DOC);
    await nextFrame();
    expect(view.dispatched).toHaveLength(0);
  });

  test('dispatches the navigation when still in source mode', async () => {
    const view = fakeCmView();
    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => true, NAV_DOC);
    await nextFrame();
    expect(view.dispatched).toHaveLength(1);
  });

  test('supersedes a position-preserving landing still holding the scroller', async () => {
    const supersede = vi.fn();
    registerLandingScrollOwner(NAV_DOC, { yieldsToNavigation: true, supersede });
    const view = fakeCmView();

    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => true, NAV_DOC);
    await nextFrame();

    expect(supersede).toHaveBeenCalledTimes(1);
    expect(view.dispatched).toHaveLength(1);
  });

  test('stands down while a landing that is itself a navigation owns the scroller', async () => {
    registerLandingScrollOwner(NAV_DOC, { yieldsToNavigation: false, supersede: vi.fn() });
    const view = fakeCmView();

    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => true, NAV_DOC);
    await nextFrame();

    expect(view.dispatched).toHaveLength(0);
  });
});

describe('SourceEditor banked focus', () => {
  beforeEach(() => {
    clearPendingSourceNavigationsForTest();
    globalThis.fetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;
  });

  afterEach(() => {
    clearPendingSourceNavigationsForTest();
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  test('a banked focus request lands in the source editor once it mounts in source mode', async () => {
    const documentPath = 'source-banked-focus';
    rememberPendingSourceNavigation(documentPath, { kind: 'focus' });
    const { provider, ytext } = makeProvider(documentPath);
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    await waitFor(() => expect(content.contains(document.activeElement)).toBe(true));
    expect(peekPendingSourceNavigation(documentPath)).toBeNull();
  });

  test('a banked focus request waits while the source editor is not in source mode', async () => {
    const documentPath = 'source-banked-focus-hidden';
    rememberPendingSourceNavigation(documentPath, { kind: 'focus' });
    const { provider, ytext } = makeProvider(documentPath);
    const { container } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} sourceModeActive={false} />,
    );
    await findCmContent(container);
    expect(peekPendingSourceNavigation(documentPath)).toEqual({ kind: 'focus' });
  });
});

describe('SourceEditor Problems-row navigation', () => {
  const detailFor = (documentPath: string): LintNavDetail => ({ documentPath, line: 3, column: 1 });

  beforeEach(() => {
    __resetScrollRestoreCoordination();
    clearPendingSourceNavigationsForTest();
    globalThis.fetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;
  });

  afterEach(() => {
    __resetScrollRestoreCoordination();
    clearPendingSourceNavigationsForTest();
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  async function clickProblemsRow(documentPath: string): Promise<void> {
    const { provider, ytext } = makeProvider(documentPath, '# heading\n\nbody\n\nmore body');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await findCmContent(container);
    rememberPendingSourceNavigation(documentPath, {
      kind: 'lint',
      detail: detailFor(documentPath),
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LINT_NAV_EVENT, { detail: detailFor(documentPath) }));
    });
  }

  test('keeps the banked intent when a landing refuses the scroller', async () => {
    const documentPath = 'source-problems-row-refused';
    registerLandingScrollOwner(documentPath, { yieldsToNavigation: false, supersede: () => {} });

    await clickProblemsRow(documentPath);

    expect(peekPendingSourceNavigation(documentPath)).toEqual({
      kind: 'lint',
      detail: detailFor(documentPath),
    });
  });

  test('consumes it once the jump has run', async () => {
    const documentPath = 'source-problems-row-granted';

    await clickProblemsRow(documentPath);

    expect(peekPendingSourceNavigation(documentPath)).toBeNull();
  });
});

const FLIP_UNTRACKED_ORIGIN = Object.freeze({ kind: 'source-editor-dom-untracked-rewrite' });
const MOD_KEY: 'metaKey' | 'ctrlKey' = /Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey';

function ActivityHarness({
  provider,
  ytext,
  visible,
}: {
  provider: HocuspocusProvider;
  ytext: Y.Text;
  visible: boolean;
}) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': true }}>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <SourceEditor
          documentPath={provider.configuration.name ?? 'test-source'}
          ytext={ytext}
          provider={provider}
          isSourceModeActive={visible}
          isSlideDeck={false}
        />
      </Activity>
    </PersonalSettingsTestProvider>
  );
}

async function pressUndo(content: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(content, { key: 'z', code: 'KeyZ', keyCode: 90, [MOD_KEY]: true });
  });
}

describe('SourceEditor undo after its tab was hidden', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  async function mountAndType(documentPath: string): Promise<{
    ytext: Y.Text;
    content: HTMLElement;
    rerender: (state: { visible: boolean }) => void;
  }> {
    const { provider, ytext } = makeProvider(documentPath, '');
    const view = render(<ActivityHarness provider={provider} ytext={ytext} visible={true} />);
    const content = await findCmContent(view.container);
    const cm = EditorView.findFromDOM(content);
    expect(cm).toBeTruthy();
    if (!cm) throw new Error('no CodeMirror view');
    await act(async () => {
      cm.dispatch({
        changes: { from: 0, insert: 'hello bug\n\n\nhello bug' },
        userEvent: 'input.type',
      });
    });
    expect(ytext.toString()).toBe('hello bug\n\n\nhello bug');
    return {
      ytext,
      content,
      rerender: ({ visible }) =>
        view.rerender(<ActivityHarness provider={provider} ytext={ytext} visible={visible} />),
    };
  }

  test('Cmd+Z after returning to a tab rewritten while hidden leaves the document unchanged', async () => {
    const { ytext, content, rerender } = await mountAndType('source-flip-activity-rewrite');

    await act(async () => rerender({ visible: false }));
    await act(async () => {
      ytext.doc?.transact(() => ytext.insert(ytext.length, ' oops'), FLIP_UNTRACKED_ORIGIN);
    });
    await act(async () => rerender({ visible: true }));

    const beforeUndo = ytext.toString();
    expect(beforeUndo).toBe('hello bug\n\n\nhello bug oops');

    await pressUndo(content);

    expect(ytext.toString()).toBe(beforeUndo);
  });

  test('Cmd+Z still undoes the pre-hide burst when nothing wrote while the tab was hidden', async () => {
    const { ytext, content, rerender } = await mountAndType('source-flip-activity-quiet');

    await act(async () => rerender({ visible: false }));
    await act(async () => rerender({ visible: true }));

    await pressUndo(content);

    expect(ytext.toString()).toBe('');
  });
});

describe('SourceEditor tags typed by hand', () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
  });

  async function typeIntoEmptyPage(keys: string): Promise<string> {
    const { provider, ytext } = makeProvider('source-typed-tags', '');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await userEvent.click(await findCmContent(container));
    vi.useFakeTimers({ toFake: ['Date'] });
    await userEvent.keyboard(keys);
    return ytext.toString();
  }

  test.each([
    {
      page: 'components and blank lines',
      typed: '<Steps>\n\n<Step>\n\nText.\n\n</Step>\n\n</Steps>\n\nAfter.',
    },
    {
      page: 'a component on lines of its own',
      typed: '<Callout>\nBody.\n</Callout>\n\n<Image src="a.png" />\n\nAfter.',
    },
    {
      page: 'HTML',
      typed: '<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n\nAfter.',
    },
    {
      page: 'HTML indented by hand',
      typed: '<p align="center">\n  <img src="a.png" width="200">\n</p>\n\nAfter.',
    },
    {
      page: 'attributes lined up under each other',
      typed:
        '<Card title="a"\n      href="/x">\n\nBody.\n\n</Card>\n\n<Image src="a.png"\n       alt="b" />\n\nAfter.',
    },
    {
      page: 'an HTML code block that leaves tags open',
      typed: '```html\n<ul>\n<li>One\n```\n\nAfter.',
    },
    {
      page: 'components in an MDX code block',
      typed: '```mdx\n<Steps>\n\n<Step>\n\nText.\n\n</Step>\n\n</Steps>\n```\n\nAfter.',
    },
  ])('a page with $page holds exactly what was typed', async ({ typed }) => {
    expect(await typeIntoEmptyPage(typed.replaceAll('\n', '{Enter}'))).toBe(typed);
  });

  test.each([
    {
      edit: 'closing tags typed at the indentation of the line above move under their opening tags',
      keys: '<table>{Enter}  <tr>{Enter}  <td>1</td>{Enter}</tr>{Enter}</table>',
      saved: '<table>\n  <tr>\n    <td>1</td>\n  </tr>\n</table>',
    },
    {
      edit: 'a component that opens on the first line of a numbered item closes inside it',
      keys: '1. <Callout>{Enter}{Backspace}Body.{Enter}</Callout>',
      saved: '1. <Callout>\n   Body.\n   </Callout>',
    },
    {
      edit: 'Enter in a deeper line of a list item keeps the indentation of that line',
      keys: `- <div>{Enter}{Backspace}  Body text</div>${'{ArrowLeft}'.repeat('text</div>'.length)}{Enter}`,
      saved: '- <div>\n    Body \n    text</div>',
    },
    {
      edit: 'Enter after a tag on the bullet line stays inside the innermost list item',
      keys: `- - <div>Body</div>${'{ArrowLeft}'.repeat('Body</div>'.length)}{Enter}`,
      saved: '- - <div>\n    Body</div>',
    },
    {
      edit: 'Enter inside a tag on the bullet line stays inside the list item',
      keys: `- <Image src="a.png" />${'{ArrowLeft}'.repeat('src="a.png" />'.length)}{Enter}`,
      saved: '- <Image \n  src="a.png" />',
    },
  ])('$edit', async ({ keys, saved }) => {
    expect(await typeIntoEmptyPage(keys)).toBe(saved);
  });

  test('a closing tag after a blank line is colored like its opening tag, not as an error', async () => {
    const { provider, ytext } = makeProvider('source-tag-colors', '<Steps>\n\nText.\n\n</Steps>');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    content.style.setProperty('--syntax-tag', 'rgb(0, 0, 255)');
    content.style.setProperty('--destructive', 'rgb(255, 0, 0)');
    const colorOfName = (line: Element | null) =>
      [...(line?.querySelectorAll('span') ?? [])]
        .filter(({ textContent }) => textContent === 'Steps')
        .map((name) => getComputedStyle(name).color);

    await waitFor(() => expect(colorOfName(content.firstElementChild)).toEqual(['rgb(0, 0, 255)']));
    expect(colorOfName(content.lastElementChild)).toEqual(['rgb(0, 0, 255)']);
  });
});
