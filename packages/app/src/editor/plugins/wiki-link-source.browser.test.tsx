import {
  CompletionContext,
  type CompletionSource,
  completionStatus,
  currentCompletions,
  startCompletion,
} from '@codemirror/autocomplete';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { forceParsing } from '@codemirror/language';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { switchBrainScope } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { latestDocumentListRequest } from '@/lib/document-list-requests';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { toast } from '@/lib/toast';
import { assetItem, documentItem, filePageAnswer } from '@/test-utils/file-items.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { useControlledTime } from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createNestedCMExtensions } from '../extensions/nested-cm-extensions';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import { setLinkValidationVisible } from '../link-validation-policy';
import { __resetPageListCacheForTests, requestPageListRefresh } from '../page-list-cache';
import { markdownSourceModeSetup } from '../source-mode-setup';
import { createWikiLinkSourceExtension } from './wiki-link-source';

await loadBrainListing();

const NOTE = 'trip-notes';
const NOTE_HASH = `#/${NOTE}`;
const views: EditorView[] = [];

beforeEach(() => {
  window.location.hash = NOTE_HASH;
  renderWithI18n(<BaseToaster />);
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  setBrowserSingleFileSession(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

function cmdClickInside(
  source: string,
  offset: number,
  modifier: 'metaKey' | 'ctrlKey' = 'metaKey',
  documentPath = NOTE,
): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: source,
      extensions: [markdown(), createWikiLinkSourceExtension(documentPath)],
    }),
  });
  views.push(view);
  if (!forceParsing(view, source.length, 1000)) throw new Error('setup: the text was not parsed');
  const coords = view.coordsAtPos(offset);
  if (coords === null) throw new Error(`setup: no coordinates for offset ${offset}`);
  view.contentDOM.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      [modifier]: true,
      clientX: coords.left + 1,
      clientY: (coords.top + coords.bottom) / 2,
    }),
  );
  return view;
}

async function cmdDoubleClickInside(source: string, offset: number): Promise<void> {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: source,
      extensions: [markdown(), createWikiLinkSourceExtension(NOTE)],
    }),
  });
  views.push(view);
  const line = view.contentDOM.querySelector<HTMLElement>('.cm-line');
  const coords = view.coordsAtPos(offset);
  if (line === null || coords === null) throw new Error(`setup: no line at offset ${offset}`);
  const box = line.getBoundingClientRect();
  await userEvent.dblClick(line, {
    position: { x: coords.left - box.left + 1, y: (coords.top + coords.bottom) / 2 - box.top },
    modifiers: ['ControlOrMeta'],
  });
}

function desktopSingleFileWindow(
  answer: (request: LoneFileLinkRequest) => Promise<LoneFileLinkOutcome> | LoneFileLinkOutcome,
) {
  return installDesktopBridgeStandIn({ windowKind: 'lone-file', answers: { openLink: answer } });
}

function heldOutcome() {
  const held = Promise.withResolvers<LoneFileLinkOutcome>();
  return { answer: () => held.promise, settle: held.resolve };
}

