import type { HocuspocusProvider } from '@hocuspocus/provider';
import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Activity, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListContextBridge } from '@/components/PageListContext';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { PIXEL_PNG, showCloudBrainInDesktopWindow } from '@/lib/cloud-media-window.test-helper';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import { CLOUD_BRAIN_ADDRESS, openCloudBrain } from '../clipboard/cloud-brain.test-helper.ts';
import { createEditorClipboard } from '../clipboard/editor-clipboard.ts';
import { openPropertyPage } from '../extensions/property-page.test-helper';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { disposeLiveDocPool, LIVE_DOC_SYNC_WATCHDOG_MS } from './live-doc-pool.ts';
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

async function openPageWithSource(
  page: { readonly path: string; readonly markdown: string },
  source: { readonly path: string; readonly markdown: string },
): Promise<Editor> {
  const pageList = pageListDouble({ pages: createTargetNamespace('document', [source.path]) });
  const { editor } = openPropertyPage(page.path, page.markdown, (editorContent) => (
    <PageListContextBridge value={pageList} listedFilenames={undefined}>
      {inSession(editorContent)}
    </PageListContextBridge>
  ));
  await vi.waitFor(() => sourceOf(source.path));
  sourceHolds(source.path, source.markdown);
  return editor;
}

test('a Mirror shows its source, also when Src leaves out the extension of the page, or a notice, and typing into either leaves it as written', async () => {
  await openPageWithSource(
    {
      path: 'page.md',
      markdown:
        'Release notes.\n\n<Mirror src="status" name="release" />\n\n<Mirror src="status.md" name="gone" />\n',
    },
    { path: 'status.md', markdown: block('release', 'Ready for review') },
  );

  for (const shown of ['Ready for review', 'Mirror name not found.']) {
    const copy = page.getByText(shown, { exact: true });
    await expect.element(copy).toBeVisible();
    await userEvent.click(copy);
    await userEvent.keyboard(' TYPED');
    await expect.element(copy).toBeVisible();
  }
});

test("a link that counts from the folder of its own page doesn't open another page of that name from a Mirror", async () => {
  await openPageWithSource(
    { path: 'Board.md', markdown: 'Bulletin.\n\n<Mirror src="News/Digest" name="updates" />\n' },
    {
      path: 'News/Digest.md',
      markdown: block('updates', 'See [Weather](Weather.md) on [the site](https://example.org).'),
    },
  );

  await expect.element(page.getByText(/^See Weather on/)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'the site' })).toBeVisible();
  expect(page.getByRole('link', { name: 'Weather' }).elements()).toEqual([]);
});

test('the words a Mirror shows are copied with the page around it', async () => {
  const editor = await openPageWithSource(
    { path: 'page.md', markdown: 'Before.\n\n<Mirror src="status" name="release" />\n\nAfter.\n' },
    {
      path: 'status.md',
      markdown: block(
        'release',
        'Ships **today** %%hidden%% at noon.\n\n- one, see [the plan](./Plan.md) and [the site](https://example.org)\n\n<Callout>\n\nBring %%hidden%% it.\n\n</Callout>',
      ),
    },
  );
  await expect.element(page.getByText('today')).toBeVisible();
  const clipboard = createEditorClipboard({});
  clipboard.attach(editor.view);
  editor.view.setProps(clipboard.editorProps);
  const last = editor.state.doc.content.size - 1;
  editor.commands.setTextSelection({ from: 3, to: last - 2 });

  const { dom } = editor.view.serializeForClipboard(editor.state.selection.content());

  expect(Array.from(dom.children, ({ textContent }) => textContent?.trim())).toEqual([
    'fore.',
    'Ships today at noon.',
    'one, see the plan and the site',
    expect.stringMatching(/^<Callout>\s+Bring +it\.\s+<\/Callout>$/),
    'Afte',
  ]);
  expect(dom.querySelector('strong')?.textContent).toBe('today');
  expect(Array.from(dom.querySelectorAll('[href]'), (link) => link.getAttribute('href'))).toEqual([
    'https://example.org',
  ]);
});

