import { sharedExtensions } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { getSchema } from '@tiptap/core';
import { afterEach, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import {
  type ContextMenuTarget,
  classifyContextMenuTarget,
  resolveContextMenuRoute,
} from './asset-context-menu';

const schema = getSchema(sharedExtensions);

function node(type: string, attrs?: Record<string, unknown>) {
  return schema.nodeFromJSON({ type, ...(attrs && { attrs }) });
}

const image = (src: string) => node('image', { src });
const component = (componentName: string, props: Record<string, unknown>) =>
  node('jsxComponent', { componentName, props });
const embed = (target: string, resolvedSrc: string | null = null) =>
  node('wikiLinkEmbed', { target, resolvedSrc });
const wikiLink = (target: string) => node('wikiLink', { target });

afterEach(() => {
  __resetPageListCacheForTests();
  switchBrainScope({ brainPath: null });
});

function listPages(...documentPaths: string[]): void {
  const pages = createTargetNamespace('document', documentPaths);
  setPageListCache({
    pages,
    folderPaths: new Set(['guides']),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
}

const PAGE = 'notes/readme.md';

test.each([
  ['a picture', image('./photo.png'), 'image', 'notes/photo.png'],
  [
    'a picture with a coded name',
    image('./c%23%3F-snippets.png'),
    'image',
    'notes/c#?-snippets.png',
  ],
  [
    'a picture on its own line',
    component('CommonMarkImage', { src: './team%20photo.png' }),
    'image',
    'notes/team photo.png',
  ],
  [
    'a picture named from the root of the brain',
    component('CommonMarkImage', { src: '/notes/team photo.png' }),
    'image',
    'notes/team photo.png',
  ],
  [
    'a picture inside a line of components',
    node('jsxInline', { componentName: 'img', props: { src: './inline chart.png' } }),
    'image',
    'notes/inline chart.png',
  ],
  [
    'an embedded picture, by the path kept with it',
    component('WikiEmbedImage', { src: '/assets/diagram.png', target: 'diagram.png' }),
    'image',
    'assets/diagram.png',
  ],
  [
    'an embedded picture nobody has found yet, by its name as written',
    component('WikiEmbedImage', { src: '100%20done.png', target: '100%20done.png' }),
    'image',
    'notes/100%20done.png',
  ],
  ['a file', component('File', { src: './file.pdf' }), 'asset', 'notes/file.pdf'],
  [
    'an embedded file nobody has found yet, by its name as written',
    component('WikiEmbedFile', { src: '100%20done.pdf', target: '100%20done.pdf' }),
    'asset',
    'notes/100%20done.pdf',
  ],
  ['a file embedded the old way', embed('meeting.pdf'), 'asset', 'notes/meeting.pdf'],
  ['a picture embedded the old way', embed('100%20done.png'), 'image', 'notes/100%20done.png'],
  [
    'a picture embedded the old way, by the path kept with it',
    embed('diagram.png', '/assets/diagram.png'),
    'image',
    'assets/diagram.png',
  ],
])('%s is a file of the brain', (_what, clicked, kind, relPath) => {
  expect(classifyContextMenuTarget(clicked, PAGE)).toEqual({
    kind,
    relPath,
    title: relPath.split('/').at(-1),
  });
});

test.each([
  ['a picture from elsewhere', image('https://example.com/photo.png')],
  ['a file that is a page', component('File', { src: './guide.md' })],
  ['another component', component('Callout', { src: './photo.png' })],
  ['a path out of the brain', embed('../../etc/passwd.pdf')],
  ['an embed of nothing', embed('')],
  ['an embed of a page', embed('guide.md')],
  ['a link to nothing', wikiLink('')],
  ['text', node('paragraph')],
])('%s is no file of the brain', (_what, clicked) => {
  expect(classifyContextMenuTarget(clicked, PAGE)).toBeNull();
});

test('a picture written with a reference is the one its definition names, if that is in the brain', () => {
  const picture = (identifier: string) =>
    node('imageReference', { identifier, label: identifier, alt: 'Chart' });
  const page = (label: string, href: string) =>
    schema.nodeFromJSON({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [picture(label).toJSON()] },
        { type: 'linkRefDef', attrs: { label, href } },
      ],
    });
  const here = page('chart', './charts/ref%20chart.png');
  expect(classifyContextMenuTarget(picture('Chart'), PAGE, here)).toEqual({
    kind: 'image',
    relPath: 'notes/charts/ref chart.png',
    title: 'ref chart.png',
  });
  expect(classifyContextMenuTarget(picture('missing'), PAGE, here)).toBeNull();
  const elsewhere = page('chart', 'https://example.com/chart.png');
  expect(classifyContextMenuTarget(picture('chart'), PAGE, elsewhere)).toBeNull();
});

test.each([
  ['guides/install', 'guides/install.md'],
  ['install', 'guides/install.md'],
  ['guides/install.md', 'guides/install.md'],
  ['Guides/Install', 'guides/install.md'],
  ['guides', 'guides/index.md'],
])('a link to "%s" is about the page a click opens', (target, documentPath) => {
  listPages('guides/index.md', 'guides/install.md');
  expect(classifyContextMenuTarget(wikiLink(target), PAGE)).toEqual({
    kind: 'wiki-link',
    title: target,
    relPath: documentPath,
    documentPath,
  });
});

test('a link that an earlier version stored as a number is about its page', () => {
  listPages('2026.md');
  expect(classifyContextMenuTarget(node('wikiLink', { target: 2026 }), PAGE)).toEqual({
    kind: 'wiki-link',
    title: '2026',
    relPath: '2026.md',
    documentPath: '2026.md',
  });
});

test('a link to a page that is not there, or not listed yet, is about no page', () => {
  const none = { kind: 'wiki-link', relPath: 'missing', title: 'missing', documentPath: null };
  expect(classifyContextMenuTarget(wikiLink('missing'), PAGE)).toEqual(none);
  listPages('guides/install.md');
  expect(classifyContextMenuTarget(wikiLink('missing'), PAGE)).toEqual(none);
});

test('embeds that a cloud brain keeps by name are about the listed files they show, once those are listed', () => {
  const parsed = new MarkdownManager({ extensions: sharedExtensions }).parse(
    '![[pic.png]]\n\n![[spec.pdf]]\n',
    { sourcePath: PAGE },
  );
  const page = schema.nodeFromJSON(parsed);
  const paths = () =>
    [page.child(0), page.child(1)].map(
      (embedded) => classifyContextMenuTarget(embedded, PAGE)?.relPath,
    );
  const listFiles = (...files: string[]) =>
    setPageListCache({
      pages: new Set([PAGE]),
      folderPaths: new Set(['notes', 'assets']),
      assetPaths: new Set(files),
      pagesBySlug: new Map(),
    });

  listFiles();
  expect(paths()).toEqual(['notes/pic.png', 'notes/spec.pdf']);
  listFiles('assets/pic.png', 'assets/spec.pdf');
  expect(paths()).toEqual(['assets/pic.png', 'assets/spec.pdf']);
});

const BRIDGE = {} as NonNullable<Window['okDesktop']>;

function showLocalBrain(): void {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: parseCloudServer('https://app.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'wsp_atlas',
      brainId:
        parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Atlas',
  });
}

