import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { act, cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, expect, type TestContext, test, vi } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { RenderedDiffView } from '@/components/RenderedDiffView';
import { enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import type { PathBytes } from '../../../tests/foundation/browser-path-bytes';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createBareHtmlImageDecoration } from './bare-html-image-decoration';
import { setEditorPath } from './doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';

const documentPath = 'note';
const extensions = [
  ...scopeExtensionsToDocument(sharedExtensions, documentPath),
  createBareHtmlImageDecoration(documentPath),
];
const markdown = new MarkdownManager({ extensions });
const listing = pageListDouble({ assetPaths: new Set(['beach.png']) });

vi.mock('../../components/PageListContext', () => ({ useOptionalPageList: () => listing }));

function Note({ source, capture }: { source: string; capture?: (editor: Editor) => void }) {
  const editor = useEditor({
    content: markdown.parse(source),
    extensions,
    immediatelyRender: true,
    onBeforeCreate: ({ editor }) => {
      setEditorPath(editor, documentPath);
      capture?.(editor);
    },
  });
  return <EditorContent editor={editor} />;
}

async function showLoneFile(signal: AbortSignal) {
  const path = `/notes/${crypto.randomUUID()}/note.md`;
  const digest = await loneFileDigest(path);
  signal.throwIfAborted();
  vi.stubGlobal('okDesktop', { config: {}, windowKind: 'lone-file' });
  enterLoneFile(
    { origin: location.origin, documentName: documentPath, fileName: 'note.md', path },
    digest,
  );
}

async function openNote(source: string, signal: AbortSignal, capture?: (editor: Editor) => void) {
  await showLoneFile(signal);
  signal.throwIfAborted();
  renderWithI18n(<Note source={source} capture={capture} />);
}

function openBrowserSessionNote(source: string) {
  setBrowserSingleFileSession(true);
  renderWithI18n(<Note source={source} />);
}

function png(pathname: string): PathBytes {
  return {
    pathname,
    contentType: 'image/png',
    body: { base64: PIXEL_PNG.slice('data:image/png;base64,'.length) },
  };
}

function missing(pathname: string): PathBytes {
  return { pathname, status: 404, contentType: 'text/plain', body: '' };
}

async function serveImages(
  context: TestContext,
  ...responses: Parameters<typeof commands.servePathBytes>
) {
  const ready = commands.servePathBytes(...responses);
  context.onTestFinished(async () => {
    try {
      await ready;
    } finally {
      await commands.stopServingPathBytes();
    }
  });
  await ready;
  context.signal.throwIfAborted();
}

async function expectRendered(alt: string) {
  const visibleImage = page.getByRole('img', { name: alt, exact: true });
  await expect.element(visibleImage).toBeVisible();
  await expect.element(visibleImage).toHaveStyle({ opacity: '1' });
  await expect
    .poll(() => {
      const image = document.querySelector(`img[alt="${alt}"]`);
      return image instanceof HTMLImageElement ? image.naturalWidth : 0;
    })
    .toBeGreaterThan(0);
}

