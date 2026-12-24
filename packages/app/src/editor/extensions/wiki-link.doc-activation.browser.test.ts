import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { documentIndexOf } from '../document-index';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  resetLinkValidationPolicyForTest,
  setLinkValidationVisible,
} from '../link-validation-policy';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  endPageListRefresh,
  getPageListCache,
  invalidatePageListCache,
  publishPageListRefreshOutcome,
  setPageListCache,
} from '../page-list-cache';
import { WikiLink } from './wiki-link';
import { toWikiLinkSlug } from './wiki-link-helpers';

const PAGES = new Set([
  'index.md',
  'notes/acp.daemon.md',
  'notes/roadmap.md',
  'notes/beta.md',
  'notes/beta-md.md',
  'notes/beta.mdx',
  'notes/beta-mdx.md',
]);
const ASSET_PATHS = new Set(['files/meeting.pdf']);

const cacheSnapshot = () => ({
  pages: PAGES,
  documentIndex: documentIndexOf(new Set(Array.from(PAGES, storedDocumentPath)), true),
  folderPaths: new Set(['notes', 'files']),
  assetPaths: ASSET_PATHS,
  pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
  pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
});

const liveEditors = new Set<Editor>();

beforeEach(() => {
  __resetPageListCacheForTests();
  setPageListCache(cacheSnapshot());
  window.location.hash = '';
});

afterEach(() => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  __resetPageListCacheForTests();
  resetLinkValidationPolicyForTest();
  window.location.hash = '';
});

function mountWikiLink(target: string): {
  activate: () => boolean | undefined;
  activeNode: () => string | null;
  deactivate: () => void;
  currentHash: () => string;
  nodeId: string;
  chip: Element;
} {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content: `<p><span data-wiki-link data-target="${target}"></span></p>`,
    extensions: [StarterKit, WikiLink.configure({ documentPath: 'index.md' })],
  });
  liveEditors.add(editor);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));

  const chip = host.querySelector('[data-node-id]');
  const nodeId = chip?.getAttribute('data-node-id');
  if (!chip || !nodeId) {
    throw new Error(`setup: no wiki-link chip parsed for target ${target}`);
  }
  const layer = getInteractionLayer(editor);
  const registration = layer.getRegistration(nodeId);
  if (!registration?.handlePrimary) {
    throw new Error('setup: wiki-link chip did not register a handlePrimary hook');
  }
  return {
    activate: () => {
      const handled = registration.handlePrimary?.({
        nodeId,
        type: 'wikiLink',
        newTab: false,
        repeat: false,
      });
      if (!handled) layer.setActiveNode(nodeId);
      return handled;
    },
    activeNode: () => layer.getActiveNode(),
    deactivate: () => layer.setActiveNode(null),
    currentHash: () => window.location.hash,
    nodeId,
    chip,
  };
}

describe('WYSIWYG wiki-link activation in Chromium', () => {
  test.each([
    ['a page with a dot in its name', 'acp.daemon', '#/notes/acp.daemon.md'],
    ['a page in a folder, by its bare name', 'roadmap', '#/notes/roadmap.md'],
    ['a folder', 'notes', '#/notes/'],
    ['a stored file', 'meeting.pdf', '#/__asset__/files/meeting.pdf'],
    ['a file nobody has', 'absent.pdf', '#/__asset__/absent.pdf'],
    ['a page beside one named beta-md', 'notes/beta.md', '#/notes/beta.md'],
    ['an .mdx page spelled in capitals', 'NOTES/BETA.MDX', '#/notes/beta.mdx'],
  ])('opens %s: [[%s]]', (_what, target, address) => {
    const { activate, currentHash } = mountWikiLink(target);

    expect(activate()).toBe(true);
    expect(currentHash()).toBe(address);
  });

  test('leaves a page nobody has written to the create menu', () => {
    const { activate, currentHash } = mountWikiLink('totally/absent-page');

    expect(activate()).toBe(false);
    expect(currentHash()).toBe('');
  });

  test('marks a missing page only while missing links are shown', () => {
    const { chip } = mountWikiLink('totally/absent-page');
    expect(chip.getAttribute('data-resolution-state')).toBe('unresolved');

    setLinkValidationVisible(false);
    expect(chip.hasAttribute('data-resolution-state')).toBe(false);

    setLinkValidationVisible(true);
    expect(chip.getAttribute('data-resolution-state')).toBe('unresolved');
  });

  test('does not replay a click made without an in-flight refresh', () => {
    const { activate, currentHash } = mountWikiLink('meeting.pdf');

    invalidatePageListCache();
    expect(activate()).toBe(false);
    expect(currentHash()).toBe('');

    const attemptId = beginPageListRefresh();
    setPageListCache(cacheSnapshot());
    endPageListRefresh(attemptId);

    expect(currentHash()).toBe('');
    expect(getPageListCache()).not.toBeNull();
  });

  test('replays through a successor refresh after supersession', () => {
    const { activate, currentHash } = mountWikiLink('meeting.pdf');

    invalidatePageListCache();
    const firstAttempt = beginPageListRefresh();
    expect(activate()).toBe(false);
    const successorAttempt = beginPageListRefresh();
    endPageListRefresh(firstAttempt);
    publishPageListRefreshOutcome({ attemptId: firstAttempt, outcome: 'superseded' });
    expect(currentHash()).toBe('');

    setPageListCache(cacheSnapshot());
    endPageListRefresh(successorAttempt);

    expect(currentHash()).toBe('#/__asset__/files/meeting.pdf');
  });

  test('ends a failed refresh with the chip active and blocks later replay', () => {
    const { activate, activeNode, currentHash, nodeId } = mountWikiLink('meeting.pdf');

    invalidatePageListCache();
    const attemptId = beginPageListRefresh();
    expect(activate()).toBe(false);
    endPageListRefresh(attemptId);
    publishPageListRefreshOutcome({ attemptId, outcome: 'failed' });

    expect(activeNode()).toBe(nodeId);
    setPageListCache(cacheSnapshot());

    expect(currentHash()).toBe('');
  });
  test('keeps a dismissed chip inactive when its refresh fails', () => {
    const { activate, activeNode, deactivate, nodeId } = mountWikiLink('meeting.pdf');

    invalidatePageListCache();
    const attemptId = beginPageListRefresh();
    expect(activate()).toBe(false);
    expect(activeNode()).toBe(nodeId);
    deactivate();
    expect(activeNode()).toBeNull();

    endPageListRefresh(attemptId);
    publishPageListRefreshOutcome({ attemptId, outcome: 'failed' });

    expect(activeNode()).toBeNull();
  });
});