const ASSET: ContextMenuTarget = { kind: 'asset', relPath: 'notes/file.pdf', title: 'file.pdf' };
const IMAGE: ContextMenuTarget = { kind: 'image', relPath: 'notes/photo.png', title: 'photo.png' };
const WIKI_LINK: ContextMenuTarget = {
  kind: 'wiki-link',
  relPath: 'guides/install.md',
  title: 'guides/install',
  documentPath: 'guides/install',
};

const NOWHERE: ContextMenuTarget = { ...WIKI_LINK, documentPath: null };
const NATIVE = { kind: 'native', bridge: BRIDGE };
const OURS = { kind: 'in-app' };
const BROWSERS = { kind: 'none' };

test.each([
  [
    'a window that shows files on this computer',
    showLocalBrain,
    BRIDGE,
    false,
    NATIVE,
    NATIVE,
    NATIVE,
  ],
  ['a cloud window', showCloudBrain, BRIDGE, false, OURS, BROWSERS, BROWSERS],
  ['a cloud window whose folder syncs', showCloudBrain, BRIDGE, true, OURS, OURS, BROWSERS],
  ['a browser', showCloudBrain, undefined, false, OURS, BROWSERS, BROWSERS],
])(
  'which menu opens on a file, a link, and a link to no page, in %s',
  (_where, enter, bridge, synced, onFile, onLink, onDeadLink) => {
    enter();
    const routed = [ASSET, IMAGE, WIKI_LINK, NOWHERE].map((target) =>
      resolveContextMenuRoute(target, bridge, synced),
    );
    expect(routed).toEqual([onFile, onFile, onLink, onDeadLink]);
  },
);