async function expectImageOutcome(alt: string, expected: 'rendered' | 'missing' | 'undisplayable') {
  const rendered = page.getByRole('img', { name: alt, exact: true });
  const missingLabel = `Image not found: ${alt}`;
  const failureLabel = `Image couldn't be displayed: ${alt}`;
  const placeholder = page
    .getByRole('img', { name: missingLabel, exact: true })
    .or(page.getByRole('img', { name: failureLabel, exact: true }));
  const outcome = expected === 'rendered' ? rendered.or(placeholder) : placeholder;
  await expect.element(outcome).toBeVisible();

  if (expected === 'rendered') {
    expect(outcome.element()).toHaveAccessibleName(alt);
    await expectRendered(alt);
  } else {
    expect(outcome.element()).toHaveAccessibleName(
      expected === 'missing' ? missingLabel : failureLabel,
    );
  }
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

test('a note opened on its own shows every image whose file is beside or below it, however it is written', async (context) => {
  const dir = `/drafts/${crypto.randomUUID()}`;
  const at = (name: string) => `${dir}/${name}.png`;
  const refusesHead = at('refuses-head');
  const forms: Readonly<Record<string, string>> = {
    sibling: '![sibling](beach.png)',
    nested: `![nested](${at('nested').slice(1)})`,
    'in a paragraph': `An image ![in a paragraph](${at('paragraph').slice(1)}) in the note.`,
    'spaced name': `![spaced name](${at('travel%20map').slice(1)})`,
    'compatibility block': `<CommonMarkImage src="${at('compat')}" alt="compatibility block" />`,
    'checked task': `- [x] ![checked task](${at('checked')})\n- [ ] ![open task](${at('open')})`,
    'quoted task': `> - [X] ![quoted task](${at('quoted')})`,
    'quoted block': `> <CommonMarkImage src="${at('quoted-block')}" alt="quoted block" />`,
    'full reference': `See ![full reference][location] here.\n\n[location]: ${at('full')}`,
    'collapsed reference': `See ![collapsed reference][] here.\n\n[collapsed reference]: ${at('collapsed')}`,
    'shortcut reference': `See ![shortcut reference] here.\n\n[shortcut reference]: ${at('shortcut')}`,
    'closed tag': `<img src="${at('closed')}" alt="closed tag" />`,
    'closed tag in a paragraph': `See <img src="${at('closed-inline')}" alt="closed tag in a paragraph" /> here.`,
    'bare tag': `<img src="${at('bare')}" alt="bare tag">`,
    'bare tag in a paragraph': `See <img src="${at('bare-inline')}" alt="bare tag in a paragraph"> here.`,
    'aligned and resized': `<img src="${at('aligned')}" alt="aligned and resized" align="right" width={144} />`,
    responsive: `<img src="${at('no-fallback')}" srcset="${at('selected')} 1x" alt="responsive" />`,
    'refusing a status check': `![refusing a status check](${refusesHead})`,
  };
  const written = Object.values(forms).join('\n\n');
  const stored = [...written.matchAll(new RegExp(`${dir.slice(1)}/[^ )"\\n]+`, 'g'))]
    .map(([path]) => `/${path}`)
    .filter((path) => path !== at('no-fallback'));
  await serveImages(context, png('/beach.png'), missing(at('no-fallback')), ...stored.map(png));
  const fetchBytes = globalThis.fetch;
  stubApiRoutes({
    [refusesHead]: (url, init) =>
      init?.method === 'HEAD' ? new Response(null, { status: 503 }) : fetchBytes(url, init),
  });
  expect((await fetch(refusesHead, { method: 'HEAD' })).status).toBe(503);
  await openNote(written, context.signal);

  for (const alt of [...Object.keys(forms), 'open task']) await expectImageOutcome(alt, 'rendered');
});

function captionOf(name: string | RegExp): Element {
  const caption = page.getByRole('img', { name }).element().querySelector('[title]');
  if (caption === null) throw new Error(`the placeholder ${name} names no file`);
  return caption;
}

test('a note opened on its own says which image files are missing and which cannot be displayed', async (context) => {
  const dir = `/drafts/${crypto.randomUUID()}`;
  const at = (name: string) => `${dir}/${name}.png`;
  const native = `/api/${crypto.randomUUID()}/map.png`;
  await serveImages(
    context,
    png('/beach.png'),
    png(at('stored')),
    png(native),
    missing(at('absent')),
    missing('/missing-sibling.png'),
    { pathname: at('undecodable'), contentType: 'image/png', body: 'unavailable' },
    { pathname: at('refused'), status: 503, contentType: 'text/plain', body: 'unavailable' },
  );
  await openNote(
    [
      `![absent](${at('absent').slice(1)})`,
      `![native route](${native})`,
      `![[${at('stored')}|Wiki map]]`,
      `See <WikiEmbedImage src="${at('stored')}" alt="Inline image" /> and ![[${at('stored')}|Inline map]] here.`,
      `See ![[${dir}/plan.pdf|Inline plan]] here.`,
      `<img src="/beach.png" srcset="${at('absent')} 1x" alt="selected file" />`,
      `<img src="${at('stored')}" srcset="/missing-sibling.png 1x" alt="selected sibling" />`,
      `<img src="/beach.png" srcset="${at('stored')} 0.1x, ${at('absent')} 1x" alt="" />`,
      `<img src="${at('stored')}" srcset="data:image/png;base64,AA== 1x" loading="eager" alt="broken data" />`,
      `<img src="${at('stored')}" srcset="${PIXEL_PNG} 1x" loading="eager" alt="picture data" />`,
      `<img src="${at('undecodable')}" alt="undecodable" />`,
      `<img src="${at('refused')}" alt="refused" />`,
    ].join('\n\n'),
    context.signal,
  );

  for (const alt of [
    'absent',
    'native route',
    'Wiki map',
    'Inline image',
    'Inline map',
    'selected file',
    'selected sibling',
    'broken data',
    'picture data',
  ])
    await expectImageOutcome(alt, 'missing');
  await expectImageOutcome('undecodable', 'undisplayable');
  await expectImageOutcome('refused', 'undisplayable');
  await expect.element(page.getByText('Inline plan', { exact: true })).toBeVisible();
  expect(page.getByRole('img', { name: /Inline plan$/ }).elements()).toHaveLength(0);

  expect(captionOf('Image not found: selected sibling')).toHaveAttribute(
    'title',
    'missing-sibling.png',
  );
  const selected = at('absent').slice(1);
  const unnamed = page.getByRole('img', { name: `Image not found: ${selected}`, exact: true });
  await expect.element(unnamed).toBeVisible();
  expect(captionOf(`Image not found: ${selected}`)).toHaveAttribute('title', selected);
  expect(captionOf(`Image not found: ${selected}`)).toHaveTextContent(selected);
});

test('a note opened as a file in the browser shows its nested image and names an absent one', async (context) => {
  const dir = `/maps/${crypto.randomUUID()}`;
  await serveImages(context, png(`${dir}/ridge.png`), missing(`${dir}/absent.png`));
  openBrowserSessionNote(
    `![ridge map](${dir.slice(1)}/ridge.png)\n\n![absent map](${dir.slice(1)}/absent.png)`,
  );

  await expectRendered('ridge map');
  await expectImageOutcome('absent map', 'missing');
});

test('nested images that cannot be reached cannot be displayed, whether or not their files are there', async (context) => {
  const dir = `/dist/${crypto.randomUUID()}`;
  const paths = [`${dir}/stored.png`, `${dir}/absent.png`];
  await serveImages(context, png(`${dir}/stored.png`), missing(`${dir}/absent.png`));
  const session = cdp();
  const load = (path: string) => fetch(path, { cache: 'no-store', signal: context.signal });
  const setup = (async () => {
    const statuses = await Promise.all(paths.map(async (path) => (await load(path)).status));
    expect(statuses).toEqual([200, 404]);
    context.signal.throwIfAborted();
    await session.send('Network.enable');
    context.signal.throwIfAborted();
    await session.send('Network.setBlockedURLs', {
      urls: paths.map((path) => new URL(path, location.href).href),
    });
  })();
  context.onTestFinished(async () => {
    await setup.catch(() => {});
    try {
      await session.send('Network.setBlockedURLs', { urls: [] });
    } finally {
      await session.send('Network.disable');
    }
  });
  await setup;
  context.signal.throwIfAborted();
  for (const path of paths) await expect(load(path)).rejects.toThrow(TypeError);
  await openNote(`![stored](${dir}/stored.png)\n\n![absent](${dir}/absent.png)`, context.signal);

  await expectImageOutcome('stored', 'undisplayable');
  await expectImageOutcome('absent', 'undisplayable');
});

test('a corrected image opens in the viewer, also when its file already shows elsewhere in the note', async (context) => {
  const dir = `/drafts/${crypto.randomUUID()}`;
  const captured = Promise.withResolvers<Editor>();
  await serveImages(
    context,
    missing(`${dir}/missing.png`),
    png(`${dir}/fresh.png`),
    png(`${dir}/shown.png`),
  );
  await openNote(
    [
      `![first](${dir}/missing.png)`,
      `![second](${dir}/missing.png)`,
      `![shown](${dir}/shown.png)`,
    ].join('\n\n'),
    context.signal,
    captured.resolve,
  );
  await expectImageOutcome('first', 'missing');
  await expectImageOutcome('second', 'missing');
  await expectRendered('shown');
  const editor = await captured.promise;

  for (const [position, alt, src] of [
    [0, 'corrected to a fresh file', `${dir}/fresh.png`],
    [editor.state.doc.child(0).nodeSize, 'corrected to a shown file', `${dir}/shown.png`],
  ] as const) {
    act(() => {
      editor
        .chain()
        .setNodeSelection(position)
        .updateAttributes('jsxComponent', { props: { src, alt } })
        .run();
    });
    await expectRendered(alt);
    await expect.element(page.getByRole('button', { name: `Expand image: ${alt}` })).toBeVisible();
    await page.getByRole('img', { name: alt, exact: true }).click();
    const viewer = page.getByRole('dialog');
    await expect.element(viewer.getByRole('img', { name: alt })).toBeVisible();
    await viewer.getByRole('button', { name: 'Close' }).click();
    await expect.element(viewer).not.toBeInTheDocument();
  }
});

test('a missing image shows its file name as the person sees names, with and without alternative text', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  const target = path.slice(1);
  const visible = 'drafts/Travel map.png';
  const replace = String.prototype.replace;
  const displaySpelling = vi.spyOn(String.prototype, 'replace');
  context.onTestFinished(() => {
    displaySpelling.mockRestore();
  });
  displaySpelling.mockImplementation(function (this: string, search, replacement) {
    if (this === target && search instanceof RegExp && typeof replacement === 'function')
      return visible;
    return Reflect.apply(replace, this, [search, replacement]);
  });
  expect(escapeNameForDisplay(target)).toBe(visible);
  await serveImages(context, missing(path));
  await openNote(
    `<img src="${path}" alt="Travel map" />\n\n<img src="${path}" alt="" />`,
    context.signal,
  );

  for (const name of ['Image not found: Travel map', `Image not found: ${visible}`]) {
    await expect.element(page.getByRole('img', { name, exact: true })).toBeVisible();
    expect(captionOf(new RegExp(`^${name}$`))).toHaveTextContent(visible);
    expect(captionOf(new RegExp(`^${name}$`))).toHaveAttribute('title', visible);
  }
  const described = page.getByRole('img', { name: 'Image not found: Travel map', exact: true });
  expect(described.element()).toHaveAccessibleDescription(visible);
  const unnamed = page.getByRole('img', { name: `Image not found: ${visible}`, exact: true });
  expect(unnamed.element()).not.toHaveAccessibleDescription();
});