describe('Cmd/Ctrl-click on a source-mode wiki link in a desktop single-file window', () => {
  const links = [
    { name: 'a wiki link by slug', source: '[[packing-list]]', sent: 'packing-list' },
    { name: 'a wiki link by page name', source: '[[Packing List]]', sent: 'Packing List' },
    {
      name: 'a wiki link with an alias',
      source: '[[packing-list|the list]]',
      sent: 'packing-list',
    },
    {
      name: 'a wiki link with a heading',
      source: '[[drafts/day-one#Morning]]',
      sent: 'drafts/day-one',
    },
    { name: 'a parent-folder wiki link', source: '[[../parent]]', sent: '../parent' },
    { name: 'a wiki link to an attachment', source: '[[photo.jpg]]', sent: 'photo.jpg' },
    { name: 'a wiki embed', source: '![[itinerary.pdf]]', sent: 'itinerary.pdf' },
  ] as const;
  const modifiers = ['metaKey', 'ctrlKey'] as const;

  test.each(links.flatMap((link) => modifiers.map((modifier) => ({ ...link, modifier }))))(
    '$name with $modifier hands the target as written to desktop',
    async ({ source, sent, modifier }) => {
      const desktop = desktopSingleFileWindow(() => 'opened');
      const open = vi.spyOn(window, 'open').mockReturnValue(null);

      cmdClickInside(source, 4, modifier);

      await waitFor(() =>
        expect(desktop.requests.openLink).toEqual([{ text: sent, kind: 'wiki' }]),
      );
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test('a Cmd/Ctrl-double-click on a wiki link opens the file once', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const presses = recordPressCounts('mousedown');

    await cmdDoubleClickInside('[[photo.jpg]]', 4);

    await waitFor(() => expect(presses()).toEqual([1, 2]));
    expect(desktop.requests.openLink).toEqual([{ text: 'photo.jpg', kind: 'wiki' }]);
    expect(open).not.toHaveBeenCalled();
  });

  test('a note shows its progress, then nothing once it opened', async () => {
    const outcome = heldOutcome();
    desktopSingleFileWindow(outcome.answer);

    cmdClickInside('[[packing-list]]', 4);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Opening packing-list…']),
    );
    outcome.settle('opened');
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
  });

  test.each([
    { outcome: 'not-found', source: '[[Packing List]]', says: "Couldn't find Packing List." },
    {
      outcome: 'blocked',
      source: '[[setup.command]]',
      says: "setup.command can't be opened from here.",
    },
    { outcome: 'failed', source: '[[packing-list]]', says: "Couldn't open packing-list." },
  ] as const)('a link that ends $outcome says so', async ({ outcome, source, says }) => {
    desktopSingleFileWindow(() => outcome);

    cmdClickInside(source, 4);

    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([says]));
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a wiki link to the note itself is not handed to desktop, and the next link is', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    vi.spyOn(window, 'open').mockReturnValue(null);
    publishListedDocuments([`${NOTE}.md`]);
    onTestFinished(() => __resetPageListCacheForTests());
    window.location.hash = `${NOTE_HASH}.md`;

    cmdClickInside('[[Trip Notes]]', 4);
    cmdClickInside('[[packing-list]]', 4);

    await expect
      .poll(() => desktop.requests.openLink)
      .toEqual([{ text: 'packing-list', kind: 'wiki' }]);
  });

  test('a web link keeps opening outside the app', async () => {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'lone-file',
      answers: { openLink: () => 'opened', openExternal: () => undefined },
    });

    cmdClickInside('[[https://example.com/a]]', 4);

    await expect.poll(() => desktop.requests.openExternal).toEqual(['https://example.com/a']);
    expect(desktop.requests.openLink).toEqual([]);
  });
});

describe('Cmd/Ctrl-click on a source-mode wiki link in a browser single-file session', () => {
  afterEach(() => switchBrainScope({ brainPath: null }));

  test.each([
    { name: 'a wiki link', source: '[[packing-list]]' },
    { name: 'a parent-folder wiki link', source: '[[../parent]]' },
    { name: 'a wiki link to an attachment', source: '[[photo.jpg]]' },
    { name: 'a wiki embed', source: '![[itinerary.pdf]]' },
  ])('$name opens no tab and leaves the page where it is', async ({ source }) => {
    setBrowserSingleFileSession(true);
    stubApiRoutes({
      '/v1/brains/local/files': () =>
        Response.json({ items: [], nextCursor: null, folderRevision: null }),
    });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    const previousListing = latestDocumentListRequest();
    try {
      cmdClickInside(source, 4);

      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    } finally {
      if (latestDocumentListRequest() !== previousListing) await fetchDocumentListShared();
    }
  });
});

function markedLinks(view: EditorView) {
  return [...view.contentDOM.querySelectorAll('.cm-wiki-link')].map((n) => n.textContent);
}

test('links in code get no marks, including after adding and removing a fence', async () => {
  const doc = `---
related: "[[property]]"
---

See \`[[example]]\` and [[guide]].

\`\`\`bash
if [[ -s log ]]; then
\`\`\`

<Tabs>
  <Tab label="Route">

    See [[tab]]

  </Tab>
</Tabs>

%% [[note]] %%

<span>[[html]]</span>

\\[[escaped]] and \`[[\` before [[last]]`;
  const view = new EditorView({
    parent: document.body,
    doc,
    extensions: [markdown({ base: markdownLanguage }), createWikiLinkSourceExtension()],
  });
  views.push(view);
  const links = '[[property]] [[guide]] [[tab]] [[note]] [[html]] [[last]]'.split(' ');
  await expect.poll(() => markedLinks(view)).toEqual(links);
  const from = doc.indexOf('See');
  view.dispatch({ changes: { from, insert: '~~~\n' } });
  await expect.poll(() => markedLinks(view)).toEqual(['[[property]]']);
  view.dispatch({ changes: { from, to: from + 4 } });
  await expect.poll(() => markedLinks(view)).toEqual(links);
});