test.each([
  { copied: 'the whole page', from: 0, to: 0 },
  { copied: 'a part of the page', from: 3, to: 3 },
])(
  'in $copied copied from a Cloud brain, a link that a Mirror shows never leads to a page beside the one around it',
  async ({ from, to }) => {
    const editor = await openPageWithSource(
      {
        path: 'notes/From.md',
        markdown: 'Before.\n\n<Mirror src="archive/Old" name="release" />\n\nAfter.\n',
      },
      {
        path: 'archive/Old.md',
        markdown: block(
          'release',
          'See [beside](./Plan.md), [below](#Goals), [[#Goals|aims]], [[Plan|plan]] and [site](https://example.org).',
        ),
      },
    );
    await expect.element(page.getByText('beside')).toBeVisible();
    openCloudBrain({ pages: ['notes/From.md', 'notes/Plan.md', 'archive/Old.md'] });
    const clipboard = createEditorClipboard({});
    clipboard.attach(editor.view);
    editor.view.setProps(clipboard.editorProps);
    const { size } = editor.state.doc.content;
    if (to === 0) editor.commands.selectAll();
    else editor.commands.setTextSelection({ from, to: size - to });

    const { dom } = editor.view.serializeForClipboard(editor.state.selection.content());

    const [mirrored] = Array.from(dom.children).slice(1, -1);
    expect(mirrored.textContent?.trim()).toBe('See beside, below, aims, plan and site.');
    const addresses = Array.from(dom.querySelectorAll('a[href]'), (link) => [
      link.textContent,
      link.getAttribute('href'),
    ]);
    expect(addresses).toEqual([
      ['plan', `${CLOUD_BRAIN_ADDRESS}/~/notes/Plan.md`],
      ['site', 'https://example.org'],
    ]);
  },
);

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

const mirrorAmongFiles = (files: readonly string[]) => (
  <PageListContextBridge
    value={pageListDouble({ assetPaths: new Set(files) })}
    listedFilenames={undefined}
  >
    {inSession(<Mirror src="notes/trip.md" name="lake" />)}
  </PageListContextBridge>
);

test('a mirrored embed shows its picture once the files of the brain are listed, and other files do not render it again', async () => {
  const view = renderWithI18n(mirrorAmongFiles([]));
  sourceHolds('notes/trip.md', block('lake', 'Morning ![[lake.png|A lake]] light'));
  await expect
    .poll(() => view.container.querySelector('img')?.getAttribute('src'))
    .toBe('/lake.png');

  const readings = vi.spyOn(getSharedMarkdownManager(), 'parseToMdast');
  view.rerender(mirrorAmongFiles(['media/lake.png']));
  await expect
    .poll(() => view.container.querySelector('img')?.getAttribute('src'))
    .toBe('/media/lake.png');
  expect(readings).toHaveBeenCalledTimes(1);

  view.rerender(mirrorAmongFiles(['media/lake.png', 'media/hill.png']));
  expect(readings).toHaveBeenCalledTimes(1);
});

test('a mirrored embed that names its picture in another way now follows the new name', async () => {
  const view = renderWithI18n(mirrorAmongFiles(['media/lake.png']));
  const shown = () => view.container.querySelector('img')?.getAttribute('src');
  sourceHolds('notes/trip.md', block('lake', 'Morning ![[media/lake.png|A lake]] light'));
  await expect.poll(shown).toBe('/media/lake.png');
  const readings = vi.spyOn(getSharedMarkdownManager(), 'parseToMdast');
  sourceHolds('notes/trip.md', block('lake', 'Morning ![[lake.png|A lake]] light'));
  await expect.poll(() => readings.mock.calls.length).toBe(1);
  expect(shown()).toBe('/media/lake.png');

  view.rerender(mirrorAmongFiles(['media/lake.png', 'notes/lake.png']));

  await expect.poll(shown).toBe('/notes/lake.png');
});

test('a Mirror whose source did not answer in time still says so after a new list of files', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const view = renderWithI18n(mirrorAmongFiles([]));
  act(() => void vi.advanceTimersByTime(LIVE_DOC_SYNC_WATCHDOG_MS));
  expect(view.container).toMatchTextContent('Mirror source removed.');

  view.rerender(mirrorAmongFiles(['media/lake.png']));
  expect(view.container).toMatchTextContent('Mirror source removed.');
});

test('a Mirror Source whose name has no value is labelled as unnamed', async () => {
  renderWithI18n(<MirrorSource name={true}>Body</MirrorSource>);

  await expect.element(page.getByText('(no name)')).toBeInTheDocument();
  await expect.element(page.getByText('Body')).toBeVisible();
});

test("in a desktop window on a Cloud brain, a mirrored picture loads from the link the Cloud answers for its source block's file", async () => {
  const cloudWindow = showCloudBrainInDesktopWindow();
  cloudWindow.answerLinks((path) => (path === 'media/picture.png' ? PIXEL_PNG : null));
  renderWithI18n(inSession(<Mirror src="handbook/source.md" name="pictures" />));
  sourceHolds('handbook/source.md', block('pictures', '![A mirrored picture](/media/picture.png)'));

  const picture = page.getByRole('img', { name: 'A mirrored picture' });
  await expect.poll(() => (picture.element() as HTMLImageElement).naturalWidth).toBeGreaterThan(0);
  await expect.element(picture).toHaveAttribute('src', PIXEL_PNG);
});