test('keeps the wiki file listing decision for a deleted image in rendered diff', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await showLoneFile(context.signal);
  context.signal.throwIfAborted();
  const diff = computeRenderedDiff(`Text.\n\n![[${path}|Removed map]]\n`, 'Text.\n');
  if (!diff.ok) expect.unreachable(`Could not render the diff: ${diff.reason}`);
  renderWithI18n(<RenderedDiffView diff={diff} documentPath={documentPath} />);

  await expectImageOutcome('Removed map', 'missing');
});

test('keeps a failed replacement out of zoom during the file check', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/missing.png`;
  const alt = 'Switching map';
  const captured = Promise.withResolvers<Editor>();
  await serveImages(context, png('/beach.png'), missing(path));
  const release = Promise.withResolvers<void>();
  let rangeReply: { method: string; status: number } | undefined;
  const fetchBytes = globalThis.fetch;
  context.onTestFinished(() => release.resolve());
  stubApiRoutes({
    [path]: async (url, init) => {
      const response = await fetchBytes(url, init);
      if (new Headers(init?.headers).get('range') === 'bytes=0-0') {
        rangeReply = { method: init?.method ?? 'GET', status: response.status };
        await release.promise;
      }
      return response;
    },
  });
  await openNote(
    `<img src="/beach.png" alt="${alt}" loading="eager" width={320} height={96} />`,
    context.signal,
    captured.resolve,
  );
  await expectRendered(alt);
  const image = page.getByRole('img', { name: alt, exact: true });
  const expand = page.getByRole('button', { name: `Expand image: ${alt}` });
  const dialog = page.getByRole('dialog');
  await expect.element(expand).toBeVisible();
  await image.click();
  await expect.element(dialog.getByRole('img', { name: alt })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.poll(() => dialog.elements().length).toBe(0);

  const editor = await captured.promise;
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', {
        props: { src: path, alt, loading: 'eager', width: 320, height: 96 },
      })
      .run();
  });
  await expect.poll(() => rangeReply).toEqual({ method: 'GET', status: 404 });
  await expect.element(page.getByRole('status', { name: 'Loading image' })).toBeVisible();
  expect.soft(expand.elements()).toHaveLength(0);
  expect.soft(image.elements()).toHaveLength(0);

  release.resolve();
  await expect
    .element(page.getByRole('img', { name: `Image not found: ${alt}`, exact: true }))
    .toBeVisible();
});

test('updates the failure message after a new image request at the same address', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  const alt = 'same address';
  const props = { src: path, alt, loading: 'eager' };
  const captured = Promise.withResolvers<Editor>();
  await serveImages(context, { pathname: path, status: 503, contentType: 'text/plain', body: '' });
  const address = new URL(path, location.origin).href;
  const failedModes = new Set<string | null>();
  const recordFailure = (event: Event) => {
    const image = event.target;
    if (event.isTrusted && image instanceof HTMLImageElement && image.currentSrc === address)
      failedModes.add(image.crossOrigin);
  };
  context.onTestFinished(() => document.removeEventListener('error', recordFailure, true));
  document.addEventListener('error', recordFailure, true);
  await openNote(
    `<img src="${path}" alt="${alt}" loading="eager" />`,
    context.signal,
    captured.resolve,
  );
  await expectImageOutcome(alt, 'undisplayable');
  await expect.poll(() => failedModes.has(null)).toBe(true);
  const editor = await captured.promise;
  await serveImages(context, missing(path));
  expect((await fetch(path, { cache: 'no-store' })).status).toBe(404);
  context.signal.throwIfAborted();
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', {
        props: { ...props, crossorigin: 'anonymous' },
      })
      .run();
  });

  await expect.poll(() => failedModes.has('anonymous')).toBe(true);
  const outcome = page.getByRole('img', { name: /same address$/ });
  await expect.element(outcome).toHaveAccessibleName(`Image not found: ${alt}`);
  await expect.element(outcome).toBeVisible();
});

test('updates the failure message after a referrer policy change at the same address', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  const alt = 'Updated map';
  const props = { src: path, alt, loading: 'eager' };
  const address = new URL(path, location.origin).href;
  const captured = Promise.withResolvers<Editor>();
  const failedImages = new Map<string, HTMLImageElement>();
  const recordFailure = (event: Event) => {
    const image = event.target;
    if (event.isTrusted && image instanceof HTMLImageElement && image.currentSrc === address)
      failedImages.set(image.referrerPolicy, image);
  };
  context.onTestFinished(() => document.removeEventListener('error', recordFailure, true));
  document.addEventListener('error', recordFailure, true);
  await serveImages(context, { pathname: path, contentType: 'image/png', body: 'not an image' });
  const fetchBytes = globalThis.fetch;
  const readReplies: { method: string; status: number }[] = [];
  stubApiRoutes({
    [path]: async (url, init) => {
      const response = await fetchBytes(url, init);
      if (new Headers(init?.headers).get('range') === 'bytes=0-0')
        readReplies.push({ method: init?.method ?? 'GET', status: response.status });
      return response;
    },
  });
  await openNote(
    `<img src="${path}" alt="${alt}" loading="eager" />`,
    context.signal,
    captured.resolve,
  );
  await expectImageOutcome(alt, 'undisplayable');
  await expect.poll(() => failedImages.has('')).toBe(true);
  expect(readReplies).toEqual([{ method: 'GET', status: 200 }]);
  const editor = await captured.promise;
  await serveImages(context, missing(path));
  expect((await fetch(path, { cache: 'no-store', signal: context.signal })).status).toBe(404);
  context.signal.throwIfAborted();
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', { props: { ...props, referrerpolicy: 'no-referrer' } })
      .run();
  });

  await expect.poll(() => failedImages.has('no-referrer')).toBe(true);
  expect(failedImages.get('no-referrer')).toBe(failedImages.get(''));
  const outcome = page.getByRole('img', { name: /Updated map$/ });
  await expect.element(outcome).toHaveAccessibleName(`Image not found: ${alt}`);
  await expect.element(outcome).toBeVisible();
  expect(readReplies).toEqual([
    { method: 'GET', status: 200 },
    { method: 'GET', status: 404 },
  ]);
});

expectPageListDoublesToConform('useOptionalPageList');
