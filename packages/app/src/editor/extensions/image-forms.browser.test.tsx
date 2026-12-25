import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { assetItem, documentItem, filePageAnswer } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import {
  findBareHtmlImageTags,
  findRenderableBareHtmlImages,
  parseBareHtmlImage,
} from './bare-html-image-decoration';
import { openPropertyPage, pageTab } from './property-page.test-helper';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

const PICTURE = {
  contentType: 'image/svg+xml',
  body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><path d="M0 0H8V8H0Z"/></svg>',
};

const STATES = ['stored', 'missing', 'broken'] as const;
const FORMS: readonly { form: string; write: (alt: string, address: string) => string }[] = [
  { form: 'Markdown', write: (alt, address) => `![${alt}](${address})` },
  { form: 'Inline', write: (alt, address) => `See ![${alt}](${address} "A title") here.` },
  { form: 'HTML', write: (alt, address) => `<img src="${address}" alt="${alt}">` },
  { form: 'Component', write: (alt, address) => `<img src="${address}" alt="${alt}" />` },
  { form: 'Reference', write: (alt, address) => `![${alt}][${address}]` },
];
const EVERY_IMAGE = `${[
  ...FORMS.flatMap(({ form, write }) =>
    STATES.map((state) => write(`${form} ${state}`, `assets/${state}.png`)),
  ),
  ...STATES.map((state) => `[assets/${state}.png]: assets/${state}.png`),
].join('\n\n')}\n`;

afterEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  vi.unstubAllGlobals();
});

test('an image shows, or says that its file is missing or cannot be displayed, however it is written, still says so when the person comes back to the page, and shows once its file arrives', async () => {
  const listed = new Set(['stored', 'broken']);
  stubApiRoutes({
    '/v1/brains/local/files': () =>
      filePageAnswer([
        documentItem('notes/page.md'),
        ...[...listed].map((name) =>
          assetItem(`notes/assets/${name}.png`, { contentType: 'image/png', assetClass: 'png' }),
        ),
      ]),
  });
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes(
    { pathname: '/notes/assets/stored.png', ...PICTURE },
    { pathname: '/notes/assets/missing.png', ...PICTURE },
    { pathname: '/notes/assets/broken.png', contentType: 'image/png', body: 'not an image' },
  );
  const { PageTab, leave, comeBack } = pageTab('notes/page.md');
  const { editor, saved } = openPropertyPage('notes/page.md', EVERY_IMAGE, (editorContent) => (
    <PageListProvider>
      <PageTab>{editorContent}</PageTab>
    </PageListProvider>
  ));
  const image = (name: string) => page.getByRole('img', { name, exact: true });

  for (const { form } of FORMS) {
    await expect.element(image(`${form} stored`)).toBeVisible();
    await expect.element(image(`Image not found: ${form} missing`)).toBeVisible();
    await expect.element(image(`Image couldn't be displayed: ${form} broken`)).toBeVisible();
  }
  await expect
    .element(page.getByRole('status', { name: 'Loading image' }).first())
    .not.toBeInTheDocument();
  const inline = image('Inline stored').element();
  expect(inline).toHaveAttribute('title', 'A title');
  const sentence = inline.closest('p');
  expect(sentence?.textContent).toBe('See  here.');
  const [before, after] = [sentence?.firstChild, sentence?.lastChild].map((words) => {
    if (!words) throw new Error('the image has no words around it');
    const range = new Range();
    range.selectNodeContents(words);
    return range.getBoundingClientRect().bottom;
  });
  expect(after).toBe(before);

  leave();
  comeBack();
  for (const { form } of FORMS)
    await expect.element(image(`Image couldn't be displayed: ${form} broken`)).toBeVisible();

  listed.add('missing');
  act(() => emitDocumentsChanged(['files']));
  for (const { form } of FORMS) await expect.element(image(`${form} missing`)).toBeVisible();
  expect(saved()).toBe(EVERY_IMAGE);

  editor.commands.command(({ state, tr }) => {
    state.doc.forEach((block, offset) => {
      if (block.type.name === 'linkRefDef' && block.attrs.href === 'assets/stored.png')
        tr.delete(offset, offset + block.nodeSize);
    });
    return true;
  });
  await expect.element(image('Image not found: Reference stored')).toBeVisible();
});

