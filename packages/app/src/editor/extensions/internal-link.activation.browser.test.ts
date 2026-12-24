import {
  createTargetNamespace,
  MarkdownManager,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '../document-index';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { InternalLink } from './internal-link';
import { markIdentityKey } from './mark-identity';
import { toWikiLinkSlug } from './wiki-link-helpers';

const PAGES = createTargetNamespace('document', ['R2Code.md', 'notes/plan.md']);
const extensions = [
  ...sharedExtensions.filter((extension) => extension.name !== 'link'),
  InternalLink.configure({ documentPath: 'R2Code.md' }),
];
const mdManager = new MarkdownManager({ extensions });
const liveEditors = new Set<Editor>();

beforeEach(() => {
  __resetPageListCacheForTests();
  setPageListCache({
    pages: PAGES,
    folderPaths: createTargetNamespace('folder', ['notes', 'media']),
    assetPaths: createTargetNamespace('file', ['media/photo.png']),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
    documentIndex: documentIndexOf(new Set(Array.from(PAGES, storedDocumentPath)), true),
  });
  window.location.hash = '#/R2Code.md';
});

afterEach(() => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.location.hash = '';
});

function activate(markdown: string, { newTab }: { newTab: boolean }): boolean | undefined {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({ element: host, content: mdManager.parse(markdown), extensions });
  liveEditors.add(editor);

  const nodeId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0];
  if (nodeId === undefined) throw new Error(`setup: no link mark id parsed for ${markdown}`);
  const registration = getInteractionLayer(editor).getRegistration(nodeId);
  if (!registration?.handlePrimary) {
    throw new Error('setup: link mark did not register a handlePrimary hook');
  }
  return registration.handlePrimary({ nodeId, type: 'link', newTab, repeat: false });
}

describe('a Cmd/Ctrl click on a rich-text section link', () => {
  test.each([
    { href: 'notes/plan.md#my%20heading', opened: '#/notes/plan.md#my%20heading' },
    { href: '#my%20heading', opened: '#/R2Code.md#my%20heading' },
  ])('$href opens a new tab at the heading, decoded once', ({ href, opened }) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    expect(activate(`[go](${href})`, { newTab: true })).toBe(true);
    expect(open).toHaveBeenCalledWith(opened, '_blank', 'noopener,noreferrer');
  });
});

describe('opening a rich-text link in this tab', () => {
  test.each([
    { link: '[go](notes/plan.md)', opened: '#/notes/plan.md' },
    { link: '[go](media/photo.png)', opened: '#/__asset__/media/photo.png' },
    { link: 'see ![[photo.png]] here', opened: '#/__asset__/media/photo.png' },
  ])('$link goes to $opened', ({ link, opened }) => {
    expect(activate(link, { newTab: false })).toBe(true);
    expect(window.location.hash).toBe(opened);
  });

  test('an embed that two files answer to opens the one nearest its own page', () => {
    setPageListCache({
      pages: PAGES,
      folderPaths: createTargetNamespace('folder', ['a', 'a/b', 'zz']),
      assetPaths: createTargetNamespace('file', ['a/b/twin.png', 'zz/twin.png']),
      filePaths: createTargetNamespace('file', []),
      pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
      documentIndex: documentIndexOf(new Set(Array.from(PAGES, storedDocumentPath)), true),
    });
    const nested = [
      ...sharedExtensions.filter((extension) => extension.name !== 'link'),
      InternalLink.configure({ documentPath: 'a/Near.md' }),
    ];
    const host = document.body.appendChild(document.createElement('div'));
    const editor = new Editor({
      element: host,
      content: mdManager.parse('see ![[twin.png]] here'),
      extensions: nested,
    });
    liveEditors.add(editor);
    const nodeId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0] ?? '';
    expect(
      getInteractionLayer(editor)
        .getRegistration(nodeId)
        ?.handlePrimary?.({ nodeId, type: 'link', newTab: false, repeat: false }),
    ).toBe(true);
    expect(window.location.hash).toBe('#/__asset__/a/b/twin.png');
  });

  test('a link to a page that does not exist goes nowhere', () => {
    expect(activate('[go](notes/absent.md)', { newTab: false })).toBe(false);
    expect(window.location.hash).toBe('#/R2Code.md');
  });
});