const PLAN_MIRROR = '<Mirror src="plan.md" name="plan" />';
const NOTE_OUTSIDE_ITS_BLOCK = `${block('plan', 'Mirrored claim[^1]')}\n[^1]: Page note\n`;

function recordLandings(): Element[] {
  const landings: Element[] = [];
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
    landings.push(this);
  });
  return landings;
}

function click(within: Element | null | undefined, selector: string): Promise<void> {
  const target = within?.querySelector(selector);
  if (!target) throw new Error(`the page shows no ${selector}`);
  return userEvent.click(target);
}

test('a footnote and its way back stay in the page or in the Mirror they were clicked in', async () => {
  const { view } = await openPageWithSource(
    {
      path: 'page.md',
      markdown: `Page claim[^1]\n\n${PLAN_MIRROR}\n\n${PLAN_MIRROR}\n\n[^1]: Page note\n`,
    },
    { path: 'plan.md', markdown: block('plan', 'Mirrored claim[^1]\n\n[^1]: Mirrored note') },
  );
  await vi.waitFor(() => expect(view.dom.querySelectorAll('.footnote-def')).toHaveLength(3));
  const landings = recordLandings();

  const mirrorOf = (element: Element) => element.closest('[data-mirror-src]');
  const notes = [...view.dom.querySelectorAll('.footnote-def')];
  for (const reference of view.dom.querySelectorAll('.footnote-ref')) {
    const note = notes.find((candidate) => mirrorOf(candidate) === mirrorOf(reference));
    await click(reference, '.footnote-ref-link');
    expect(landings.at(-1)).toBe(note);
    await click(note, '.footnote-backref');
    expect(landings.at(-1)).toBe(reference);
  }
  expect(landings).toHaveLength(6);
});

test('a footnote and its way back stay in their page when another open page has the same footnote', async () => {
  const pages = ['left', 'right'].map(
    (name) =>
      openPropertyPage(`${name}.md`, `The ${name} claim[^1]\n\n[^1]: The ${name} note\n`).editor,
  );
  const landings = recordLandings();

  for (const { view } of pages) {
    await click(view.dom, '.footnote-ref-link');
    expect(landings.at(-1)).toBe(view.dom.querySelector('.footnote-def'));
    await click(view.dom, '.footnote-backref');
    expect(landings.at(-1)).toBe(view.dom.querySelector('.footnote-ref'));
  }
  expect(landings).toHaveLength(4);
});

test.each([
  ['opens that note on the page it was written in', 'plan.md', PLAN_MIRROR, ['Page note↩']],
  [
    'opens that note when the page is named without its extension',
    'plan.md',
    '<Mirror src="plan" name="plan" />',
    ['Page note↩'],
  ],
  ['does not open a note of the same name on another page', 'destination.md', PLAN_MIRROR, []],
])(
  'a mirrored footnote whose note is outside its block %s',
  async (_name, path, mirrorTag, opened) => {
    const { view } = await openPageWithSource(
      { path, markdown: `${mirrorTag}\n\n[^1]: Page note\n` },
      { path: 'plan.md', markdown: NOTE_OUTSIDE_ITS_BLOCK },
    );
    await vi.waitFor(() => expect(view.dom.querySelector('.footnote-ref-link')).not.toBeNull());
    const landings = recordLandings();

    await click(view.dom, '.footnote-ref-link');

    expect(landings.map((element) => element.textContent)).toEqual(opened);
  },
);

test('a mirrored footnote follows its Mirror to another page whose block reads the same', async () => {
  const editor = await openPageWithSource(
    { path: 'plan.md', markdown: `${PLAN_MIRROR}\n\n[^1]: Page note\n` },
    { path: 'plan.md', markdown: NOTE_OUTSIDE_ITS_BLOCK },
  );
  const landings = recordLandings();
  const clickFootnoteFrom = async (src: string) => {
    opened.delete(src);
    act(() => {
      editor.commands.command(({ tr }) => {
        tr.setNodeAttribute(0, 'props', { src, name: 'plan' });
        return true;
      });
    });
    await vi.waitFor(() => sourceOf(src));
    sourceHolds(src, NOTE_OUTSIDE_ITS_BLOCK);
    const mirrored = `[data-mirror-src="${src}"] .footnote-ref-link`;
    await vi.waitFor(() => expect(editor.view.dom.querySelector(mirrored)).not.toBeNull());
    await click(editor.view.dom, mirrored);
  };

  await clickFootnoteFrom('copy.md');
  expect(landings).toEqual([]);
  await clickFootnoteFrom('plan.md');
  expect(landings.map((element) => element.textContent)).toEqual(['Page note↩']);
});