test('a fence left open in a property leaves the links of the page alone', async () => {
  const view = new EditorView({
    parent: document.body,
    doc: '---\nexample: |\n  ~~~\n---\n\nSee [[guide]]',
    extensions: [markdown({ base: markdownLanguage }), createWikiLinkSourceExtension()],
  });
  views.push(view);
  await expect.poll(() => markedLinks(view)).toEqual(['[[guide]]']);
});

test('a partial parse leaves code plain and fills in the link when parsing catches up', async () => {
  const view = new EditorView({
    parent: document.body,
    doc: `${'x'.repeat(3200)}\n\n~~~\n[[example]]\n~~~\n[[guide]]`,
    extensions: [markdown(), createWikiLinkSourceExtension()],
  });
  views.push(view);
  expect(markedLinks(view)).toEqual([]);
  const marksOnceParsed = () => {
    forceParsing(view);
    return markedLinks(view);
  };
  await expect.poll(marksOnceParsed).toEqual(['[[guide]]']);
});

test.each([
  ['`[[https://example.org/]]`', 'metaKey'],
  ['~~~\n[[guide]]\n~~~', 'ctrlKey'],
  ['[[https://example.org/|see `[[guide]]`', 'metaKey'],
] as const)('%s stays in the editor on a modifier click', (source, modifier) => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  publishListedDocuments([]);
  onTestFinished(() => __resetPageListCacheForTests());
  cmdClickInside(source, source.lastIndexOf('[[') + 4, modifier);
  expect(open).not.toHaveBeenCalled();
});

async function pagesSuggestedAt(state: EditorState, pos: number): Promise<string[]> {
  const context = new CompletionContext(state, pos, false);
  const sources = state.languageDataAt<CompletionSource>('autocomplete', pos);
  const results = await Promise.all(sources.map((source) => source(context)));
  return results.flatMap((result) => result?.options.map((item) => item.label) ?? []);
}

test('wiki link marks and suggestions follow the file list, and the marks go when link checks are turned off', async () => {
  switchBrainScope({ brainPath: null });
  onTestFinished(() => {
    setLinkValidationVisible(true);
    switchBrainScope({ brainPath: null });
  });
  const track = assetItem('data/track.gpx');
  let listing = Promise.withResolvers<Response>();
  stubApiRoutes({
    '/v1/brains/local/files': () => listing.promise,
    '/v1/brains/local/links/forward': () =>
      Response.json({ items: [], nextCursor: null, assets: [] }),
    '/v1/brains/local/links/backlinks': () =>
      Response.json({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 }),
  });
  renderWithI18n(<PageListProvider>{null}</PageListProvider>);
  const parent = document.body.appendChild(document.createElement('div'));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: 'See [[packing-list]], [[data/track.gpx]], ![[../data/track.gpx\\|map]] and [[ghost]]. [[gh.',
      extensions: [
        markdown({ base: markdownLanguage }),
        createWikiLinkSourceExtension('trips/map.md'),
      ],
    }),
  });
  views.push(view);
  const linksWith = (selector: string) =>
    [...view.contentDOM.querySelectorAll(selector)].map(({ textContent }) => textContent);

  expect(linksWith('.cm-wiki-link')).toEqual([
    '[[packing-list]]',
    '[[data/track.gpx]]',
    '[[../data/track.gpx\\|map]]',
    '[[ghost]]',
  ]);
  expect(linksWith('.cm-wiki-link-broken')).toEqual([]);

  listing.resolve(filePageAnswer([documentItem('packing-list.md'), track]));
  await expect.poll(() => linksWith('.cm-wiki-link-broken')).toEqual(['[[ghost]]']);

  listing = Promise.withResolvers<Response>();
  const previous = latestDocumentListRequest();
  requestPageListRefresh();
  await expect.poll(latestDocumentListRequest).toBeGreaterThan(previous);
  const suggestions = pagesSuggestedAt(view.state, view.state.doc.length - 1);
  listing.resolve(filePageAnswer([documentItem('ghost.md'), track]));
  expect(await suggestions).toEqual(['ghost']);
  const script = view.state.update({
    changes: { from: 0, to: view.state.doc.length, insert: '~~~\nif [[gh]]\n~~~' },
  }).state;
  expect(await pagesSuggestedAt(script, script.doc.toString().indexOf('gh') + 2)).toEqual([]);
  await expect.poll(() => linksWith('.cm-wiki-link-broken')).toEqual(['[[packing-list]]']);

  setLinkValidationVisible(false);
  expect(linksWith('.cm-wiki-link-broken')).toEqual([]);
  expect(linksWith('.cm-wiki-link')).toHaveLength(4);
});