test('a desktop window on a local brain asks the server of that brain for every image, not the window', async () => {
  const brainId =
    parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ?? expect.unreachable('a brain id');
  const server = 'http://127.0.0.1:52001';
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {} },
  });
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    Reflect.deleteProperty(window, 'okDesktop');
  });
  enterListedBrain({
    brain: { host: 'device', brainId },
    server,
    name: 'notes',
    folder: '/Users/someone/notes',
  });
  openPropertyPage(
    'notes/page.md',
    [
      '![Markdown](a.png)',
      'See ![Inline](a.png) here.',
      'See <img src="space image.png" srcset="a@2x.png 2x" alt="Component" /> here.',
      '![Reference][pic]',
      '[pic]: a.png',
    ].join('\n\n'),
  );

  const asked = (alt: string, attribute: string) =>
    expect.poll(() => document.querySelector(`img[alt="${alt}"]`)?.getAttribute(attribute));
  const query = `openknowledge-brain-id=${brainId}`;
  for (const alt of ['Markdown', 'Inline', 'Reference'])
    await asked(alt, 'src').toBe(`${server}/notes/a.png?${query}`);
  await asked('Component', 'src').toBe(`${server}/notes/space image.png?${query}`);
  await asked('Component', 'srcset').toBe(`${server}/notes/a@2x.png?${query} 2x`);
});

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function parse(source: string) {
  return schema.nodeFromJSON(markdown.parse(source));
}

describe('an image tag written as HTML', () => {
  test('the scanner accepts a closing bracket inside a quoted attribute', () => {
    expect(findBareHtmlImageTags('<img src="./x.png" alt=">">')).toEqual([
      { index: 0, raw: '<img src="./x.png" alt=">">' },
    ]);
    expect(parseBareHtmlImage('<img src="./x.png" alt=">">', 'README')?.alt).toBe('>');
  });

  test.each([
    ['inline code', '`<img src="./x.png">`'],
    ['fenced code', '```html\n<img src="./x.png">\n```'],
    ['indented code', '    <img src="./x.png">'],
    ['escaped literal', '\\<img src="./x.png">'],
    ['entity-authored literal', '&lt;img src="./x.png"&gt;'],
  ])('does not promote %s', (_label, source) => {
    expect(findRenderableBareHtmlImages(parse(source), 'README')).toEqual([]);
  });

  test('resolves every doc-relative srcset candidate against the document, as it does src', () => {
    expect(
      parseBareHtmlImage(
        '<img src="./x.png" srcset="./x.png 1x, ../shared/x@2x.png 2x">',
        'notes/today',
      ),
    ).toMatchObject({ src: '/notes/x.png', srcset: '/notes/x.png 1x, /shared/x@2x.png 2x' });
  });

  test.each([
    ['a leading space', '<img src=" ./x.png">'],
    ['a trailing space', '<img src="./x.png ">'],
  ])('resolves a src with %s the way a browser loads it', (_label, tag) => {
    expect(parseBareHtmlImage(tag, 'notes/today')).toMatchObject({ src: '/notes/x.png' });
  });

  test('leaves self-closing and external images to their existing render paths', () => {
    expect(parseBareHtmlImage('<img src="./x.png" />', 'README')).toBeNull();
    expect(parseBareHtmlImage('<img src="https://example.com/x.png">', 'README')).toBeNull();
  });

  test('keeps only valid HTML referrer policies', () => {
    expect(
      parseBareHtmlImage(
        '<img src="./x.png" referrerpolicy="strict-origin-when-cross-origin">',
        'README',
      )?.referrerpolicy,
    ).toBe('strict-origin-when-cross-origin');
    expect(
      parseBareHtmlImage('<img src="./x.png" referrerpolicy="not-a-policy">', 'README')
        ?.referrerpolicy,
    ).toBeUndefined();
  });
});

test('an inline image whose path climbs above the top folder asks for nothing and says that it is not found', async () => {
  const written = '../../above.svg';

  const requested = await imageRequestsDuring({ written, shown: '/above.svg' }, async () => {
    openPropertyPage('journal/today.md', `See ![Plan](${written}) here.\n`);
    await expect.element(page.getByRole('img', { name: 'Image not found: Plan' })).toBeVisible();
  });

  expect(requested).toEqual([]);
});