describe('while the page a line links to is made', () => {
  const LINES = [
    'See [[plan]] for',
    '- See [[plan]] for',
    '> See [[plan]] for',
    '## See [[plan]] for',
  ];

  async function typeWhilePlanIsMade(line: string, before: string, after: string) {
    publishListedDocuments([]);
    onTestFinished(() => __resetPageListCacheForTests());
    const view = new EditorView({
      parent: document.body.appendChild(document.createElement('div')),
      doc: line,
      selection: { anchor: line.length },
      extensions: createNestedCMExtensions({
        themeCompartment: new Compartment(),
        wordWrapCompartment: new Compartment(),
        wordWrap: true,
        resolvedTheme: 'light',
        currentPath: NOTE,
      }),
    });
    views.push(view);
    const brokenLink = () => view.contentDOM.querySelector('.cm-wiki-link-broken');
    await expect.poll(brokenLink).not.toBeNull();
    view.focus();
    await userEvent.keyboard(before);
    publishListedDocuments(['plan.md']);
    await expect.poll(brokenLink).toBeNull();
    await userEvent.keyboard(after);
    return view.state.doc.toString();
  }

  test.each(LINES)('words typed behind the link in "%s" stay together', async (line) => {
    expect(await typeWhilePlanIsMade(line, ' the', ' trip')).toBe(`${line} the trip`);
  });

  test.each(LINES)('a letter replaces all of "%s", marked back from its end', async (line) => {
    expect(await typeWhilePlanIsMade(line, '{Shift>}{Home}{/Shift}', 'Q')).toBe('Q');
  });
});

describe('Cmd/Ctrl-click on a source-mode wiki link in a brain window', () => {
  test('a wiki link still opens its page, or the section it names, in a new tab, and a plain click only puts the caret in it', async () => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    publishListedDocuments([]);
    onTestFinished(() => __resetPageListCacheForTests());

    cmdClickInside('[[packing-list]]', 4);

    expect(open).toHaveBeenLastCalledWith('#/packing-list.md', '_blank', 'noopener,noreferrer');

    cmdClickInside('[[packing-list#gear|Gear]]', 4);

    expect(open).toHaveBeenLastCalledWith(
      '#/packing-list.md#gear',
      '_blank',
      'noopener,noreferrer',
    );

    await userEvent.click(
      page.elementLocator(document.body).getByText('[[packing-list#gear|Gear]]'),
    );

    expect(views.at(-1)?.hasFocus).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    expect(window.location.hash).toBe(NOTE_HASH);
    expect(desktop.requests.openLink).toEqual([]);
  });

  test.each([
    ['![[../data/track.gpx]]', 'C#/map.md', '#/__asset__/data/track.gpx'],
    ['![[img/x.png]]', 'C#/map.md', '#/__asset__/C%23/img/x.png'],
    ['![[img/plot%231.png|300]]', 'C#/map.md', '#/__asset__/C%23/img/plot%231.png'],
    ['![[img/x.png]]', 'C#/renamed-by-a-teammate.md', '#/__asset__/C%23/img/x.png'],
  ])('%s opens the file its page shows, listed as %s', (source, listedAs, opened) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    publishListedDocuments([listedAs], {
      files: ['data/track.gpx', 'C#/img/x.png', 'C#/img/plot#1.png'],
    });
    onTestFinished(() => __resetPageListCacheForTests());
    window.location.hash = '#/C%23/map.md';

    const view = cmdClickInside(source, 6, 'metaKey', 'C#/map.md');

    expect(open.mock.calls).toEqual([[opened, '_blank', 'noopener,noreferrer']]);
    expect(view.contentDOM.querySelector('.cm-wiki-link')?.className).toBe('cm-wiki-link');
  });

  test.each([
    ['an embed', 'See ![[Gate.md]]', '#/West/Gate.md'],
    ['a link behind an embed', '![[Road.md]] and [[Gate.md]]', '#/East/Gate.md'],
    ['an embed in a property', '---\nplace: "![[Gate.md]]"\n---\n', '#/East/Gate.md'],
    ['a link behind an escaped mark', 'See \\![[Gate.md]]', '#/East/Gate.md'],
  ])('%s opens its own page', (_case, source, href) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    publishListedDocuments(['East/Gate.md', 'West/Gate.md', 'West/Road.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    window.location.hash = '#/West/Road.md';

    cmdClickInside(source, source.indexOf('Gate') + 2);

    expect(open).toHaveBeenLastCalledWith(href, '_blank', 'noopener,noreferrer');
  });

  test.each(['Type `[[page#` or see [[guide]]', '[[packing-list|see [[guide]]'])(
    'the link behind an unfinished one opens its own page in %s',
    (source) => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      publishListedDocuments([]);
      onTestFinished(() => __resetPageListCacheForTests());

      cmdClickInside(source, source.indexOf('guide') + 1);

      expect(open).toHaveBeenLastCalledWith('#/guide.md', '_blank', 'noopener,noreferrer');
    },
  );
});

test('Cmd-click follows a same-page wiki heading in Markdown view', () => {
  publishListedDocuments([]);
  onTestFinished(() => __resetPageListCacheForTests());
  cmdClickInside('`[[#Early trains]]`', 6);
  expect(window.location.hash).toBe(NOTE_HASH);
  cmdClickInside('[[#Early trains|departures]]', 6);
  expect(window.location.hash).toBe(`${NOTE_HASH}#Early%20trains`);
});

test('Markdown view marks links to a heading on the page and leaves issue numbers alone', () => {
  const first = '[[#What’s new v2.1]]';
  const second = '[[#whats-new-v21-1|Next]]';
  const view = new EditorView({
    parent: document.body,
    doc: `${first} ${second} [[#]] [[# ]] ![[#Gone]] [[#123]](https://example.com/123) [[#`,
    extensions: [markdown({ base: markdownLanguage }), createWikiLinkSourceExtension()],
  });
  views.push(view);
  expect(markedLinks(view)).toEqual([first, second]);
});

async function openLinkEditor(doc: string, item: FileEntry, caret = doc.length) {
  switchBrainScope({ brainPath: null });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  stubApiRoutes({ '/v1/brains/local/files': () => filePageAnswer([item]) });
  await fetchDocumentListShared({ fresh: true });
  const view = new EditorView({
    parent: document.body,
    doc,
    selection: { anchor: caret },
    extensions: [
      markdownSourceModeSetup,
      markdown({ base: markdownLanguage }),
      createWikiLinkSourceExtension(),
    ],
  });
  views.push(view);
  view.focus();
  return view;
}

const emptyCell = '| Page | Note |\n| --- | --- |\n| ';

test.each([
  ['mem work', 'Teams/Workspaces and members.md'],
  ['First draft', 'First draft'],
  ['mem work|our team', 'Teams/Workspaces and members.md|our team'],
  ['First draft|members #1', 'First draft|members #1'],
  ['mem work\\|our team', 'Teams/Workspaces and members.md\\|our team', emptyCell],
  ['What next?', 'what-next\\|What next?', emptyCell],
  ['First draft\\|summary', 'First draft\\|summary', '| '],
])(
  'Enter links %s before suggestions arrive and leaves typing outside (PRD-16376)',
  async (query, target, before = 'Note on ') => {
    const view = await openLinkEditor(before, documentItem('Teams/Workspaces and members.md'));
    expect(view.hasFocus).toBe(true);
    useControlledTime();
    await userEvent.keyboard(`[[[[${query}`);
    expect(completionStatus(view.state)).toBe('pending');
    await userEvent.keyboard('{Enter} stays.');
    expect(view.state.doc.toString()).toBe(`${before}[[${target}]] stays.`);
  },
);

test.each([
  ['API', 'Annual Planning Index', '{Enter}', '[[API]]'],
  ['API', 'Annual Planning Index', '{ArrowDown}{Enter}', '[[Clients/Annual Planning Index.md]]'],
  ['api', 'Capital plan', '{Enter}', '[[api]]'],
  ['plan', 'Projektplan', '{Enter}', '[[Clients/Projektplan.md]]'],
  ['date', 'Status updates', '{ArrowDown}{Enter}', '[[date]]'],
  ['recepits', 'Receipts', '{Enter}', '[[recepits]]'],
  ['ann pla', 'Annual Planning Index', '{Enter}', '[[Clients/Annual Planning Index.md]]'],
  ['Annual Plan.md', 'Annual Plan', '{Enter}', '[[Clients/Annual Plan.md]]'],
  ['Annual Plan.md', 'Annual Plan.mdx', '{Enter}', '[[Annual Plan.md]]'],
  ['Don’t pa', 'Don’t panic', '{Enter}', '[[Clients/Don’t panic.md]]'],
  ['lake.png', 'lake.png', '{Enter}', '[[/Clients/lake.png|lake.png]]'],
  ['lake.png|our #1 lake', 'lake.png', '{Enter}', '[[/Clients/lake.png|our #1 lake]]'],
])(
  'Markdown view keeps the intended link for [[%s beside %s on %s',
  async (query, title, keys, expected) => {
    const item = title.endsWith('.png')
      ? assetItem(`Clients/${title}`)
      : documentItem(`Clients/${title.endsWith('.mdx') ? title : `${title}.md`}`);
    const view = await openLinkEditor(`[[${query}`, item);
    vi.setSystemTime(new Date());
    onTestFinished(() => {
      vi.useRealTimers();
    });
    expect(startCompletion(view)).toBe(true);
    await expect
      .poll(() => currentCompletions(view.state).map((item) => item.label))
      .toContain(title.replace(/\.mdx$/, ''));
    expect(view.hasFocus).toBe(true);
    await userEvent.keyboard(keys);
    expect(view.state.doc.toString()).toBe(expected);
  },
);

test('Tab immediately after another letter completes the refreshed wiki query', async () => {
  const view = await openLinkEditor('See ', documentItem('Clients/Annual Planning Index.md'));
  await userEvent.keyboard('[[[[Ann');
  await expect
    .poll(() => currentCompletions(view.state).map((item) => item.label))
    .toContain('Annual Planning Index');
  useControlledTime();
  await userEvent.keyboard('u{Tab} today.');
  expect(view.state.doc.toString()).toBe('See [[Clients/Annual Planning Index.md]] today.');
});

test('Tab accepts the selected wiki link and typing continues after the closing brackets', async () => {
  const view = await openLinkEditor('See ', documentItem('Clients/Annual Planning Index.md'));
  await userEvent.keyboard('[[[[API');
  const option = page.getByRole('option', { name: /Annual Planning Index/ });
  await expect
    .poll(() => currentCompletions(view.state).map((item) => item.label))
    .toContain('Annual Planning Index');
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(option).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Tab} today.');
  expect(view.state.doc.toString()).toBe('See [[Clients/Annual Planning Index.md]] today.');
});

const newLines = [
  ['a letter of a name', 'Discuss [[Pl', 'n]]', 'a', 'Discuss [[Pla\n today.n]]'],
  ['the name of a label', 'Discuss [[Pl', 'n|Friday]]', 'a', 'Discuss [[Pla\n today.n|Friday]]'],
  ['a label', 'Discuss [[Plan|t', 'am]]', 'e', 'Discuss [[Plan|te\n today.am]]'],
  ['an old open bracket', 'Discuss [[Pl', '', 'an', 'Discuss [[Plan\n today.'],
  ['indented code', '    rows =', '', ' [[[[1, 2,', '    rows = [[1, 2,\n     today.]]'],
] as const;

test.each(
  newLines.flatMap((row) => (['at once', 'after a pause'] as const).map((when) => [when, ...row])),
)(
  'Enter %s behind typing in %s starts a new line',
  async (when, _place, before, after, typed, expected) => {
    const view = await openLinkEditor(before + after, documentItem('Plan.md'), before.length);
    expect(view.hasFocus).toBe(true);
    if (when === 'at once') useControlledTime();
    await userEvent.keyboard(typed);
    expect(completionStatus(view.state)).toBe('pending');
    if (when === 'after a pause') {
      await expect.poll(() => completionStatus(view.state)).not.toBe('pending');
    }
    await userEvent.keyboard('{Enter} today.');
    expect(view.state.doc.toString()).toBe(expected);
  },
);
